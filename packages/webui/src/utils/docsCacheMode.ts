/**
 * Dev-only "docs capture" data mode.
 *
 * The docs screenshot rig (`scripts/visual/shoot_docs.py`) drives a Vite dev
 * build and pins the stats surfaces to the app's own on-disk caches
 * (`stats-cache/` and `ship-stats/`) instead of re-querying the WG API for
 * every locale/theme pass. The live endpoints intermittently answer a
 * partial payload (`hidden: true`), which renders a wall of em dashes and —
 * in zh locales — the 过街老鼠 seal: exactly the frames docs must never ship.
 * The cache is real data written by normal app use, so the captured UI stays
 * truthful while becoming deterministic.
 *
 * The switch travels through localStorage because the rig drives an already-
 * running app and cannot change the Vite environment after boot. Every
 * consumer checks `import.meta.env.DEV`, so a release bundle ignores the key
 * entirely. The capture rig sets the key in every session it opens and
 * clears it when the run ends.
 */
export const DOCS_CACHE_ONLY_KEY = "wowsp-docs-cache-only";

/** True while the docs screenshot rig wants cache-backed stats data. */
export function docsCacheOnly(): boolean {
  if (!import.meta.env.DEV) return false;
  try {
    return localStorage.getItem(DOCS_CACHE_ONLY_KEY) === "1";
  } catch {
    // Privacy modes can make localStorage throw; docs mode simply stays off.
    return false;
  }
}
