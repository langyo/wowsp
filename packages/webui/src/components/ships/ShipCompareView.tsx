import { computed, defineComponent, ref, watch } from "vue";
import { X } from "@lucide/vue";

import {
  HkButton,
  HkEmptyState,
  HkIconButton,
  HkScrollContainer,
  HkTable,
  HkTableRowSpanField,
  HkTag,
  HkTabs,
  useToast,
} from "@celestia-island/hikari";

import { api } from "@/api";
import { useConfigStore } from "@/stores/config";
import { useGameStatusStore } from "@/stores/gameStatus";
import { shipCompareFits, type CompareShipFit } from "@/utils/shipCompareFits";

import NationFlag from "@/components/base/NationFlag";
import ShipPickerModal from "@/components/ships/ShipPickerModal";
import {
  COMPARE_GROUPS,
  groupApplies,
  tierLabel,
  type CompareColumn,
  type CompareProfile,
} from "@/utils/shipCompare";
import { useAccountStore } from "@/stores/account";
import { useEncyclopediaStore } from "@/stores/encyclopedia";
import { useShipsUiStore } from "@/stores/shipsUi";
import { useLanguage } from "@/i18n/useLanguage";
import { nationNameFromDb } from "@/features/holographic/modelLoader";
import { type ShipInfo } from "@/api";
import { t } from "@/i18n";
import "./ShipCompareView.scss";

/** The toolbar armament filter's axis: everything / the stock
 *  (白板) configuration / the fully-upgraded configuration. */
type ArmamentFilter = "all" | "stock" | "top";

/**
 * Batch ship comparison (浩舰-style). A per-realm list of shipIds (persisted
 * to localStorage) renders as a single table with sticky identity columns
 * (remove / tier / name) on the left and one stat group at a time — picked
 * via the segmented tab strip — across the top.
 *
 * Ships are added through ShipPickerModal; the list dedupes and grows
 * unbounded. Ids the current branch source cannot resolve (the other
 * client's exclusive ships, retired hulls) persist but hide from the
 * table until they resolve again. Stat groups a hull can never carry
 * (no tubes, no ASW, no aircraft) collapse into one gray
 * "not applicable" cell instead of bare "—" gaps.
 *
 * Armament beyond the baseline: every weapon fit enumerates as an indented
 * sub-row (stock hull modules, alternate firing mode, torpedo alternates,
 * the ASW airstrike) and every embarked airframe as its own row grouped by
 * role — the aircraft group's identity row collapses into a "n aircraft
 * types" summary cell. Each row tags its configuration (白板/升级 chip);
 * the toolbar's armament filter (显示全部 / 只看基础武备 / 只看升级武备)
 * narrows the table to one configuration, with the identity row itself
 * stepping down to the stock fit's values under the base filter.
 */
