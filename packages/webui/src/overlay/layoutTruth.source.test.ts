// @vitest-environment node
/**
 * Source contract for the overlay's single layout truth: the shared
 * descriptor+roster classifier (singleTeamTable -> isSingleTeamTabLayout)
 * feeds the CN layout, name-order layout, exact-order verdict, key coverage,
 * row sort and static/dim gates. Reverting any one of them to the old
 * anchor team_split check would re-open a verdict/sort split.
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = readFileSync(new URL("./main.ts", import.meta.url), "utf8");
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

it("routes every overlay layout gate through the shared singleTeamTable classifier", () => {
  expect(code).toMatch(
    /function singleTeamTable\(\): boolean \{\s*if \(!arena\) return false;\s*return isSingleTeamTabLayout\(\s*arena\.matchGroup,\s*arena\.scenario,\s*arena\.eventType,\s*arena\.vehicles\.map\(\(v\) => v\.name\),\s*hasSingleTeamRoster\(arena\.vehicles\),\s*\);\s*\}/,
  );
  expect(code).toContain("const cnLayout = () => realm === \"cn\" && singleTeamTable();");
  expect(code).toContain(
    "const nameOrderLayout = () => realmUsesShipNameOrder(realm) && singleTeamTable();",
  );
  expect(code).toContain("singleTeamLayout: singleTeamTable(),");
  expect(code).toContain("const singleTable = singleTeamTable();");
  expect(code).toContain("const staticLayout = cnLayout();");
  expect(code).toContain("shipNameOrder: nameOrderLayout(),");
  expect(code).toMatch(
    /function keyCoverageExact\(side: SunkSide\): boolean \{\s*if \(!arena \|\| !telemetrySortKeys \|\| nameOrderLayout\(\)\) return false;/,
  );
  expect(code).toMatch(
    /function battleOrderExact\(\): boolean \{\s*if \(!arena\) return false;\s*const \{ allies, enemies \} = liveRosterSides\(\);\s*const rows = \[\.\.\.allies, \.\.\.enemies\];\s*return tabOrderExact\(\{\s*realmUsesShipNameOrder: realmUsesShipNameOrder\(realm\),\s*singleTeamLayout: singleTeamTable\(\),\s*rows,\s*sortKeys: telemetrySortKeys,\s*shipNames: telemetryShipNames,\s*\}\);/,
  );
  // The client-name resolver admits a side's client names when every row
  // resolves (no client/DB name mixing).
  expect(code).toMatch(
    /const resolve = \(v: \{ name: string; shipName\?: string \| null \}\): string =>\s*resolveClientShipName\(telemetryShipNames, v\) \?\? "";\s*return list\.every\(\(v\) => resolve\(v\) !== ""\) \? resolve : null;/,
  );
  expect(code).toMatch(
    /const storyLayout = singleTable && !isCoopBattle\(\s*arena\.matchGroup,\s*arena\.scenario,\s*arena\.eventType,\s*rosterNames,\s*singleTeamRoster,\s*\);/,
  );
  expect(code).toContain("const singleTeamRoster = hasSingleTeamRoster(arena.vehicles);");
  expect(code).toContain(
    "if (!operation && !singleTable) reconcileSide(\"enemy\", enemyN, allyN);",
  );
  // Stale release clears every telemetry field before rendering and returning.
  expect(code).toMatch(
    /if \(gate\?\.verdict === "stale"\) \{[\s\S]*?telemetryAuthoritative = false;[\s\S]*?telemetrySortKeys = null;[\s\S]*?telemetryRosterOrder = null;[\s\S]*?telemetryShipNames = null;[\s\S]*?render\(\);[\s\S]*?return;/,
  );
  expect(code).not.toMatch(/\banchor\??\.teamSplit\b/);
  expect(code).not.toMatch(/teamSplit\s*>=\s*0\.999/);
});
