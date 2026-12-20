// Vercel serverless function: BACKUP DATABASE (Supabase -> arsip gzip -> GitHub backups/).
// Dipanggil Vercel Cron (vercel.json, 12:05 UTC harian) dgn Authorization: Bearer SYNC_TOKEN
// atau manual: /api/backup?token=<SYNC_TOKEN>.
// Rencana R2: jika env R2_* diisi, arsip juga diupload ke bucket (opsional, kredensial S3).
const SB_URL = process.env.SUPA_URL || "";
const SB_KEY = process.env.SUPA_SERVICE_KEY || "";
const SYNC_TOKEN = process.env.SYNC_TOKEN || "";
const GH_TOKEN = process.env.GH_BACKUP_TOKEN || "";
const REPO = "kopijarlareblambangan-dotcom/PLB1";

const TABLES = ["anggota","belanja_orders","belanja_produk","chat_messages","kegiatan",
  "kode_perkiraan","laporan_keuangan","pelunasan_pinjaman","pengajuan_pinjaman",
  "penghapusan_queue","pengurus","pinjaman","profiles","settings",
  "simpanan_wajib_bulanan","tabungan_pencairan","tabungan_rekening","tabungan_setoran",
  "buku_besar"];

module.exports = async (req, res) => {
  const url = new URL(req.url, "http://x");
  const tok = url.searchParams.get("token") || (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!SYNC_TOKEN || tok !== SYNC_TOKEN) return res.status(401).json({ ok: false, error: "unauthorized" });

  const t0 = Date.now();
  try {
    // 1. dump semua tabel
    const out = { ts: new Date().toISOString(), source: "supabase", tables: {}, data: {} };
    let total = 0;
    for (const t of TABLES) {
      let offset = 0; const rows = [];
      for (;;) {
        const r = await fetch(`${SB_URL}/rest/v1/${t}?select=*&limit=1000&offset=${offset}`,
          { headers: { apikey: SB_KEY, Authorization: "Bearer " + SB_KEY } });
        if (!r.ok) throw new Error(`${t}: HTTP ${r.status}`);
        const batch = await r.json();
        rows.push(...batch);
        if (batch.length < 1000) break;
        offset += 1000;
      }
      out.tables[t] = rows.length; out.data[t] = rows; total += rows.length;
    }

    // 2. gzip (pakai pako-lite inline: gunakan gzip dari zlib? Node18 punya zlib global)
    const zlib = require("node:zlib");
    const raw = JSON.stringify(out);
    const gz = zlib.gzipSync(Buffer.from(raw, "utf-8"), { level: 9 });

    // 3. push ke GitHub backups/ (Git Data API)
    let ghCommit = null;
    if (GH_TOKEN) {
      const gh = (method, path, body) => fetch("https://api.github.com" + path, {
        method, body: body ? JSON.stringify(body) : undefined,
        headers: { Authorization: "Bearer " + GH_TOKEN, Accept: "application/vnd.github+json",
                   "Content-Type": "application/json", "User-Agent": "plb1-backup" }
      }).then(async r => ({ status: r.status, json: r.ok ? await r.json() : null }));
      const ts = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
      const fname = `db_backup_${ts}.json.gz.b64`;
      const b64 = gz.toString("base64");
      const blob = await gh("POST", `/repos/${REPO}/git/blobs`, { content: b64, encoding: "base64" });
      if (blob.status >= 300) throw new Error("blob gagal " + blob.status);
      const ref = await gh("GET", `/repos/${REPO}/git/ref/heads/main`);
      const base = await gh("GET", `/repos/${REPO}/git/commits/${ref.json.object.sha}`);
      // ROTASI: simpan maksimal KEEP arsip terbaru di backups/, sisanya dihapus dari tree (sha:null)
      const KEEP = Math.min(60, Math.max(1, parseInt(url.searchParams.get("keep") || "14", 10) || 14));
      let rotasi = 0;
      const treeEntries = [{ path: `backups/${fname}`, mode: "100644", type: "blob", sha: blob.json.sha }];
      try {
        const dir = await gh("GET", `/repos/${REPO}/contents/backups`);
        if (dir.status === 200 && Array.isArray(dir.json)) {
          const olds = dir.json.map(f => f.name).filter(n => n !== fname).sort();
          const hapus = olds.slice(0, Math.max(0, olds.length - (KEEP - 1)));
          for (const n of hapus) treeEntries.push({ path: `backups/${n}`, mode: "100644", type: "blob", sha: null });
          rotasi = hapus.length;
        }
      } catch(e) { /* rotasi gagal -> bukan fatal, backup tetap tersimpan */ }
      const tree = await gh("POST", `/repos/${REPO}/git/trees`,
        { base_tree: base.json.tree.sha, tree: treeEntries });
      const cm = await gh("POST", `/repos/${REPO}/git/commits`,
        { message: `backup(auto): ${total} baris, ${TABLES.length} tabel, ${Math.round(gz.length/1024)}KB`,
          tree: tree.json.sha, parents: [ref.json.object.sha] });
      const up = await gh("PATCH", `/repos/${REPO}/git/refs/heads/main`, { sha: cm.json.sha });
      ghCommit = { sha: (cm.json.sha || "").slice(0, 7), http: up.status,
                  file: `backups/${fname}`, rotasi: rotasi, keep: KEEP };
    }

    return res.status(200).json({
      ok: true, ts: out.ts, rows: total, tables: out.tables,
      json_kb: Math.round(raw.length / 1024), gz_kb: Math.round(gz.length / 1024),
      github: ghCommit, ms: Date.now() - t0
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e && e.message || e), ms: Date.now() - t0 });
  }
}
module.exports.config = { maxDuration: 120 };
