// @vitest-environment node
/**
 * Source contract for the /live page's post-battle kudos wiring. No test
 * mounts LiveView (it owns the arena poll, the settling poll and the
 * game-status watchers), so the lines that make the card part of the page
 * are pinned structurally here: the page hands its four battle signals to
 * useLiveKudos, runs the first arm once the initial arena read has answered,
 * and mounts the dock inside the body beside the tab panel. The wiring
 * itself is unit-tested (useLiveKudos.test.ts) and the dock too
 * (LiveBattleKudos.test.tsx, LiveBattleKudos.styles.test.ts).
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = readFileSync(new URL("./LiveView.tsx", import.meta.url), "utf8");
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "")
  // A JSX comment leaves its braces behind once the comment is gone.
  .replace(/\{\s*\}/g, "");

it("hands the page's battle signals to the kudos wiring", () => {
  expect(code).toContain('import { useLiveKudos } from "@/features/replay/useLiveKudos";');
  const wiring = /const armKudos = useLiveKudos\(\{([\s\S]*?)\}\);/.exec(code);
  expect(wiring).not.toBeNull();
  // The four signals, each read live off the page's own state — in any
  // order, and nothing else in their place.
  const sources = wiring![1]!
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  expect(sources).toHaveLength(4);
  for (const signal of [
    "arena: () => overlay.arenaInfo,",
    "realm: () => realm.value,",
    "ended: () => overlay.battleEnded,",
    "settledReplay: () => settledReplay.value,",
  ]) {
    expect(sources).toContain(signal);
  }
});

it("runs the first arm once the initial arena read has answered", () => {
  // MUT:first-arm — detaching the `.then(armKudos)` leaves a battle that
  // ended while the page was unmounted without an arm: the watcher alone
  // reads the stale `ended` flag at mount.
  expect(code).toMatch(/void overlay\.refreshArenaInfo\(arenaDir\.value\)\.then\(armKudos\);/);
  // The poll that follows re-arms through the arena watcher instead.
  expect(code).toMatch(
    /arenaTimer = window\.setInterval\(\s*\(\) => void overlay\.refreshArenaInfo\(arenaDir\.value\),\s*3000,?\s*\);/,
  );
});

it("mounts the dock inside the body, beside the tab panel", () => {
  // MUT:dock-mount — a dock outside `.live-view__body` has no containing
  // block (the styles contract pins that block); one nested in the panel
  // would be clipped by it and ride into the share shots.
  expect(code).toContain('import LiveBattleKudos from "@/features/replay/LiveBattleKudos";');
  expect(code).toMatch(
    /<div class="live-view__body">\s*\{panel\(\)\}\s*<LiveBattleKudos \/>\s*<\/div>/,
  );
  // Exactly one dock: a second mount elsewhere on the page would stack a
  // duplicate card over whatever sits there.
  expect(code.match(/<LiveBattleKudos \/>/g) ?? []).toHaveLength(1);
});
