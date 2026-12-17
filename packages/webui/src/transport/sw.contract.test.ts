// @vitest-environment node
/**
 * Contract: the PWA service worker plumbing (src/sw.ts + vite.config.ts).
 *
 * The worker is the one script outside the bundle: main.ts registers it at
 * "/sw.js", vite.config.ts transforms src/sw.ts through Vite's own oxc pass
 * and either emits /sw.js at the dist root (build) or answers GET /sw.js
 * (dev). The three pieces must name the same URL, and the worker's routing
 * must keep the app's live data live.
 *
 * The config is loaded through Vite's own loader (it cannot be imported into
 * the app program — it belongs to the tsconfig.node.json project), and both
 * plugins are driven for real: the build plugin's emitFile is captured, the
 * dev middleware is handed a fake req/res. Without this file the /api
 * exclusion, the dev route and the emitted path all had mutations the suite
 * did not notice.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { loadConfigFromFile, transformWithOxc, type Plugin, type UserConfig } from "vite";

const PKG_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const CONFIG_PATH = resolve(PKG_DIR, "vite.config.ts");
const mainSource = readFileSync(resolve(PKG_DIR, "src/main.ts"), "utf8");
const swSource = readFileSync(resolve(PKG_DIR, "src/sw.ts"), "utf8");

/** The real plugin objects out of the real config file. */
async function loadPlugins(): Promise<Plugin[]> {
  const loaded = await loadConfigFromFile(
    { command: "serve", mode: "development" },
    CONFIG_PATH,
    PKG_DIR,
  );
  const config: UserConfig | undefined = loaded?.config;
  if (!config?.plugins) throw new Error("vite.config.ts has no plugins");
  const flat: Plugin[] = [];
  const collect = (entry: unknown): void => {
    if (Array.isArray(entry)) entry.forEach(collect);
    else if (entry && typeof entry === "object" && "name" in entry) flat.push(entry as Plugin);
  };
  (config.plugins as unknown[]).forEach(collect);
  return flat;
}

function pluginNamed(plugins: Plugin[], name: string): Plugin {
  const found = plugins.find((plugin) => plugin.name === name);
  if (!found) throw new Error(`no plugin named ${name}`);
  return found;
}

/** The emitted worker, through the same transform the plugins use. */
async function compiledWorker(): Promise<string> {
  return (await transformWithOxc(swSource, resolve(PKG_DIR, "src/sw.ts"))).code;
}

