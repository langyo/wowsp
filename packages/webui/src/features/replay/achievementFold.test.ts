/** The shared achievement fold (achievementFold): duplicates collapse into
 *  `name ×n` whatever their earn order, and the first-earn order survives. */
import { describe, expect, it } from "vitest";

import { foldAchievementNames } from "./achievementFold";

describe("foldAchievementNames", () => {
  it("folds every duplicate, not only consecutive ones, keeping earn order", () => {
    const out = foldAchievementNames([
      { name: "重创" },
      { name: "第一滴血" },
      { name: "重创" },
      { name: "重创" },
    ]);
    expect(out).toEqual([
      { name: "重创", count: 3 },
      { name: "第一滴血", count: 1 },
    ]);
  });

  it("answers an empty list for no achievements", () => {
    expect(foldAchievementNames([])).toEqual([]);
  });
});
