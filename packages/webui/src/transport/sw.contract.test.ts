// @vitest-environment node
/**
 * Contract: the PWA service worker plumbing (src/sw.ts + vite.config.ts).
 *
 * The worker is the one script outside the bundle: main.ts registers it at
 * "/sw.js", vite.config.ts transforms src/sw.ts through Vite's own oxc pass
 * and either emits /sw.js at the dist root (build) or answers GET /sw.js (dev).
 * The three pieces must name the same URL, and the worker's routing must keep
 * the app's live data live.
 *
 * Why a source-level + vm guard rather than a build: the repo ships no
 * build-based test lane for vite.config.ts (it is part of the red-on-master
 * tsconfig.node.json project), and before this file existed three separate
 * mutations — dropping the /api exclusion in sw.ts, 404-ing the dev
 * middleware, and emitting sw.js under assets/ — left the whole suite green.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { transformWithOxc } from "vite";

const PKG_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const viteSource = readFileSync(resolve(PKG_DIR, "vite.config.ts"), "utf8");
const mainSource = readFileSync(resolve(PKG_DIR, "src/main.ts"), "utf8");
const swSource = readFileSync(resolve(PKG_DIR, "src/sw.ts"), "utf8");

/** The emitted worker, through the same transform the plugins use. */
async function compiledWorker(): Promise<string> {
  return (await transformWithOxc(swSource, resolve(PKG_DIR, "src/sw.ts"))).code;
}

interface EventMap {
  install?: (event: { waitUntil: (p: Promise<unknown>) => void }) => void;
  activate?: (event: { waitUntil: (p: Promise<unknown>) => void }) => void;
  fetch?: (event: {
    request: { method: string; url: string; mode: string };
    respondWith: (p: Promise<unknown> | undefined) => void;
  }) => void;
}

describe("the service worker URL is pinned in all three places", () => {
  it("main.ts registers the dist-root /sw.js and does not hash it", () => {
    expect(mainSource).toContain('navigator.serviceWorker.register("/sw.js")');
  });

  it("the build plugin emits the worker as the plain fileName sw.js", () => {
    expect(viteSource, "build plugin exists").toContain("serviceWorkerBuildPlugin");
    expect(viteSource).toContain("apply: 'build'");
    expect(viteSource).toContain("fileName: 'sw.js'");
    // An emitted asset under the default assetsDir would hash/relocate the URL.
    expect(viteSource, "no hashed asset path for the worker").not.toContain("fileName: 'assets/sw.js'");
  });

  it("the dev plugin answers GET /sw.js and only that route", () => {
    expect(viteSource).toContain("serviceWorkerDevPlugin");
    expect(viteSource).toContain("apply: 'serve'");
    expect(viteSource).toContain("req.method !== 'GET'");
    expect(viteSource).toContain("!== '/sw.js'");
    expect(viteSource).toContain("application/javascript; charset=utf-8");
  });

  it("both plugins ride the shared oxc transform of src/sw.ts", () => {
    expect(viteSource).toContain("transformWithOxc(readFileSync(source, 'utf-8'), source)");
    expect(viteSource).toContain("resolve(pkgDir, 'src/sw.ts')");
  });
});

describe("the compiled worker keeps live data live and the shell offline", () => {
  // The module-scope side effects are the addEventListener calls themselves.
  async function loadAll() {
    const code = await compiledWorker();
    const listeners: EventMap = {};
    const fetched: string[] = [];
    const puts: string[] = [];
    let cached: unknown = undefined;
    const sandbox = {
      URL,
      Response,
      Promise,
      console,
      self: {
        location: { origin: "https://example.test" },
        skipWaiting: async () => undefined,
        clients: { claim: async () => undefined },
        addEventListener: (type: keyof EventMap, fn: (event: never) => void) => {
          (listeners as Record<string, unknown>)[type] = fn;
        },
      },
      caches: {
        open: async () => ({ put: async (key: unknown) => puts.push(String(key)), addAll: async () => undefined }),
        match: async () => cached,
        keys: async () => ["wowsp-old", "other-app"],
        delete: async () => true,
      },
      fetch: async (req: { url?: string } | string) => {
        fetched.push(typeof req === "string" ? req : String(req.url ?? ""));
        return new Response("network", { status: 200 });
      },
    };
    vm.runInNewContext(code, sandbox);
    return {
      listeners,
      puts,
      setCached: (value: unknown) => {
        cached = value;
      },
    };
  }

  function dispatchFetch(
    listeners: EventMap,
    req: { method: string; url: string; mode: string },
  ): { responded: boolean; response: () => unknown } {
    let responded = false;
    let promise: Promise<unknown> | undefined;
    listeners.fetch?.({
      request: req,
      respondWith: (p) => {
        responded = true;
        promise = p;
      },
    });
    return { responded, response: () => promise };
  }

  it("never intercepts /api, /gateway, POST or cross-origin requests", async () => {
    const worker = await loadAll();
    const cases = [
      // Navigate-mode too: without the /api + /gateway exclusion a navigation
      // to a route the shell knows would be served from cache, freezing the
      // live data the app just fetched.
      { method: "GET", url: "https://example.test/api/quit_app", mode: "navigate" },
      { method: "GET", url: "https://example.test/gateway/anything", mode: "navigate" },
      { method: "GET", url: "https://example.test/gateway", mode: "navigate" },
      { method: "GET", url: "https://example.test/api/quit_app", mode: "cors" },
      { method: "GET", url: "https://example.test/gateway/anything", mode: "cors" },
      { method: "POST", url: "https://example.test/assets/app.js", mode: "cors" },
      { method: "GET", url: "https://other.test/assets/app.js", mode: "cors" },
    ];
    for (const req of cases) {
      const { responded } = dispatchFetch(worker.listeners, req);
      expect(responded, req.url).toBe(false);
    }
    expect(worker.puts).toEqual([]);
  });

  it("serves a cached build asset stale-while-revalidate", async () => {
    const worker = await loadAll();
    worker.setCached(new Response("cached", { status: 200 }));
    const { responded, response } = dispatchFetch(worker.listeners, {
      method: "GET",
      url: "https://example.test/assets/app.js",
      mode: "cors",
    });
    expect(responded).toBe(true);
    const res = (await response()) as Response;
    expect(res.status).toBe(200);
    expect(worker.puts.length).toBe(0);
  });

  it("falls back to the cached shell for an offline navigation", async () => {
    const worker = await loadAll();
    worker.setCached(new Response("shell", { status: 200 }));
    const { responded, response } = dispatchFetch(worker.listeners, {
      method: "GET",
      url: "https://example.test/port",
      mode: "navigate",
    });
    expect(responded).toBe(true);
    const res = (await response()) as Response;
    expect(res.status).toBe(200);
  });
});