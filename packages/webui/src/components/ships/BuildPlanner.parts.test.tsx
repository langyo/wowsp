/** Acceptance smoke tests for the 装备选择 panel inside BuildPlanner.
 *
 *  The row-builder has its own pure suite (upgradeChainRows.test.ts); this
 *  one mounts the real planner with the real bundled chain data to pin the
 *  panel glue the user asked for:
 *   - 装备选择 sits FIRST in the rail (above 舰长技能);
 *   - one row per slot, stock anchor first, square tiles, credits under
 *     researched modules only (em dash placeholder, no fake numbers);
 *   - connector hit paths carry the research-XP tooltip;
 *   - the hull row carries the previous-tier card and every unlocking row
 *     ends in next-tier card(s);
 *   - clicking a next-tier card emits openShip with the unlocked ship id;
 *   - a ship without chain data renders the empty state.
 *
 *  Minsk (PRSD207, 4077794768) is the fixture: 5 slots, top hull unlocks
 *  Pr.48 (3971888592) and top torpedoes unlock Pr.30 (4076746192); its
 *  predecessor PRSD206 (4078843344) is the previous-tier card.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, Teleport } from "vue";

vi.mock("@/i18n", () => ({
  t: (key: string) => key,
  te: () => true,
  i18n: { global: { te: () => true } },
}));
vi.mock("@/i18n/useLanguage", () => ({
  useLanguage: () => ({
    dataLanguage: { value: "en-US" },
    uiLocale: { value: "en-US" },
  }),
  wgApiLanguage: (code: string) => code,
}));
vi.mock("@/api", () => ({ api: {} }));
vi.mock("@/stores/shipsUi", () => ({
  useShipsUiStore: () => ({ treeRealm: "wg", setTreeRealm: () => {} }),
}));
vi.mock("@/stores/encyclopedia", () => {
  const list = [
    {
      shipId: 4077794768,
      name: "Minsk",
      tier: 7,
      type: "Destroyer",
      nation: "ussr",
      isPremium: false,
      isSpecial: false,
      description: "",
      gameVersion: "",
      defaultProfile: null,
      images: { small: "", medium: "", large: "", contour: "" },
    },
    {
      shipId: 4078843344,
      name: "Pr. 6",
      tier: 6,
      type: "Destroyer",
      nation: "ussr",
      isPremium: false,
      isSpecial: false,
      description: "",
      gameVersion: "",
      defaultProfile: null,
      images: { small: "", medium: "", large: "", contour: "" },
    },
    {
      shipId: 3971888592,
      name: "Pr. 48",
      tier: 8,
      type: "Destroyer",
      nation: "ussr",
      isPremium: false,
      isSpecial: false,
      description: "",
      gameVersion: "",
      defaultProfile: null,
      images: { small: "", medium: "", large: "", contour: "" },
    },
  ];
  return {
    useEncyclopediaStore: () => ({
      ships: list,
      byId: new Map(list.map((ship) => [ship.shipId, ship])),
      shipDisplayName: (ship: { name: string }) => ship.name,
    }),
  };
});
vi.mock("@wowsp/holo", () => ({ tierToRoman: (tier: number) => String(tier) }));
vi.mock("@celestia-island/hikari", () => {
  const stub = (name: string) =>
    defineComponent({
      name,
      setup(_, { slots }) {
        return () => h("div", { class: "stub-" + name }, slots.default?.());
      },
    });
  return {
    HkButton: stub("HkButton"),
    HkTabs: stub("HkTabs"),
    // The HP% slider swapped from the native input to hikari's HkSlider;
    // the stub renders a passive div (the slider interaction is not under
    // test here).
    HkSlider: stub("HkSlider"),
    // The equipment chain and the skill tier rows mount hikari's
    // HkScrollContainer; the stub renders its slot in place (the rows/plates
    // the assertions query live inside its viewport) and lets the host class
    // ride its root like the real component's.
    HkScrollContainer: stub("HkScrollContainer"),
    // Hover-popover stub mirroring the real surface's visible contract: the
    // panel div teleports to body while open (the flag-card tests query it
    // there, like the real overlay-root teleport).
    HkPopover: defineComponent({
      name: "HkPopover",
      // Declare the full prop/emits surface the host passes so nothing
      // falls through as extraneous attributes (the Vue warns would pollute
      // the run); the stub renders only the open-gated panel body.
      props: {
        modelValue: { type: Boolean, default: false },
        anchorRef: { type: Object, default: null },
        placement: { type: String, default: "bottom" },
        offset: { type: Number, default: 4 },
        backdrop: { type: Boolean, default: true },
        closeOnBackdrop: { type: Boolean, default: true },
        glass: { type: Boolean, default: true },
        padding: { type: String, default: "" },
        title: { type: String, default: "" },
        onMouseenter: { type: Function, default: undefined },
        onMouseleave: { type: Function, default: undefined },
      },
      emits: ["update:modelValue"],
      setup(props, { slots, attrs }) {
        return () =>
          props.modelValue
            ? h(
                Teleport,
                { to: "body" },
                {
                  default: () => [
                    h(
                      "div",
                      {
                        class: ["hk-popover-panel", attrs.class],
                        "data-padding": props.padding,
                        "data-glass": String(props.glass),
                      },
                      slots.default?.(),
                    ),
                  ],
                },
              )
            : null;
      },
    }),
  };
});
vi.mock("@/components/base/AssetImage", () => ({
  AssetImage: defineComponent({
    name: "AssetImage",
    setup: () => () => h("span", { class: "asset-image-stub" }),
  }),
}));
vi.mock("@/components/base/NationFlag", () => ({
  default: defineComponent({
    name: "NationFlag",
    setup: () => () => h("span", { class: "nation-flag-stub" }),
  }),
}));
vi.mock("./DataObserver", () => ({
  default: defineComponent({ name: "DataObserver", setup: () => () => null }),
}));

import BuildPlanner from "./BuildPlanner";
import { emptyBuild, type PlannerBuild } from "./modifierPipeline";
import { researchOf } from "@/utils/shipUpgradeChain";
import type { ShipInfo } from "@/api";

enableAutoUnmount(afterEach);

const MINSK = 4077794768;
const PR_48 = 3971888592;
/** Kiev (PRSD109) — the cross-slot torpedo prerequisite fixture. */
const KIEV = 4180555216;