describe("the service worker URL is pinned in all three places", () => {
  it("main.ts registers the dist-root /sw.js, only outside Tauri and in a secure context", () => {
    expect(mainSource).toContain('navigator.serviceWorker.register("/sw.js")');
    // The call and its guard are live code, not commented-out lines: strip
    // line and block comments, then look.
    const liveMain = mainSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    expect(liveMain).toContain('navigator.serviceWorker.register("/sw.js")');
    // The registration guard: no worker inside the desktop/APK shells, and
    // none on an insecure origin (service workers require a secure context).
    expect(liveMain).toContain('if (!isNative() && "serviceWorker" in navigator && window.isSecureContext) {');
  });

  it("the build plugin emits the worker as the plain fileName sw.js", async () => {
    const plugins = await loadPlugins();
    const build = pluginNamed(plugins, "wowsp-service-worker-build");
    expect(build.apply).toBe("build");
    const emitted: { type: string; fileName?: string; source?: string }[] = [];
    const context = {
      emitFile: (file: { type: string; fileName?: string; source?: string }) => {
        emitted.push(file);
        return "ref";
      },
    };
    await (build.buildStart as (this: typeof context) => Promise<void>).call(context);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].fileName).toBe("sw.js");
    const source = String(emitted[0].source);
    expect(source).toContain("self.addEventListener");
    expect(source, "the placeholder is not stripped by the transform").toContain("__WOWSP_BUILD_ID__");
    // MUT:raw-ts-emit — the emitted worker never contains the raw TypeScript:
    // emitting the untransformed source fails here, because declarations
    // never survive the type strip.
    expect(source, "no TS declarations in the emitted worker").not.toContain("interface WorkerGlobalScope");
    expect(source, "no TS annotations in the emitted worker").not.toContain(": Response | undefined");
  });

  it("the dev plugin answers GET /sw.js with the compiled worker", async () => {
    const plugins = await loadPlugins();
    const dev = pluginNamed(plugins, "wowsp-service-worker-dev");
    expect(dev.apply).toBe("serve");
    let handler: ((req: unknown, res: unknown, next: () => void) => void) | undefined;
    const server = {
      middlewares: {
        use: (fn: typeof handler) => {
          handler = fn;
        },
      },
    };
    (dev.configureServer as (server: unknown) => void)(server);
    expect(handler, "the middleware is registered").toBeDefined();

    const response = await new Promise<{ status: number; headers: Record<string, string>; body: string }>(
      (done) => {
        const req = { method: "GET", url: "/sw.js?v=7" };
        const res = {
          statusCode: 0,
          headers: {} as Record<string, string>,
          setHeader(name: string, value: string) {
            this.headers[name.toLowerCase()] = value;
          },
          end(body: string) {
            done({ status: this.statusCode, headers: this.headers, body });
          },
        };
        handler?.(req, res, () => done({ status: 0, headers: {}, body: "next" }));
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("application/javascript");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toContain("self.addEventListener");
    expect(response.body, "the placeholder survives the transform").toContain("__WOWSP_BUILD_ID__");
    expect(response.body, "the dev answer is the transformed worker").not.toContain(
      "interface WorkerGlobalScope",
    );
  });

  it("the dev plugin only answers GET /sw.js", async () => {
    const plugins = await loadPlugins();
    const dev = pluginNamed(plugins, "wowsp-service-worker-dev");
    let handler: ((req: unknown, res: unknown, next: () => void) => void) | undefined;
    (dev.configureServer as (server: unknown) => void)({
      middlewares: { use: (fn: typeof handler) => { handler = fn; } },
    });
    for (const req of [
      { method: "POST", url: "/sw.js" },
      { method: "GET", url: "/index.html" },
      { method: "GET", url: "/sw.js.map" },
    ]) {
      let nexted = false;
      handler?.(req, { statusCode: 0, setHeader() {}, end() {} }, () => { nexted = true; });
      expect(nexted, `${req.method} ${req.url} passes through`).toBe(true);
    }
  });
});

interface WorkerListeners {
  install?: (event: { waitUntil: (p: Promise<unknown>) => void }) => void;
  activate?: (event: { waitUntil: (p: Promise<unknown>) => void }) => void;
  fetch?: (event: {
    request: { method: string; url: string; mode: string };
    respondWith: (p: Promise<unknown> | undefined) => void;
  }) => void;
}

interface FetchRequest {
  method: string;
  url: string;
  mode: string;
}

/** A Cache/fetch double that records what the worker actually did. */
interface WorkerHarness {
  listeners: WorkerListeners;
  fetched: string[];
  puts: string[];
  /** Cache names the worker opened and the shell entries it asked for. */
  opened: string[];
  precached: string[];
  deleted: string[];
  readonly claimed: boolean;
  readonly skippedWaiting: boolean;
  setCached: (url: string, value: Response) => void;
  failNetwork: (fail: boolean) => void;
  setNetworkStatus: (status: number) => void;
}

