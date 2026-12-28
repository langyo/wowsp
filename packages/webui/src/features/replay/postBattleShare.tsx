/**
 * Sharing + shared-row utilities for the post-battle panels (replay 结果
 * modal and the incomplete-results fallback matrix) and the live battle
 * panel: nickname masking (hide all / hide single players), the "copy share
 * shot" flow that renders the combined sheet (the personal 我的战绩 banner
 * above the roster matrix, see postBattleShot.ts) to a watermarked PNG and
 * pushes it onto the system clipboard (the copy flow itself lives in the
 * shared share kit — features/share/useShareImage.ts), and the aligned
 * roster-stat columns (`rosterStatCols` / `rosterColumns`) every roster row
 * renders — the column LIST (scope × metric, order included) follows the
 * stats prefs' overlayColumns, and each column's numbers resolve through
 * its own scope over the panel-wide battle mode (utils/statView). The rows'
 * complete hover hint (`rosterRowHint`) also lives here, so the results
 * panel and the fallback matrix phrase it the same way.
 *
 * Masking state is deliberately per-view and ephemeral — it is a share-time
 * privacy choice, not a preference. The fixed-width mask is NOT
 * length-preserving: a nick's length is itself information.
 */
import { defineComponent, ref, type PropType, type VNode } from "vue";
import { Camera, EyeOff, Rows3, Swords, Users } from "@lucide/vue";
import {
  HkButton,
  HkRowActions,
  HkTabs,
  type HkMenuItem,
} from "@celestia-island/hikari";
import ChasingDots from "@/components/base/ChasingDots";
import { t } from "@/i18n";
import {
  statsPrefsState,
  type OverlayColumnMetric,
  type OverlayColumnScope,
} from "@/stores/statsPrefs";
import {
  battlesColor,
  damageColor,
  prTier,
  winrateColor,
} from "@/utils/winrate";
import { rosterStatView, type RosterModeNumbers } from "@/utils/statView";
import { isAiName, type RosterStat } from "@/composables/useRosterStats";
import { shareFooterStrings } from "@/features/share/shotKit";
import { useShareImage } from "@/features/share/useShareImage";
import LiveStatsModeChip from "./LiveStatsModeChip";
import { renderPostBattleShot, type ShotModel, type ShotStat } from "./postBattleShot";
import "./postBattleShare.scss";

/** Display replacement for a hidden nickname (fixed width, see header). */
export const NICK_MASK = "••••••";

/** Nickname masking state for one masked view (a post-battle modal, or the
 *  live panel's head actions). `hideAll` masks every nick; per-name toggles
 *  ride on top and persist across hide-all flips. */
export function useNickMasking() {
  const hideAll = ref(false);
  const hiddenNames = ref(new Set<string>());
  const isHidden = (name: string) =>
    hideAll.value || hiddenNames.value.has(name);
  function toggleAll() {
    hideAll.value = !hideAll.value;
  }
  function toggleOne(name: string) {
    // Replace the Set so Vue's reactivity sees the change (Set mutation in
    // place would not trigger the render).
    const next = new Set(hiddenNames.value);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    hiddenNames.value = next;
  }
  /** Row display name: the mask when hidden, the raw nick otherwise. */
  const maskOf = (name: string) => (isHidden(name) ? NICK_MASK : name);
  return { hideAll, hiddenNames, isHidden, toggleAll, toggleOne, maskOf };
}

/** One roster row's complete hover hint, line by line:
 *   (1) the clan-tagged nickname ("[HOOD] langyo"),
 *   (2) every tag the row carries, one by one ("组队A · 猴 · 空中小人" — the
 *       four-char composition seals included, which the one-line identity
 *       cannot always fit whole),
 *   (3) the ship's tier + name ("VIII 雷电").
 *  Rows can only ellipsize their own text (the compact identity line is a
 *  single line, the full card's tracks are fixed), so this hint is where the
 *  whole identity survives. Empty lines drop out; the caller passes the
 *  already-masked nickname and pre-localized tag words. The trailing newline
 *  join rides the global hint popup's pre-line white-space. */
export function rosterRowHint(opts: {
  name: string;
  clanTag?: string | null;
  /** Localized tag words, in display order. */
  tags?: readonly string[];
  tier?: string | null;
  shipName?: string | null;
}): string {
  const clan = opts.clanTag?.trim();
  const lines: string[] = [clan ? `[${clan}] ${opts.name}` : opts.name];
  const tags = (opts.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag !== "");
  if (tags.length > 0) lines.push(tags.join(" · "));
  const ship = [opts.tier?.trim(), opts.shipName?.trim()]
    .filter((part): part is string => part != null && part !== "")
    .join(" ");
  if (ship !== "") lines.push(ship);
  return lines.join("\n");
}