function minsk(): ShipInfo {
  return {
    shipId: MINSK,
    name: "Minsk",
    tier: 7,
    type: "Destroyer",
    nation: "ussr",
    isPremium: false,
    isSpecial: false,
    description: "",
    gameVersion: "",
    defaultProfile: null,
    images: { small: "", medium: "", large: "", contour: "" },
  };
}

function mountParts(ship: ShipInfo = minsk(), build: PlannerBuild = emptyBuild()) {
  return mount(BuildPlanner, {
    props: { ship, build, initialSection: "parts" },
  });
}

describe("BuildPlanner 装备选择 panel", () => {
  it("puts 装备选择 at the top of the rail, above 舰长技能", () => {
    const wrapper = mountParts();
    const rail = wrapper.findAll(".planner-v__rail-btn");
    expect(rail).toHaveLength(6);
    expect(rail[0].text()).toContain("ships.skills.tabParts");
    expect(rail[1].text()).toContain("ships.skills.tabSkills");
  });

  it("renders one row per slot with the stock module in the first column", () => {
    const wrapper = mountParts();
    const rows = wrapper.findAll(".planner-v__parts-row");
    expect(rows).toHaveLength(5);
    expect(rows[0].attributes("data-role")).toBe("hull");
    // Minsk: 2 + 2 + 1 + 1 + 2 modules; the stock modules carry no credits.
    expect(wrapper.findAll(".planner-v__parts-tile")).toHaveLength(8);
    const credits = wrapper.findAll(".planner-v__parts-credits");
    expect(credits).toHaveLength(3);
    // The buy-credit figures come from the server price-catalog capture: a
    // muted localized label over the bare value — an em dash until a realm's
    // catalog lands, a grouped number afterwards (i18n is stubbed, so the
    // label renders as its raw key here).
    for (const credit of credits) {
      expect(credit.find(".planner-v__parts-credits-label").text()).toBe(
        "ships.parts.creditsNeeded",
      );
      expect(credit.find(".planner-v__parts-credits-value").text()).toMatch(/^(—|\d[\d,]*)$/);
    }
    // Tiles read by role glyph + caption; the column letter rides the
    // top-left corner chip (one per tile, A first).
    expect(wrapper.findAll(".planner-v__parts-tile .planner-v__parts-icon")).toHaveLength(8);
    const letters = wrapper.findAll(".planner-v__parts-letter");
    expect(letters).toHaveLength(8);
    expect(letters[0].text()).toBe("A");
    // The hull stock anchor is the GameParams stock module.
    const hullCells = rows[0].findAll(".planner-v__parts-cell");
    expect(hullCells[0].attributes("data-module")).toBe("PRUH603_D7_HULL_STOCK_2");
    expect(hullCells[0].find(".planner-v__parts-role").text()).toBe("ships.parts.stockHull");
  });

  it("draws centred connectors with the research-XP tooltip", () => {
    const wrapper = mountParts();
    const hits = wrapper.findAll(".planner-v__parts-edge-hit");
    expect(hits).toHaveLength(3);
    expect(hits[0].attributes("data-hint")).toBe("ships.parts.xpNeeded");
    // Square tiles (the CSS enforces the side; the DOM carries one per cell).
    expect(wrapper.find(".planner-v__parts-tile").exists()).toBe(true);
  });

  it("shows the previous-tier card on the first row and next-tier cards after unlocking rows", () => {
    const wrapper = mountParts();
    const prev = wrapper.findAll(".planner-v__parts-prev .planner-v__parts-ship");
    expect(prev).toHaveLength(1);
    expect(prev[0].find(".planner-v__parts-ship-name").text()).toBe("Pr. 6");
    // Hull -> Pr.48, torpedoes -> Pr.30: two extension cards, each after the
    // row that unlocks it.
    const cards = wrapper.findAll(".planner-v__parts-next .planner-v__parts-ship");
    expect(cards).toHaveLength(2);
    expect(cards[0].find(".planner-v__parts-ship-name").text()).toBe("Pr. 48");
    // The hover card names the click action.
    expect(cards[0].attributes("data-hint-card")).toContain("ships.parts.openShipHint");
  });

  it("emits openShip when a next-tier card is clicked", async () => {
    const wrapper = mountParts();
    const card = wrapper.findAll(".planner-v__parts-next .planner-v__parts-ship")[0];
    await card.trigger("click");
    expect(wrapper.emitted("openShip")).toEqual([[PR_48]]);
  });

  it("shows the port price under next-tier cards only when the bundle knows it", () => {
    const wrapper = mountParts();
    const buys = wrapper.findAll(".planner-v__parts-next .planner-v__parts-ship-buy");
    // Hull -> Pr.48 and torpedoes -> Pr.30: both targets carry a WG port
    // price, so both cards get the label/number stack under them.
    expect(buys).toHaveLength(2);
    const price = buys[0].find(".planner-v__parts-ship-price");
    expect(price.find(".planner-v__parts-credits-label").text()).toBe(
      "ships.parts.creditsNeeded",
    );
    expect(price.find(".planner-v__parts-credits-value").text()).toBe(
      researchOf(PR_48)!.credits.toLocaleString(),
    );
    expect(price.attributes("data-hint")).toBe("ships.parts.buyShipCreditsHint");
    // The previous-tier card carries no price line at all.
    expect(wrapper.find(".planner-v__parts-prev .planner-v__parts-ship-price").exists()).toBe(
      false,
    );
    // The price hangs out of flow under its card (the card stack centring
    // stays price-free), so single-card stacks — Minsk's two unlocking rows
    // here, both priced — keep the tight 6px gaps: the wide-gap modifier
    // only applies when a priced card sits above another card.
    expect(wrapper.find(".planner-v__parts-next-cards--priced-stack").exists()).toBe(false);
  });

  it("names hover-card components and prerequisites without raw game keys", () => {
    const wrapper = mountParts();
    // The hull top's card: no raw GameParams subtitle, the hull component
    // reads as "role + variant", and the raw key stays on data-module only.
    const tile = wrapper.find(
      '.planner-v__parts-cell[data-module="PRUH604_D7_HULL_TOP_2"] .planner-v__parts-tile',
    );
    const card = JSON.parse(tile.attributes("data-hint-card")!);
    expect(card.subtitle).toBeUndefined();
    expect(card.title).toBe("ships.parts.role.hull B");
    const hullRow = card.rows.find(
      (row: { label: string }) => row.label === "ships.parts.role.hull",
    );
    expect(hullRow.value).toBe("ships.parts.role.hull B");
    // Kiev: the top torpedoes' cross-slot prerequisite names the hull cell
    // it needs (localized role + column letter), not the GameParams key.
    const kiev = mountParts({ ...minsk(), shipId: KIEV });
    const kievTop = kiev.find(
      '.planner-v__parts-cell[data-module="PRUT602_D7_TORP_TOP"] .planner-v__parts-tile',
    );
    const kievCard = JSON.parse(kievTop.attributes("data-hint-card")!);
    const required = kievCard.rows.find(
      (row: { label: string }) => row.label === "ships.parts.requiresModule",
    );
    expect(required.value).toBe("ships.parts.role.hull B");
  });

  it("renders the empty state when the ship has no chain data", () => {
    const wrapper = mountParts({ ...minsk(), shipId: 123456789 });
    expect(wrapper.find(".planner-v__parts").exists()).toBe(false);
    expect(wrapper.find(".planner-v__empty").text()).toBe("ships.parts.empty");
  });
});


