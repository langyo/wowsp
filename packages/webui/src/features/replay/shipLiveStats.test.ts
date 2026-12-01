/** Tests for the baked live-stats accessors. The assertions pin the values
 *  for a handful of well-known ships (numbers come from the WG encyclopedia /
 *  GameParams via scripts/extract_ship_live_stats.py) so a rebake that drifts
 *  or an i18n key rename fails loudly here. */
import { beforeAll, describe, expect, it } from "vitest";

import { setLocale } from "@/i18n";
import {
  formatShipParams,
  formatShipSpecGroups,
  hasShipLiveStats,
  isBadgeConsumable,
  isKnownConsumable,
  shipConsumableLabel,
  shipLiveStats,
  shipTypeBadgeShort,
  shipTypeShort,
  shipUpgradeLabel,
  tierRoman,
} from "./shipLiveStats";

// The label/format assertions below pin the zh-CN strings. setLocale is
// async now (the zh-CN bundle loads lazily), so the switch must be awaited
// before any assertion reads localized labels.
beforeAll(async () => {
  await setLocale("zh-CN");
});

// Montana, Shimakaze, U-2501, Yamato — game-numeric shipIds.
const MONTANA = "4277090288";
const SHIMAKAZE = "4282267344";
const U2501 = "4074157872";

