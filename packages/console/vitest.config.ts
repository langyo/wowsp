import { resolve } from "path";
import { defineConfig } from "vite";
import vueSfc from "@vitejs/plugin-vue";
import vueJsx from "@vitejs/plugin-vue-jsx";

// `import.meta.dirname` (Vite 8 warns that `configLoader: native` — the
// future default — cannot resolve `__dirname`); both are the package root
// at load time.
const pkgDir = resolve(import.meta.dirname);

// The console's unit suite: the same plugin pipeline the build uses (hikari
// ships uncompiled Vue JSX and must not be pre-bundled — see
// vite.config.ts), plus the package's own `@/` and `@res/` aliases so a test
// imports exactly what the app imports.
export default defineConfig({
  plugins: [vueSfc(), vueJsx()],
  resolve: {
    alias: {
      "@": resolve(pkgDir, "src"),
      "@res": resolve(pkgDir, "../../res"),
    },
  },
  test: {
    environment: "happy-dom",
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    globals: true,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
