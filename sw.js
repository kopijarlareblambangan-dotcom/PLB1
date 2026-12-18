/* ====================================================================
 * Service Worker — Koperasi PIJAR LARE BLAMBANGAN (PWA)
 * Strategy:
 *   - precache shell (index.html, manifest, icons)
 *   - runtime cache: same-origin static (stale-while-revalidate)
 *   - Network-first for HTML navigation; bypass for Supabase API & fonts
 * ==================================================================== */
const VERSION = "v361-pwa-1";
const SHELL_CACHE = `kpijar-shell-${VERSION}`;
const RUNTIME_CACHE = `kpijar-runtime-${VERSION}`;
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
    caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL_ASSETS).catch(() => {})).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== SHELL_CACHE && k !== RUNTIME_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("message", (e) => {
  if (e.data === "SKIP_WAITING") self.skipWaiting();
});

function isSupabase(url){
  return /supabase\.co/.test(url.hostname) || url.pathname.startsWith("/auth/v1/") || url.pathname.startsWith("/rest/v1/");
}
function isFont(url){ return /fonts\.gstatic\.com|fonts\.googleapis\.com/.test(url.hostname); }

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  let url;
  try { url = new URL(req.url); } catch(_) { return; }

  // Never cache Supabase API / Auth — must always go to network
  if (isSupabase(url)) return;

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
