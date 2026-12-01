/**
 * Rich hover card for one scorebar ship slot — everything the replay knows
 * about a player at the current playhead, in one glance:
 *
 *   header    [TAG]nickname (+ 我 / bot tags) and the ship identity;
 *   战绩       career numbers (WG batch, same stats-source mode as the
 *             post-battle panels, tier-coloured);
 *   当前状态   the ship's estimated state at the playhead — hull HP bar,
 *             damage taken, kills so far, sunk time / position status;
 *   标准配置   the ship's consumable slots / upgrade count / signal
 *             capacity (the replay carries no per-player fittings — the
 *             section says so instead of inventing a loadout);
 *   船只属性   the baked spec groups (range / AA / concealment / …).
 *
 * Anchored under the hovered slot on hikari's HkPopover (issue #1736's
 * hover-card family — the same recipe as ReplaySourcesTip): the popover
 * owns the teleport into the overlay root, the measure-then-place pass
 * (viewport flip, clamping, the root DPI zoom's local space), the
 * popup-registry z slot, content-size re-placement (the HP/dead flips
 * re-place through its ResizeObserver instead of the per-frame layout
 * reads this card used to run) and the enter/leave pop motion. The
 * parent keeps the card mounted while the pointer rests on either the
 * slot or the card (onCardHover reports the card side of that bridge,
 * fed by the popover's whole-panel hover events).
 */
import {
  computed,
  defineComponent,
  nextTick,
  ref,
  watch,
  type PropType,
} from "vue";
import { Flag, Wrench } from "@lucide/vue";
import { HkPopover, HkScrollContainer, HkSpinner } from "@celestia-island/hikari";

import { t } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import BattleIcon from "@/components/base/BattleIcon";
import NationFlag from "@/components/base/NationFlag";
import { useEncyclopediaStore } from "@/stores/encyclopedia";
import { isAiName, type RosterStat } from "@/composables/useRosterStats";
import { scopedViewOf } from "@/utils/shipStatsScope";
import type { ShipDataBranch } from "@/utils/realms";
import type { ResolvedStatsMode, RosterModeNumbers } from "@/utils/statView";
import { battlesColor, damageColor, prTier, winrateColor } from "@/utils/winrate";
import {
  formatShipSpecGroups,
  isBadgeConsumable,
  shipConsumableLabel,
  shipLiveStats,
  shipTypeShort,
  tierRoman,
} from "@/features/replay/shipLiveStats";
import {
  entityShipVariantEpoch,
  entityShipVariantFor,
} from "@/features/replay/entityShipVariant";
import {
  nationNameFromDb,
  shipOfflineEntry,
  shipNameFromModelDb,
  shipNameFromOfflineDb,
} from "./modelLoader";
import { hpAtTime, UNSEEN_GAP_S } from "./trajectoryMath";
import type { EntityTrajectory, ShipInfo, VehicleEntry } from "@/api";
import "./HoloShipTooltip.scss";

/** The live-state slice the map component resolves per hovered player. */
export interface HoloTipState {
  traj: EntityTrajectory | null;
  deathTime: number | null;
  maxHp: number | null;
}

/** Consumable families worth a badge (damage-control party excluded —
 *  every ship carries it, same rule as the live panel's strip). */
function badgeFamilies(load: string[] | undefined): string[] {
  return (load ?? []).filter((f) => isBadgeConsumable(f));
}

/** mm:ss battle clock for sunk times. */
function fmtClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** One career metric cell: tier-coloured value over a dim label. */
function MetricCell({
  label,
  value,
  color,
}: {
  label: string;
  value: string;
  color?: string;
}) {
  return (
    <span class="holo-ship-tip__metric">
      <b style={color ? { color } : undefined}>{value}</b>
      <span>{label}</span>
    </span>
  );
}

/** Consumed slice of HkScrollContainer's exposed component ref (the ref
 *  yields the exposed handle, not an element — see the card body below). */
interface ScrollHandle {
  getScrollElement(): HTMLElement | undefined;
}

