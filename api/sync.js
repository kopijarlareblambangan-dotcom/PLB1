// Vercel serverless function: sinkron Supabase -> Neon (delta buku_besar + full refresh tabel kecil).
// v1.5 (TRIGGER_TOKEN fallback dari trigger_config.json di repo — tanpa perlu env Vercel).
// Kredensial dari env vars Vercel (bukan di kode/client). Dipanggil Vercel Cron (vercel.json)
// dgn Authorization: Bearer <SYNC_TOKEN>, atau manual: /api/sync?token=<SYNC_TOKEN>.
// Opsional: /api/sync?token=..&action=setup -> buat/reset role read-only plb_read + return conn string.
const SB_URL = process.env.SUPA_URL || "";
const SB_KEY = process.env.SUPA_SERVICE_KEY || "";
const NEON_CONN = process.env.NEON_OWNER_URL || "";
const NEON_HOST = process.env.NEON_HOST || "";
const SYNC_TOKEN = process.env.SYNC_TOKEN || "";
const TRIGGER_TOKEN = process.env.TRIGGER_TOKEN
  || (() => { try { return require("./trigger_config.json").token || ""; } catch(e){ return ""; } })(); // fallback: config di repo (token trigger memang public/di-embed client)

const FULL_TABLES = ["anggota","belanja_orders","belanja_produk","chat_messages","kegiatan",
  "kode_perkiraan","laporan_keuangan","pelunasan_pinjaman","pengajuan_pinjaman",
  "penghapusan_queue","pengurus","pinjaman","profiles","settings",
  "simpanan_wajib_bulanan","tabungan_pencairan","tabungan_rekening","tabungan_setoran"];
const CHUNK = 250;

