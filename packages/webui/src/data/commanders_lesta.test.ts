/**
 * Lesta commander portrait contract (2026-12-20).
 *
 * The Lesta roster used to ship without any `portrait` fields, so the
 * captain grid fell back to initial-letter silhouettes even for captains
 * whose art was already tracked (Halsey, Seagull, the Ovechkin variants, …).
 * The dataset now maps EVERY commander to a tracked portrait; the two CN
 * event captains override the WG flat-white stems with Lesta-specific art.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import commanders from "./commanders_lesta.json";

const PORTRAITS = join(process.cwd(), "src", "res", "images", "commanders");

/** The two CN event captains map to Lesta-specific files instead of the
 *  shared WG placeholder stems. */
const PORTRAIT_OVERRIDES: Record<string, string> = {
  CNBANNY: "CNBANNY_Lesta",
  CNRABBIT: "CNRABBIT_Lesta",
};

describe("Lesta commander portraits", () => {
  it("maps every commander to a tracked portrait with the right stem", () => {
    for (const commander of commanders) {
      expect(commander.portrait, commander.person).toBeTruthy();
      expect(
        existsSync(join(PORTRAITS, commander.portrait!)),
        `${commander.person} → ${commander.portrait}`,
      ).toBe(true);
      const stem = commander.portrait!.replace(/\.webp$/, "");
      const expected = PORTRAIT_OVERRIDES[commander.person] ?? commander.person;
      expect(stem.toLowerCase(), commander.person).toBe(expected.toLowerCase());
    }
  });

  it("ships the Lesta-only portrait art the roster depends on", () => {
    for (const stem of [
      "TOGO",
      "MAKAROV",
      "MK_MT",
      "Willis_Lee",
      "Jason_Tumanoff",
      "USSROVECHKINPREM",
      "USSROVECHKINPREMHELL",
    ]) {
      expect(existsSync(join(PORTRAITS, `${stem}.webp`)), stem).toBe(true);
    }
  });

  it("keeps the two Lesta CN event portraits as real art, not the WG white stand-ins", () => {
    for (const stem of ["CNBANNY_Lesta", "CNRABBIT_Lesta"]) {
      const path = join(PORTRAITS, `${stem}.webp`);
      expect(existsSync(path), stem).toBe(true);
      // The WG client's shared placeholders are 108-byte flat-white images.
      expect(statSync(path).size, stem).toBeGreaterThan(2000);
    }
  });
});
