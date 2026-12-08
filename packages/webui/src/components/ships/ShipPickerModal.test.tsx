/**
 * ShipPickerModal selection contracts, both grammars:
 *
 *  - single-pick (compare list): an already-added row renders checked +
 *    disabled and stays out of every add action — the historical behavior
 *    the compare view depends on;
 *  - duplicate (tactics lineup): already-arranged hulls stay selectable and
 *    each row steps a quantity (+/-) whose batch can never exceed the
 *    host's fleet budget (maxTotal − existingCount). The `add` payload
 *    expands to one entry per requested copy, so its length IS the fleet
 *    delta, and "fill free slots" keeps a stepped batch and tops up to the
 *    budget without overrunning.
 *
 * The modal teleports to the app overlay root, so every query runs against
 * document.body (the same pattern the replay modal tests use).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import { createPinia } from "pinia";

import { fakeAs } from "@/test-utils/fakes";
import ShipPickerModal from "./ShipPickerModal";
import { initLocaleMessages } from "@/i18n";
import { useEncyclopediaStore } from "@/stores/encyclopedia";
import type { ShipInfo } from "@/api";

enableAutoUnmount(afterEach);

beforeAll(async () => {
  await initLocaleMessages();
});

const META = [
  { shipId: 1, name: "Yamato", tier: 10, type: "Battleship", nation: "japan" },
  { shipId: 2, name: "Shimakaze", tier: 10, type: "Destroyer", nation: "japan" },
  { shipId: 3, name: "Moskva", tier: 10, type: "Cruiser", nation: "ussr" },
].map((m) => fakeAs<ShipInfo>(m));

function mountPicker(props: Record<string, unknown> = {}): VueWrapper {
  const pinia = createPinia();
  useEncyclopediaStore(pinia).ships = META;
  return mount(ShipPickerModal, {
    props: { modelValue: true, ...props },
    global: { plugins: [pinia] },
  });
}

/** The modal body teleports to the overlay root — resolve rows by name. */
function rowOf(name: string): HTMLElement {
  const row = [...document.body.querySelectorAll<HTMLElement>(".ship-picker__row")].find(
    (r) => r.textContent?.includes(name),
  );
  expect(row, `row ${name}`).toBeTruthy();
  return row!;
}

async function openPicker(props: Record<string, unknown> = {}): Promise<VueWrapper> {
  const wrapper = mountPicker(props);
  await flushPromises();
  await nextTick();
  expect(document.body.querySelector(".ship-picker__list")).toBeTruthy();
  return wrapper;
}

const checkboxOf = (row: HTMLElement) => row.querySelector<HTMLInputElement>(".hk-checkbox input");
const plusOf = (row: HTMLElement) =>
  row.querySelector<HTMLButtonElement>('.ship-picker__qty [data-qty="inc"]');
const minusOf = (row: HTMLElement) =>
  row.querySelector<HTMLButtonElement>('.ship-picker__qty [data-qty="dec"]');
const qtyReadout = (row: HTMLElement) => row.querySelector<HTMLElement>(".ship-picker__qty-value");

/** Footer buttons in DOM order: [add-all / fill-slots, add-selected]. */
function footerButtons(): HTMLButtonElement[] {
  return [...document.body.querySelectorAll<HTMLButtonElement>(".hk-modal-footer .hk-btn")];
}

