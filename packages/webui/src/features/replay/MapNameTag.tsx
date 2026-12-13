/**
 * Map-name tag — the shared "which map am I on" chip. The live battle head
 * and the replay-review header both render their map through this one
 * component so the three affordances behave identically everywhere: the
 * name resolves through the shared catalog (utils/mapNames); hovering (or
 * focusing) the tag floats a card previewing the map's bundled minimap art
 * — the same resource pool the /tactics board paints; clicking jumps
 * straight to that map's tactical plan (/tactics?map=<spaceId>).
 *
 * Spaces the tactics board cannot host (no bundled art: scenario / PvE
 * spaces, harbor docks) render as a plain, muted tag — named but not
 * clickable — so the interactive look only promises a jump that can land.
 *
 * The INTERACTIVE face is the STANDARD hikari ghost HkButton at the xs
 * rung, icon-only (2026-12-13 user direction: every CLICKABLE affordance
 * in the query surfaces is a normal-volume button — "标签取巧用图标按钮，
 * tooltip 保留"; the amber accent tag-in-a-bare-button face from the
 * 2026-12-12 pass is retired with that wave). Only the Map glyph rides
 * the button — the map NAME moved into the preview card (the "original
 * tooltip" surface, below), and the accessible name carries it
 * (aria-label). The PLAIN face (non-analysable) stays a LABEL: the
 * standard hikari HkTag default sm — named but not clickable, so it is
 * not button-ified (labels stay sm tags per the same direction). The
 * `.map-tag` host class stays as this component's identity hook (the
 * HOSTS position the tag with their own class — live-battle__map /
 * replay-view__map), plus it is the element the card anchors against
 * (the class rides the HkButton root: single root, fallthrough).
 *
 * The preview card rides hikari's HkPopover (issue #1736's hover-card
 * family — the recipe PostBattleIdentityCard / LiveShipMeta / HoloShipTooltip
 * share): the overlay-root teleport, measure-then-place with viewport
 * flip/clamp, the root DPI zoom's local space and the popup-registry z slot
 * are all the component's — the hand-rolled fixed-positioning pass this
 * module used to carry repeated exactly that math, and is retired. The host
 * keeps only the hover/focus intent: the 300ms arm (parity with the global
 * data-hint tooltip), the pointerleave/blur hides and the post-click focus
 * flash suppression.
 */
import { computed, defineComponent, onBeforeUnmount, ref, watch, type PropType } from "vue";
import { useRouter } from "vue-router";
import { ArrowUpRight, Map } from "@lucide/vue";
import { HkButton, HkPopover, HkTag } from "@celestia-island/hikari";

import { noteMapMinimapLoadError, resolveMapMinimapUrl } from "@/features/holographic/modelLoader";
import { t } from "@/i18n";
import { displayMapName } from "@/utils/mapNames";
import { isAnalysableSpace } from "@/utils/tacticsMaps";
import "./MapNameTag.scss";

/** Hover-show delay: parity with the global data-hint tooltip. */
const SHOW_DELAY_MS = 300;

