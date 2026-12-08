import { computed, defineComponent, ref, watch, type PropType, type VNode } from "vue";
import { Minus, Plus } from "@lucide/vue";

import {
  HkButton,
  HkCheckbox,
  HkIconButton,
  HkModal,
  HkScrollContainer,
  HkSearchInput,
  HkTag,
} from "@celestia-island/hikari";

import NationFlag from "@/components/base/NationFlag";
import FilterCategoryChip from "@/components/ships/FilterCategoryChip";
import TierRangeSelect, {
  TIER_MAX,
  TIER_MIN,
  tierRangeNarrowed,
  tierRangeText,
  type TierRange,
} from "@/components/ships/TierRangeSelect";
import {
  SHIP_SOURCES,
  shipSourcesOf,
  type ShipSource,
} from "@/utils/shipSources";
import { tierLabel } from "@/utils/shipCompare";
import { useEncyclopediaStore } from "@/stores/encyclopedia";
import { useLanguage } from "@/i18n/useLanguage";
import { nationNameFromDb } from "@/features/holographic/modelLoader";
import ShipTypeGlyph from "@/components/base/ShipTypeGlyph";
import { type ShipInfo } from "@/api";
import { t } from "@/i18n";
import "./ShipPickerModal.scss";

/** Render cap for the result list — a loose filter can match half the
 *  encyclopedia and the DOM (plus HkCheckbox instances) must stay small.
 *  The truncation is display-only: "add all" still covers every match. */
const RENDER_CAP = 150;

/**
 * Batch ship picker for the compare mode. Tier filters through the shared
 * corridor slider (TierRangeSelect — the same control 水表查询's filter bar
 * and the encyclopedia grid use); every other filter chip multi-selects
 * individually. Matching ships list as checkbox rows and land in the
 * compare table via the `add` event (payload = ShipInfo[]). The modal stays
 * open after adding — the parent owns the toast feedback.
 *
 * `existingIds` marks ships already in the compare list: their rows render
 * an "Added" tag with a checked + disabled checkbox and are excluded from
 * both add actions.
 *
 * `allowDuplicates` switches the modal into the tactics-lineup grammar: a
 * fleet may field the same hull several times, so already-present rows stay
 * selectable and every row gains a +/- quantity stepper (hikari HkIconButtons
 * around a numeric readout). `maxTotal` + `existingCount` carry the host's
 * fleet budget (12 per side minus what is already arranged): the steppers
 * clamp the batch against the free slots and a readout line above the list
 * states what is left. The `add` payload then repeats a ShipInfo once per
 * requested copy — the lineup editor materializes each into its own hull
 * entry.
 *
 * Clone hygiene is deliberately split in two: bracketed copy/event ships
 * ("[TS] Yamato") are hidden store-wide by the encyclopedia store's
 * `displayShips`, while "X2" WG data clones (蒙大拿2) whose base "X" also
 * exists are filtered in THIS modal only — the grid keeps showing them.
 */
