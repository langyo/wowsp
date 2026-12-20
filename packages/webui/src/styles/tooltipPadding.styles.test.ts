/**
 * Hover-card / tooltip padding audit (2026-12-20 follow-up).
 *
 * The first wave evened out the shared structured hint card (#2222) and the
 * two ship hover cards (#2220). This wave closes the remaining inset gaps the
 * global scan found:
 *
 *  - the flag/modernization hover card had NO panel inset (HkPopover's bare
 *    panel defaults to 0) and still wore the glass chrome — it now uses the
 *    same solid base as the tech-tree note plus the shared `md` (12px) pad;
 *  - the static report's keyframe tooltip and the post-battle identity card
 *    still carried the 10/12 and 8.8/11.2 splits that pushed their last rows
 *    toward the bottom edge;
 *  - the plain-sheet popovers (replay sources, camera menu, tactical editors)
 *    gained the same content inset their sibling menus already had.
 *
 * The flag card's `padding` prop is asserted through its component test;
 * this sheet pins the CSS side of every audited surface so a later restyle
 * cannot quietly reintroduce zero/asymmetric insets.
 */
// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

function sheet(relative: string): string {
  return readFileSync(join(process.cwd(), "src", relative), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("tooltip / hover-card padding audit", () => {
  it("puts the flag card on the tech-tree note's solid base", () => {
    const scss = sheet("components/ships/BuildPlanner.scss");
    const panel = scss.match(
      /\.hk-popover-panel\.flag-card-panel\s*\{(?:[^{}]|\{[^{}]*\})*\}/,
    );
    expect(panel, "the flag-card panel skin must exist").toBeTruthy();
    expect(panel![0]).toContain("border-radius: var(--radius-md, 8px)");
    expect(panel![0]).toContain("background: #fff");
    expect(panel![0]).toContain("box-shadow: 0 2px 8px rgb(0 0 0 / 18%)");
    // Dark mode is the same base the tech-tree note uses.
    expect(panel![0]).toContain("background: #4b4b4b");
  });

  it("keeps one uniform 12px inset on the static report tooltip", () => {
    const scss = sheet("features/holographic/StaticReportPanel.scss");
    const tip = scss.match(/&__tip\s*\{(?:[^{}]|\{[^{}]*\})*\}/);
    expect(tip, "the report keyframe tooltip rule must exist").toBeTruthy();
    expect(tip![0]).toContain("padding: 12px;");
    expect(tip![0]).not.toContain("padding: 10px 12px;");
  });

  it("keeps one uniform 0.7rem inset on the post-battle identity card", () => {
    const scss = sheet("features/replay/PostBattleIdentityCard.scss");
    const panel = scss.match(
      /\.hk-popover-panel\.postbattle-idcard\s*\{(?:[^{}]|\{[^{}]*\})*\}/,
    );
    expect(panel, "the identity-card panel rule must exist").toBeTruthy();
    expect(panel![0]).toContain("padding: 0.7rem;");
    expect(panel![0]).not.toContain("padding: 0.55rem 0.7rem;");
  });

  it("gives the holographic camera menu the shared 8/12 content inset", () => {
    const scss = sheet("features/holographic/HolographicMap.scss");
    const inner = scss.match(/\.holo-map__cam-menu-inner\s*\{[^}]*\}/);
    expect(inner, "the camera-menu inner rule must exist").toBeTruthy();
    expect(inner![0]).toContain("padding: 8px 12px;");
  });

  it("keeps the shared md (12px) prop on every audited popover call site", () => {
    const callSites: Array<[string, number]> = [
      ["components/ships/BuildPlanner.tsx", 1],
      ["features/holographic/tactical/ReplaySourcesTip.tsx", 1],
      ["features/holographic/tactical/TacticalToolbar.tsx", 2],
      ["features/holographic/tactical/Timeline.tsx", 1],
      ["views/replay/TacticsView.tsx", 1],
    ];
    for (const [relative, count] of callSites) {
      const source = readFileSync(join(process.cwd(), "src", relative), "utf8");
      expect((source.match(/padding="md"/g) ?? []).length, relative).toBe(count);
    }
  });
});