async function bootWorker(): Promise<WorkerHarness> {
  const code = await compiledWorker();
  const listeners: WorkerListeners = {};
  const fetched: string[] = [];
  const puts: string[] = [];
  const opened: string[] = [];
  const precached: string[] = [];
  const deleted: string[] = [];
  let claimed = false;
  let skippedWaiting = false;
  const cached = new Map<string, Response>();
  let networkFails = false;
  let networkStatus = 200;
  const keyOf = (key: unknown): string => {
    if (typeof key === "string") return key;
    if (key && typeof key === "object" && "url" in key) return String((key as { url: unknown }).url);
    return String(key);
  };
  const sandbox = {
    URL,
    Response,
    Promise,
    console,
    self: {
      location: { origin: "https://example.test" },
      skipWaiting: async () => {
        skippedWaiting = true;
      },
      clients: {
        claim: async () => {
          claimed = true;
        },
      },
      addEventListener: (type: keyof WorkerListeners, fn: (event: never) => void) => {
        (listeners as Record<string, unknown>)[type] = fn;
      },
    },
    caches: {
      open: async (name: string) => {
        opened.push(name);
        return {
          put: async (key: unknown) => puts.push(`${name}:${keyOf(key)}`),
          addAll: async (urls: string[]) => {
            precached.push(...urls);
          },
        };
      },
      match: async (key: unknown) => cached.get(keyOf(key)),
      keys: async () => ["wowsp-old", "other-app"],
      delete: async (name: string) => {
        deleted.push(name);
        return true;
      },
    },
    fetch: async (req: { url?: string } | string) => {
      const url = typeof req === "string" ? req : String(req.url ?? "");
      fetched.push(url);
      if (networkFails) throw new TypeError("network down");
      return new Response("network", { status: networkStatus });
    },
  };
  vm.runInNewContext(code, sandbox);
  return {
    listeners,
    fetched,
    puts,
    opened,
    precached,
    deleted,
    setCached: (url, value) => cached.set(url, value),
    failNetwork: (fail) => {
      networkFails = fail;
    },
    setNetworkStatus: (status: number) => {
      networkStatus = status;
    },
    get claimed() {
      return claimed;
    },
    get skippedWaiting() {
      return skippedWaiting;
    },
  };
}

/** Dispatch a fetch event and await whatever the worker responded with. */
async function dispatch(
  harness: WorkerHarness,
  req: FetchRequest,
): Promise<{ responded: boolean; response: Response | undefined }> {
  let responded = false;
  let promise: Promise<unknown> | undefined;
  harness.listeners.fetch?.({
    request: req,
    respondWith: (p) => {
      responded = true;
      promise = p;
    },
  });
  const result = (await promise) as Response | undefined;
  // Let the background refresh's .then chains flush before the caller asserts.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { responded, response: result };
}

describe("the worker lifecycle makes the shell work", () => {
  it("install precaches the shell and activates the new worker", async () => {
    const worker = await bootWorker();
    const waited: Promise<unknown>[] = [];
    worker.listeners.install?.({ waitUntil: (p) => waited.push(p) });
    await Promise.all(waited);
    expect(worker.opened).toContain("wowsp-__WOWSP_BUILD_ID__");
    expect(worker.precached).toEqual([
      "/",
      "/site.webmanifest",
      "/logo.webp",
      "/android-chrome-192x192.png",
      "/android-chrome-512x512.png",
      "/apple-touch-icon.png",
    ]);
    expect(worker.skippedWaiting).toBe(true);
  });

  it("activate deletes only this app's stale caches and claims clients", async () => {
    const worker = await bootWorker();
    const waited: Promise<unknown>[] = [];
    worker.listeners.activate?.({ waitUntil: (p) => waited.push(p) });
    await Promise.all(waited);
    expect(worker.deleted).toEqual(["wowsp-old"]);
    expect(worker.claimed).toBe(true);
  });
});

