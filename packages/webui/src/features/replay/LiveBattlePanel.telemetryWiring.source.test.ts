// @vitest-environment node
/**
 * Source contract for the live panel's telemetry wiring: the handler must
 * decide the shared frame gate once, release its state on a stale verdict,
 * apply a sunk set built by the shared helper only on an "apply" gate, and
 * feed the pill and the panel from the shared exact-order predicate with the
 * row shipName fallback. No test mounts this large panel, so the wiring is
 * pinned structurally here; the helpers themselves are unit-tested
 * (tabOrderExact.test.ts, sunkTracker.test.ts) and the overlay consumer has
 * its own lifecycle tests (overlay/render.test.ts).
 */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = readFileSync(
  new URL("./LiveBattlePanel.tsx", import.meta.url),
  "utf8",
);
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

it("routes panel telemetry through the shared gate, sunk-set and exact-order helpers", () => {
  expect(code).toMatch(/const gate = telemetryFrameVerdict\(payload\);/);
  expect(code).toMatch(
    /if \(gate\.verdict === "stale"\) \{[\s\S]*?\n\s*\}\s*\n\s*if \(gate\.verdict !== "apply"\) return;/,
  );
  expect(code).toMatch(
    /const \{ ally, enemy, rosterNames \} = telemetrySunkSets\(\s*gate\.players,\s*liveSides\.value,?\s*\);\s*telemetryAuthoritative = true;\s*sunk\.applyNamedSunk\(\{ ally, enemy \}, rosterNames\);/,
  );
  expect(code).not.toMatch(/startsWith\(":"\)/);
  expect(code).toMatch(
    /const telemetryExactOrder = \(\): boolean => \{\s*void sortKeyEpoch\.value;\s*const sides = liveSides\.value;\s*return tabOrderExact\(\{\s*realmUsesShipNameOrder: realmUsesShipNameOrder\(realm\.value\),\s*singleTeamLayout: singleTeamTable\.value,\s*rows: \[\.\.\.sides\.allies, \.\.\.sides\.enemies\],\s*sortKeys: telemetrySortKeys,\s*shipNames: telemetryShipNames,\s*\}\);\s*\};/,
  );
  expect(code).toMatch(
    /const clientShipName = \(v: VehicleEntry\): string \| null =>\s*resolveClientShipName\(telemetryShipNames, v\);/,
  );
  // A side takes client ship names for its sort only on FULL coverage.
  expect(code).toMatch(
    /const clientShipNameOf = sideList\.every\(\(v\) => \(clientShipName\(v\) \?\? ""\) !== ""\)\s*\? clientShipName\s*: undefined;/,
  );
  // The pill's single-team layout truth is the shared classifier over the
  // descriptor + full roster (not the roster shape alone).
  expect(code).toMatch(
    /const singleTeamTable = computed\(\(\) => \{\s*const a = props\.arena;\s*if \(!a\) return false;\s*return isSingleTeamTabLayout\(\s*a\.matchGroup,\s*a\.scenario,\s*a\.eventType,\s*a\.vehicles\.map\(\(v\) => v\.name\),\s*singleTeamRoster\.value,\s*\);\s*\}\);/,
  );
  // The panel's sort/static/CN gates all consume that one layout flag.
  expect(code).toContain('const cn = realm.value === "cn" && singleTeamTable.value;');
  expect(code).toContain(
    "shipNameOrder: realmUsesShipNameOrder(realm.value) && singleTeamTable.value,",
  );
  expect(code).toContain("staticOrder: cn,");
  // The pill receives the shared predicate's verdict at its call site.
  expect(code).toMatch(
    /telemetryGradeFor\(overlayCfg\.roster, plugin, telemetryExactOrder\(\)\)/,
  );
  // The stale release clears every telemetry field before the apply gate
  // (and before the players-less hold in the same handler).
  const gateStart = code.indexOf("const gate = telemetryFrameVerdict(payload);");
  const applyCheck = code.indexOf('if (gate.verdict !== "apply") return;', gateStart);
  expect(gateStart).toBeGreaterThan(-1);
  expect(applyCheck).toBeGreaterThan(gateStart);
  const gateBlock = code.slice(gateStart, applyCheck);
  const staleChecks = [...gateBlock.matchAll(/if \(gate\.verdict === "stale"\) \{/g)];
  expect(staleChecks).toHaveLength(2);
  const release = gateBlock.slice(staleChecks[1]!.index!);
  expect(release).toMatch(/telemetryAuthoritative = false;/);
  expect(release).toMatch(/telemetrySortKeys = null;/);
  expect(release).toMatch(/telemetryRosterOrder = null;/);
  expect(release).toMatch(/telemetryShipNames = null;/);
  expect(release).toMatch(/telemetryDivisions = null;/);
  expect(release).toMatch(/sortKeyEpoch\.value \+= 1;/);
  expect(release).toMatch(/divisionsEpoch\.value \+= 1;/);
  expect(release).toMatch(/return;/);
});