/** Click a row's body (the checkbox and stepper absorb their own clicks). */
async function clickRowBody(row: HTMLElement): Promise<void> {
  row.querySelector(".ship-picker__name")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await nextTick();
  await nextTick();
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("ShipPickerModal single-pick mode (compare list)", () => {
  it("locks an already-added row out of every add action", async () => {
    const wrapper = await openPicker({ existingIds: new Set([1]) });

    const added = rowOf("Yamato");
    expect(added.className).toContain("ship-picker__row--added");
    expect(checkboxOf(added)!.disabled).toBe(true);
    expect(checkboxOf(added)!.checked).toBe(true);
    // No steppers outside duplicate mode.
    expect(added.querySelector(".ship-picker__qty")).toBeNull();

    // Pick the two free hulls and add.
    await clickRowBody(rowOf("Shimakaze"));
    await clickRowBody(rowOf("Moskva"));
    const [, addSelected] = footerButtons();
    expect(addSelected.textContent).toContain("(2)");
    addSelected.click();
    await nextTick();

    const emitted = wrapper.emitted("add") ?? [];
    expect(emitted).toHaveLength(1);
    const payload = emitted[0][0] as ShipInfo[];
    expect(payload.map((s) => s.shipId)).toEqual([2, 3]);
  });

  it("single-pick mode has no capacity ceiling", async () => {
    // Compare mode never caps (maxTotal omitted) — the ceiling guard below
    // is the duplicate mode's business; here just pin the unlimited default.
    await openPicker();
    await clickRowBody(rowOf("Yamato"));
    expect(checkboxOf(rowOf("Yamato"))!.checked).toBe(true);
  });

  it("add-all keeps checked rows in the batch (compare-mode pin)", async () => {
    // Regression pin: with a row checked, "Add All" must still cover EVERY
    // match — the checked ship rides along, nothing is silently dropped
    // and the button must not disable itself away.
    const wrapper = await openPicker({ existingIds: new Set([1]) });
    await clickRowBody(rowOf("Shimakaze"));

    const [addAll] = footerButtons();
    expect(addAll.disabled).toBe(false);
    addAll.click();
    await nextTick();
    const payload = (wrapper.emitted("add") ?? [])[0][0] as ShipInfo[];
    expect(payload.map((s) => s.shipId)).toEqual([2, 3]);
  });
});

describe("ShipPickerModal duplicate mode (tactics lineup)", () => {
  it("keeps an arranged hull selectable and steps its quantity", async () => {
    const wrapper = await openPicker({
      allowDuplicates: true,
      existingIds: new Set([1]),
      existingCount: 1,
      maxTotal: 12,
    });

    const yamato = rowOf("Yamato");
    // Present but NOT locked — a fleet may field the same hull again.
    expect(yamato.className).not.toContain("ship-picker__row--added");
    expect(checkboxOf(yamato)!.disabled).toBe(false);
    expect(yamato.querySelector(".ship-picker__qty")).toBeTruthy();

    // Row body click = +1, then the stepper + to 3.
    await clickRowBody(yamato);
    expect(qtyReadout(yamato)!.textContent).toBe("1");
    plusOf(yamato)!.click();
    await nextTick();
    plusOf(yamato)!.click();
    await nextTick();
    expect(qtyReadout(yamato)!.textContent).toBe("3");

    // Minus walks back down to 0 (row unpicked).
    minusOf(yamato)!.click();
    await nextTick();
    minusOf(yamato)!.click();
    await nextTick();
    expect(qtyReadout(yamato)!.textContent).toBe("1");

    // The add payload expands one entry per copy.
    const [, addSelected] = footerButtons();
    expect(addSelected.textContent).toContain("(1)");
    addSelected.click();
    await nextTick();
    const payload = (wrapper.emitted("add") ?? [])[0][0] as ShipInfo[];
    expect(payload.map((s) => s.shipId)).toEqual([1]);
  });

  it("caps the batch at the fleet budget (12 − arranged)", async () => {
    // Side already runs 10 hulls: 2 free slots across ALL rows.
    const wrapper = await openPicker({
      allowDuplicates: true,
      existingIds: new Set([1, 2]),
      existingCount: 10,
      maxTotal: 12,
    });

    expect(document.body.querySelector(".ship-picker__cap")?.textContent).toContain("10/12");

    const yamato = rowOf("Yamato");
    plusOf(yamato)!.click();
    await nextTick();
    plusOf(yamato)!.click();
    await nextTick();
    expect(qtyReadout(yamato)!.textContent).toBe("2");

    // Budget spent — every other row's + is dead, its checkbox greys out,
    // and a checkbox click on a fresh row cannot sneak a third hull in.
    const shimakaze = rowOf("Shimakaze");
    expect(plusOf(shimakaze)!.disabled).toBe(true);
    expect(checkboxOf(shimakaze)!.disabled).toBe(true);
    await clickRowBody(shimakaze);
    expect(checkboxOf(shimakaze)!.checked).toBe(false);

    const [, addSelected] = footerButtons();
    addSelected.click();
    await nextTick();
    const payload = (wrapper.emitted("add") ?? [])[0][0] as ShipInfo[];
    expect(payload).toHaveLength(2);
    expect(payload.every((s) => s.shipId === 1)).toBe(true);
  });

  it("fill-free-slots honors a stepped batch and tops up to the budget", async () => {
    // Side already runs 10 hulls: 2 free slots.
    const wrapper = await openPicker({
      allowDuplicates: true,
      existingIds: new Set([1]),
      existingCount: 10,
      maxTotal: 12,
    });

    // Step Yamato once, then fill: the batch survives (never silently
    // discarded) and the fill tops up exactly to the budget.
    await clickRowBody(rowOf("Yamato"));
    const [fillSlots] = footerButtons();
    fillSlots.click();
    await nextTick();
    const payload = (wrapper.emitted("add") ?? [])[0][0] as ShipInfo[];
    // Yamato (batch) + ONE more match (2 free slots total); ships already
    // arranged are never re-added by the fill.
    expect(payload.map((s) => s.shipId)).toEqual([1, 2]);
  });

  it("a shrinking budget trims the open batch (earliest picks survive)", async () => {
    const wrapper = await openPicker({ allowDuplicates: true, maxTotal: 12 });
    const yamato = rowOf("Yamato");
    const shimakaze = rowOf("Shimakaze");
    plusOf(yamato)!.click();
    await nextTick();
    plusOf(yamato)!.click();
    await nextTick();
    await clickRowBody(shimakaze);
    expect(qtyReadout(yamato)!.textContent).toBe("2");
    expect(qtyReadout(shimakaze)!.textContent).toBe("1");

    // The host side fills up elsewhere while the modal sits open (an
    // 11-hull import): 12 − 11 leaves ONE slot, the first picks win.
    await wrapper.setProps({ existingCount: 11 });
    await nextTick();
    await nextTick();
    expect(qtyReadout(yamato)!.textContent).toBe("1");
    expect(qtyReadout(shimakaze)!.textContent).toBe("0");
    expect(checkboxOf(shimakaze)!.checked).toBe(false);
  });

  it("reopening the modal starts a fresh batch", async () => {
    const wrapper = await openPicker({ allowDuplicates: true, maxTotal: 12 });
    await clickRowBody(rowOf("Yamato"));
    expect(qtyReadout(rowOf("Yamato"))!.textContent).toBe("1");

    await wrapper.setProps({ modelValue: false });
    await wrapper.setProps({ modelValue: true });
    await flushPromises();
    expect(qtyReadout(rowOf("Yamato"))!.textContent).toBe("0");
  });
});
