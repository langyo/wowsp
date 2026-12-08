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
 * The chip FACE contract rides here too: the tag is AppTag's (soft accent
 * while /tactics can board the map, quiet outline otherwise), and the
 * card's anchor is the triggering event's currentTarget — the chip face is
 * a component, so a template ref must never reach into another component's
 * internals.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";

const mocks = vi.hoisted(() => ({ routerPush: vi.fn() }));

vi.mock("vue-router", () => ({ useRouter: () => ({ push: mocks.routerPush }) }));

import { initLocaleMessages, setLocale } from "@/i18n";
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
  it("presses an analysable map through AppTag's soft accent face", () => {
    const wrapper = mount(MapNameTag, {
      props: { spaceId: ANALYSABLE_SPACE_IDS[0], lang: "" },
    });
    // The host class lands on AppTag's interactive button (the callers'
    // layout hook, and the button the card anchors against), never the
    // face span.
    const btn = wrapper.find("button.app-tag-btn.map-tag");
    expect(btn.exists()).toBe(true);
    const tag = btn.find("span.hk-tag");
    expect(tag.classes()).toContain("hk-tag-sm");
    expect(tag.classes()).toContain("app-tag");
    expect(tag.classes()).toContain("app-tag--accent");
    expect(tag.classes()).not.toContain("app-tag--outline");
  });

  it("renders a space /tactics cannot board as a plain, static tag", async () => {
    // No tactics board can host this id — the tag must not promise a jump.
    const wrapper = mount(MapNameTag, {
      props: { spaceId: "spaces/00_test_harbor", lang: "" },
    });
    expect(wrapper.find(".app-tag-btn").exists()).toBe(false);
    const tag = wrapper.find("span.map-tag.map-tag--plain");
    expect(tag.exists()).toBe(true);
    expect(tag.classes()).toContain("hk-tag-sm");
    expect(tag.classes()).toContain("app-tag--outline");
    expect(tag.classes()).toContain("app-tag--default");
    // A static tag has no hover card to float.
    await tag.trigger("pointerenter");
    vi.advanceTimersByTime(300);
    await flushPromises();
    expect(document.body.querySelector(".map-tag__card")).toBeNull();
  });

  it("jumps to the map's tactics board through AppTag's emitted click", async () => {
    // AppTag routes its click through the declared emit; this pin is the
    // regression guard for the jump's only path (the handler moved into the
    // attr bag the AppTag button now carries).
    const spaceId = ANALYSABLE_SPACE_IDS[0];
    const wrapper = mount(MapNameTag, { props: { spaceId, lang: "" } });
    await wrapper.find("button.app-tag-btn.map-tag").trigger("click");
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
    // The card content rides the panel: the bundled minimap art and the
    // tactics foot (the jump itself stays on the tag click).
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
    const btn = wrapper.find("button.app-tag-btn.map-tag");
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
