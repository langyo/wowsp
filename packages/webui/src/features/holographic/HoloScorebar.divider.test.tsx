/**
 * The scorebar's ship-icon strip sits under the score/cap row with a
 * hairline between them — but PvE operations (and scenario maps before the
 * first point spawns) carry neither score nor caps, and the strip is then
 * the WHOLE pill. The divider must disappear with the main row instead of
 * drawing a stray rule across the top of an icon-only pill.
 */
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";

import { HoloScorebar, type HoloHudState } from "@wowsp/holo";

const SHIP = { x: 0, z: 0, yaw: 0, role: "ally" as const, dead: false, name: "杰维斯", shipType: "Destroyer" };
const ENEMY = { ...SHIP, role: "enemy" as const, name: "吹雪" };

function state(over: Partial<HoloHudState>): HoloHudState {
  return { aliveAlly: 1, aliveEnemy: 1, time: 10, duration: 900, caps: [], ships: [SHIP, ENEMY], ...over };
}

describe("HoloScorebar divider", () => {
  it("draws the strip rule only when the main row (score or caps) exists", () => {
    const empty = mount(HoloScorebar, { props: { state: state({}) } });
    const ships = empty.find(".holo-scorebar__ships");
    expect(ships.exists()).toBe(true);
    expect(ships.classes()).not.toContain("is-divided");
    expect(empty.find(".holo-scorebar__main").exists()).toBe(false);

    const scored = mount(HoloScorebar, { props: { state: state({ scoreAlly: 120, scoreEnemy: 80 }) } });
    expect(scored.find(".holo-scorebar__ships").classes()).toContain("is-divided");

    const capped = mount(HoloScorebar, {
      props: {
        state: state({
          caps: [{ letter: "A", owner: "neutral", progress: 0 }],
        }),
      },
    });
    expect(capped.find(".holo-scorebar__ships").classes()).toContain("is-divided");
  });

  it("keeps the fleet divider between the two sides only when both are present", () => {
    const both = mount(HoloScorebar, { props: { state: state({}) } });
    expect(both.find(".holo-scorebar__ships-sep").exists()).toBe(true);
    const allyOnly = mount(HoloScorebar, { props: { state: state({ ships: [SHIP] }) } });
    expect(allyOnly.find(".holo-scorebar__ships-sep").exists()).toBe(false);
  });
});