/** Copy flow for the post-battle share shot: renders the model off-DOM via
 *  the shared copy pipeline, with the shot kit's localized watermark footer. */
export function useShareShot(getModel: () => ShotModel, getEl: () => HTMLElement | null) {
  return useShareImage(
    async () =>
      renderPostBattleShot(getModel(), { el: getEl(), ...shareFooterStrings() }),
    // The model is the cache signature: repeat clicks on the same result copy
    // instantly, a new battle/result renders again.
    { signature: () => JSON.stringify(getModel()) },
  );
}

/** One configured roster-stat column of a roster row — the prefs'
 *  scope × metric pair dressed for render (labels, fixed track width).
 *  The LIST (order included) comes straight off the stats prefs, so every
 *  surface — compact rows, aggregate headers, the full card's aligned data
 *  line, share shots — renders the identical column set. */
export interface RosterColumnSpec {
  /** Stable `${scope}:${metric}` id (keys React-style lists, keys the
   *  shot aggregate's column origins). */
  id: string;
  scope: OverlayColumnScope;
  metric: OverlayColumnMetric;
  /** Full tooltip label ("仅单排 · 胜率"). */
  title: string;
  /** Compact header label ("单排胜率" — the bare metric when global). */
  head: string;
  /** Fixed ch track so the columns align across rows: the aggregate
   *  header grids mirror the template AND the compact cells take it as
   *  their min-width — one width source, so each header label lands
   *  exactly on its own column. Every column rides the SAME uniform
   *  track (ROSTER_COL_WIDTH) so the gap between any two neighbors is
   *  constant; a header label that outgrows its track spills into the
   *  name track (justify-self: end), never off its own column. */
  width: string;
}

/** ONE uniform track width for every roster stat column. The value cells
 *  right-align inside their track, so the pitch between adjacent columns
 *  is flex gap + the RIGHT column's width — per-metric widths made that
 *  pitch lurch (worst on a scoped column: its old +3ch scope-tag bonus sat
 *  it far off the PR column; user feedback), so every column now rides the
 *  same track and all the neighbor gaps read equal. 7.5ch covers the
 *  widest value (a 7-character damage count); a compact header's scope tag
 *  overflows into the name track when its CJK label outgrows the track. */
const ROSTER_COL_WIDTH = "7.5ch";

const COLUMN_MOD: Record<OverlayColumnMetric, string> = {
  winrate: "wr",
  pr: "pr",
  battles: "battles",
  damage: "dmg",
  kd: "kd",
};

/** Short scope tag for compact labels ("单排" — global carries none: the
 *  unmarked column IS the account career). */
const SCOPE_TAG_KEY: Partial<Record<OverlayColumnScope, string>> = {
  solo: "replay.roster.scopeTagSolo",
  ship: "replay.roster.scopeTagShip",
  shipSolo: "replay.roster.scopeTagShipSolo",
  class: "replay.roster.scopeTagClass",
};

/** Short metric word for compact labels (胜率 / PR / 场次 / 场均 / 击杀比). */
const METRIC_KEY: Record<OverlayColumnMetric, string> = {
  winrate: "replay.roster.metricWinrate",
  pr: "replay.roster.metricPr",
  battles: "replay.roster.metricBattles",
  damage: "replay.roster.metricDamage",
  kd: "replay.roster.metricKd",
};

/** Full scope name for tooltips (全局（账号） / 仅单排（账号） / 仅单船（本船）
 *  / 仅单船单排（本船） / 仅当前舰种). */
const SCOPE_FULL_KEY: Record<OverlayColumnScope, string> = {
  global: "replay.roster.scopeGlobal",
  solo: "replay.roster.scopeSolo",
  ship: "replay.roster.scopeShip",
  shipSolo: "replay.roster.scopeShipSolo",
  class: "replay.roster.scopeClass",
};

/** The configured roster-stat columns in render order, off the stats
 *  prefs' overlayColumns (PR columns additionally gate on the PR master
 *  switch). Every compact roster row and every aggregate header builds
 *  off this ONE list, so the settings' column editor moves columns and
 *  headers together — both rosters read it in the SAME left→right order
 *  (the live panel's enemy side no longer mirrors; the in-game Tab
 *  overlay's enemy chips keep their own game-true reversed layout in the
 *  overlay's renderer). */