export default defineComponent({
  name: "ShipCompareView",
  setup() {
    const encyclopedia = useEncyclopediaStore();
    const accounts = useAccountStore();
    const toast = useToast();
    const config = useConfigStore();
    const gameStatus = useGameStatusStore();
    // The branch source this view renders under — the compare set's slice
    // realm follows it (the two clients share ids but diverged data).
    const shipsUi = useShipsUiStore();
    const shipIds = ref<number[]>([]);
    const pickerOpen = ref(false);
    const groupKey = ref(COMPARE_GROUPS[0].key);
    const armamentFilter = ref<ArmamentFilter>("all");
    const activeGroup = computed(
      () => COMPARE_GROUPS.find((g) => g.key === groupKey.value) ?? COMPARE_GROUPS[0],
    );

    // ── per-realm persistence ──────────────────────────────────────────
    function storageKey(): string {
      return `wowsp-ship-compare-${accounts.activeRealm}`;
    }

    function loadPersisted() {
      try {
        const raw = localStorage.getItem(storageKey());
        const parsed = raw ? JSON.parse(raw) : [];
        shipIds.value = Array.isArray(parsed)
          ? parsed.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
          : [];
      } catch {
        // Corrupt payload — start clean rather than bricking the view.
        shipIds.value = [];
      }
    }
    loadPersisted();

    // Persist the full id list verbatim. Ids the current branch source
    // cannot resolve — the other client's exclusive ships while its side
    // of the WG/Lesta switch is off, retired hulls — only hide from the
    // table (the `ships` computed drops unresolvable ids at render), so
    // flipping the source back re-lights them instead of losing the
    // picks; a data realm switch swaps in that realm's own list.
    watch(
      () => [...shipIds.value],
      () => {
        try {
          localStorage.setItem(storageKey(), JSON.stringify(shipIds.value));
        } catch {
          // Storage full/blocked — compare keeps working in-memory.
        }
      },
    );
    watch(() => accounts.activeRealm, loadPersisted);

    const ships = computed(() =>
      shipIds.value
        .map((id) => encyclopedia.byId.get(id))
        .filter((s): s is ShipInfo => s != null),
    );

    function removeShip(shipId: number) {
      shipIds.value = shipIds.value.filter((id) => id !== shipId);
    }

    /** Dedupe against the current list and append everything new (no cap);
     *  plain adds toast info, a no-op stays silent. */
    function addShips(list: ShipInfo[]) {
      const seen = new Set(shipIds.value);
      let addedCount = 0;
      for (const s of list) {
        if (seen.has(s.shipId)) continue;
        shipIds.value.push(s.shipId);
        seen.add(s.shipId);
        addedCount += 1;
      }

      if (addedCount > 0) {
        toast.info(t("ships.compare.addedToast", { n: addedCount }));
      }
    }

    // ── per-ship GameParams (weapon-fit variants) ───────────────────────
    // The baseline row reads the WG default_profile (fully-upgraded ship,
    // standard ammo). Weapon-fit sub-rows (alternate firing mode, stock
    // hull fits, researchable torpedo alternates) and the ASW airstrike
    // need the per-ship GameParams slice — fetched lazily per compared
    // hull, the same resolve-set discipline the lineup editor uses.
    // Failures (no install, web build, slice-less hulls) simply leave a
    // ship at its baseline row; the AIRCRAFT rows survive it (the baked
    // squadron seed answers offline).
    const gameRoot = computed(
      () => config.activeInstall?.path ?? gameStatus.process.matchedInstall?.path ?? "",
    );
    const gameparamsByShip = ref(new Map<number, unknown>());
    const gameparamsPending = new Set<number>();

    function loadGameparams(): void {
      const root = gameRoot.value;
      if (!root) return;
      for (const s of ships.value) {
        if (gameparamsByShip.value.has(s.shipId) || gameparamsPending.has(s.shipId)) continue;
        gameparamsPending.add(s.shipId);
        api
          .getShipGameparams(s.shipId, root, shipsUi.treeRealm)
          .then((gp) => {
            const next = new Map(gameparamsByShip.value);
            next.set(s.shipId, gp);
            gameparamsByShip.value = next;
          })
          .catch(() => {
            // no slice for this hull — the baseline row stays alone
          });
      }
    }
    watch([ships, gameRoot], loadGameparams, { immediate: true });

    const fitsByShip = computed(() => {
      const out = new Map<number, CompareShipFit[]>();
      for (const s of ships.value) {
        const gp = gameparamsByShip.value.get(s.shipId);
        out.set(
          s.shipId,
          shipCompareFits(s.defaultProfile as CompareProfile | null, s.nation, gp, s.shipId),
        );
      }
      return out;
    });


    function nationLabel(code: string): string {
      // Nation display names follow the 素材翻译 setting, same as the grid.
      return (
        nationNameFromDb(code, useLanguage().dataLanguage.value) ??
        (t(`ships.nation.${code}`, {}) || code)
      );
    }

   /* HkTable migration: flatten the compare data into the component's
      row/column model (hikari 0.55.581). The business logic (applies,
      stockOverride, visibleFits) is unchanged; only the rendering
      layer moves from the raw <table> to HkTable. HkTable renders
      sticky identity columns via Column.sticky and collapses the
      not-applicable / aircraft-summary rows into span rows via
       HkTableRowSpanField — the raw <td colspan> layout retires.
       Deleting HkTableRowSpanField reddens the span-row test;
       reverting Column.sticky never produces data-sticky cells. */
    const tableColumns = computed(() => {
      const group = activeGroup.value;
      return [
       // Removing Column.sticky always loses the frozen identity block:
       // the render test catches it (data-sticky disappears).
        { key: "__remove", title: "", sticky: "start" as const, width: "48px" },
        { key: "__tier", title: t("ships.tier"), sticky: "start" as const, width: "56px" },
        { key: "__name", title: "", sticky: "start" as const, width: "176px" },
        ...group.columns.map((c) => ({ key: c.key, title: t(c.labelKey) })),
      ];
    });

    const tableRows = computed(() => {
      const group = activeGroup.value;
      const out: Record<string, unknown>[] = [];
      for (const sh of ships.value) {
        const profile = sh.defaultProfile as CompareProfile | null;
        const allFits = fitsByShip.value.get(sh.shipId) ?? [];
        const planeCount = allFits.filter((f) => f.kind === "aircraft").length;
        const extra = { hasPlanes: planeCount > 0, hasAirstrike: allFits.some((f) => f.kind === "asw-airstrike") };
        const applies = groupApplies(group, profile, extra);
        const baselineHasValues = applies && group.key !== "aircraft"
          ? group.columns.some((c) => c.get(profile, sh.nation) != null)
          : false;
        const stockOverride =
          armamentFilter.value === "stock"
            ? (allFits.find((f) => f.variant === "base" && f.kind !== "aircraft" && f.groupKeys.includes(group.key)) ?? (baselineHasValues ? null : allFits.find((f) => f.variant === "both" && f.kind !== "aircraft" && f.groupKeys.includes(group.key)) ?? null))
            : null;
        const visibleFits = applies
          ? allFits.filter((fit) => {
            if (!fit.groupKeys.includes(group.key)) return false;
            if (armamentFilter.value === "stock") {
              return (fit.kind === "aircraft" && fit.variant === "base") || (fit.variant === "both" && fit !== stockOverride);
            }
            if (armamentFilter.value === "top") return fit.variant !== "base";
            return true;
          })
          : [];
        const cellValue = (c: CompareColumn): string | null =>
          stockOverride ? (c.key in stockOverride.values ? stockOverride.values[c.key] : null) : c.get(profile, sh.nation);
        if (!applies || group.key === "aircraft") {
          out.push({
            __rowKey: sh.shipId + ":span",
            shipId: sh.shipId,
            __kind: "main",
            __spanKind: !applies ? "na" : "aircraft",
            __planeCount: visibleFits.filter((f) => f.kind === "aircraft").length,
            [HkTableRowSpanField]: true,
          });
        } else {
          const data: Record<string, unknown> = { __rowKey: String(sh.shipId), shipId: sh.shipId, __kind: "main", __tierLabel: tierLabel(sh.tier) };
          for (const c of group.columns) { data[c.key] = cellValue(c) ?? "\u2014"; }
          out.push(data);
        }
        for (const fit of visibleFits) {
          const fitData: Record<string, unknown> = {
            __rowKey: sh.shipId + ":" + fit.key,
            shipId: sh.shipId,
            __kind: "fit",
            __fitLabelKey: fit.labelKey,
            __fitChip: fit.chip,
            __fitVariant: fit.variant,
            __fitSuffix: fit.suffix,
          };
          for (const c of group.columns) { fitData[c.key] = fit.values[c.key] ?? "\u2014"; }
          out.push(fitData);
        }
      }
      return out;
    });

    return () => {
      const filterTabs: { key: ArmamentFilter; label: string }[] = [
        { key: "all", label: t("ships.compare.filter.all") },
        { key: "stock", label: t("ships.compare.filter.stock") },
        { key: "top", label: t("ships.compare.filter.top") },
      ];
      return (
        <div class="ship-compare">
          {ships.value.length === 0 ? (
            /* The empty state is hikari's HkEmptyState (title/description +
               the CTA on the component's action slot) — the hand-laid
               centered column retires. */
            <HkEmptyState
              class="ship-compare__empty"
              title={t("ships.compare.empty")}
              fit="fill"
            >
              {{
                action: () => (
                  <HkButton size="sm" onClick={() => (pickerOpen.value = true)}>
                    {t("ships.compare.addShips")}
                  </HkButton>
                ),
              }}
            </HkEmptyState>
          ) : (
            <>
              <div class="ship-compare__toolbar">
                <HkButton size="sm" onClick={() => (pickerOpen.value = true)}>
                  {t("ships.compare.addShips")}
                </HkButton>
                <HkButton variant="secondary" size="sm" onClick={() => (shipIds.value = [])}>
                  {t("ships.compare.removeAll")}
                </HkButton>
                <HkTag variant="default" size="sm">
                  {t("ships.compare.count", { n: shipIds.value.length })}
                </HkTag>
                {/* Armament-configuration filter: the baseline row always
                    speaks for the fully-upgraded ship, so the stock view
                    steps the identity cells down to the stock fit's values
                    (see stockOverride below) instead of keeping two rows
                    that would read as duplicates. */}
                <HkTabs
                  class="ship-compare__filter"
                  variant="segmented"
                  modelValue={armamentFilter.value}
                  onUpdate:modelValue={(v: string) => (armamentFilter.value = v as ArmamentFilter)}
                  tabs={filterTabs}
                />
                <HkTabs
                  class="ship-compare__groups"
                  variant="segmented"
                  modelValue={groupKey.value}
                  onUpdate:modelValue={(v: string) => (groupKey.value = v)}
                  tabs={COMPARE_GROUPS.map((g) => ({ key: g.key, label: t(g.labelKey) }))}
                />
              </div>

              {/* ── the compare table: identity columns sticky left,
                  header row sticky top — both handled natively by HkTable
                  (hikari 0.55.581: stickyHeader + Column.sticky; colspan
                  rows use HkTableRowSpanField + the span-row slot). ── */}
              <HkScrollContainer class="ship-compare__scroll" axis="both">
              <HkTable
                copyCells={false}
                stickyHeader
                columns={tableColumns.value}
                rows={tableRows.value}
                rowKey="__rowKey"
                class="ship-compare__hk-table"
              >
                {{
                  "cell-__remove": ({ row }: { row: Record<string, unknown> }) => (
                    row.__kind === "fit" ? null : (
                      <HkIconButton size={24} variant="ghost" aria-label={t("ships.compare.remove")} onClick={() => removeShip(row.shipId as number)}><X size={16} /></HkIconButton>
                    )
                  ),
                  "cell-__tier": ({ row }: { row: Record<string, unknown> }) => (
                    row.__kind === "fit" ? null : <HkTag variant="primary" size="sm">{row.__tierLabel as string}</HkTag>
                  ),
                  "cell-__name": ({ row }: { row: Record<string, unknown> }) => {
                    if (row.__kind === "fit") return (
                      <div class="ship-compare__fit-inner">
                        <span class="ship-compare__fit-label">{t(row.__fitLabelKey as string)}</span>
                        {row.__fitChip ? <HkTag variant={row.__fitVariant === "base" ? "default" : "primary"} size="sm" class="ship-compare__fit-chip">{t(row.__fitVariant === "base" ? "ships.compare.variant.base" : "ships.compare.variant.top")}</HkTag> : null}
                        {row.__fitSuffix ? <span class="ship-compare__fit-suffix" data-hint={row.__fitSuffix}>{row.__fitSuffix}</span> : null}
                      </div>
                    );
                    const ship = encyclopedia.byId.get(row.shipId as number);
                    if (!ship) return null;
                    return (
                      <div class="ship-compare__name-inner">
                        <NationFlag nation={ship.nation} label={nationLabel(ship.nation)} variant="flag" size="sm" />
                        <span class="ship-compare__ship-name">{encyclopedia.shipDisplayName(ship)}</span>
                      </div>
                    );
                  },
                  "span-row": ({ row }: { row: Record<string, unknown> }) => (
                    row.__spanKind === "na"
                      ? <HkTag variant="default" size="sm">{t("ships.compare.notApplicable")}</HkTag>
                      : <HkTag variant="primary" size="sm">{t("ships.compare.planesSummary", { n: row.__planeCount as number })}</HkTag>
                  ),
                }}
              </HkTable>
              </HkScrollContainer>
            </>
          )}

          <ShipPickerModal
            modelValue={pickerOpen.value}
            onUpdate:modelValue={(v: boolean) => (pickerOpen.value = v)}
            existingIds={new Set(shipIds.value)}
            onAdd={(list: ShipInfo[]) => addShips(list)}
          />
        </div>
      );
    };
  },
});