describe("shipLiveStats", () => {
  it("serves the baked records", () => {
    const montana = shipLiveStats(MONTANA);
    expect(montana).not.toBeNull();
    expect(montana!.main).toBeCloseTo(23.6, 1);
    expect(montana!.sec).toBeCloseTo(7.3, 1);
    expect(montana!.hp).toBe(96300);
    expect(montana!.spd).toBeCloseTo(30, 1);
    expect(montana!.det).toBeCloseTo(17.3, 1);
    expect(montana!.flags).toBe(8);
    expect(montana!.load).toContain("CrashCrew");
    expect(montana!.aa?.far?.r).toBeGreaterThan(5);
  });

  it("returns null for unknown ships and nullish ids", () => {
    expect(shipLiveStats("9999999999")).toBeNull();
    expect(shipLiveStats(undefined)).toBeNull();
    expect(shipLiveStats(null)).toBeNull();
    expect(hasShipLiveStats(MONTANA)).toBe(true);
    expect(hasShipLiveStats("9999999999")).toBe(false);
  });

  it("keeps torpedo data where the ship has it", () => {
    expect(shipLiveStats(SHIMAKAZE)!.torp).toBeCloseTo(20, 1);
    expect(shipLiveStats(MONTANA)!.torp).toBeUndefined();
  });

  it("formats the row strip chips in display order", () => {
    const chips = formatShipParams(shipLiveStats(MONTANA)!);
    const labels = chips.map((c) => c.label);
    // Display order: main, secondary, airstrike, AA, concealment, speed —
    // torpedo skipped (Montana carries none).
    expect(labels).toEqual(["主炮", "副炮", "空袭", "防空", "隐蔽", "航速"]);
    const main = chips[0];
    expect(main.value).toBe("23.6km");
    expect(main.hint).toContain("主炮射程");
  });

  it("skips chips the ship has no data for", () => {
    const chips = formatShipParams(shipLiveStats(SHIMAKAZE)!);
    const labels = chips.map((c) => c.label);
    expect(labels).toContain("鱼雷");
    expect(labels).not.toContain("副炮");
    expect(labels).not.toContain("空袭");
  });

  it("caps the strip to the leading chips when limited", () => {
    const all = formatShipParams(shipLiveStats(MONTANA)!);
    const inline = formatShipParams(shipLiveStats(MONTANA)!, 4);
    // The inline row keeps the FIRST chips of the display order; the tail
    // (concealment, speed) stays available in the hover card.
    expect(inline).toEqual(all.slice(0, 4));
    expect(inline.map((c) => c.label)).toEqual(["主炮", "副炮", "空袭", "防空"]);
    // A limit past the chip count changes nothing.
    expect(formatShipParams(shipLiveStats(MONTANA)!, 12)).toEqual(all);
  });

  it("groups the hover-card specs", () => {
    const groups = formatShipSpecGroups(shipLiveStats(U2501)!);
    const names = groups.map(([g]) => g);
    expect(names).toContain("存活性");
    expect(names).toContain("鱼雷");
    // A submarine has no artillery group (no main-gun row baked).
    expect(names).not.toContain("主炮组");
    // Submarines carry no ASW airstrike — that group belongs to surfaces.
    expect(names).not.toContain("反潜");
    const yamato = formatShipSpecGroups(shipLiveStats("4276041424")!);
    expect(yamato.map(([g]) => g)).toContain("反潜");
  });

  it("maps consumable families to localized labels", () => {
    expect(shipConsumableLabel("SonarSearch")).toBe("水听器");
    expect(shipConsumableLabel("RLSSearch")).toBe("雷达");
    // AirDefenseDisp resolves through the defensiveAA key (the family is
    // Lesta-only now); WG repurposed PCY087 into the coordination consumable,
    // so AuxiliaryTorpedoArmamentBooster reads auxCoordination instead.
    expect(shipConsumableLabel("AirDefenseDisp")).toBe("防御型对空火力");
    expect(shipConsumableLabel("AuxiliaryTorpedoArmamentBooster")).toBe("鱼雷与辅助武器协调");
    expect(isKnownConsumable("CrashCrew")).toBe(true);
    expect(shipConsumableLabel("CrashCrew")).toBe("损管小组");
    // The damage-control party is universal, so it never earns a row badge.
    expect(isBadgeConsumable("CrashCrew")).toBe(false);
    expect(isBadgeConsumable("SonarSearch")).toBe(true);
    // DefAA stays a known, badged row (Lesta ships still mount it).
    expect(isKnownConsumable("AirDefenseDisp")).toBe(true);
    expect(isBadgeConsumable("AirDefenseDisp")).toBe(true);
    expect(isKnownConsumable("AuxiliaryTorpedoArmamentBooster")).toBe(true);
    expect(isKnownConsumable("MindControl")).toBe(false);
    expect(isBadgeConsumable("MindControl")).toBe(false);
    // Unknown families fall back to a spaced-out raw name.
    expect(shipConsumableLabel("MindControl")).toBe("Mind Control");
  });

  it("labels researchable module kinds", () => {
    expect(shipUpgradeLabel("fireControl")).toBe("射击系统");
    expect(shipUpgradeLabel("hull")).toBe("船体");
  });

  it("renders roman tiers", () => {
    expect(tierRoman(10)).toBe("X");
    expect(tierRoman(11)).toBe("★");
    expect(tierRoman(null)).toBeNull();
  });

  it("shorts the WG ship types", () => {
    expect(shipTypeShort("Battleship")).toBe("BB");
    expect(shipTypeShort("AirCarrier")).toBe("CV");
    expect(shipTypeShort("Submarine")).toBe("SS");
    expect(shipTypeShort("Cruiser")).toBe("CA");
    expect(shipTypeShort("Destroyer")).toBe("DD");
    expect(shipTypeShort(null)).toBeNull();
  });

  it("splits cruisers CA/CL from the baked main-gun caliber", () => {
    // Six-inch-and-under hulls read CL; 155mm+ reads CA (incl. the large
    // cruisers). No caliber → the static CA fallback. Caliber never
    // rewrites a non-cruiser.
    expect(shipTypeShort("Cruiser", 127)).toBe("CL");
    expect(shipTypeShort("Cruiser", 150)).toBe("CL");
    expect(shipTypeShort("Cruiser", 152)).toBe("CL");
    expect(shipTypeShort("Cruiser", 155)).toBe("CA");
    expect(shipTypeShort("Cruiser", 203)).toBe("CA");
    expect(shipTypeShort("Cruiser", 305)).toBe("CA");
    expect(shipTypeShort("Cruiser", 0)).toBe("CA");
    expect(shipTypeShort("Cruiser", undefined)).toBe("CA");
    expect(shipTypeShort("Battleship", 127)).toBe("BB");
  });

  it("badges the stats lists CA/CL per shipId", () => {
    // Real bake entries: Charles Martel (203mm) reads CA, Cleveland (152mm —
    // a gun-named artillery block the old hull-key pattern never matched)
    // reads CL.
    expect(shipTypeBadgeShort("Cruiser", 4181636944)).toBe("CA");
    expect(shipTypeBadgeShort("Cruiser", 4287543280)).toBe("CL");
    // A cruiser the bake has no entry for (Worcester's GameParams slice is
    // outside the pack) keeps the combined code — no guessing.
    expect(shipTypeBadgeShort("Cruiser", 4278106096)).toBe("CA/CL");
    // Non-cruisers and unknown types never touch the caliber.
    expect(shipTypeBadgeShort("Battleship", 4277090288)).toBe("BB");
    expect(shipTypeBadgeShort("Destroyer", null)).toBe("DD");
    expect(shipTypeBadgeShort(null, 4277090288)).toBe("?");
  });
});

