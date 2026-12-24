// @vitest-environment node
/**
 * Source contract of the holographic map's header mode label.
 *
 * 2026-12-23: the header passed `undefined` as the scenario to `modeKey`, so
 * every bot-filled pvp replay fell into the no-scenario fallback and read
 * 房间人机 on this one surface while the replay header read 随机. The label
 * logic itself is pinned by `rosterModeKey`'s unit test (utils/modeColors);
 * no test mounts this 5,000-line component, so what is pinned HERE is the
 * one-line wiring — the header labels through the helper and forwards the
 * scenario prop it receives — a text contract (its sibling
 * HolographicMap.hudBlockWidth.styles.test.ts compiles the stylesheet it
 * checks; the component here is too large to mount).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const source = readFileSync(
  resolve("src/features/holographic/HolographicMap.tsx"),
  "utf8",
);

// Block and full-line comments are stripped first, so a commented-out copy
// of the call cannot satisfy the contract; and the component must not call
// `modeKey` itself any more (any revert of the wiring reintroduces that call —
// `\bmodeKey\(` cannot match `rosterModeKey(`).
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

it("labels its header through rosterModeKey and forwards the scenario prop", () => {
  expect(code).toMatch(
    /modeLabelOfKey\(\s*rosterModeKey\(props\.matchGroup, props\.scenario, props\.vehicles\),?\s*\)/,
  );
  expect(code).not.toMatch(/\bmodeKey\(/);
});
