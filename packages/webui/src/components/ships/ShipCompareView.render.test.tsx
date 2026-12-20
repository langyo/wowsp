/**
 * ShipCompareView — render-level pins for the HkTable migration
 * (hikari 0.55.581). Seeds one ship via localStorage and mounts the
 * REAL component (all stores / api / children stubbed) to assert:
 * Each pin is verified by a mutation: reverting it reddens the test (measured: M1/M2/M3 each produce exactly one failed assertion).
 * MUT: ship-hktable-render — the three cases below are the mutation anchors.
 *   - 3 identity <td> cells carry data-sticky="start" in the body
 *     (Column.sticky) — M2 (sticky → undefined) turns this red
 *   - the main row renders a remove button — M3 (cell-__remove
 *     deleted) turns this red
 * The span-row pin (td.hk-table-span-cell) switches to the aircraft
 * test below because the default hull group renders plain data cells.
 *
 * The component's business logic (applies / stockOverride / fits) is
 * covered by the shipCompare / shipCompareFits unit suites.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, nextTick } from "vue";

const mocks = vi.hoisted(() => ({
  getShipGameparams: vi.fn().mockResolvedValue(null),
  toastInfo: vi.fn(),
}));

vi.mock("@/api", () => ({
  api: { getShipGameparams: mocks.getShipGameparams },
}));

vi.mock("@/stores/encyclopedia", () => ({
  useEncyclopediaStore: () => ({
    byId: new Map([[101, { shipId: 101, name: "Test DD", tier: 5, nation: "japan", defaultProfile: {} }]]),
    shipDisplayName: (s: { name: string }) => s.name,
  }),
}));

vi.mock("@/stores/account", () => ({
  useAccountStore: () => ({ activeRealm: "asia" }),
}));

vi.mock("@/stores/config", () => ({
  useConfigStore: () => ({ activeInstall: null }),
}));

vi.mock("@/stores/gameStatus", () => ({
  useGameStatusStore: () => ({ process: { matchedInstall: null } }),
}));

vi.mock("@/stores/shipsUi", () => ({
  useShipsUiStore: () => ({ treeRealm: "asia" }),
}));

vi.mock("@/i18n", () => ({
  t: (key: string) => key,
}));

vi.mock("@/i18n/useLanguage", () => ({
  useLanguage: () => ({ dataLanguage: { value: "zh" } }),
}));

vi.mock("@celestia-island/hikari", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@celestia-island/hikari")>();
  return {
    ...orig,
    useToast: () => ({ info: mocks.toastInfo }),
    HkIconButton: defineComponent({
      emits: ["click"],
      setup(_, { slots, emit }) {
        return () => h("button", { onClick: () => emit("click") }, slots.default?.());
      },
    }),
  };
});

vi.mock("@/components/base/NationFlag", () => ({
  default: defineComponent({ setup: () => () => h("span", "flag") }),
}));

vi.mock("@/components/ships/ShipPickerModal", () => ({
  default: defineComponent({ setup: () => () => null }),
}));

import ShipCompareView from "./ShipCompareView";

describe("ShipCompareView render (HkTable migration)", () => {
  let wrapper: VueWrapper | undefined;
  enableAutoUnmount(afterEach);

  beforeEach(() => {
    localStorage.clear();
  });

  it("renders 3 sticky identity cells and a remove button for a mounted ship", () => {
    localStorage.setItem("wowsp-ship-compare-asia", "[101]");
    wrapper = mount(ShipCompareView, { props: {} });
    // M2: reverting Column.sticky to undefined loses data-sticky
    const stickyCells = wrapper.findAll("tbody td[data-sticky='start']");
    expect(stickyCells).toHaveLength(3);
    // M3: deleting the cell-__remove renderer loses the remove button
    const removeBtn = wrapper.find('[aria-label="ships.compare.remove"]');
    expect(removeBtn.exists()).toBe(true);
  });

  it("renders the empty state (no HkTable) for zero ships", () => {
    wrapper = mount(ShipCompareView, { props: {} });
    expect(wrapper.find(".hk-table").exists()).toBe(false);
  });

  it("renders a span cell when the aircraft group is selected for a non-carrier", async () => {
    localStorage.setItem("wowsp-ship-compare-asia", "[101]");
    wrapper = mount(ShipCompareView, { props: {} });
    const tab = wrapper.findAll("button").find((b) => b.text().includes("ships.compare.group.aircraft"));
    expect(tab).toBeTruthy();
    await tab!.trigger("click");
    await nextTick();
    expect(wrapper.find("td.hk-table-span-cell").exists()).toBe(true);
  });
});
