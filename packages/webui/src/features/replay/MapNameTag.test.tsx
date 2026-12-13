/**
 * Tests for the replay view's map-name tag hover card, now hosted by
 * hikari HkPopover (issue #1736's hover-card family — the recipe
 * PostBattleIdentityCard / LiveShipMeta / HoloShipTooltip share):
 * placement, viewport flip/clamping and the root DPI zoom's local space
 * are HkPopover's own business (covered by hikari's anchored/rootzoom
 * suites), so these tests pin the HOST choreography (the 300ms arm delay,
 * the post-click focus-flash suppression, the non-analysable tag never
 * floating a card) and the card's content contract (minimap art + tactics
 * foot) riding the teleported panel.
 *
 * The FACE contract rides here too: the interactive face is the STANDARD
 * hikari ghost HkButton at the xs rung, icon-only (2026-12-13 user
 * direction "标签取巧用图标按钮，tooltip 保留" — every clickable affordance
 * in the query surfaces is a normal-volume button; the sm accent tag in a
 * bare button retired with that wave, and the map name it printed moved
 * into the preview card), while the non-analysable face stays a plain
 * HkTag sm label. The card's anchor is the triggering event's
 * currentTarget — the button is the element the component owns, so a
 * template ref must never reach into another component's internals.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";

const mocks = vi.hoisted(() => ({ routerPush: vi.fn() }));

vi.mock("vue-router", () => ({ useRouter: () => ({ push: mocks.routerPush }) }));

import { initLocaleMessages, setLocale } from "@/i18n";
import { displayMapName } from "@/utils/mapNames";
import { ANALYSABLE_SPACE_IDS } from "@/utils/tacticsMaps";
import MapNameTag from "./MapNameTag";

enableAutoUnmount(afterEach);

beforeAll(async () => {
  await initLocaleMessages();
  await setLocale("en-US");
});

beforeEach(() => {
  vi.useFakeTimers();
  mocks.routerPush.mockClear();
  // happy-dom returns a zero rect; the arm-time vanished-anchor guard
  // would treat the mounted tag as detached and never open the card. The
  // stub also lets HkPopover's placement math see a real anchor box.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 120,
    height: 20,
    top: 10,
    left: 10,
    right: 130,
    bottom: 30,
    x: 10,
    y: 10,
    toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

/** The card panel: HkPopover teleports it into the overlay root under
 *  <body>; the skin class lands on the panel itself. */
function cardPanel(): HTMLElement | null {
  return document.body.querySelector<HTMLElement>(".hk-popover-panel.map-tag__card");
}

async function openCard() {
  const wrapper = mount(MapNameTag, {
    props: { spaceId: ANALYSABLE_SPACE_IDS[0], lang: "" },
  });
  await wrapper.find(".map-tag").trigger("pointerenter");
  await vi.advanceTimersByTimeAsync(320); // the hover-show delay + margin
  await nextTick();
  await nextTick();
  return wrapper;
}

