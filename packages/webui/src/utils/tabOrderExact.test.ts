import { describe, expect, it } from "vitest";

import { resolveClientShipName, tabOrderExact } from "./tabOrderExact";

const rows = [{ name: "alpha" }, { name: "beta" }];

describe("tabOrderExact", () => {
  it("is never exact for an empty roster", () => {
    expect(
      tabOrderExact({
        realmUsesShipNameOrder: false,
        singleTeamLayout: false,
        rows: [],
        sortKeys: { alpha: "A1" },
        shipNames: { alpha: "Alpha" },
      }),
    ).toBe(false);
  });

  it("requires a non-empty key for every row on the key road", () => {
    const base = {
      realmUsesShipNameOrder: false,
      singleTeamLayout: false,
      rows,
      shipNames: null,
    };
    expect(tabOrderExact({ ...base, sortKeys: { alpha: "A1", beta: "A2" } })).toBe(true);
    expect(tabOrderExact({ ...base, sortKeys: { alpha: "A1" } })).toBe(false);
    expect(tabOrderExact({ ...base, sortKeys: { alpha: "A1", beta: "" } })).toBe(false);
    expect(tabOrderExact({ ...base, sortKeys: {} })).toBe(false);
    expect(tabOrderExact({ ...base, sortKeys: null })).toBe(false);
    // A single-team layout on a key-order realm still takes the key road.
    expect(
      tabOrderExact({
        ...base,
        singleTeamLayout: true,
        sortKeys: { alpha: "A1", beta: "A2" },
      }),
    ).toBe(true);
    expect(
      tabOrderExact({
        ...base,
        singleTeamLayout: true,
        sortKeys: { alpha: "A1" },
      }),
    ).toBe(false);
  });

  it("requires a client ship name for every row on the CN single-team road", () => {
    const base = {
      realmUsesShipNameOrder: true,
      singleTeamLayout: true,
      rows,
      sortKeys: null,
      shipNames: { alpha: "甲", beta: "乙" } as Record<string, string> | null,
    };
    expect(tabOrderExact(base)).toBe(true);
    expect(tabOrderExact({ ...base, shipNames: { alpha: "甲" } })).toBe(false);
    expect(tabOrderExact({ ...base, shipNames: { alpha: "甲", beta: "" } })).toBe(false);
    expect(tabOrderExact({ ...base, shipNames: null })).toBe(false);
    // Full keys do not substitute for missing ship names on the CN road.
    expect(
      tabOrderExact({ ...base, shipNames: { alpha: "甲" }, sortKeys: { beta: "A2" } }),
    ).toBe(false);
  });

  it("uses the row's own shipName as the CN fallback when telemetry lacks it", () => {
    const base = {
      realmUsesShipNameOrder: true,
      singleTeamLayout: true,
      rows: [
        { name: "alpha", shipName: "甲" },
        { name: "beta", shipName: "乙" },
      ],
      sortKeys: null,
      shipNames: null,
    };
    expect(tabOrderExact(base)).toBe(true);
    expect(
      tabOrderExact({
        ...base,
        rows: [{ name: "alpha", shipName: "甲" }, { name: "beta" }],
      }),
    ).toBe(false);
    expect(
      tabOrderExact({
        ...base,
        shipNames: { alpha: "甲", beta: "" },
      }),
    ).toBe(true);
    // An empty telemetry entry falls through to the row's shipName fallback.
    expect(
      tabOrderExact({
        ...base,
        rows: [{ name: "alpha", shipName: "甲" }, { name: "beta" }],
        shipNames: { alpha: "", beta: "丙" },
      }),
    ).toBe(true);
  });

  it("takes the key road for a two-team CN table even with ship names", () => {
    const base = {
      realmUsesShipNameOrder: true,
      singleTeamLayout: false,
      rows,
      shipNames: { alpha: "甲", beta: "乙" },
    };
    expect(tabOrderExact({ ...base, sortKeys: { alpha: "A1", beta: "A2" } })).toBe(true);
    expect(tabOrderExact({ ...base, sortKeys: null })).toBe(false);
    expect(tabOrderExact({ ...base, sortKeys: { alpha: "A1" } })).toBe(false);
  });

  it("reads only own keys from shipNames so prototype names never count", () => {
    const base = {
      realmUsesShipNameOrder: true,
      singleTeamLayout: true,
      sortKeys: null,
    };
    // A nickname naming an Object.prototype member is not a client ship name
    // when the partial telemetry map omits it.
    expect(
      tabOrderExact({
        ...base,
        rows: [{ name: "constructor" }, { name: "toString" }],
        shipNames: {},
      }),
    ).toBe(false);
    expect(
      tabOrderExact({
        ...base,
        rows: [
          { name: "constructor", shipName: "甲" },
          { name: "toString", shipName: "乙" },
        ],
        shipNames: {},
      }),
    ).toBe(true);
    expect(resolveClientShipName({}, { name: "constructor" })).toBeNull();
    expect(resolveClientShipName({}, { name: "constructor", shipName: "甲" })).toBe("甲");
    expect(resolveClientShipName({ constructor: "己" }, { name: "constructor" })).toBe("己");
    expect(resolveClientShipName({ alpha: "" }, { name: "alpha", shipName: "甲" })).toBe("甲");
    expect(resolveClientShipName({ alpha: "" }, { name: "alpha" })).toBeNull();
    expect(resolveClientShipName({ alpha: "   " }, { name: "alpha", shipName: "甲" })).toBe("甲");
    expect(resolveClientShipName({ alpha: "   " }, { name: "alpha" })).toBeNull();
    expect(resolveClientShipName({}, { name: "alpha", shipName: "   " })).toBeNull();
    expect(resolveClientShipName({ alpha: " 船 " }, { name: "alpha" })).toBe(" 船 ");
  });
});
