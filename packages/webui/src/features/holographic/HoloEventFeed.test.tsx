/**
 * Kill-feed card rendering: never `?`, never an internal `:Name:` / `IDS_*` /
 * `#id` key. Unknown-killer entries render victim-only with the localized
 * `replay.shipSunk` label; known AI killers carry the unified `replay.bot`
 * label over their resolved ship name; human killers keep their nickname.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import { initLocaleMessages, t } from "@/i18n";
import HoloEventFeed, { type KillEvent } from "./HoloEventFeed";

beforeAll(async () => {
  await initLocaleMessages();
});

const kill = (over: Partial<KillEvent> = {}): { kind: "kill" } & KillEvent => ({
  kind: "kill",
  id: 1,
  text: "MuMu123_1",
  shipName: "狮级",
  shipType: "Battleship",
  role: "ally",
  killerRole: "enemy",
  killerShipName: "Z-35",
  killerShipType: "Destroyer",
  killerName: t("replay.bot"),
  killerKnown: true,
  killerIsBot: true,
  killerShipId: 3751687984,
  ...over,
});

describe("HoloEventFeed kill cards", () => {
  it("renders a victim-only card for an unknown killer (no killer side, no `?`)", () => {
    const w = mount(HoloEventFeed, {
      props: {
        entries: [
          kill({
            killerKnown: false,
            killerName: null,
            killerShipName: "",
            killerShipType: null,
            killerIsBot: false,
            killerShipId: null,
          }),
        ],
      },
    });
    const card = w.find(".holo-map__kill");
    expect(card.exists()).toBe(true);
    expect(card.classes()).toContain("holo-map__kill--victimOnly");
    expect(card.find(".holo-map__kill-side--killer").exists()).toBe(false);
    expect(card.text()).toContain(t("replay.shipSunk"));
    expect(card.text()).not.toContain(t("replay.killVerb"));
    expect(card.text()).toContain("狮级");
    expect(card.text()).toContain("MuMu123_1");
    expect(card.text()).not.toContain("?");
  });

  it("renders an AI killer with the unified bot label over the ship resolved from its row", () => {
    const w = mount(HoloEventFeed, { props: { entries: [kill()] } });
    const card = w.find(".holo-map__kill");
    expect(card.find(".holo-map__kill-side--killer").text()).toContain("Z-35");
    expect(card.find(".holo-map__kill-side--killer").text()).toContain(t("replay.bot"));
    expect(card.find(".holo-map__kill-verb").text()).toBe(t("replay.killVerb"));
    expect(card.find(".holo-map__kill-side--victim").text()).toContain("狮级");
    expect(card.find(".holo-map__kill-side--victim").text()).toContain("MuMu123_1");
    expect(card.text()).not.toContain("?");
  });

  it("keeps a human killer's ship name over the nickname (no duplicate when the ship is missing)", () => {
    const known = mount(HoloEventFeed, {
      props: {
        entries: [
          kill({
            killerName: "Stubberz",
            killerIsBot: false,
            killerShipName: "NY Gascogne",
            killerShipType: "Battleship",
            killerShipId: 3321837392,
          }),
        ],
      },
    });
    expect(known.find(".holo-map__kill-side--killer").text()).toContain("NY Gascogne");
    expect(known.find(".holo-map__kill-side--killer").text()).toContain("Stubberz");

    const shipMissing = mount(HoloEventFeed, {
      props: {
        entries: [
          kill({
            killerName: "Stubberz",
            killerIsBot: false,
            killerShipName: "",
            killerShipType: null,
            killerShipId: null,
          }),
        ],
      },
    });
    const side = shipMissing.find(".holo-map__kill-side--killer");
    expect(side.text()).toContain("Stubberz");
    // The nickname fills the primary slot once; no duplicated second row.
    expect(side.findAll(".holo-map__kill-name")).toHaveLength(0);
    expect(side.text()).not.toContain("?");
  });

  it("sanitizes internal keys and `?` defensively (legacy/custom entries)", () => {
    const w = mount(HoloEventFeed, {
      props: {
        entries: [
          kill({
            killerName: ":Z-35:",
            killerIsBot: true,
            killerShipName: "?",
            killerShipType: null,
          }),
          kill({
            id: 2,
            // Victim ship unresolved, but a human nickname exists: show it.
            shipName: "?",
            text: "GREENBEE_KR",
            killerName: "totugeki2017",
            killerIsBot: false,
            killerShipName: "鲣",
          }),
          kill({
            id: 3,
            // No usable victim identity at all → card omitted, not `?`.
            shipName: "?",
            text: "",
            killerKnown: false,
            killerName: null,
            killerShipName: "",
          }),
        ],
      },
    });
    const cards = w.findAll(".holo-map__kill");
    expect(cards).toHaveLength(2);
    const all = w.text();
    expect(all).not.toContain("?");
    expect(all).not.toContain(":Z-35:");
    // AI killer with no ship: unified bot label fills the primary slot.
    expect(cards[0].find(".holo-map__kill-side--killer").text()).toContain(t("replay.bot"));
    // Human victim with no ship name falls back to the nickname.
    expect(cards[1].find(".holo-map__kill-side--victim").text()).toContain("GREENBEE_KR");
    expect(cards[1].text()).not.toContain("?");
  });
});