/** The live team-head's label for one configured column: global-scope
 *  means get the TEAM-MEAN wording (加权胜率 / 平均 PR / 场均伤害 …), not
 *  the per-player compact head — the head and the mean row must never
 *  disagree about what a column is called. `weightedTeamWr` rides in as a
 *  parameter so every surface (live panel, clip feed) passes its own
 *  store's flag without this module reaching into the pinia store. */
export function teamHeadLabelOf(
  col: RosterColumnSpec,
  weightedTeamWr: boolean,
): string {
  if (col.scope !== "global") return col.head;
  if (col.metric === "winrate") {
    return t(
      weightedTeamWr
        ? "replay.roster.teamWrWeighted"
        : "replay.roster.teamWrPlain",
    );
  }
  if (col.metric === "pr") return t("replay.roster.teamAvgPr");
  if (col.metric === "battles") return t("replay.roster.battles");
  if (col.metric === "kd") return t("replay.roster.metricKd");
  return t("replay.postbattle.avgDamage");
}

export function rosterColumns(): RosterColumnSpec[] {
  const prOn = statsPrefsState.value.prEnabled;
  return statsPrefsState.value.overlayColumns
    .filter((c) => c.metric !== "pr" || prOn)
    .map((c) => {
      const tagKey = SCOPE_TAG_KEY[c.scope];
      const tag = tagKey ? t(tagKey) : "";
      const metric = t(METRIC_KEY[c.metric]);
      // CJK tags compound with the metric word (单排胜率); Latin tags
      // take a thin space (Solo WR) so the head never glues two words.
      // Printable ASCII only — the source used to carry raw NUL/DEL bytes
      // in this class, which turned the file binary for every tool.
      const head = tag
        ? /^[\x20-\x7e]+$/.test(tag)
          ? `${tag} ${metric}`
          : `${tag}${metric}`
        : metric;
      return {
        id: `${c.scope}:${c.metric}`,
        scope: c.scope,
        metric: c.metric,
        title: `${t(SCOPE_FULL_KEY[c.scope])} · ${metric}`,
        head,
        width: ROSTER_COL_WIDTH,
      };
    });
}

/** One column's number formatting/coloring. Battles carries the red
 *  thin-sample warning (under 200) on ACCOUNT columns only — `warn` is the
 *  caller's `col.scope === "global"`; a scoped count under 200 is the norm
 *  (most ships never see 200 battles), so red there would flag half the
 *  roster. `empty` marks a null value so the caller can retip the cell for
 *  hidden profiles. */
function rosterColumnCell(
  metric: OverlayColumnMetric,
  view: RosterModeNumbers,
  warn = false,
): { body: VNode; empty: boolean } {
  const v = metric === "damage" ? view.avgDamage : view[metric];
  if (v == null) return { body: <em>—</em>, empty: true };
  if (metric === "kd") {
    // Two decimals — the game's own K/D precision — with no tier color:
    // there is no community color band for a kills/deaths ratio.
    return { body: <b>{v.toFixed(2)}</b>, empty: false };
  }
  if (metric === "battles") {
    const color = warn ? battlesColor(v) : undefined;
    return {
      body: (
        <b style={color ? { color } : undefined}>{Math.round(v).toLocaleString()}</b>
      ),
      empty: false,
    };
  }
  if (metric === "winrate") {
    return { body: <b style={{ color: winrateColor(v) }}>{v.toFixed(1)}%</b>, empty: false };
  }
  if (metric === "pr") {
    return {
      body: <b style={{ color: prTier(v).color }}>{Math.round(v)}</b>,
      empty: false,
    };
  }
  return {
    body: <b style={{ color: damageColor(v) }}>{Math.round(v).toLocaleString()}</b>,
    empty: false,
  };
}

/** The aligned roster-stat columns for one player name — the configured
 *  columns of the player's per-scope stats views (each column resolves
 *  through `viewOf(stat, scope)`; randoms / ranked / global battle scopes
 *  ride the panel-wide pref). While the batch lookup runs the cells carry
 *  the chasing three-dot loading face (ChasingDots — the overlay Tab
 *  table's own loader, so the main window wears ONE face everywhere);
 *  bots / hidden profiles / lookup misses render a muted "—".
 *  Both rosters read the columns in the same configured order (the live
 *  panel's enemy side no longer mirrors — user feedback). Shared by every
 *  roster row surface: the post-battle results panel, the replay view's
 *  fallback matrix and the live panel's roster rows (both densities) — one
 *  definition,
 *  identical geometry everywhere. */
