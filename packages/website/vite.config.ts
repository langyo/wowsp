import { resolve } from "path";
// `vitest/config` (not `vite`): the `test` block below is a vitest key, and
// the node project's typecheck reads this file.
import { defineConfig, type Plugin } from "vitest/config";
import { copyFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";

import vueSfc from "@vitejs/plugin-vue";
import vueJsx from "@vitejs/plugin-vue-jsx";

const pkgDir = resolve(__dirname);

// The website builds into the shared dist/ tree (mirroring @wowsp/webui's
// layout) so a single deploy workflow can merge docs + website + landing.
function cleanOutDirContents(outDir: string): Plugin {
  return {
    name: "clean-outdir-contents",
    apply: "build",
    buildStart() {
      let entries: string[];
      try {
        entries = readdirSync(outDir);
      } catch {
        return;
      }
      for (const entry of entries) {
        rmSync(resolve(outDir, entry), { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig({
  plugins: [
    cleanOutDirContents(resolve(pkgDir, "../../dist/website")),
    // SPA on static hosting (GitHub Pages / nginx): direct hits on /lookup
    // etc. must fall back to the app shell instead of a hard 404.
    {
      name: "spa-404-fallback",
      apply: "build",
      closeBundle() {
        const outDir = resolve(pkgDir, "../../dist/website");
        try {
          copyFileSync(resolve(outDir, "index.html"), resolve(outDir, "404.html"));
        } catch { /* index.html missing — nothing to mirror */ }
      },
    },
    // LAST: runs after the 404 mirror so both files get the rewritten URLs.
    htmlAssetBase(),
    vueSfc(),
    vueJsx(),
  ],
  // hikari ships uncompiled Vue JSX source; Vite 8's Rolldown dep optimizer
  // strips types but leaves JSX raw, so it must be excluded and served
  // through the plugin pipeline where vue-jsx transforms it.
  optimizeDeps: {
    exclude: ["@celestia-island/hikari"],
  },
  resolve: {
    alias: {
      "@": resolve(pkgDir, "src"),
    },
  },
  publicDir: resolve(pkgDir, "src/res"),
  // The deploy workflow sets WOWSP_SITE_BASE=/wowsp/ for BOTH hosts:
  // GitHub Pages serves the project URL at /wowsp/, and the worker
  // serves the shell at / referencing its own /wowsp/** copy (same
  // build, same hashes — see scripts/build_worker_site.py). The default
  // `/` is local dev only. vue-router reads the same base via
  // import.meta.env.BASE_URL.
  base: process.env.WOWSP_SITE_BASE || "/",
  server: {
    port: 5174,
  },
  build: {
    outDir: resolve(pkgDir, "../../dist/website"),
    emptyOutDir: false,
    target: "es2020",
  },
  // The site's own test lane (2026-12-19 sweep): the two showcase tables were
  // migrated onto HkTable while this package had NO test runner at all, so a
  // hardcoded title or a reordered column had no gate to fail against. Same
  // happy-dom environment and include shape as packages/webui.
  test: {
    environment: "happy-dom",
    // The showcase rosters format numbers with toLocaleString(), and the
    // suite pins the rendered text ("96,300"). Without a fixed locale the
    // grouping separator follows the PROCESS locale, so the same correct
    // tree went red under de_DE / fr_FR ("96.300") — a false red CI would
    // never see (it runs C.UTF-8) but every non-English dev machine would.
    env: { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    globals: true,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});

// WOWSP_SITE_ASSET_BASE (absolute URL, e.g. the GitHub Pages mirror
// langyo.github.io/wowsp) rewrites every STATIC FILE reference in the
// built HTML (entry JS/CSS, favicon, manifest, …) to that origin.
// NOT used by current deploys — the runtime candidate-chain loader
// injected by scripts/build_worker_site.py supersedes this build-time
// rewrite — but the knob stays for a future absolute-asset-origin
// build. Chunk-to-chunk imports are relative to the entry URL and
// follow automatically; navigation links (no file extension) stay on
// the worker so routing keeps working. Runs in closeBundle so it sees
// the FINAL html — after Vite injects the entry tags. (Vite
// 8/rolldown ignores experimental.renderBuiltUrl, hence the manual
// rewrite.)
function htmlAssetBase(): Plugin {
  const origin = process.env.WOWSP_SITE_ASSET_BASE;
  return {
    name: "site-html-asset-base",
    apply: "build",
    closeBundle() {
      if (!origin) return;
      const outDir = resolve(pkgDir, "../../dist/website");
      for (const file of ["index.html", "404.html"]) {
        try {
          const p = resolve(outDir, file);
          const html = readFileSync(p, "utf-8");
          const rewritten = html.replace(
            /((?:src|href)=")\/([^"#?]+\.[a-zA-Z0-9]+)([#?][^"]*)?"/g,
            `$1${origin}/$2$3"`,
          );
          if (rewritten !== html) writeFileSync(p, rewritten);
        } catch { /* file missing — nothing to rewrite */ }
      }
    },
  };
}
