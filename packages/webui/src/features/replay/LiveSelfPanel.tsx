/**
 * Live self-stats panel (我的战绩) — the /live page's second body, mounted
 * while the title-bar's 全员/我的 switch reads "mine". The in-game results
 * screen's page 1 + page 3 fused into one live view: my running damage /
 * plane damage / hits / taken / frags (server-authoritative totals from the
 * recorder's damage stream), the damage-composition strip, the achievements
 * earned so far, and the per-ship damage ledger both ways — whom I hurt
 * (and sank) and who hurt me — rebuilt every few seconds off the game's
 * in-progress temp replay (see stores/liveSelf.ts +
 * features/replay/liveSelfStats.ts).
 *
 * The body itself is the shared SelfReportBody (the replay results modal's
 * "我的" view renders the exact same component); this host owns the head —
 * the LIVE/settled pills, the battle clock, the map tag and the share
 * actions: the shared ShareShotButton copy-shot (the watermarked PNG
 * pipeline, rendered through the shared selfReportView model so the copied
 * image matches the panel — dead until the model lands) and, behind ONE ⋯
 * row-actions trigger, the ephemeral hide-nicknames toggle — masked nicks
 * never reach the copied image.
 */
import {
  computed,
  defineComponent,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import { EyeOff } from "@lucide/vue";
import { HkRowActions, HkScrollContainer, HkSpinner, HkTag } from "@celestia-island/hikari";

import type { ArenaInfo } from "@/api";
import { t } from "@/i18n";
import { useLanguage } from "@/i18n/useLanguage";
import ErrorCard from "@/components/base/ErrorCard";
import { shipNameFromOfflineDb } from "@/features/holographic/modelLoader";
import ShareShotButton from "@/features/share/ShareShotButton";
import { shareFooterStrings } from "@/features/share/shotKit";
import { useShareImage } from "@/features/share/useShareImage";
import { useLiveSelfStore } from "@/stores/liveSelf";
import { displayMapName } from "@/utils/mapNames";
import { hasSingleTeamRoster, modeColor, modeKey } from "@/utils/modeColors";
import { hkTagTintStyle } from "@/utils/tagTint";
import { useNickMasking } from "./postBattleShare";
import { renderLiveSelfShot, type SelfShotModel } from "./liveSelfShot";
import { buildSelfShotModel, fmtClock } from "./selfReportView";
import type { SelfStatsModel } from "./liveSelfStats";
import { useBattleClock } from "./useBattleClock";
import MapNameTag from "./MapNameTag";
import PluginStatusCard from "./PluginStatusCard";
import SelfReportBody from "./SelfReportBody";
import { WaitingRadarArt } from "./liveGuideArt";
import "./LiveBattlePanel.scss";
import "./LiveSelfPanel.scss";

/** Localize a battle mode from its layered identity (matchGroup / scenario /
 *  battle script / roster bots / single-team roster shape) — the roster
 *  panel's helper, verbatim. */
function modeLabelOf(
  group?: string | null,
  scenario?: string | null,
  eventType?: string | null,
  botCount = 0,
  scriptedUnitCount = 0,
  singleTeamRoster: boolean | null = null,
): string {
  const key = modeKey(group, scenario, eventType, botCount, scriptedUnitCount, singleTeamRoster);
  if (!key) return t("replay.mode._fallback");
  const i18nKey = "replay.mode." + key;
  const lbl = t(i18nKey);
  return lbl === i18nKey ? t("replay.mode._fallback") : lbl;
}

export default defineComponent({
  name: "LiveSelfPanel",
  props: {
    arena: { type: Object as () => ArenaInfo | null, default: null },
    settling: { type: Boolean, default: false },
    ended: { type: Boolean, default: false },
    /** The just-finished battle's replay path (LiveView's settling signal):
     *  swapped in for the authoritative full parse. */
    settledReplay: { type: String, default: null },
  },
  setup(props) {
    const { dataLanguage } = useLanguage();
    const live = useLiveSelfStore();
    const masking = useNickMasking();
    const root = ref<HTMLElement | null>(null);
    const { label: clockLabel } = useBattleClock(() => props.arena?.dateTime ?? null);

    // The store mirrors the arena (a fresh dateTime wipes the previous
    // battle's model) and parses the settled replay exactly once per battle.
    watch(
      () => props.arena,
      (a) => live.setArena(a),
      { immediate: true },
    );
    watch(
      () => props.settledReplay,
      (p) => {
        if (p) void live.settle(p);
      },
      { immediate: true },
    );
    onMounted(() => live.attach());
    onBeforeUnmount(() => live.detach());

    const model = computed<SelfStatsModel | null>(() => live.model);

    /** The roster's single-team shape (players listed, no enemy side) — the
     *  same rule the live roster panel forwards into the classifier: inside
     *  the pve family it marks a story operation (行动), so the pill and
     *  the copy shot must label it "operation" instead of "cooperative". */
    const singleTeamRoster = computed(() => hasSingleTeamRoster(props.arena?.vehicles ?? []));

    /** The battle-mode pill data (label + colors) for the share shot — the
     *  head's pill builds its own span, same vocabulary. */
    const shotMode = (): SelfShotModel["mode"] => {
      const arena = props.arena;
      if (!arena?.matchGroup) return null;
      const c = modeColor(
        arena.matchGroup,
        arena.scenario,
        arena.eventType,
        arena.botCount ?? 0,
        arena.scriptedUnitCount ?? 0,
        singleTeamRoster.value,
      );
      return {
        label: modeLabelOf(
          arena.matchGroup,
          arena.scenario,
          arena.eventType,
          arena.botCount ?? 0,
          arena.scriptedUnitCount ?? 0,
          singleTeamRoster.value,
        ),
        color: c.color,
        background: c.background,
      };
    };

    // ── share shot (the post-battle panels' copy pipeline, one shared
    //    model builder with the results modal's self view). */
    // The live model is the cache signature (it changes every update, so a
    // repeat click on unchanged data copies instantly and fresh data renders).
    const shot = useShareImage(
      () =>
      renderLiveSelfShot(
        buildSelfShotModel(model.value, {
          title: t("replay.live.selfTitle"),
          mode: shotMode(),
          mapLabel: props.arena?.mapName
            ? displayMapName(props.arena.mapName, dataLanguage.value)
            : null,
          metaLine: model.value
            ? model.value.final
              ? t("replay.live.selfSettled")
              : t("replay.live.selfSyncAt", { time: fmtClock(model.value.battleTime) })
            : null,
          selfLine: model.value
            ? `${masking.maskOf(model.value.selfName ?? "")}${model.value.selfShipId != null ? " · " + (shipNameFromOfflineDb(model.value.selfShipId, dataLanguage.value) ?? "") : ""}`
            : "",
          lang: dataLanguage.value,
          maskOf: masking.maskOf,
          estimateNote: t("replay.live.selfEstimate"),
        }),
        {
          el: root.value,
          ...shareFooterStrings(),
        },
      ),
      // Same-data repeat clicks copy instantly; a fresh live model re-renders.
      { signature: () => JSON.stringify(model.value) },
    );

    // Reactive like the roster panel's own pill: the panel can mount while
    // the game runs but tempArenaInfo.json has yet to appear — a setup-time
    // const would stay null (or stale after a second battle) forever.
    const modePill = computed(() => {
      const arena = props.arena;
      if (!arena?.matchGroup) return null;
      return (
        <HkTag
          size="sm"
          // Raw mode hex → the standard soft recipe over the color (the
          // single helper every raw-color tag site calls).
          style={hkTagTintStyle(
            modeColor(
              arena.matchGroup,
              arena.scenario,
              arena.eventType,
              arena.botCount ?? 0,
              arena.scriptedUnitCount ?? 0,
              singleTeamRoster.value,
            ).color,
          )}
        >
          {modeLabelOf(
            arena.matchGroup,
            arena.scenario,
            arena.eventType,
            arena.botCount ?? 0,
            arena.scriptedUnitCount ?? 0,
            singleTeamRoster.value,
          )}
        </HkTag>
      );
    });

    return () => {
      // No roster at all (game off / between battles): the same radar-scope
      // waiting state the roster panel shows.
      if (!props.arena || props.arena.vehicles.length === 0) {
        return (
          <HkScrollContainer class="live-battle live-battle--empty">
            {/* Waiting-state scroller (same shape as the roster panel's
                empty state): the panel itself is the hikari scroll region;
                the copy centers inside the inner wrapper. */}
            <div class="live-battle__empty-inner">
              <WaitingRadarArt class="live-battle__empty-art" />
              <p class="live-battle__empty-title">{t("replay.live.waitingTitle")}</p>
              <p class="live-battle__empty-hint">{t("replay.live.selfWaitingHint")}</p>
              {/* Status-only plugin card: the SAME one the roster panel's
                  waiting state shows, so both tabs differ only by the hint
                  line until the battle starts. res_mods mutations are
                  refused while the game runs, so no lifecycle buttons here
                  — but the state (incl. the outdated warning) stays
                  visible. */}
              <PluginStatusCard actions={false} />
            </div>
          </HkScrollContainer>
        );
      }

      const m = model.value;

      return (
        <div class="live-battle live-self" ref={root}>
          <div class="live-battle__head live-battle__head--status">
            {/* No heading — same head as the roster panel's: all status
                pills, tags and actions (the "我的战绩" name still rides the
                copy-shot watermark's title). */}
            {props.ended ? (
              <HkTag variant="default" size="sm">{t("replay.live.ended")}</HkTag>
            ) : props.settling ? (
              <HkTag variant="warning" size="sm">{t("replay.live.settling")}</HkTag>
            ) : (
              <HkTag variant="danger" size="sm">LIVE</HkTag>
            )}
            {modePill.value}
            {!props.ended && clockLabel.value ? (
              <HkTag variant="default" size="sm" style={{ fontFamily: "var(--font-mono)" }}>
                {clockLabel.value}
              </HkTag>
            ) : null}
            <MapNameTag
              class="live-battle__map"
              spaceId={props.arena.mapName}
              lang={dataLanguage.value}
            />
            {/* Snapshot sync state: the temp-replay decode's own clock —
                同步至 M:SS while live, the settled badge once final. */}
            {m ? (
              <HkTag
                variant={m.final ? "default" : "primary"}
                size="sm"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {m.final
                  ? t("replay.live.selfSettled")
                  : t("replay.live.selfSyncAt", { time: fmtClock(m.battleTime) })}
              </HkTag>
            ) : (
              <HkTag variant="primary" size="sm">
                <HkSpinner size="xs" tone="current" />
                {t("replay.live.selfSyncing")}
              </HkTag>
            )}
            {/* Copy-share-shot: the shared ShareShotButton ghost HkButton
                (2026-12-13 wave — no bespoke pill face). No model yet
                renders a DEAD button, not a spinner (disabled, not busy —
                no render is in flight to wait for). The class rides the
                fallthrough onto the HkButton root: the head's
                info/action split hook, mirroring the roster panel's sheet
                rule. */}
            <ShareShotButton
              class="live-battle__shot-btn"
              busy={shot.busy.value}
              disabled={!m}
              onShot={() => void shot.copyShot()}
            />
            {/* The head's one adjustment control (nickname mask) folds
                behind the standard ⋯ trigger (HkRowActions, 2026-12-13
                wave). One row is intentional — every query surface
                carries the same affordance; the menu closes itself on
                selection. */}
            <HkRowActions
              size={24}
              placement="bottom-end"
              label={t("replay.roster.moreActions")}
              items={[
                {
                  key: "hideAll",
                  label: t("replay.postbattle.hideAll"),
                  icon: EyeOff,
                  checked: masking.hideAll.value,
                },
              ]}
              onSelect={() => masking.toggleAll()}
            />
          </div>

          {/* Body scroller: the hikari container owns the scrollbar
              (auto-hiding overlay track); the report and the interim
              state stack inside the inner wrapper. */}
          <HkScrollContainer class="live-self__body">
            <div class="live-self__body__inner">
              {!m ? (
                <div class="live-self__pending">
                  <WaitingRadarArt class="live-self__pending-art" />
                  <p class="live-self__pending-title">{t("replay.live.selfSyncing")}</p>
                  <p class="live-self__pending-hint">{t("replay.live.selfSyncingHint")}</p>
                  {live.error ? <ErrorCard class="live-self__pending-err" error={live.error} /> : null}
                </div>
              ) : (
                <SelfReportBody model={m} maskOf={masking.maskOf} />
              )}
            </div>
          </HkScrollContainer>
        </div>
      );
    };
  },
});