describe("MapNameTag faces", () => {
  it("presses an analysable map through the icon-only ghost xs HkButton", () => {
    const wrapper = mount(MapNameTag, {
      props: { spaceId: ANALYSABLE_SPACE_IDS[0], lang: "" },
    });
    // The interactive face is the standard ghost xs HkButton (2026-12-13
    // user direction): hikari's own button anatomy, normal volume, and
    // the host class rides the button root (layout hook + card anchor).
    const btn = wrapper.find("button.map-tag");
    expect(btn.exists()).toBe(true);
    expect(btn.classes()).toContain("hk-btn-ghost");
    expect(btn.classes()).toContain("hk-btn-xs");
    // Icon-only: NO text rides the button — the map name moved into the
    // preview card, and the accessible name carries it instead.
    expect(btn.text()).toBe("");
    expect(btn.attributes("aria-label")).toBe(displayMapName(ANALYSABLE_SPACE_IDS[0], ""));
    // No tag face rides the trigger anymore.
    expect(btn.find("span.hk-tag").exists()).toBe(false);
  });

  it("renders a space /tactics cannot board as a plain, static tag", async () => {
    // No tactics board can host this id — the tag must not promise a jump.
    const wrapper = mount(MapNameTag, {
      props: { spaceId: "spaces/00_test_harbor", lang: "" },
    });
    expect(wrapper.find("button.map-tag").exists()).toBe(false);
    const tag = wrapper.find("span.map-tag.map-tag--plain");
    expect(tag.exists()).toBe(true);
    expect(tag.classes()).toContain("hk-tag-sm");
    expect(tag.classes()).toContain("hk-tag-default");
    expect(tag.classes().some((c) => c.startsWith("app-tag"))).toBe(false);
    // A static tag has no hover card to float.
    await tag.trigger("pointerenter");
    vi.advanceTimersByTime(300);
    await flushPromises();
    expect(document.body.querySelector(".map-tag__card")).toBeNull();
  });

  it("jumps to the map's tactics board through the ghost button's click", async () => {
    // The click rides the ghost xs HkButton; this pin is the regression
    // guard for the jump's only path (the handler moved into the attr bag
    // the button carries).
    const spaceId = ANALYSABLE_SPACE_IDS[0];
    const wrapper = mount(MapNameTag, { props: { spaceId, lang: "" } });
    await wrapper.find("button.map-tag").trigger("click");
    expect(mocks.routerPush).toHaveBeenCalledExactlyOnceWith({
      path: "/tactics",
      query: { map: spaceId.replace(/^spaces\//, "") },
    });
  });

  it("keeps a non-analysable space inert on click", async () => {
    const wrapper = mount(MapNameTag, {
      props: { spaceId: "spaces/00_test_harbor", lang: "" },
    });
    await wrapper.find("span.map-tag").trigger("click");
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });
});

describe("MapNameTag hover card (HkPopover)", () => {
  it("floats the preview card through the teleported panel after the arm delay", async () => {
    const wrapper = await openCard();
    const card = cardPanel();
    expect(card).not.toBeNull();
    // The card content rides the panel: the map NAME (moved here when the
    // button went icon-only — 2026-12-13 user direction), the bundled
    // minimap art and the tactics foot (the jump itself stays on the
    // button click).
    const name = card!.querySelector(".map-tag__card-name");
    expect(name).not.toBeNull();
    expect(name!.textContent).toBe(displayMapName(ANALYSABLE_SPACE_IDS[0], ""));
    expect(card!.querySelector(".map-tag__card-img")).not.toBeNull();
    expect(card!.querySelector(".map-tag__card-foot")).not.toBeNull();
    wrapper.unmount();
  });

  it("hides the card on pointerleave", async () => {
    const wrapper = await openCard();
    expect(cardPanel()).not.toBeNull();
    await wrapper.find(".map-tag").trigger("pointerleave");
    await vi.advanceTimersByTimeAsync(50);
    expect(cardPanel()).toBeNull();
    wrapper.unmount();
  });

  it("suppresses the focus-show flash a jump click would cause", async () => {
    const wrapper = mount(MapNameTag, {
      props: { spaceId: ANALYSABLE_SPACE_IDS[0], lang: "" },
    });
    const btn = wrapper.find("button.map-tag");
    await btn.trigger("pointerdown");
    // The click focuses the button — the focus-show must not flash the
    // card right before the router leaves the view.
    await btn.trigger("focus");
    await vi.advanceTimersByTimeAsync(50);
    expect(cardPanel()).toBeNull();
    wrapper.unmount();
  });

  it("re-opens cleanly after a scroll hide on a stationary pointer", async () => {
    const wrapper = await openCard();
    expect(cardPanel()).not.toBeNull();
    // Any scroll closes (the family's drift guard)…
    document.dispatchEvent(new Event("scroll", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(50);
    expect(cardPanel()).toBeNull();
    // …and a fresh hover re-arms against the same anchor.
    await wrapper.find(".map-tag").trigger("pointerenter");
    await vi.advanceTimersByTimeAsync(320);
    await nextTick();
    expect(cardPanel()).not.toBeNull();
    wrapper.unmount();
  });
});