describe("the compiled worker keeps live data live and the shell offline", () => {
  it("never intercepts /api, /gateway, POST or cross-origin requests", async () => {
    const worker = await bootWorker();
    for (const req of [
      { method: "GET", url: "https://example.test/api/quit_app", mode: "navigate" },
      { method: "GET", url: "https://example.test/gateway/anything", mode: "navigate" },
      { method: "GET", url: "https://example.test/gateway", mode: "navigate" },
      { method: "GET", url: "https://example.test/api/quit_app", mode: "cors" },
      { method: "POST", url: "https://example.test/assets/app.js", mode: "cors" },
      { method: "GET", url: "https://other.test/assets/app.js", mode: "cors" },
    ]) {
      const { responded } = await dispatch(worker, req);
      expect(responded, req.url).toBe(false);
    }
    expect(worker.fetched).toEqual([]);
    expect(worker.puts).toEqual([]);
  });

  it("serves a cached build asset and revalidates it in the background", async () => {
    const worker = await bootWorker();
    worker.setCached("https://example.test/assets/app.js", new Response("cached", { status: 200 }));
    const { responded, response } = await dispatch(worker, {
      method: "GET",
      url: "https://example.test/assets/app.js",
      mode: "cors",
    });
    expect(responded).toBe(true);
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe("cached");
    // The network leg ran and the fresh copy landed in the cache.
    expect(worker.fetched).toEqual(["https://example.test/assets/app.js"]);
    expect(worker.puts).toEqual(["wowsp-__WOWSP_BUILD_ID__:https://example.test/assets/app.js"]);
  });

  it("goes to the network when nothing is cached", async () => {
    const worker = await bootWorker();
    const { response } = await dispatch(worker, {
      method: "GET",
      url: "https://example.test/logo.webp",
      mode: "cors",
    });
    expect(response?.status).toBe(200);
    expect(worker.fetched).toEqual(["https://example.test/logo.webp"]);
    expect(worker.puts).toEqual(["wowsp-__WOWSP_BUILD_ID__:https://example.test/logo.webp"]);
  });

  it("answers a navigation from the network first and caches what it got", async () => {
    const worker = await bootWorker();
    worker.setCached("/", new Response("stale shell", { status: 200 }));
    const { responded, response } = await dispatch(worker, {
      method: "GET",
      url: "https://example.test/port",
      mode: "navigate",
    });
    expect(responded).toBe(true);
    expect(await response?.text()).toBe("network");
    expect(worker.fetched).toEqual(["https://example.test/port"]);
    expect(worker.puts).toEqual(["wowsp-__WOWSP_BUILD_ID__:https://example.test/port"]);
  });

  it("keeps the cached copy when the background refresh is not OK", async () => {
    const worker = await bootWorker();
    worker.setCached("https://example.test/assets/app.js", new Response("cached", { status: 200 }));
    worker.setNetworkStatus(404);
    const { response } = await dispatch(worker, {
      method: "GET",
      url: "https://example.test/assets/app.js",
      mode: "cors",
    });
    expect(await response?.text()).toBe("cached");
    expect(worker.fetched).toEqual(["https://example.test/assets/app.js"]);
    // The 404 refresh was served to nobody and must not overwrite the copy.
    expect(worker.puts).toEqual([]);
  });

  it("serves a non-OK asset response without caching it", async () => {
    const worker = await bootWorker();
    worker.setNetworkStatus(404);
    const { response } = await dispatch(worker, {
      method: "GET",
      url: "https://example.test/assets/missing.js",
      mode: "cors",
    });
    expect(response?.status).toBe(404);
    expect(worker.puts).toEqual([]);
  });

  it("falls back to the cached shell for an offline navigation", async () => {
    const worker = await bootWorker();
    worker.setCached("/", new Response("shell", { status: 200 }));
    worker.failNetwork(true);
    const { responded, response } = await dispatch(worker, {
      method: "GET",
      url: "https://example.test/port",
      mode: "navigate",
    });
    expect(responded).toBe(true);
    expect(await response?.text()).toBe("shell");
  });

  it("an offline navigation with no cached shell is a network error, not undefined", async () => {
    const worker = await bootWorker();
    worker.failNetwork(true);
    const { responded, response } = await dispatch(worker, {
      method: "GET",
      url: "https://example.test/port",
      mode: "navigate",
    });
    expect(responded).toBe(true);
    expect(response, "respondWith always receives a Response").toBeInstanceOf(Response);
  });

  it("an offline asset miss is a network error too", async () => {
    const worker = await bootWorker();
    worker.failNetwork(true);
    const { responded, response } = await dispatch(worker, {
      method: "GET",
      url: "https://example.test/assets/missing.js",
      mode: "cors",
    });
    expect(responded).toBe(true);
    expect(response, "the asset path never hands undefined to respondWith").toBeInstanceOf(Response);
  });

  it("does not intercept paths the shell does not own", async () => {
    const worker = await bootWorker();
    const { responded } = await dispatch(worker, {
      method: "GET",
      url: "https://example.test/port",
      mode: "cors",
    });
    expect(responded).toBe(false);
  });
});
