# PWA / hosted web edition — what is ready and what is not

> **Status: the client side is ready; the hosting is NOT wired.** Nothing
> here has been served from a real host yet. This page records exactly what
> landed, what a host has to do, and the one structural blocker (the build's
> root-absolute paths) so the next step is an informed one.

## What the hosted edition is

The webui already runs outside Tauri: `createTransport()` picks the
`WebTransport` whenever `__TAURI_INTERNALS__` is absent, and about twenty
commands (gateway push, replay import, AI packs, playtime, cache-mesh
probes) have client-side implementations in `transport/webMock.ts`. That is
the **gateway companion + read-only data views** edition — the phone's
live-battle view (Settings ▸ 对局推送 → connect) and the ship encyclopedia
work in a plain browser today. Desktop-grade features that need the Rust
backend (replay decoding, game detection, mod operations, the updater, the
asset protocol) cannot exist here and do not pretend to.

## What landed (2026-12-16)

1. **Host-unsupported commands are silent.** `WebTransport` classifies a
   `/api/<cmd>` **404** — and a **200 with an HTML body** (a host with an SPA
   fallback answers unknown routes with the index shell, never a 404) — as
   `HostUnsupportedError`, and `main.ts`'s global rejection handler swallows
   it. Before this, every desktop-only command surfaced as a red error toast
   on load (the 2026-12-15 phone simulation saw ~20 per page). Real failures
   (other statuses, malformed JSON from an API route) stay `RpcError` and
   still toast. Pinned by `transport/web.pwa.contract.test.ts`.
2. **The manifest carries the product identity** (`src/res/site.webmanifest`:
   name, `#0078c8` brand color, `#0b1220` splash matching the loading
   screen) instead of the borrowed one it shipped with.
3. **A service worker** (`src/sw.ts`, emitted as `dist/webui/sw.js` by the
   Vite plugin in `vite.config.ts`): network-first for navigations (a deploy
   is picked up on the next load; the cache is the offline fallback),
   stale-while-revalidate for the hashed `/assets/*` chunks and
   icons/manifest/fonts, and `/api/*` + `/gateway*` never cached. Registered
   from `main.ts` **only outside Tauri and only in a secure context** — the
   APK and desktop shells never get one. The worker is a classic script at a
   fixed URL, so it stays outside the bundler graph: the plugin type-strips
   it with vite's own oxc transform (build → the dist root, dev → `GET
   /sw.js`), and `tsconfig.sw.json` type-checks it under the WebWorker lib.

## The structural blocker: root-absolute paths

`vite.config.ts` sets `base: "/"`, and the build depends on it everywhere:
the built `index.html` alone carries 500+ root-absolute references
(`/assets/main-*.js`, `/favicon-*.png`, `/hk-boot-chrome.js`, `/logo.webp`),
and the runtime adds more (vue-router's `BASE_URL`, the `/sw.js`
registration, the model loader's `/models/...` candidates). `bootChrome.ts`
documents this as deliberate: `/…` is the app-root URL the Tauri webview
resolves.

Consequences for hosting:

- **A dedicated origin / subdomain works as-is** — every path resolves from
  the root, nothing to rewrite. This is the recommended shape (e.g. a
  `app.` subdomain, or a Worker route that serves the webui at `/` on its own
  hostname).
- **A sub-path (`wowsp.langyo.xyz/app/`) does NOT work without a build
  change.** It needs a `base` that follows the deployment path (`base:
  process.env.WOWSP_WEBUI_BASE || "/"`), and even then the Tauri builds must
  keep `/` — the APK and desktop embed `dist/webui` and resolve from the
  asset protocol root. That is a real project (every hardcoded `/…` literal
  in `src/` has to be audited: grep for `"/` in loaders and the router).
- **Do NOT drop the webui onto the existing `wowsp.langyo.xyz` assets layer
  in place.** That Worker's `[assets]` uses
  `not_found_handling = "single-page-application"` with the *website's*
  `index.html` as the fallback, and `run_worker_first` owns `/api*`,
  `/gateway*` and `/ipfs*`. The webui's own `index.html` would shadow the
  site (or vice versa), and its `/api/<cmd>` calls would hit the worker's
  real `/api` routes (digest/gateway handlers), not a command surface.

## What a host still has to do

1. **Serve `dist/webui` at an origin root over HTTPS** (service workers need
   a secure context). Static-only is fine: `scripts/build_worker_site.py`
   shows the house pattern for a Worker `[assets]` deployment on a separate
   route/hostname.
2. **Stamp `sw.js`'s `BUILD_ID`.** Replace `__WOWSP_BUILD_ID__` with the
   dist's content hash when deploying; unstamped, every deploy shares one
   cache name and old entries are only evicted by the browser's LRU.
3. **Send a CSP through the host**, not the Tauri one: `tauri.conf.json`'s
   `security.csp` applies to the desktop/Android shells only. Workers
   static assets read a `_headers` file at the assets root; start from the
   Tauri CSP minus `ipc.localhost` / `asset.localhost` / the `ws://localhost`
   connect entries, and keep `https://api.worldofwarships.*`,
   `https://vortex.worldofwarships.*`, `https://github.com`,
   `https://*.githubusercontent.com`, the stats/gateway hosts the app calls.
4. **Decide on `/api`.** With no backend, every non-mocked command is
   host-unsupported and silent (item 1 above). A host may later put a
   real `/api` behind it (the FastAPI mock in `scripts/mock` is the
   development one; a production one does not exist) — the transport already
   prefers whatever answers with JSON.

## Verification done

- `pnpm build` emits `dist/webui/sw.js` (2709 B, type-stripped from `src/sw.ts`; the oxc transform keeps body comments, so the count moves with the code)
  and the rewritten manifest.
- 5 contract tests in `transport/web.pwa.contract.test.ts`: 404 →
  `HostUnsupportedError`; HTML 200 → the same; a malformed JSON API body →
  plain `RpcError`; the swallow precedes `reportUiError` in `main.ts`.
- 16 contract tests in `transport/sw.contract.test.ts`: the config is loaded
  through Vite's own loader and both service-worker plugins are driven for
  real (the build's `emitFile` name and bytes; the dev middleware's GET
  `/sw.js` status, content type, `no-store` and pass-through), and a `vm`
  harness over the compiled worker proves `/api`/`/gateway`/POST/cross-origin
  are never intercepted, a cached asset revalidates in the background, an
  offline navigation falls back to the shell, a navigation with the network
  up is answered from the network and cached, a non-OK asset response is
  never cached (nor does a non-OK refresh overwrite a cached copy), and
  install/activate precache the shell list and retire only this app's stale
  caches.
- Full webui suite green after the change (396 files / 4429 tests).

## Not verified

- No browser has ever *installed* the PWA or run the service worker against
  a real host (no host exists yet). The SW is straightforward but untested
  under a real deploy.
- The CSP in step 3 is a starting point, not a tested policy.
