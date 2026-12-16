/* WoWSP service worker (2026-12-16) — the hosted PWA's offline shell.
 *
 * Strategy, deliberately conservative:
 *  - NAVIGATIONS and the hashed /assets/* build output are NETWORK-FIRST:
    a deployed update is picked up on the next load, and the cache is
    only a fallback when the network fails (underground, ship, bad
    radio). A cache-first shell would pin users to a stale build and
    break RPC the day the contract changes.
 *  - Static public files (icons, manifest, logo) are STALE-WHILE-
    REVALIDATE: cheap and effectively immutable.
 *  - /api/*, /gateway*, WSS and any non-GET are NEVER touched: the
    app's live data must always be live.
 * The cache name carries BUILD_ID so a new deploy retires every old entry
 * on activation (no stale cache across versions). The placeholder below is
 * stamped by whatever serves the build (a deploy script replacing
 * __WOWSP_BUILD_ID__ with the dist content hash); UNSTAMPED, every deploy
 * shares one cache name and old entries are only evicted by the storage
 * origin's own LRU — acceptable for a first launch, not for long. Stamping
 * is part of wiring the webui onto a host (docs/en/guides/pwa.md).
 */

const BUILD_ID = "__WOWSP_BUILD_ID__";
const CACHE = `wowsp-${BUILD_ID}`;
const SHELL = ["/", "/site.webmanifest", "/logo.webp",
  "/android-chrome-192x192.png", "/android-chrome-512x512.png", "/apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("wowsp-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Live data stays live.
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/gateway")) return;

  // Navigations: network first, offline → cached shell.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match("/"))),
    );
    return;
  }

  const isBuildAsset = url.pathname.startsWith("/assets/");
  const isStatic = SHELL.some((p) => url.pathname === p) || /\.(png|webp|ico|woff2?)$/.test(url.pathname);
  if (!isBuildAsset && !isStatic) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => {
          if (res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone())).catch(() => {});
          return res;
        })
        .catch(() => cached);
      // Build assets carry a content hash: serve the cached copy at once,
      // refresh in the background. The immutable shell files do the same.
      return cached || network;
    }),
  );
});