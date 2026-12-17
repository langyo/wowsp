/* WoWSP service worker — the hosted PWA's offline shell.
 *
 * Source of the emitted /sw.js: vite.config.ts's service worker plugins
 * transform this file and either emit it at the dist root (build) or serve it
 * at GET /sw.js (dev), so there is no hand-written .js in the tree.
 *
 * Strategy, deliberately conservative:
 *  - NAVIGATIONS are NETWORK-FIRST: a deployed update is picked up on the
 *    next load, and the cache is only a fallback when the network fails
 *    (underground, ship, bad radio). A cache-first shell would pin users
 *    to a stale build and break RPC the day the contract changes.
 *  - The hashed /assets/* build output and the static public files
 *    (icons, manifest, logo) are STALE-WHILE-REVALIDATE: cheap and
 *    effectively immutable, served from the cache while a background
 *    fetch refreshes them.
 *  - /api/*, /gateway*, WSS and any non-GET are NEVER touched: the
 *    app's live data must always be live.
 * The cache name carries BUILD_ID so a new deploy retires every old entry
 * on activation (no stale cache across versions). The placeholder below is
 * stamped by whatever serves the build (a deploy script replacing
 * __WOWSP_BUILD_ID__ with the dist content hash); UNSTAMPED, every deploy
 * shares one cache name and old entries are only evicted by the storage
 * origin's own LRU — acceptable for a first launch, not for long. Stamping
 * is part of wiring the webui onto a host (docs/en/guides/pwa.md).
 */

// `lib.webworker` ships `ServiceWorkerGlobalScope` and its event map, but it
// binds the global `self` to plain `WorkerGlobalScope`, so this file widens
// the two classes with the service-worker members it actually calls (the
// lib cannot swap `self` for one file). Declaring them keeps the whole file
// assertion-free; the widening is confined to tsconfig.sw.json, which
// compiles this file and nothing else, and no dedicated worker is compiled
// by this package.
// oxlint's no-unused-vars does not model declaration merging, so both halves
// of the merge would read as dead declarations; they are not.
// eslint-disable-next-line no-unused-vars
interface WorkerGlobalScope {
  readonly clients: Clients;
  skipWaiting(): Promise<void>;
}

// eslint-disable-next-line no-unused-vars
interface WorkerGlobalScopeEventMap {
  install: ExtendableEvent;
  activate: ExtendableEvent;
  fetch: FetchEvent;
}

const BUILD_ID = "__WOWSP_BUILD_ID__";
const CACHE = `wowsp-${BUILD_ID}`;
const SHELL = ["/", "/site.webmanifest", "/logo.webp",
  "/android-chrome-192x192.png", "/android-chrome-512x512.png", "/apple-touch-icon.png"];

// respondWith() takes a Response, so a cache miss has to become one: the old
// hand-written .js handed the promise's `undefined` to the runtime, which
// turns the request into a network error — Response.error() is that outcome,
// stated instead of thrown.
const asResponse = (hit: Response | undefined): Response => hit ?? Response.error();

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
        .catch(() => caches.match(req).then((hit) => hit ?? caches.match("/")).then(asResponse)),
    );
    return;
  }

  const isBuildAsset = url.pathname.startsWith("/assets/");
  const isStatic = SHELL.some((p) => url.pathname === p) || /\.(png|webp|ico|woff2?)$/.test(url.pathname);
  if (!isBuildAsset && !isStatic) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) {
        // Build assets carry a content hash: serve the cached copy at once,
        // refresh in the background. The immutable shell files do the same.
        // (The old .js wrote `return cached || network`, which dropped a
        // failed refresh silently; the cached copy is returned whatever the
        // refresh does, and its failure is swallowed deliberately.)
        fetch(req)
          .then((res) => {
            if (res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone())).catch(() => {});
            return res;
          })
          .catch(() => undefined);
        return cached;
      }
      // Nothing cached: go to the network, and fall back to an error
      // response (not `undefined`) when it fails.
      return fetch(req)
        .then((res) => {
          if (res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone())).catch(() => {});
          return res;
        })
        .catch(() => undefined)
        .then(asResponse);
    }),
  );
});