export function rosterStatCols(
  name: string,
  stats: Map<string, RosterStat>,
  loading: boolean,
  viewOf: (st: RosterStat, scope: OverlayColumnScope) => RosterModeNumbers,
) {
  const ai = isAiName(name);
  const stat = ai ? undefined : stats.get(name);
  const cols = rosterColumns();
  return (
    <>
      {cols.map((col) => {
        let tip = col.title;
        let body;
        if (ai) {
          tip = t("replay.botNote");
          body = <em>—</em>;
        } else if (!stat || loading) {
          body = <ChasingDots />;
        } else {
          const cell = rosterColumnCell(
            col.metric,
            viewOf(stat, col.scope),
            col.scope === "global",
          );
          body = cell.body;
          if (cell.empty && stat.hidden) tip = t("replay.live.hiddenProfile");
        }
        return (
          <span
            class={`replay-view__postbattle-cell-stat replay-view__postbattle-cell-stat--${COLUMN_MOD[col.metric]}`}
            // The cell mirrors the header grid's track (one uniform width,
            // see ROSTER_COL_WIDTH) — without the inline min-width a wider
            // header track would drift its label left of the cells' column.
            style={{ minWidth: col.width }}
            data-hint={tip}
          >
            {body}
          </span>
        );
      })}
    </>
  );
}

/** Dashed cells for as many columns as are configured — the share-shot face
 *  of a bot row / stats miss (rosterShotCells' counterpart). */
export function rosterShotDashes(): ShotStat[] {
  return rosterColumns().map(() => ({ text: "—" }));
}

/** The configured columns' cells, each resolved through its own scope, in
 *  rosterColumns() order — the share-shot rows render the EXACT columns
 *  the panels show, the account columns' red-under-200 battles warning
 *  included, so the copied image never contradicts the roster on screen
 *  beside the copy button. */
export function rosterShotCells(
  viewOf: (scope: OverlayColumnScope) => RosterModeNumbers,
): ShotStat[] {
  return rosterColumns().map((col) => {
    const view = viewOf(col.scope);
    const v = col.metric === "damage" ? view.avgDamage : view[col.metric];
    if (v == null) return { text: "—" };
    if (col.metric === "battles") {
      const color = col.scope === "global" ? battlesColor(v) : undefined;
      return { text: Math.round(v).toLocaleString(), ...(color ? { color } : {}) };
    }
    if (col.metric === "winrate") {
      return { text: `${v.toFixed(1)}%`, color: winrateColor(v) };
    }
    if (col.metric === "pr") {
      return { text: `${Math.round(v)}`, color: prTier(v).color };
    }
    if (col.metric === "kd") {
      return { text: v.toFixed(2) };
    }
    return { text: Math.round(v).toLocaleString(), color: damageColor(v) };
  });
}

/** Re-exported for the panels' team aggregates: resolve one RosterStat's
 *  display view (randoms / ranked / global). */
export { rosterStatView };

/** Toolbar riding the post-battle panel top, hikari components end to end
 *  (2026-12-12 wave): the optional 全员/我的 view switcher is hikari's own
 *  segmented HkTabs (the AppTitleBar precedent — hosts without a second
 *  view leave it off), then the stats-source chip (the identical selector
 *  the live panel's head carries — one shared statsPrefs store, so a flip
 *  here re-resolves the roster and shows up in the live head / settings
 *  immediately; the results panel's mount also carries the popup's AI
 *  confidence switch block, `showAiSort`), the mask hint as the flex
 *  filler (roster view only — its basis-0 grow packs the action cluster
 *  right), the copy-share-shot action as a ghost HkButton (the
 *  ShareShotButton precedent: `loading` supplies the built-in ring and
 *  forces disabled) and, at the FAR RIGHT, hikari's standard ⋯ row-actions
 *  trigger (HkRowActions) hosting the toolbar's adjustment toggles as
 *  checked menu rows — hide-all-nicknames always, the roster-density
 *  toggle (compact rows ⇄ the expanded full cards — the live roster's
 *  richer density carried as a card here) when the host passes
 *  `showModeToggle`. The rows keep ONE stable feature-name label each and
 *  speak state through the checked flag (the menu toggle grammar), not
 *  the old action-performing label swap. In the 我的 view the roster-only
 *  controls (stats chip, mask hint, density row) sit out; the camera
 *  button copies the ONE combined sheet from EITHER view (the matrix plus
 *  the personal banner — see postBattleShot.ts). Shared by the results
 *  panel and the incomplete-results fallback so both post-battle windows
 *  expose the same controls. */
