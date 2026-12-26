// @vitest-environment node
/**
 * Source contract for the /live page's mount gate: the panel mounts while
 * the game runs or a real roster (vehicles) lingers — the Lesta
 * metadata-only arena (zero vehicles) must NOT pin the panel offline, or
 * the idle guide's install actions disappear behind a "game running"
 * dead-end (the 2026-12-26 RU field report). No test mounts this large
 * view, so the contract is pinned structurally here.
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = readFileSync(
  new URL("./LiveView.tsx", import.meta.url),
  "utf8",
);
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

it("mounts the panel on the running game or a non-empty roster, the idle guide otherwise", () => {
  // The running arm stays first: an in-port or Lesta-loading client
  // (zero vehicles) keeps the panel mounted — the backend refuses
  // res_mods mutations while that client runs.
  expect(code).toMatch(
    /const battleLive = computed\(\s*\(\) =>\s*gameStatus\.process\.running \|\|\s*\(overlay\.arenaInfo != null && overlay\.arenaInfo\.vehicles\.length > 0\),\s*\);/
  );
  // The off branch mounts the idle guide — the only surface whose
  // plugin card carries the install actions.
  expect(code).toMatch(/battleLive\.value \? \(/);
  expect(code).toContain("<LiveIdleGuide />");
});