export default defineComponent({
  name: "MapNameTag",
  /** The card rides HkPopover's teleported panel, so the render is a
   *  multi-root (host + popover) — Vue would skip attr fallthrough (with a
   *  dev warning per re-render), so callers' class is merged by hand below. */
  inheritAttrs: false,
  props: {
    /** Space id as each surface carries it, with or without a leading
     *  `spaces/` prefix — the shared resolver strips it either way. */
    spaceId: {
      type: String as PropType<string | null | undefined>,
      default: null,
    },
    /** Game-asset language for the official map name (the dataLanguage —
     *  callers hold it as a nullable ref, hence the widened type). */
    lang: {
      type: String as PropType<string | null | undefined>,
      default: "",
    },
  },
  setup(props, { attrs }) {
    const router = useRouter();
    // The card anchors to the pressed tag BUTTON, captured from the
    // triggering event (the button is the element this component owns —
    // a template ref must never reach into another component's internals).
    const anchorEl = ref<HTMLElement | null>(null);
    const open = ref(false);

    const cleanId = computed(() => props.spaceId?.replace(/^spaces\//, "") ?? null);
    /** The jump only promises what /tactics can board. */
    const analysable = computed(() => cleanId.value != null && isAnalysableSpace(cleanId.value));
    const name = computed(() => displayMapName(props.spaceId, props.lang ?? ""));
    const thumbUrl = computed(() => (cleanId.value != null ? resolveMapMinimapUrl(cleanId.value) : null));

    let showTimer: number | null = null;
    /** Last pointerdown timestamp — a click focuses the button, and the
     *  focus-show would flash the card for a frame on every jump (the
     *  global tooltip suppresses that the same way). */
    let pointerDownAt = -1e9;

    // A spaceId flip unmounts the interactive face (and the popover) with
    // NO pointerleave: open=true plus a detached anchor would survive the
    // swap and clamp a stale card into the viewport corner on remount
    // (HkPopover does not guard detached/zero-rect anchors — the vanished-
    // anchor check the old hand-rolled show() carried lives here now).
    watch(analysable, (ok) => {
      if (!ok) {
        hideNow();
        anchorEl.value = null;
      }
    });

    function clearShowTimer(): void {
      if (showTimer !== null) {
        window.clearTimeout(showTimer);
        showTimer = null;
      }
    }

    function hideNow(): void {
      clearShowTimer();
      open.value = false;
    }

    function scheduleShow(e: Event): void {
      clearShowTimer();
      // currentTarget is null after dispatch — capture the element inside
      // the handler: it is the card's anchor.
      const anchor = e.currentTarget as HTMLElement | null;
      if (!anchor) return;
      anchorEl.value = anchor;
      showTimer = window.setTimeout(() => {
        showTimer = null;
        if (!analysable.value || open.value) return;
        // The anchor left the DOM (or an ancestor hid it) mid-arm — its
        // rect collapses to 0x0 and HkPopover would clamp the card into
        // the viewport corner. The vanished-anchor check the old
        // hand-rolled show() carried lives here now.
        const r = anchorEl.value?.getBoundingClientRect();
        if (!r || (r.width === 0 && r.height === 0)) {
          anchorEl.value = null;
          return;
        }
        open.value = true;
      }, SHOW_DELAY_MS);
    }

    function openTactics(): void {
      if (cleanId.value == null || !analysable.value) return;
      hideNow();
      void router.push({ path: "/tactics", query: { map: cleanId.value } });
    }

    /** An anchored card must not drift or outlive its window — the family's
     *  scroll/blur hides (PostBattleIdentityCard's same calls); resize
     *  re-placement is HkPopover's own observer business. */
    function onScrollCapture(): void {
      hideNow();
    }
    function onWindowBlur(): void {
      hideNow();
    }
    document.addEventListener("scroll", onScrollCapture, true);
    window.addEventListener("blur", onWindowBlur);
    onBeforeUnmount(() => {
      hideNow();
      document.removeEventListener("scroll", onScrollCapture, true);
      window.removeEventListener("blur", onWindowBlur);
    });

    // The hover/focus wiring rides ONE spread bag, not named JSX props:
    // the bag keeps the native listeners together and spreads onto the
    // ghost button root — the element the caller's layout hook and the
    // card anchor both use.
    const interactWiring = {
      onPointerenter: scheduleShow,
      onPointerdown: () => (pointerDownAt = performance.now()),
      onPointerleave: hideNow,
      onFocus: (e: FocusEvent) => {
        if (performance.now() - pointerDownAt < 300) return;
        const anchor = e.currentTarget as HTMLElement | null;
        if (!anchor) return;
        clearShowTimer();
        anchorEl.value = anchor;
        open.value = true;
      },
      onBlur: hideNow,
    };

    // Callers pass their layout hook as class (live-battle__map and
    // replay-view__map only position the tag inside their header rows —
    // the face chrome is the component's own) — but the teleported panel
    // makes this a multi-root component, so Vue skips fallthrough entirely
    // and the class must be merged by hand (the AssetImage pattern). On
    // the interactive face the merged class rides the HkButton root (the
    // plain face keeps it on the HkTag span).
    return () => (
      <>
        {analysable.value ? (
          /* The icon-only ghost xs HkButton IS the interactive face
              (2026-12-13 user direction "标签取巧用图标按钮，tooltip 保留"):
              only the Map glyph rides the button, the aria-label carries
              the map name, and the wiring bag + jump land straight on its
              root (the .map-tag class rides along — single-root
              fallthrough). */
          <HkButton
            variant="ghost"
            size="xs"
            class={["map-tag", attrs.class]}
            ariaLabel={name.value}
            {...interactWiring}
            onClick={openTactics}
          >
            <Map size={13} />
          </HkButton>
        ) : (
          <HkTag variant="default" size="sm" class={["map-tag", "map-tag--plain", attrs.class]}>
            {{ icon: () => <Map size={13} />, default: () => name.value }}
          </HkTag>
        )}
        {analysable.value ? (
          <HkPopover
            class="map-tag__card"
            modelValue={open.value}
            onUpdate:modelValue={(v: boolean) => {
              if (!v) hideNow();
            }}
            anchorRef={anchorEl.value}
            placement="bottom-start"
            offset={8}
            backdrop={false}
            closeOnBackdrop={false}
            closeOnEscape={false}
            glass={false}
          >
            <div class="map-tag__card-body" role="tooltip">
              {/* The map name leads the card: the button is icon-only now
                  (2026-12-13 user direction), so the preview card — the
                  "original tooltip" surface — carries the name the old tag
                  face printed. */}
              <span class="map-tag__card-name">{name.value}</span>
              {thumbUrl.value ? (
                <img
                  class="map-tag__card-img"
                  src={thumbUrl.value}
                  alt=""
                  draggable={false}
                  onError={noteMapMinimapLoadError}
                />
              ) : null}
              <span class="map-tag__card-foot">
                {t("nav.tactics")}
                <ArrowUpRight size={12} />
              </span>
            </div>
          </HkPopover>
        ) : null}
      </>
    );
  },
});
