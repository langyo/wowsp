// Mobile hardening contract (2026-12-15 phone simulation + audit).
//
// Source-level pins for the fixes that came out of the first Playwright
// iPhone-13 simulation of the PRODUCTION webui build and the Android
// release-lane audit. Each pin names the defect it fences so a later
// edit cannot quietly bring it back:
//
//  1. The onboarding wizard's preferences step stacked its 'algorithm' label
//     one CJK glyph per line at 390px: the text column's zero flex basis let
//     the segmented control starve it to min-content BEFORE flex-wrap fired.
//  2. The game-process 3 s poll ran on the phone app build (no game there).
//  3. /playtime was reachable on the phone app build with an all-zero ledger.
//  4. Release APKs were silently DEBUG-signed: the gradle project had no
//     signingConfig, and the two root APKs carried CN=Android Debug.
//  5. gen/android/.gitignore ignored key.properties but not a binary keystore.
//  6. src/res/site.webmanifest carried a borrowed identity (another product's
//     name, description and pink theme).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf-8");

const statsPrefsScss = read("./components/stats/StatsPrefsControls.scss");
const appShell = read("./components/layout/AppShell.tsx");
const titleBar = read("./components/layout/AppTitleBar.tsx");
const router = read("./router/index.ts");
const manifest = JSON.parse(read("./res/site.webmanifest"));
const gradle = read("../../app/tauri/gen/android/app/build.gradle.kts");
const androidGitignore = read("../../app/tauri/gen/android/.gitignore");

describe("phone layout: stats-prefs rows keep a readable label column", () => {
  it("keeps the wrap on the base row and a non-zero phone flex basis", () => {
    // 2026-12-20: the wrap moved from the phone-only block to the base row
    // (the desktop pane needs it too — a long description must yield to the
    // control instead of crushing it). The phone block keeps the smaller
    // basis that lets toggle switches stay on the label line.
    const base = statsPrefsScss.slice(0, statsPrefsScss.indexOf("@media (max-width: 767px)"));
    expect(base).toMatch(/__row\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(base).toMatch(/__row-text\s*\{[^}]*flex:\s*1\s+1\s+\d+(\.\d+)?rem/);

    const phone = statsPrefsScss.slice(statsPrefsScss.indexOf("@media (max-width: 767px)"));
    // The zero basis was the defect: `flex: 1 1 0` shrank the column to
    // min-content on the SAME line, so the wrap never happened.
    expect(phone).not.toMatch(/__row-text\s*\{[^}]*flex:\s*1\s+1\s+0\b/);
    expect(phone).toMatch(/__row-text\s*\{[^}]*flex:\s*1\s+1\s+\d+(\.\d+)?rem/);
    expect(phone).toMatch(/__row-text\s*\{[^}]*min-width:\s*0/);
  });
});

describe("phone app build: desktop-only work stays off", () => {
  it("gates the game-process poll behind the desktop shell", () => {
    expect(appShell).toMatch(/if \(isNative\(\) && !mobileApp\) gameStatus\.start\(\)/);
  });

  it("retires the dashboard center switch on the phone app build", () => {
    // The switch was the one remaining way onto /playtime on a phone.
    expect(titleBar).toContain("mobileApp ? (");
    expect(titleBar).toContain("app-titlebar__section");
  });

  it("folds /playtime onto the dashboard on the phone app build", () => {
    expect(router).toContain("if (isMobileApp()) {");
    expect(router).toMatch(/to\.name === "playtime" \? \{ name: "dashboard" \} : true/);
  });
});

describe("web app manifest carries the WoWSP identity", () => {
  it("names the product and uses the app's brand colors", () => {
    expect(manifest.short_name).toBe("WoWSP");
    expect(manifest.name).toContain("WoWSP");
    // The loading screen's background (index.html) — the splash must not
    // flash a foreign color before the app mounts.
    expect(manifest.background_color.toLowerCase()).toBe("#0b1220");
    // theme.scss --color-primary: 0 120 200.
    expect(manifest.theme_color.toLowerCase()).toBe("#0078c8");
    expect(manifest.display).toBe("standalone");
  });

  it("no longer carries the borrowed identity", () => {
    const raw = read("./res/site.webmanifest");
    expect(raw).not.toMatch(/shittim/i);
    expect(raw).not.toContain("#ff6b9d");
    expect(raw).not.toContain("Multi-agent collaboration");
  });
});

describe("Android release signing lane", () => {
  it("reads the identity from key.properties or the WOWSP_KEYSTORE_* env", () => {
    expect(gradle).toContain("file(\"key.properties\")");
    for (const key of ["WOWSP_KEYSTORE_PATH", "WOWSP_KEYSTORE_PASSWORD", "WOWSP_KEY_ALIAS", "WOWSP_KEY_PASSWORD"]) {
      expect(gradle).toContain(key);
    }
  });

  it("signs release ONLY when the identity is complete, and says so otherwise", () => {
    expect(gradle).toContain("if (hasReleaseSigning) {");
    expect(gradle).toContain("signingConfigs.create(\"wowspRelease\")");
    // The loud warning is the contract: an unsigned release must never
    // be mistaken for a signed one.
    expect(gradle).toContain("the RELEASE build will be UNSIGNED");
    // The release buildType must never fall back to the debug key.
    const release = gradle.slice(gradle.indexOf("getByName(\"release\")"));
    expect(release.slice(0, 900)).not.toMatch(/signingConfig\s*=\s*signingConfigs\.(getByName\()?"?debug/);
  });

  it("keeps binary keystores out of the tree", () => {
    expect(androidGitignore).toContain("key.properties");
    expect(androidGitignore).toMatch(/^\*\.jks$/m);
    expect(androidGitignore).toMatch(/^\*\.keystore$/m);
  });
});