describe("BuildPlanner 装备选择 module selection", () => {
  it("tiles are real buttons carrying the module name", () => {
    const wrapper = mountParts();
    const tiles = wrapper.findAll("button.planner-v__parts-tile");
    // Minsk: 2 + 2 + 1 + 1 + 2 modules across the five slot rows.
    expect(tiles).toHaveLength(8);
  });

  it("mounts each row's fully-researched top module by default", () => {
    const wrapper = mountParts();
    // One ring per slot row, sitting on the LAST column's first cell.
    expect(wrapper.findAll(".planner-v__parts-tile--active")).toHaveLength(5);
    const rows = wrapper.findAll(".planner-v__parts-row");
    const hullRow = rows[0];
    const top = hullRow.find(
      '.planner-v__parts-cell[data-module="PRUH604_D7_HULL_TOP_2"] .planner-v__parts-tile',
    );
    expect(top.attributes("aria-pressed")).toBe("true");
    // The stock cell stays an unpressed option.
    const stock = hullRow.find(
      '.planner-v__parts-cell[data-module="PRUH603_D7_HULL_STOCK_2"] .planner-v__parts-tile',
    );
    expect(stock.attributes("aria-pressed")).toBe("false");
  });

  it("clicking a tile emits the build with that module mounted", async () => {
    const wrapper = mountParts();
    const stock = wrapper.find(
      '.planner-v__parts-cell[data-module="PRUH603_D7_HULL_STOCK_2"] .planner-v__parts-tile',
    );
    await stock.trigger("click");
    const emitted = wrapper.emitted("update:build");
    expect(emitted).toHaveLength(1);
    const build = emitted![0][0] as PlannerBuild;
    expect(build.modules?.hull).toBe("PRUH603_D7_HULL_STOCK_2");
    // The rest of the build rides the merge untouched.
    expect(build.skills).toEqual({});
    expect(build.signals).toEqual([]);
    expect(build.healthPct).toBe(1);
  });

  it("honors a stored selection and degrades a stale name to the default", () => {
    // A stored pick overrides the top-default rendering.
    const picked = mountParts(minsk(), {
      ...emptyBuild(),
      modules: { hull: "PRUH603_D7_HULL_STOCK_2" },
    });
    const pickedStock = picked.find(
      '.planner-v__parts-cell[data-module="PRUH603_D7_HULL_STOCK_2"] .planner-v__parts-tile',
    );
    expect(pickedStock.classes()).toContain("planner-v__parts-tile--active");
    const pickedTop = picked.find(
      '.planner-v__parts-cell[data-module="PRUH604_D7_HULL_TOP_2"] .planner-v__parts-tile',
    );
    expect(pickedTop.classes()).not.toContain("planner-v__parts-tile--active");

    // A name the row no longer carries (cleared realm bundle, restored
    // persistence) silently falls back to the top default — never a
    // highlighted ghost.
    const stale = mountParts(minsk(), {
      ...emptyBuild(),
      modules: { hull: "GONE_OTHER_REALM_HULL_TOP" },
    });
    const staleTop = stale.find(
      '.planner-v__parts-cell[data-module="PRUH604_D7_HULL_TOP_2"] .planner-v__parts-tile',
    );
    expect(staleTop.classes()).toContain("planner-v__parts-tile--active");
  });
});