export const PostBattleShareBar = defineComponent({
  name: "PostBattleShareBar",
  props: {
    hideAll: { type: Boolean, default: false },
    shotBusy: { type: Boolean, default: false },
    /** Render the density toggle at all (hosts without a full-card mode —
     *  the fallback matrix — leave it off). */
    showModeToggle: { type: Boolean, default: false },
    /** Current density for the toggle: true = full cards, false = compact
     *  rows. The button always offers the switch TO the other mode. */
    fullMode: { type: Boolean, default: false },
    /** Render the AI confidence switch inside the stats chip's popup (the
     *  results panel alone — the fallback matrix has no settlement XP to
     *  weight the sort with, so it never offers the switch). */
    showAiSort: { type: Boolean, default: false },
    /** The active view when the host carries both (the roster matrix + the
     *  self report): renders the segmented 全员/我的 switcher up front and
     *  trims the toolbar to the controls that view honors. */
    view: {
      type: String as PropType<"roster" | "self" | undefined>,
      default: undefined,
    },
  },
  emits: {
    toggleAll: () => true,
    shot: () => true,
    toggleMode: () => true,
    setView: (_view: "roster" | "self") => true,
  },
  setup(props, { emit }) {
    return () => {
      // Re-read per render: the view flips at toolbar level, the captured
      // value would go stale after the first switch.
      const isSelf = props.view === "self";
      // The ⋯ menu's rows, computed fresh per render (LineupEditorModal's
      // kebab grammar — a locale switch mid-session re-labels everything).
      // Each row keeps ONE stable feature-name label and ONE static icon;
      // state speaks through the checked flag (the menu toggle grammar),
      // never the old action-performing label swap.
      const menuItems: HkMenuItem[] = [
        {
          key: "hideAll",
          label: t("replay.postbattle.hideAll"),
          icon: EyeOff,
          checked: props.hideAll,
        },
      ];
      if (props.showModeToggle && !isSelf) {
        menuItems.push({
          key: "fullMode",
          label: t("replay.roster.fullMode"),
          icon: Rows3,
          checked: props.fullMode,
        });
      }
      return (
      <div class="replay-view__postbattle-toolbar">
        {props.view ? (
          /* Hikari's own segmented strip (the AppTitleBar precedent — the
             exact same roster/mine pair with the Users/Swords glyphs): the
             sliding-indicator motion and the radiogroup AT semantics come
             for free, and the toolbar stops hand-rolling a bespoke pill
             track for what is a stock mutually exclusive view picker. */
          <HkTabs
            variant="segmented"
            scrollable={false}
            ariaLabel={t("nav.viewSwitch")}
            modelValue={isSelf ? "self" : "roster"}
            onUpdate:modelValue={(v: string) =>
              emit("setView", v === "self" ? "self" : "roster")
            }
            tabs={[
              {
                key: "roster",
                label: t("replay.postbattle.viewAll"),
                icon: <Users size={13} />,
              },
              {
                key: "self",
                label: t("replay.postbattle.viewSelf"),
                icon: <Swords size={13} />,
              },
            ]}
          />
        ) : null}
        {/* Stats-source filter: ship/battle/solo dimensions, the same chip
            the live head mounts — the roster rows below already resolve
            through the shared prefs, so flips apply without host wiring.
            The self report reads no career stats; the chip sits out there.
            `showAiSort` adds the popup's second block (the AI confidence
            switch — column + weighted sort, results panel only). */}
        {!isSelf ? <LiveStatsModeChip aiSort={props.showAiSort} /> : null}
        {/* The mask hint doubles as the flex filler (basis 0 — see the
            SCSS): its grow is what packs the action cluster right. */}
        {!isSelf ? (
          <span class="replay-view__postbattle-toolbar-hint">
            {t("replay.postbattle.maskHint")}
          </span>
        ) : null}
        {/* Copy-share-shot: the ShareShotButton shape exactly — ghost xs
            with the Camera glyph at 13; `loading` supplies the built-in
            ring and forces disabled, so no spinner swap here either. */}
        <HkButton
          variant="ghost"
          size="xs"
          loading={props.shotBusy}
          onClick={() => emit("shot")}
        >
          <Camera size={13} />
          {t("share.copyShot")}
        </HkButton>
        {/* The toolbar's adjustment toggles live behind the standard ⋯
            trigger at the FAR RIGHT (HkRowActions's own HkMenu; the menu
            closes itself on selection — dispatch by row key). */}
        <HkRowActions
          size={24}
          placement="bottom-end"
          label={t("replay.roster.moreActions")}
          items={menuItems}
          onSelect={(item: HkMenuItem) => {
            if (item.key === "hideAll") emit("toggleAll");
            else if (item.key === "fullMode") emit("toggleMode");
          }}
        />
      </div>
      );
    };
  },
});