export default defineComponent({
  name: "HoloShipTooltip",
  props: {
    vehicle: { type: Object as PropType<VehicleEntry>, required: true },
    anchorEl: { type: Object as PropType<HTMLElement>, required: true },
    /** Battle seconds the card describes (tracks the playhead live). */
    time: { type: Number, required: true },
    state: { type: Object as PropType<HoloTipState | null>, default: null },
    /** Kills credited to this player by `time` (post-battle attribution). */
    kills: { type: Number, default: 0 },
    /** False when the replay carries no BattleResults packet — the kills
     *  row is hidden instead of showing a misleading 0. */
    showKills: { type: Boolean, default: false },
    stats: { type: Object as PropType<Map<string, RosterStat>>, required: true },
    statsLoading: { type: Boolean, default: false },
    statsMode: { type: String as () => ResolvedStatsMode, default: "random" },
    encyclopedia: { type: Object as PropType<Map<number, ShipInfo>>, required: true },
    /** The client the spec card quotes ("wg" | "lesta"): the replay's own
     *  realm, so a Lesta replay's HP/ranges are Lesta's numbers. Absent
     *  degrades to WG (the encyclopedia's primary realm). */
    branch: { type: String, default: "wg" },
    /** Pointer entered / left the card itself (the hover bridge). */
    onCardHover: { type: Function as PropType<(inside: boolean) => void>, required: true },
  },
  setup(props) {
    const { dataLanguage } = useLanguage();
    const encStore = useEncyclopediaStore();

    /** The client this card quotes: the recorded replay's own realm. */
    const branch = computed<ShipDataBranch>(() =>
      props.branch === "lesta" ? "lesta" : "wg",
    );
    const enemy = computed(() => props.vehicle.relation >= 2);
    const self = computed(() => props.vehicle.relation === 0);
    const ai = computed(() => isAiName(props.vehicle.name));

    const info = computed(
      () => props.encyclopedia.get(props.vehicle.shipId) as ShipInfo | undefined,
    );
    const offline = computed(() => shipOfflineEntry(props.vehicle.shipId));
    const shipName = computed(() => {
      const sid = props.vehicle.shipId;
      return (
        (info.value ? encStore.shipDisplayName(info.value) || null : null) ??
        (sid != null ? shipNameFromOfflineDb(sid, dataLanguage.value) : null) ??
        (sid != null ? shipNameFromModelDb(sid) : null) ??
        props.vehicle.shipName ??
        ""
      );
    });
    const tier = computed(() => tierRoman(info.value?.tier ?? offline.value?.tier ?? null));
    const shipType = computed(() => info.value?.type ?? offline.value?.type ?? null);
    const nation = computed(() => offline.value?.nation ?? null);
    const nationLabel = computed(() =>
      nation.value
        ? nationNameFromDb(nation.value, dataLanguage.value) ?? nation.value
        : "",
    );

    // ── Live state at the playhead ────────────────────────────────────────
    const dead = computed(() => {
      const d = props.state?.deathTime;
      return d != null && d <= props.time;
    });
    const hp = computed(() =>
      hpAtTime(props.state?.traj?.hpSamples, props.time),
    );
    /** HP the card shows: sunk ships pin to 0 from their death on — the
     *  hull never recovers, even if the HP stream missed the killing blow. */
    const shownHp = computed(() => (dead.value ? 0 : hp.value));
    const maxHp = computed(() => props.state?.maxHp ?? null);
    /** Cumulative hull damage taken up to the playhead (sum of HP drops —
     *  heals don't refund it, mirroring the self-card's 承伤 readout). */
    const damageTaken = computed(() => {
      const hps = props.state?.traj?.hpSamples ?? [];
      let taken = 0;
      for (let i = 1; i < hps.length; i++) {
        if (hps[i].time > props.time) break;
        const drop = hps[i - 1].value - hps[i].value;
        if (drop > 0) taken += drop;
      }
      return taken;
    });
    /** Enemy position status: never seen / last seen stale (the minimap
     *  freeze window) — allies are always known. Null = show nothing. */
    const positionNote = computed<string | null>(() => {
      if (!enemy.value || dead.value) return null;
      const samples = props.state?.traj?.samples;
      if (!samples || samples.length === 0) return t("replay.tip.noTrajectory");
      if (props.time < samples[0].time) return t("replay.tip.neverSpotted");
      const last = samples[samples.length - 1];
      if (props.time - last.time > UNSEEN_GAP_S) return t("replay.tip.positionUnknown");
      return null;
    });

    // ── Career stats (resolved stats-source view) ─────────────────────────
    const stat = computed(() =>
      ai.value ? undefined : props.stats.get(props.vehicle.name),
    );
    const view = computed<RosterModeNumbers | null>(() =>
      stat.value
        ? scopedViewOf(stat.value, props.vehicle.shipId, props.statsMode)
        : null,
    );

    // ── Standard loadout + specs (baked ship capabilities) ────────────────
    // Per-player hull variant first (event ships mounting several hulls of
    // one shipId — entityShipVariant.ts): the resolved override replaces the
    // matching bake fields (det/detAir/hp/spd); a player whose variant did
    // not resolve keeps the shipId-level bake. The epoch read tracks the
    // async registrations.
    const liveStats = computed(() => {
      void entityShipVariantEpoch.value;
      const base = shipLiveStats(props.vehicle.shipId, branch.value);
      const override = entityShipVariantFor(props.vehicle.id, props.vehicle.name);
      return override ? { ...base, ...override } : base;
    });
    // Cruisers read CA vs CL from the baked main-gun caliber (fallback CA).
    const typeCode = computed(() =>
      shipTypeShort(shipType.value, liveStats.value?.cal),
    );
    const badges = computed(() =>
      liveStats.value ? badgeFamilies(liveStats.value.load) : [],
    );
    const upgrades = computed(() => liveStats.value?.upg ?? []);
    const flagCap = computed(() => liveStats.value?.flags ?? null);
    const specGroups = computed(() =>
      liveStats.value ? formatShipSpecGroups(liveStats.value) : [],
    );

    // The card-level scroll region (the HkScrollContainer filling the card
    // below): a COMPONENT ref — it exposes the scrolling viewport, not an
    // element of its own.
    const scroll = ref<ScrollHandle | null>(null);
    // Hover can slide straight from one slot to the next while the card
    // stays mounted — a NEW player snaps the card's scroll back to the top
    // (playhead ticks keep the position; HkPopover re-places on the anchor
    // swap itself).
    watch(
      () => props.vehicle.id,
      (newId, oldId) => {
        if (newId === oldId) return;
        void nextTick(() => {
          const vp = scroll.value?.getScrollElement();
          if (vp) vp.scrollTop = 0;
        });
      },
    );

    const fmtInt = (v: number | null | undefined): string =>
      v == null ? "—" : Math.round(v).toLocaleString();

    return () => {
      const v = view.value;
      const hpPct =
        shownHp.value != null && maxHp.value
          ? Math.max(0, Math.min(1, shownHp.value / maxHp.value))
          : null;
      return (
        // The parent mounts this card only while some slot is hovered, so
        // the popover rides an always-true modelValue and mount/unmount IS
        // the open/close. No backdrop, no outside-click/Esc dismissal — the
        // hover bridge owns the card's lifetime.
        <HkPopover
          class={[
            "holo-ship-tip",
            enemy.value ? "holo-ship-tip--enemy" : "",
            dead.value ? "holo-ship-tip--dead" : "",
          ]}
          modelValue={true}
          anchorRef={props.anchorEl}
          placement="bottom-start"
          offset={8}
          backdrop={false}
          closeOnBackdrop={false}
          closeOnEscape={false}
          glass={false}
          onMouseenter={() => props.onCardHover(true)}
          onMouseleave={() => props.onCardHover(false)}
        >
          {/* Card scroll region: the popover panel is the card root (the
              flex column below the height cap); the hikari scroll
              container fills it — the overlay track hugs the card's right
              edge and the whole card scrolls as one document. */}
          <HkScrollContainer class="holo-ship-tip__scroll" ref={scroll}>
            <div class="holo-ship-tip__inner">
            <div class="holo-ship-tip__head">
              <div class="holo-ship-tip__name-row">
                <span class="holo-ship-tip__name">
                  {stat.value?.clanTag ? (
                    <span class="holo-ship-tip__clan">[{stat.value.clanTag}]</span>
                  ) : null}
                  {props.vehicle.name}
                </span>
                {ai.value ? (
                  <em class="holo-ship-tip__tag">{t("replay.bot")}</em>
                ) : null}
              </div>
              <div class="holo-ship-tip__ship-row">
                {tier.value ? <b class="holo-ship-tip__tier">{tier.value}</b> : null}
                {/* Self is the WHITE marker (the game's own convention —
                    no 「我」 text anywhere). */}
                <BattleIcon
                  type={shipType.value ?? ""}
                  variant={self.value ? "white" : enemy.value ? "enemy" : "ally"}
                  size={14}
                />
                <span class="holo-ship-tip__ship-name">{shipName.value}</span>
                {typeCode.value ? (
                  <span class="holo-ship-tip__type">{typeCode.value}</span>
                ) : null}
                {nation.value ? (
                  <NationFlag
                    nation={nation.value}
                    label={nationLabel.value}
                    variant="flag"
                    size="sm"
                  />
                ) : null}
              </div>
            </div>

            {/* ── Career stats ── */}
            <div class="holo-ship-tip__section">
              <div class="holo-ship-tip__sec-title">{t("replay.tip.career")}</div>
              {ai.value ? (
                <p class="holo-ship-tip__dim">{t("replay.botNote")}</p>
              ) : props.statsLoading && !stat.value ? (
                <div class="holo-ship-tip__loading">
                  <HkSpinner size="xs" tone="current" />
                  <span class="holo-ship-tip__dim">{t("replay.tip.careerLoading")}</span>
                </div>
              ) : stat.value?.hidden ? (
                <p class="holo-ship-tip__dim">{t("replay.live.hiddenProfile")}</p>
              ) : v ? (
                <div class="holo-ship-tip__metrics">
                  <MetricCell
                    label={t("replay.roster.winrate")}
                    value={v.winrate != null ? `${v.winrate.toFixed(1)}%` : "—"}
                    color={v.winrate != null ? winrateColor(v.winrate) : undefined}
                  />
                  {prTier(v.pr).rainbow ? (
                    <span class="holo-ship-tip__metric holo-ship-tip__metric--rainbow">
                      <b class="rainbow-text">{fmtInt(v.pr)}</b>
                      <span>PR</span>
                    </span>
                  ) : (
                    <MetricCell
                      label="PR"
                      value={fmtInt(v.pr)}
                      color={v.pr != null ? prTier(v.pr).color : undefined}
                    />
                  )}
                  <MetricCell
                    label={t("replay.roster.battles")}
                    value={fmtInt(v.battles)}
                    color={v.battles != null ? battlesColor(v.battles) ?? undefined : undefined}
                  />
                  <MetricCell
                    label={t("replay.postbattle.avgDamage")}
                    value={fmtInt(v.avgDamage)}
                    color={v.avgDamage != null ? damageColor(v.avgDamage) : undefined}
                  />
                </div>
              ) : (
                <p class="holo-ship-tip__dim">—</p>
              )}
            </div>

            {/* ── Live state at the playhead ── */}
            <div class="holo-ship-tip__section">
              <div class="holo-ship-tip__sec-title">{t("replay.tip.state")}</div>
              {dead.value ? (
                <div class="holo-ship-tip__rows">
                  <div class="holo-ship-tip__row">
                    <span class="holo-ship-tip__row-label">{t("replay.tip.status")}</span>
                    <span class="holo-ship-tip__row-value holo-ship-tip__row-value--dead">
                      {t("replay.legend.dead")}
                      {props.state?.deathTime != null
                        ? ` · ${t("replay.roster.sunkAt", { time: fmtClock(props.state.deathTime) })}`
                        : ""}
                    </span>
                  </div>
                </div>
              ) : null}
              {/* The HP readout survives a sink too — pinned at "0 / max"
                  with an empty bar, so the state section never deflates. */}
              {hpPct != null && maxHp.value ? (
                <div class="holo-ship-tip__rows">
                  <div class="holo-ship-tip__row">
                    <span class="holo-ship-tip__row-label">{t("replay.hpRemaining")}</span>
                    <span class="holo-ship-tip__row-value">
                      {Math.round(shownHp.value!).toLocaleString()} /{" "}
                      {Math.round(maxHp.value).toLocaleString()}
                    </span>
                  </div>
                  <div class="holo-ship-tip__hpbar" aria-hidden="true">
                    <span
                      class={`holo-ship-tip__hpbar-fill holo-ship-tip__hpbar-fill--${
                        enemy.value ? "enemy" : "ally"
                      }`}
                      style={{ width: `${Math.round(hpPct * 100)}%` }}
                    />
                  </div>
                  <div class="holo-ship-tip__row">
                    <span class="holo-ship-tip__row-label">{t("replay.damageTaken")}</span>
                    <span class="holo-ship-tip__row-value">
                      {Math.round(damageTaken.value).toLocaleString()}
                    </span>
                  </div>
                  {props.showKills ? (
                    <div class="holo-ship-tip__row">
                      <span class="holo-ship-tip__row-label">{t("replay.roster.kills")}</span>
                      <span class="holo-ship-tip__row-value">{props.kills}</span>
                    </div>
                  ) : null}
                  {positionNote.value ? (
                    <div class="holo-ship-tip__row">
                      <span class="holo-ship-tip__row-label">{t("replay.tip.position")}</span>
                      <span class="holo-ship-tip__row-value holo-ship-tip__row-value--dim">
                        {positionNote.value}
                      </span>
                    </div>
                  ) : null}
                </div>
              ) : !dead.value ? (
                <p class="holo-ship-tip__dim">{t("replay.tip.noTrajectory")}</p>
              ) : null}
            </div>

            {/* ── Standard loadout capability ── */}
            {liveStats.value ? (
              <div class="holo-ship-tip__section">
                <div class="holo-ship-tip__sec-title">{t("replay.tip.load")}</div>
                <div class="holo-ship-tip__badges">
                  {badges.value.map((f) => (
                    <span class="holo-ship-tip__badge" key={f}>
                      {shipConsumableLabel(f)}
                    </span>
                  ))}
                  {upgrades.value.length ? (
                    <span class="holo-ship-tip__badge holo-ship-tip__badge--upg">
                      <Wrench size={10} />
                      {"×"}
                      {upgrades.value.length}
                    </span>
                  ) : null}
                  {flagCap.value ? (
                    <span class="holo-ship-tip__badge holo-ship-tip__badge--flag">
                      <Flag size={10} />
                      {"×"}
                      {flagCap.value}
                    </span>
                  ) : null}
                </div>
                <p class="holo-ship-tip__dim holo-ship-tip__note">
                  {t("replay.tip.loadNote")}
                </p>
              </div>
            ) : null}

            {/* ── Ship specs ── */}
            {specGroups.value.length ? (
              <div class="holo-ship-tip__section">
                <div class="holo-ship-tip__sec-title">{t("replay.tip.specs")}</div>
                {/* No scroll host of its own — the card-level hikari
                    scroll container above is the only scroller (a pinned
                    bar here would scroll just the specs with an inset
                    track; the card-wide container keeps the whole card
                    scrolling with the bar at the card edge). */}
                <div class="holo-ship-tip__specs">
                  {specGroups.value.map(([group, rows]) => (
                    <div class="holo-ship-tip__spec-group" key={group}>
                      <div class="holo-ship-tip__spec-title">{group}</div>
                      {rows.map(([label, value]) => (
                        <div class="holo-ship-tip__spec-row" key={label}>
                          <span>{label}</span>
                          <span>{value}</span>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div class="holo-ship-tip__foot">{t("replay.tip.holdTab")}</div>
          </div>
          </HkScrollContainer>
        </HkPopover>
      );
    };
  },
});