describe("BuildPlanner flag hover card (HkPopover hover)", () => {
  /** Poll until the teleported flag card is (not) present — placement,
   *  viewport flip and the root DPI zoom's local space are HkPopover's
   *  business (hikari's own anchored/rootzoom suites), so only the open
   *  contract and the content are asserted here. */
  async function waitCard(open: boolean) {
    await flushPromises();
    const here = () => document.body.querySelector<HTMLElement>(".flag-card") !== null;
    for (let i = 0; i < 100; i += 1) {
      if (here() === open) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(here()).toBe(open);
  }

  it("opens the rich card on tile hover with name and toned effects", async () => {
    const wrapper = mount(BuildPlanner, {
      props: { ship: minsk(), build: emptyBuild(), initialSection: "flags" },
    });
    const tile = wrapper.find(".planner-v__flag");
    expect(tile.exists()).toBe(true);
    await tile.trigger("mouseenter");
    await waitCard(true);

    const panel = document.body.querySelector<HTMLElement>(".hk-popover-panel")!;
    // The panel carries the shared 12px container inset and the bare
    // (non-glass) tech-note surface hook, not the zero-inset glass panel.
    expect(panel.classList.contains("flag-card-panel")).toBe(true);
    expect(panel.dataset.padding).toBe("md");
    expect(panel.dataset.glass).toBe("false");
    const card = document.body.querySelector<HTMLElement>(".flag-card")!;
    expect(card.querySelector(".flag-card__name")?.textContent).toBeTruthy();
    // The effects table carries the token-toned good/bad values.
    expect(card.querySelectorAll(".flag-card__effect").length).toBeGreaterThan(0);
    expect(
      card.querySelector(".flag-card__effect-value--good, .flag-card__effect-value--bad"),
    ).not.toBeNull();
    wrapper.unmount();
    await waitCard(false);
  });

  it("retires the card after the grace once the tile is left", async () => {
    const wrapper = mount(BuildPlanner, {
      props: { ship: minsk(), build: emptyBuild(), initialSection: "flags" },
    });
    const tile = wrapper.find(".planner-v__flag");
    await tile.trigger("mouseenter");
    await waitCard(true);

    await tile.trigger("mouseleave");
    await waitCard(false);
    wrapper.unmount();
  });
});