export default defineComponent({
  name: "ShipPickerModal",
  props: {
    modelValue: { type: Boolean, default: false },
    /** ShipIds already in the parent's compare list. */
    existingIds: {
      type: Object as PropType<Set<number>>,
      default: () => new Set<number>(),
    },
    /** Duplicate mode (the tactics lineup): already-present hulls stay
     *  selectable and rows carry quantity steppers. */
    allowDuplicates: { type: Boolean, default: false },
    /** Entries already on the parent's list as a COUNT (duplicates counted);
     *  omitted falls back to existingIds.size. Feeds the fleet budget. */
    existingCount: { type: Number, default: undefined },
    /** Hard ceiling for existing + selected ships (12 per lineup side).
     *  Omitted = unbounded (the compare list never caps). */
    maxTotal: { type: Number, default: undefined },
  },
  emits: {
    "update:modelValue": (_v: boolean) => true,
    add: (_ships: ShipInfo[]) => true,
  },
  setup(props, { emit }) {
    const encyclopedia = useEncyclopediaStore();

    // ── filters (same matching semantics as the grid view) ────────────
    // Type/nation selections are string sets so they feed the
    // FilterCategoryChip props unchanged; tier is the corridor slider.
    const searchText = ref("");
    const tierRange = ref<TierRange>([TIER_MIN, TIER_MAX]);
    const selectedTypes = ref<Set<string>>(new Set());
    const selectedNations = ref<Set<string>>(new Set());
    const selectedSources = ref<Set<string>>(new Set());
    /** ShipId → requested copies. Duplicate mode steps this through the row
     *  steppers; single-pick mode only ever stores 1. */
    const picked = ref<Map<number, number>>(new Map());
    // Which category's popup is open — one at a time, owned here so opening
    // one chip closes the others (mirrors ShipFilterBar's single-open row).
    const openCat = ref<string | null>(null);

    // ── fleet budget (duplicate mode) ───────────────────────────────────
    // The host's free slots: maxTotal minus what is already arranged.
    // Infinity when uncapped — every clamp below passes straight through.
    const existingTotal = computed(() => props.existingCount ?? props.existingIds.size);
    const budget = computed(() =>
      props.maxTotal != null ? Math.max(0, props.maxTotal - existingTotal.value) : Infinity,
    );

    function qtyOf(shipId: number): number {
      return picked.value.get(shipId) ?? 0;
    }

    const selectedTotal = computed(() => {
      let total = 0;
      for (const n of picked.value.values()) total += n;
      return total;
    });

    /** Free slots left in the batch — drives every stepper's + guard. */
    const roomLeft = computed(() => budget.value - selectedTotal.value);

    /** Set one row's quantity (0 unpicks the row). Clamped against the
     *  OTHER rows' share of the budget, so the batch as a whole never
     *  exceeds the host's free slots. */
    function setQty(shipId: number, qty: number): void {
      const current = qtyOf(shipId);
      const clamped = Math.max(0, Math.min(Math.floor(qty), current + roomLeft.value));
      const next = new Map(picked.value);
      if (clamped <= 0) next.delete(shipId);
      else next.set(shipId, clamped);
      picked.value = next;
    }

    /** Checked ships resolvable to ShipInfo — EXPANDED to one entry per
     *  requested copy, so the `add` payload length IS the fleet delta. */
    const checkedShips = computed(() => {
      const out: ShipInfo[] = [];
      for (const [id, n] of picked.value) {
        const ship = encyclopedia.byId.get(id);
        if (ship == null) continue;
        for (let i = 0; i < n; i++) out.push(ship);
      }
      return out;
    });

    function toggleSet<T>(set: Set<T>, value: T): Set<T> {
      const next = new Set(set);
      if (next.has(value)) next.delete(value);
      else next.add(value);
      return next;
    }

    function nationLabel(code: string): string {
      // Nation display names follow the 素材翻译 setting, same as the grid.
      return (
        nationNameFromDb(code, useLanguage().dataLanguage.value) ??
        (t(`ships.nation.${code}`, {}) || code)
      );
    }

    function typeLabel(code: string): string {
      return t(`ships.type.${code}`, {}) || code;
    }

    /** Option icons match the 水表 bar's popups: the mask-inked class
     *  silhouette (ShipTypeGlyph) for ship types, the nation flag for
     *  nations (NationFlag swaps to a letter badge when the asset is
     *  missing). */
    function typeOptionIcon(code: string): VNode {
      return <ShipTypeGlyph type={code} />;
    }

    function nationOptionIcon(code: string): VNode {
      return <NationFlag nation={code} label={nationLabel(code)} variant="flag" size="sm" />;
    }

    // Chip option lists — derived from the store so a realm switch re-derives
    // them; canonical order matches the old checkbox rows.
    const typeOptions = computed(() => encyclopedia.types.map((tp) => ({ value: tp, label: typeLabel(tp) })));
    const nationOptions = computed(() => encyclopedia.nations.map((n) => ({ value: n, label: nationLabel(n) })));
    const sourceOptions = computed(() =>
      SHIP_SOURCES.map((src) => ({ value: src, label: t(`ships.filter.source_${src}`) })),
    );

    /** Names that exist WITHOUT the trailing "2" — a "X2" ship whose base "X"
     *  is also a ship is a WG data clone ("蒙大拿2"). Matching on the base's
     *  existence keeps legitimate digit-suffixed names (T-22, Z-42) visible. */
    const cloneBases = computed(() => {
      const names = new Set<string>();
      for (const s of encyclopedia.displayShips) names.add(encyclopedia.shipDisplayName(s));
      return names;
    });

    const filteredShips = computed(() => {
      const q = searchText.value.trim().toLowerCase();
      return encyclopedia.displayShips.filter((s) => {
        if (tierRangeNarrowed(tierRange.value) && (s.tier < tierRange.value[0] || s.tier > tierRange.value[1]))
          return false;
        if (selectedNations.value.size > 0 && !selectedNations.value.has(s.nation)) return false;
        if (selectedTypes.value.size > 0 && !selectedTypes.value.has(s.type)) return false;
        // Sources are additive sets (a coal ship can also be a gold
        // premium): a selection matches when ANY picked tag is present.
        if (selectedSources.value.size > 0) {
          const sources = shipSourcesOf(s);
          let hit = false;
          for (const src of selectedSources.value) {
            if (sources.has(src as ShipSource)) {
              hit = true;
              break;
            }
          }
          if (!hit) return false;
        }
        if (q && !s.name.toLowerCase().includes(q) && !encyclopedia.shipDisplayName(s).toLowerCase().includes(q)) return false;
        // Cheap checks first — the clone match only runs for survivors.
        const bare = encyclopedia.shipDisplayName(s);
        if (bare.endsWith("2") && cloneBases.value.has(bare.slice(0, -1))) return false;
        return true;
      });
    });

    const renderedShips = computed(() => filteredShips.value.slice(0, RENDER_CAP));
    const isTruncated = computed(() => filteredShips.value.length > RENDER_CAP);

    /** The "add all" / "fill free slots" payload. Compare mode keeps the
     *  pre-duplicate semantics VERBATIM: every match not already in the
     *  list, checked rows included (their picks ride along in the batch).
     *  Duplicate mode: the steppers' batch FIRST (never silently
     *  discarded), then one copy of each remaining match, the whole thing
     *  clamped to the fleet budget so a fill can never overrun the side. */
    const addableShips = computed(() => {
      const notArranged = filteredShips.value.filter((s) => !props.existingIds.has(s.shipId));
      if (!props.allowDuplicates) return notArranged;
      const fill = notArranged.filter((s) => qtyOf(s.shipId) === 0);
      const base = [...checkedShips.value, ...fill];
      // The slice runs over the WHOLE budget (batch + fill together), not
      // the post-batch remainder — the batch is already inside `base`.
      return budget.value === Infinity ? base : base.slice(0, budget.value);
    });

    function toggle(shipId: number) {
      setQty(shipId, qtyOf(shipId) > 0 ? 0 : 1);
    }

    // Fresh selection every time the modal opens.
    watch(
      () => props.modelValue,
      (open) => {
        if (open) {
          picked.value = new Map();
          // No popup should survive a close/reopen either.
          openCat.value = null;
        }
      },
    );

    /** The host's budget can shrink while the modal sits open (a parallel
     *  add elsewhere, an import) — trim the batch to what still fits,
     *  earliest picks surviving. */
    watch(budget, () => {
      if (selectedTotal.value <= budget.value) return;
      let take = budget.value;
      const next = new Map<number, number>();
      for (const [id, n] of picked.value) {
        if (take <= 0) break;
        const keep = Math.min(n, take);
        next.set(id, keep);
        take -= keep;
      }
      picked.value = next;
    });

    /** Emit the payload and clear the selection; leave the modal open so a
     *  batch can be built incrementally — the parent toasts the result. */
    function emitAdd(ships: ShipInfo[]) {
      if (ships.length === 0) return;
      emit("add", ships);
      picked.value = new Map();
    }

    // Buttons live in HkModal's named footer slot (a right-aligned strip
    // OUTSIDE the scroll body) — inside the default slot the footer used to
    // get clipped by .hk-modal-body's overflow when the list grew tall.
    return () => (
      <HkModal
        modelValue={props.modelValue}
        onUpdate:modelValue={(v: boolean) => emit("update:modelValue", v)}
        title={t("ships.compare.addShips")}
        width="40rem"
      >
        {{
          default: () => (
            <div class="ship-picker">
              {/* Filter toolbar mirrors the 水表查询 bar: collapsed category
                  chips (single-open, state owned here) + a stretching search
                  on the same row. Type options lead with the white silhouette
                  and nation options with the flag, matching the 水表 popups;
                  the nation strip pans one line, so its popup names the
                  gesture like the 水表 nation popup does. The last chip opens
                  leftwards so its popup never escapes the modal edge. */}
              <div class="ship-picker__toolbar">
                {/* Tier is the shared corridor slider (TierRangeSelect), not
                    an option set: the chip hosts it in bare mode with the
                    corridor as its label — the same control the 水表 bar and
                    the encyclopedia grid use. */}
                <FilterCategoryChip
                  title={t("ships.filter.tierTitle")}
                  allLabel={t("ships.filter.tierAll")}
                  bare
                  label={tierRangeText(tierRange.value[0], tierRange.value[1]) ?? t("ships.filter.tierAll")}
                  engaged={tierRangeNarrowed(tierRange.value)}
                  open={openCat.value === "tier"}
                  onUpdate:open={(v: boolean) => (openCat.value = v ? "tier" : null)}
                  hint={t("ships.filter.tierRangeHint")}
                >
                  <TierRangeSelect
                    modelValue={tierRange.value}
                    onUpdate:modelValue={(v: TierRange) => (tierRange.value = v)}
                  />
                </FilterCategoryChip>
                <FilterCategoryChip
                  title={t("ships.filter.typeTitle")}
                  allLabel={t("ships.filter.typeAll")}
                  options={typeOptions.value}
                  selected={selectedTypes.value}
                  open={openCat.value === "type"}
                  onUpdate:open={(v: boolean) => (openCat.value = v ? "type" : null)}
                  onToggle={(v: string) => (selectedTypes.value = toggleSet(selectedTypes.value, v))}
                  onAll={() => (selectedTypes.value = new Set())}
                  renderOptionIcon={typeOptionIcon}
                />
                <FilterCategoryChip
                  title={t("ships.filter.nationTitle")}
                  allLabel={t("ships.filter.nationAll")}
                  options={nationOptions.value}
                  selected={selectedNations.value}
                  open={openCat.value === "nation"}
                  onUpdate:open={(v: boolean) => (openCat.value = v ? "nation" : null)}
                  onToggle={(v: string) => (selectedNations.value = toggleSet(selectedNations.value, v))}
                  onAll={() => (selectedNations.value = new Set())}
                  renderOptionIcon={nationOptionIcon}
                />
                <FilterCategoryChip
                  title={t("ships.filter.sourceTitle")}
                  allLabel={t("ships.filter.sourceAll")}
                  options={sourceOptions.value}
                  selected={selectedSources.value}
                  open={openCat.value === "source"}
                  onUpdate:open={(v: boolean) => (openCat.value = v ? "source" : null)}
                  onToggle={(v: string) => (selectedSources.value = toggleSet(selectedSources.value, v))}
                  onAll={() => (selectedSources.value = new Set())}
                  edge
                >
                  {/* Scroll-hint line ahead of the default multi-select hint,
                      same pair of lines as the 水表 nation popup (the phone
                      sheet hides it via the shared SCSS). */}
                  <div class="ship-filter-bar__pop-hint ship-filter-bar__scroll-hint">
                    {t("ships.filter.nationScrollHint")}
                  </div>
                </FilterCategoryChip>
                <HkSearchInput
                  class="ship-picker__search"
                  size="sm"
                  modelValue={searchText.value}
                  onUpdate:modelValue={(v: string) => (searchText.value = v)}
                  placeholder={t("ships.search")}
                />
              </div>

              {/* Fleet-budget readout (duplicate mode): what the host side
                  still has room for, live against the batch being built. */}
              {props.maxTotal != null ? (
                <p class="ship-picker__cap">
                  {t("ships.compare.capHint", {
                    used: existingTotal.value,
                    max: props.maxTotal,
                    left: Math.max(0, roomLeft.value),
                  })}
                </p>
              ) : null}

              {/* Result list scrolls through hikari's scroll container
                  (overlay thumb on the list's right edge). */}
              <HkScrollContainer class="ship-picker__list">
                <div class="ship-picker__list-inner">
                {filteredShips.value.length === 0 ? (
                  <p class="ship-picker__empty">{t("ships.empty")}</p>
                ) : (
                  renderedShips.value.map((s) => {
                    const already = props.existingIds.has(s.shipId);
                    const qty = qtyOf(s.shipId);
                    // One display-name lookup per row (it feeds the name span
                    // AND both stepper labels below).
                    const displayName = encyclopedia.shipDisplayName(s);
                    // Locked = the compare list's already-added row (its
                    // checkbox pins on and the row stops reacting). Duplicate
                    // mode NEVER locks: an arranged hull may field again.
                    const locked = already && !props.allowDuplicates;
                    return (
                      <div
                        key={s.shipId}
                        class={["ship-picker__row", locked ? "ship-picker__row--added" : ""]}
                        onClick={locked ? undefined : (e) => {
                          // Clicks landing on the checkbox toggle via its own
                          // emit and on the stepper's own buttons; the row
                          // handler skips both so they never cancel each
                          // other out.
                          if ((e.target as HTMLElement).closest(".hk-checkbox, .ship-picker__qty")) return;
                          toggle(s.shipId);
                        }}
                      >
                        <HkCheckbox
                          size="sm"
                          modelValue={locked || qty > 0}
                          // Budget spent: an unpicked row can no longer take
                          // even its first copy — grey the box instead of a
                          // click that silently does nothing.
                          disabled={locked || (props.allowDuplicates && qty <= 0 && roomLeft.value <= 0)}
                          onUpdate:modelValue={() => toggle(s.shipId)}
                        />
                        <HkTag variant="primary" size="sm">{tierLabel(s.tier)}</HkTag>
                        <span class="ship-picker__name">{displayName}</span>
                        {already ? (
                          <HkTag variant="info" size="sm">{t("ships.compare.added")}</HkTag>
                        ) : null}
                        <HkTag variant="default" size="sm">{typeLabel(s.type)}</HkTag>
                        <NationFlag nation={s.nation} label={nationLabel(s.nation)} variant="flag" size="sm" />
                        {props.allowDuplicates ? (
                          // Quantity stepper — hikari icon buttons around a
                          // numeric readout. − removes copies (0 unpicks the
                          // row), + adds while the fleet budget holds.
                          <div
                            class={["ship-picker__qty", qty > 0 ? "ship-picker__qty--active" : ""]}
                            onClick={(e: MouseEvent) => e.stopPropagation()}
                          >
                            <HkIconButton
                              size={24}
                              data-qty="dec"
                              disabled={qty <= 0}
                              aria-label={t("ships.compare.qtyLess", { name: displayName })}
                              data-hint={t("ships.compare.qtyLess", { name: displayName })}
                              onClick={() => setQty(s.shipId, qty - 1)}
                            >
                              <Minus size={13} />
                            </HkIconButton>
                            <span class="ship-picker__qty-value">{qty}</span>
                            <HkIconButton
                              size={24}
                              data-qty="inc"
                              disabled={roomLeft.value <= 0}
                              aria-label={t("ships.compare.qtyMore", { name: displayName })}
                              data-hint={t("ships.compare.qtyMore", { name: displayName })}
                              onClick={() => setQty(s.shipId, qty + 1)}
                            >
                              <Plus size={13} />
                            </HkIconButton>
                          </div>
                        ) : null}
                      </div>
                    );
                  })
                )}
                </div>
              </HkScrollContainer>
              {isTruncated.value ? (
                <p class="ship-picker__truncated">
                  {t("ships.compare.showing", {
                    shown: renderedShips.value.length,
                    total: filteredShips.value.length,
                  })}
                </p>
              ) : null}
            </div>
          ),
          footer: () => (
            <>
              <HkButton
                variant="secondary"
                size="sm"
                disabled={addableShips.value.length === 0}
                onClick={() => emitAdd(addableShips.value)}
              >
                {t(props.allowDuplicates ? "ships.compare.fillSlots" : "ships.compare.addAll")}
              </HkButton>
              <HkButton
                size="sm"
                disabled={checkedShips.value.length === 0}
                onClick={() => emitAdd(checkedShips.value)}
              >
                {t("ships.compare.addSelected", { n: checkedShips.value.length })}
              </HkButton>
            </>
          ),
        }}
      </HkModal>
    );
  },
});