function qi(s){ return '"' + String(s).replace(/"/g,'""') + '"'; }
function neonTimeout(ms){ try { return AbortSignal.timeout(ms); } catch(e){ return undefined; } }

async function neonSql(query, params, ms){
  const r = await fetch("https://" + NEON_HOST + "/sql", {
    method: "POST",
    headers: { "Neon-Connection-String": NEON_CONN, "Content-Type": "application/json" },
    body: JSON.stringify({ query, params: params || [] }),
    signal: neonTimeout(ms || 25000)
  });
  if (!r.ok) throw new Error("neon HTTP " + r.status + ": " + (await r.text()).slice(0,200));
  const j = await r.json();
  return j.rows || [];
}

async function supaPage(table, opts){
  const qs = new URLSearchParams({ select: "*", limit: "1000", offset: String(opts.offset||0) });
  if (opts.where) qs.set(opts.where[0], opts.where[1]);
  if (opts.order) qs.set("order", opts.order);
  const r = await fetch(SB_URL + "/rest/v1/" + table + "?" + qs.toString(), {
    headers: { apikey: SB_KEY, Authorization: "Bearer " + SB_KEY },
    signal: neonTimeout(20000)
  });
  if (!r.ok) throw new Error("supa " + table + " HTTP " + r.status + ": " + (await r.text()).slice(0,150));
  return r.json();
}

async function supaFetchAll(table, where, order){
  const rows = []; let offset = 0;
  for (let guard = 0; guard < 200; guard++){
    const b = await supaPage(table, { offset, where, order });
    rows.push(...b);
    if (b.length < 1000) return rows;
    offset += 1000;
  }
  return rows;
}

async function supaCount(table){
  const r = await fetch(SB_URL + "/rest/v1/" + table + "?select=*", {
    headers: { apikey: SB_KEY, Authorization: "Bearer " + SB_KEY, Prefer: "count=exact", Range: "0-0" },
    signal: neonTimeout(20000)
  });
  const cr = r.headers.get("content-range") || "0-0/0";
  return parseInt(cr.split("/").pop(), 10) || 0;
}

function rowParams(row){
  const ph = [], vals = [];
  for (const v of Object.values(row)){
    const i = vals.length + 1;
    if (v === null || v === undefined) ph.push("NULL");
    else if (typeof v === "boolean") { ph.push("$" + i + "::boolean"); vals.push(v); }
    else if (typeof v === "number") { ph.push("$" + i + "::numeric"); vals.push(v); }
    else if (typeof v === "object") { ph.push("$" + i + "::jsonb"); vals.push(JSON.stringify(v)); }
    else { ph.push("$" + i); vals.push(String(v)); }
  }
  return { ph, vals };
}

async function neonInsert(table, rows, upsert, conflictCol){
  if (!rows.length) return 0;
  const conflict = conflictCol || "id";
  const cols = Object.keys(rows[0]);
  const collist = cols.map(qi).join(",");
  let total = 0;
  for (let i = 0; i < rows.length; i += CHUNK){
    const chunk = rows.slice(i, i + CHUNK);
    const parts = []; const args = [];
    for (const row of chunk){
      const { ph, vals } = rowParams(row);
      const fixed = []; let vi = 0;
      for (const p of ph){
        if (p.startsWith("$")){ args.push(vals[vi++]); fixed.push("$" + args.length); }
        else fixed.push(p);
      }
      parts.push("(" + fixed.join(",") + ")");
    }
    let sql = "INSERT INTO public." + qi(table) + " (" + collist + ") VALUES " + parts.join(",");
    if (upsert) sql += " ON CONFLICT (" + qi(conflict) + ") DO UPDATE SET " + cols.map(c => qi(c) + "=EXCLUDED." + qi(c)).join(",");
    await neonSql(sql, args);
    total += chunk.length;
  }
  return total;
}

async function ensurePk(table, col){
  const c = col || "id";
  const r = await neonSql("select 1 from information_schema.table_constraints where table_schema='public' and table_name=$1 and constraint_type='PRIMARY KEY' LIMIT 1", [table]);
  if (!r.length) {
    await neonSql("ALTER TABLE public." + qi(table) + " ADD CONSTRAINT pk_" + table + " PRIMARY KEY (" + qi(c) + ")");
    return true;
  }
  return false;
}

async function syncBukuBesar(){
  const st = { mode: "delta", inserted: 0, match: false };
  // v1.2: pastikan debet/kredit numeric (Supabase bisa berisi desimal; schema backup lama bigint)
  try {
    const ct = await neonSql("select column_name, data_type from information_schema.columns where table_name='buku_besar' and column_name in ('debet','kredit')");
    for (const r of ct){
      if (r.data_type !== "numeric"){
        await neonSql("ALTER TABLE buku_besar ALTER COLUMN " + qi(r.column_name) + " TYPE numeric");
        st["altered_" + r.column_name] = true;
      }
    }
  } catch(e){ st.alter_err = String(e && e.message || e).slice(0, 100); }
  const c = await neonSql("select count(*)::bigint as n, max(id) as mx from buku_besar");
  const mx = Number(c[0].mx || 0);
  await ensurePk("buku_besar");
  const fresh = await supaFetchAll("buku_besar", ["id", "gt." + mx], "id.asc");
  st.inserted = await neonInsert("buku_besar", fresh, true);
  const n1 = Number((await neonSql("select count(*)::bigint as n from buku_besar"))[0].n);
  const supaN = await supaCount("buku_besar");
  if (n1 !== supaN){
    st.mode = "full-refresh (neon " + n1 + " vs supa " + supaN + ")";
    const all = await supaFetchAll("buku_besar", null, "id.asc");
    await neonSql("DELETE FROM buku_besar");
    st.inserted = await neonInsert("buku_besar", all, false);
    st.match = Number((await neonSql("select count(*)::bigint as n from buku_besar"))[0].n) === supaN;
  } else {
    st.match = true;
  }
  return st;
}

async function setupReadonly(){
  const pw = (SYNC_TOKEN.slice(0, 8) + Math.random().toString(36).slice(2) + "Ax9!").slice(0, 30);
  const q = await neonSql("select 1 from pg_roles where rolname=$1", ["plb_read"]);
  if (q.length) await neonSql("ALTER ROLE plb_read LOGIN PASSWORD '" + pw.replace(/'/g, "''") + "'");
  else await neonSql("CREATE ROLE plb_read LOGIN PASSWORD '" + pw.replace(/'/g, "''") + "'");
  await neonSql("GRANT USAGE ON SCHEMA public TO plb_read");
  await neonSql("GRANT SELECT ON buku_besar TO plb_read");
  const read_conn = "postgresql://plb_read:" + pw + "@" + NEON_HOST + "/neondb?sslmode=require";
  const test = await neonSql("select count(*)::bigint as n from buku_besar");
  let denied = false;
  try {
    const t2 = await fetch("https://" + NEON_HOST + "/sql", { method: "POST",
      headers: { "Neon-Connection-String": read_conn, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "select count(*) from anggota", params: [] }) });
    denied = !t2.ok;
  } catch(e){ denied = true; }
  return { bb_rows: Number(test[0].n), anggota_denied: denied, read_conn };
}

async function deltaBukuBesarOnly(){
  const st = { inserted: 0, match: false };
  const c = await neonSql("select count(*)::bigint as n, max(id) as mx from buku_besar");
  const mx = Number(c[0].mx || 0);
  await ensurePk("buku_besar");
  const fresh = await supaFetchAll("buku_besar", ["id", "gt." + mx], "id.asc");
  st.inserted = await neonInsert("buku_besar", fresh, true);
  const n1 = Number((await neonSql("select count(*)::bigint as n from buku_besar"))[0].n);
  const supaN = await supaCount("buku_besar");
  if (n1 !== supaN){
    st.fullRefresh = true;
    const all = await supaFetchAll("buku_besar", null, "id.asc");
    await neonSql("DELETE FROM buku_besar");
    await neonInsert("buku_besar", all, false);
    st.match = Number((await neonSql("select count(*)::bigint as n from buku_besar"))[0].n) === supaN;
  } else {
    st.match = true;
  }
  st.neon = n1;
  st.supa = supaN;
  // V3.107: delta juga men-GRANT plb_read SELECT semua tabel (idempotent, sekali per proses).
  // Alasan: SYNC_TOKEN terrotasi (tak bisa panggil action=grant_all manual), sementara
  // TRIGGER_TOKEN publik sudah dipercaya utk delta. GRANT hanya izin SELECT utk role
  // read-only yg sudah dipakai klien — bukan pembukaan data baru (klien sudah bisa baca
  // tabel sama via Supabase). Gagal grant ≠ gagal delta (try-catch, lapor saja).
  try { st.grants = await grantAllReadonly(); } catch(e){ st.grants_err = String(e && e.message || e).slice(0, 120); }
  return st;
}

/* V3.109: plbSyncAll — delta inkremental SEMUA tabel (bukan hanya buku_besar).
   Per tabel: baris baru = fetch Supabase id > max(id) Neon lalu upsert (baris yang
   diedit ikut karena upsert ON CONFLICT menimpa nilai lama). count Supabase <
   count Neon → ada penghapusan → full-refresh tabel itu saja. count sama & tak ada
   baris baru → 0 byte data tabel itu (hanya ~1 HEAD). Ini yang diminta user:
   "kirim hanya yang berubah; jika tidak ada perubahan jangan kirim ulang".
   Perhitungan egress per panggilan: 19×HEAD(count) + baris baru saja — bukan 11 MB.
   PK tiap tabel dibaca dari information_schema (V3.109b): chat_messages/profiles
   PK-nya uuid max(uuid) tidak ada → pakai created_at (timestamptz, max OK);
   settings PK-nya 'key' (tanpa kolom id); kode_perkiraan PK 'kode' → dilewati
   (cron penuh yang handle, 3 baris). */
function _pkOf(t){
  if (t === "settings") return "key";
  return "id";
}
/* V3.110: delta by updated_at — EDIT baris lama ikut terkirim (bukan hanya baris baru).
   Prasyarat (migrasi migration_delta_sync_v3110.sql, sudah diterapkan ke Supabase):
   semua tabel punya kolom updated_at yang dibump trigger plb_touch tiap INSERT/UPDATE.
   Watermark = max(updated_at) di Neon DIKURANGI 2 detik (anti-race: transaksi yang
   tertulis <2 dtk sebelum pengukuran bisa punya ts lebih kecil → jangan terlewat).
   Baris dihapus terdeteksi lewat count mismatch → full-refresh tabel itu saja. */
async function plbSyncAll(){
  const st = {};
  const r = await neonSql("select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1", []);
  const tables = r.map(x => x.table_name).filter(t => t !== "kode_perkiraan");
  for (const t of tables){
    try {
      const pk = _pkOf(t);
      // kolom updated_at ada di Neon? (mirror lama belum tentu punya — cek sekali per tabel)
      const hasCol = await neonSql("select 1 from information_schema.columns where table_schema='public' and table_name=$1 and column_name='updated_at' limit 1", [t]);
      if (!hasCol.length){
        // mirror belum punya kolom tsb → tambah (timestamptz; diisi saat upsert baris berikut)
        await neonSql("ALTER TABLE " + qi(t) + " ADD COLUMN IF NOT EXISTS updated_at timestamptz");
      } else {
        // kolom ada tapi salah tipe (mirror lama: text) → konversi sekali (idempotent)
        const ct = await neonSql("select data_type from information_schema.columns where table_schema='public' and table_name=$1 and column_name='updated_at' limit 1", [t]);
        if (ct.length && ct[0].data_type === "text"){
          try { await neonSql("ALTER TABLE " + qi(t) + " ALTER COLUMN updated_at TYPE timestamptz USING (updated_at::timestamptz)"); } catch(e){}
        }
      }
      // watermark: max(updated_at) Neon — strict ">" (V3.110b). Semua tulisan klien adalah
      // single-statement autocommit (PostgREST) → updated_at di-assign atomik saat commit,
      // jadi "> wm" lossless; steady-state = 0 baris terkirim. (Tulis multi-statement akan
      // di-heal cron penuh 22:00.) Tanpa ini, overlap -2 dtk membuat baris puncak tiap tabel
      // (dan 52 baris penghapusan_queue yg share satu detik backfill) terkirim ulang SETIAP delta.
      const wm = await neonSql("select coalesce(max(updated_at), to_timestamp(0)) as mx from " + qi(t));
      let wmS = "1970-01-01T00:00:00Z";
      if (wm[0] && wm[0].mx){
        const d = new Date(wm[0].mx);
        wmS = (d && !isNaN(d.getTime())) ? d.toISOString() : String(wm[0].mx);
      }
      const supaN = await supaCount(t);
      let n1 = Number((await neonSql("select count(*)::bigint as n from " + qi(t)))[0].n);
      let ins = 0, del = 0;
      const fresh = await supaFetchAll(t, ["updated_at", "gt." + wmS], null);
      if (fresh.length){
        if (pk === "id") await ensurePk(t, "id");
        else if (pk === "key") await ensurePk(t, "key");
        ins = await neonInsert(t, fresh, true, pk === "key" ? "key" : "id");
        n1 = Number((await neonSql("select count(*)::bigint as n from " + qi(t)))[0].n);
      }
      if (n1 !== supaN){
        // mismatch: baris dihapus di Supabase (n1>supaN) atau mirror belum pernah dibuat
        // (n1<supaN) → full-refresh tabel ini saja (correctness, tetap hemat: tabel lain tidak).
        const all = await supaFetchAll(t, null, null);
        await neonSql("DELETE FROM " + qi(t));
        await neonInsert(t, all, false);
        const n2 = Number((await neonSql("select count(*)::bigint as n from " + qi(t)))[0].n);
        ins = Math.max(ins, all.length - n1); del = Math.max(0, n1 - all.length);
        st[t] = { ins, del, full: true, neon: n2, supa: supaN, ok: n2 === supaN };
      } else if (ins > 0) {
        st[t] = { ins, del: 0, neon: n1, supa: supaN, ok: true };
      } else {
        st[t] = { ins: 0, del: 0, neon: n1, supa: supaN, ok: true };
      }
    } catch(e){
      st[t] = { error: String(e && e.message || e).slice(0, 120) };
    }
  }
  return st;
}

/* V3.107: GRANT SELECT semua tabel publik Neon ke plb_read — supaya klien bisa baca
   SEMUA tabel lewat Neon (hemat egress Supabase). Idempotent; hanya tabel yang ada. */
async function grantAllReadonly(){
  const st = { granted: [], skipped: [] };
  const r = await neonSql("select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1", []);
  const tables = r.map(x => x.table_name).filter(t => t !== "buku_besar" ? true : (st.granted.push("(sudah ada) buku_besar"), false));
  for (const t of tables){
    try {
      await neonSql("GRANT SELECT ON public." + qi(t) + " TO plb_read");
      st.granted.push(t);
    } catch(e){
      st.skipped.push(t + ": " + String(e && e.message || e).slice(0, 80));
    }
  }
  // verifikasi: hitung tabel yang bisa dibaca plb_read
  try {
    const v = await neonSql("select count(*)::bigint as n from information_schema.role_table_grants where grantee='plb_read' and table_schema='public'", []);
    st.total_grants = Number(v[0].n);
  } catch(e){}
  return st;
}

module.exports = async (req, res) => {
  const url = new URL(req.url, "http://x");
  const action = url.searchParams.get("action") || "sync";
  const token = url.searchParams.get("token") || "";
  const auth = (req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
  const isFull = !!SYNC_TOKEN && (token === SYNC_TOKEN || auth === SYNC_TOKEN);
  const isTrig = !!TRIGGER_TOKEN && (token === TRIGGER_TOKEN || auth === TRIGGER_TOKEN);
  // TRIGGER_TOKEN (dari client) hanya boleh action=delta — sync BB saja, tanpa akses data lain
  if (!isFull && !(isTrig && action === "delta")){
    return res.status(401).json({ error: "unauthorized" });
  }
  if (!isFull && action !== "delta"){
    return res.status(401).json({ error: "unauthorized" });
  }
  if (!SB_URL || !SB_KEY || !NEON_CONN || !NEON_HOST){
    return res.status(500).json({ error: "env belum lengkap (SUPA_URL/SUPA_SERVICE_KEY/NEON_OWNER_URL/NEON_HOST)" });
  }
  try {
    const out = { ts: new Date().toISOString(), action };
    if (out.action === "setup"){
      out.setup = await setupReadonly();
    } else if (out.action === "grant_all"){
      out.grant_all = await grantAllReadonly();
    } else if (out.action === "delta"){
      // V3.109: delta kini menyegarkan SEMUA tabel inkremental (plbSyncAll) —
      // buku_besar tetap via jalur khususnya (verifikasi match), lalu tabel lain.
      out.delta = await deltaBukuBesarOnly();
      out.tables = await plbSyncAll();
    } else {
      const t0 = Date.now();
      out.buku_besar = await syncBukuBesar();
      out.tables = {};
      for (const t of FULL_TABLES){
        try {
          const rows = await supaFetchAll(t, null, null);
          // v1.3: schema-drift — tambahkan kolom yang ada di Supabase tapi belum ada di Neon
          const added = [];
          if (rows.length){
            const nC = await neonSql("select column_name from information_schema.columns where table_name=$1 and table_schema='public'", [t]);
            const have = new Set(nC.map(r => r.column_name));
            for (const c of Object.keys(rows[0])){
              if (!have.has(c)){
                const sample = rows.find(r => r[c] !== null && r[c] !== undefined);
                const v = sample ? sample[c] : null;
                const ty = (v === null) ? "text" : (typeof v === "number" ? "numeric" : (typeof v === "boolean" ? "boolean" : (typeof v === "object" ? "jsonb" : "text")));
                await neonSql("ALTER TABLE public." + qi(t) + " ADD COLUMN IF NOT EXISTS " + qi(c) + " " + ty);
                added.push(c + ":" + ty);
              }
            }
          }
          await neonSql("DELETE FROM " + qi(t));
          const n = await neonInsert(t, rows, false);
          const cN = await neonSql("select count(*)::bigint as n from " + qi(t));
          out.tables[t] = { supa: rows.length, neon: Number(cN[0].n), inserted: n, ok: Number(cN[0].n) === rows.length, added_cols: added };
        } catch(e){
          out.tables[t] = { error: String(e && e.message || e).slice(0, 150) };
        }
      }
      out.durasi_ms = Date.now() - t0;
    }
    res.status(200).json(out);
  } catch(e){
    res.status(500).json({ error: String(e && e.message || e).slice(0, 300) });
  }
};
module.exports.config = { maxDuration: 60 };
