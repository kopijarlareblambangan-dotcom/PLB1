/* ====================================================================
 * Service Worker — Koperasi PIJAR LARE BLAMBANGAN (PWA)
 * V3.114:
 *   - CACHE GAMBAR PERMANEN (hemat egress Supabase Storage):
 *     semua gambar (termasuk /storage/v1/object/public/...) di-cache
 *     cache-first TANPA kedaluwarsa di cache "kpijar-img-forever".
 *     Cache ini TIDAK dihapus saat SW update — hidup selamanya sampai
 *     dihapus manual (pesan CLEAR_IMG_CACHE / hapus data situs di browser).
 *   - precache shell per-aset (aset hilang tidak menggagalkan yang lain)
 *   - runtime cache: same-origin static & font (stale-while-revalidate)
 *   - Data dinamis Supabase (REST/Auth/Realtime) TIDAK pernah di-cache
 * ==================================================================== */
const VERSION = "v3114-pwa-1";
const SHELL_CACHE = `kpijar-shell-${VERSION}`;
const RUNTIME_CACHE = `kpijar-runtime-${VERSION}`;
const IMG_CACHE = "kpijar-img-forever"; // tanpa versi → tidak pernah dibersihkan saat update SW
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-maskable-192.png",
  "./icon-maskable-512.png",
  "./apple-touch-icon.png",
  "./favicon-32.png"
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(SHELL_CACHE).then((c) =>
      // per-aset: jika satu aset 404, aset lain tetap ter-cache
      Promise.allSettled(SHELL_ASSETS.map((a) => c.add(a)))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== SHELL_CACHE && k !== RUNTIME_CACHE && k !== IMG_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("message", (e) => {
  if (e.data === "SKIP_WAITING") self.skipWaiting();
  if (e.data === "CLEAR_IMG_CACHE") {
    e.waitUntil(caches.delete(IMG_CACHE).then(() => self.clients.matchAll().then((cs) => cs.forEach((c) => c.postMessage("IMG_CACHE_CLEARED")))));
  }
});

function isSupabaseData(url){
  // HANYA data dinamis yang dibypass; /storage/v1/object/... (gambar) BOLEH di-cache
  return url.pathname.startsWith("/rest/v1/") ||
         url.pathname.startsWith("/auth/v1/") ||
         url.pathname.startsWith("/realtime/v1/") ||
         url.pathname.startsWith("/functions/v1/");
}
function isFont(url){ return /fonts\.gstatic\.com|fonts\.googleapis\.com/.test(url.hostname); }
function isImageReq(req, url){
  if (req.destination === "image") return true;
  if (/\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)(\?|$)/i.test(url.pathname + url.search)) return true;
  // foto Supabase Storage via query token juga dianggap gambar bila destination kosong (no-cors)
  if (req.destination === "" && /\/storage\/v1\/object\//.test(url.pathname) && /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i.test(url.pathname)) return true;
  return false;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  let url;
  try { url = new URL(req.url); } catch(_) { return; }

  // Data dinamis Supabase — selalu ke jaringan, jangan di-cache
  if (isSupabaseData(url)) return;

  // ===== GAMBAR: cache-first SELAMANYA (hemat egress) =====
  if (isImageReq(req, url)) {
    e.respondWith(
      caches.open(IMG_CACHE).then((c) =>
        c.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            // simpan respons sukses (200) maupun opaque (no-cors); jangan simpan error/404
            if (res && (res.status === 200 || res.type === "opaque")) {
              c.put(req, res.clone()).catch(() => {});
            }
            return res;
          }).catch(() => cached);
        })
      )
    );
    return;
  }

  // Navigation requests (HTML pages): network-first, fallback to cached shell
  if (req.mode === "navigate") {
    e.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(SHELL_CACHE).then((c) => c.put("./index.html", copy)).catch(()=>{});
        return res;
      }).catch(() => caches.match("./index.html").then((r) => r || caches.match("./")))
    );
    return;
  }

  // Fonts & same-origin static: stale-while-revalidate
  if (isFont(url) || url.origin === self.location.origin) {
    e.respondWith(
      caches.match(req).then((cached) => {
        const fetcher = fetch(req).then((res) => {
          if (res && (res.status === 200 || res.type === "opaque")) {
            const copy = res.clone();
            caches.open(RUNTIME_CACHE).then((c) => c.put(req, copy)).catch(()=>{});
          }
          return res;
        }).catch(() => cached);
        return cached || fetcher;
      })
    );
  }
});