describe("realm lanes", () => {
  // One card per CLIENT (scripts/extract_ship_live_stats.py --realm): the
  // two clients share most ship ids while their numbers have diverged, so
  // a replay must quote the client that recorded it.
  const SHARED_CRUISER = 3256792528; // WG 55800 hp / 18.4 km / cal 220, Lesta 45000 / 16.1 / 180
  const SHARED_BB = 3550426576; // WG 108300 hp, Lesta 91800
  const LESTA_ONLY = 3256759760; // a Lesta-exclusive hull
  const WG_ONLY = 3248404240; // a hull the Lesta bake never carried

  it("quotes the WG lane by default", () => {
    expect(shipLiveStats(SHARED_BB)?.hp).toBe(108300);
    expect(shipLiveStats(SHARED_CRUISER)?.hp).toBe(55800);
    expect(shipLiveStats(SHARED_CRUISER)?.main).toBeCloseTo(18.4, 1);
    expect(shipLiveStats(SHARED_CRUISER, "wg")?.hp).toBe(55800);
  });

  it("quotes the Lesta lane for a Lesta-branch lookup", () => {
    // The split's whole point: a Lesta replay must not read WG's
    // 108300 hp for a hull the Lesta client lists at 91800.
    expect(shipLiveStats(SHARED_BB, "lesta")?.hp).toBe(91800);
    expect(shipLiveStats(SHARED_CRUISER, "lesta")?.hp).toBe(45000);
    expect(shipLiveStats(SHARED_CRUISER, "lesta")?.main).toBeCloseTo(16.1, 1);
    expect(shipLiveStats(SHARED_CRUISER, "lesta")?.det).toBeCloseTo(14.1, 1);
    expect(shipLiveStats(SHARED_CRUISER, "lesta")?.cal).toBe(180);
  });

  it("carries Lesta-only hulls the WG lane never had", () => {
    // Before the split their card was empty on every replay.
    expect(shipLiveStats(LESTA_ONLY)).toBeNull();
    expect(shipLiveStats(LESTA_ONLY, "lesta")?.hp).toBe(16200);
    expect(shipLiveStats(LESTA_ONLY, "lesta")?.spd).toBeCloseTo(42.5, 1);
  });

  it("falls back to the WG row only for ids the Lesta bake lacks", () => {
    // Ships the Lesta client never carried keep a card ("data beats
    // nothing", the rule the Rust bundle applies).
    expect(shipLiveStats(WG_ONLY, "lesta")?.hp).toBe(shipLiveStats(WG_ONLY)?.hp);
    expect(hasShipLiveStats(WG_ONLY, "lesta")).toBe(true);
    expect(shipLiveStats(9999999999, "lesta")).toBeNull();
    expect(shipLiveStats(null, "lesta")).toBeNull();
  });

  it("badges cruisers off the requested lane's caliber", () => {
    // PRSC990: WG 220 mm (CA), Lesta 180 mm — still heavy on both, but
    // the caliber itself must follow the lane the caller names.
    expect(shipTypeBadgeShort("Cruiser", SHARED_CRUISER)?.length).toBeGreaterThan(0);
    expect(shipLiveStats(SHARED_CRUISER, "lesta")?.cal).toBe(180);
    expect(shipTypeBadgeShort("Cruiser", SHARED_CRUISER, "lesta")).toBe("CA");
  });
});

