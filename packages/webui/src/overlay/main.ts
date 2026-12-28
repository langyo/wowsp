/**
 * Overlay window bootstrap — deliberately NOT Vue.
 *
 * The Rust Tab watcher shows this window only after the battle-HUD probe
 * passes, and this page must paint instantly, so it is bare DOM: a tiny
 * listener renders per-player rows from two Tauri events:
 *
 *   - `wowsp://arena-info`  → roster snapshot (names, teams) → schedules ONE
 *     batched WG stats lookup (same backend command the main window uses);
 *   - `wowsp://sink-attrib` → one sink transition's solved victims (row
 *     indices into each side's pre-sink alive order) → the sunk tracker
 *     keeps each side's sunk SET exact mid-battle (utils/sunkTracker),
 *     which the row list below re-sorts and flags by;
 *   - `wowsp://overlay-anchor` → table geometry (rows, team split) → the
 *     side's rows hang off each grid row.
 *
 * Each side renders as its OWN single-line rows — the player's number
 * block on a stat column against the table's edge, seals on the outermost
 * flank, and — only while the row order is NOT yet game-true — the
 * player's display name in a column beside it (see rowFace): once the
 * probe telemetry confirms the exact Tab order for the WHOLE battle
 * (battleOrderExact, the live panel's pill verdict), every chip hangs
 * beside a game row that already carries the nickname, so the chip's own
 * name column would only repeat it. The list is built from the
 * believed client Tab order over the roster (sideFullOrder), split
 * [alive] ++ [sunk] by the trusted set — NEVER from per-row attribution:
 * every line IS one known player, so no row can misattribute and no row
 * has to speak for a set of candidates.
 *
 * Coordinates arrive in physical px relative to the overlay window's own
 * origin; CSS px = physical / devicePixelRatio.
 */
import {
  battlesColor,
  careerStamp,
  damageColor,
  prTier,
  resolveStamps,
  STAMP_WORDING,
  stampTier,
  stampWording,
  winrateColor,
  type StampKind,
} from "@/utils/winrate";
// Pure-TS transport wrapper (no Vue/Pinia) — safe for this bare-DOM page,
// same as @/utils/winrate above.
import { clanWinrateKey, lookupClanWinrate } from "@/utils/clanWinrate";
// Team aggregates for the per-side summary cards (same helper the live
// panel's column titles use).
import { aggregateTeamStats, type TeamAggregate } from "@/utils/teamAggregate";
// The per-side row list (believed Tab order, [alive] ++ [sunk] by the
// trusted set) — see rowList.ts.
import { splitRowsBySunk, type RosterRow } from "./rowList";
// The shared telemetry frame gate (stale / no-map / apply) — the same
// one the live panel consumes, so both webui consumers agree on a
// players-less frame.
import { telemetryFrameVerdict } from "@/features/replay/telemetryFrameGate";
// The team-averages line's comparative tone verdict (hi/lo/none) — see
// teamAvgTone.ts.
import { teamAvgTone } from "./teamAvgTone";
// Post-layout passes keeping the row columns aligned and the rows inside
// the overlay window — a row wider than the reserved side pad would
// otherwise clip flat at the window edge.
import {
  alignMetricColumns,
  alignStatColumns,
  fitChips,
  refitWhenSealsSettle,
} from "./chipFit";
// Two-sided team consumable intel (radar/hydro/smoke estimate counts +
// longest radar range) from the baked capability asset, overlaid by the
// runtime-downloaded copy when the shell has one cached.
import {
  formatIntelCount,
  formatIntelKm,
  setRuntimeKit,
  teamIntelFor,
  type TeamIntelCount,
} from "./teamIntel";
// The plate-opacity dial's CSS end: writes the user-set percentage onto
// <html>, where the chips and the status card resolve it (applied at boot
// and after every prefs broadcast — see below).
import { applyOverlayBackdropPercent } from "./backdrop";
// The PR-tier plate wash's triplet math (pure data-in/data-out) — the
// overlay twin of the live roster's row tint.
import { prTintTriplet } from "./prTint";
// Display prefs (the configured stat columns + the battle-type scope),
// read with the same tolerant contract as the store and re-read live when
// the main window broadcasts a prefs write (see refreshPrefs below).
import {
  columnsNeedShipStats,
  effectiveOverlayColumns,
  overlayColumnDims,
  readOverlayDisplayPrefs,
  resolveRosterBattleScope,
  rosterStatView,
  scopedRosterView,
  soloSplitReliable,
  type OverlayColumnMetric,
  type OverlayColumnScope,
  type PrAlgo,
  type RawStat,
  type RosterModeNumbers,
  type ResolvedStatsMode,
} from "./overlayPrefs";
import { SunkTracker, telemetrySunkSets, type SunkSide } from "@/utils/sunkTracker";
import { branchFromPlayerRealm, isKnownRealm, realmUsesShipNameOrder } from "@/utils/realms";
import {
  gameTabRowCompare,
  shipTierOf,
  tabDisplayName,
  type TabRowCompareOptions,
} from "@/utils/shipClass";
import {
  hasSingleTeamRoster,
  isCoopBattle,
  isOperationBattle,
  isSingleTeamTabLayout,
} from "@/utils/modeColors";
import { resolveClientShipName, tabOrderExact } from "@/utils/tabOrderExact";
// The live side split — scripted scenario NPCs filtered iff this is a real
// operation (行动), exactly the rows the game's own Tab table renders. The
// Rust sink solver keys its ally block on the same rule (arena_info's
// note_arena_seen), so the row blocks and the solver's indices stay
// aligned.
import { splitLiveRosterSides, type RosterSides } from "@/utils/rosterSides";
// Bots (`:Name:`) and operation scenario units (`IDS_*`) have no WG
// account — the shared store-free regex (utils/aiNames.ts) covers both.
import { AI_NAME } from "@/utils/aiNames";
import { installNativeMenuBlock } from "@/utils/nativeMenu";
import type { HostWindow } from "@/utils/typing";
import {
  acceptWinprobState,
  formatWinprob,
  overlayWinprob,
  refreshWinprobEnabled,
  syncWinprobBattle,
  winprobEnabled,
  WINPROB_STATE_EVENT,
  type OverlayWinprobState,
} from "./winprobState";
import "./overlay.scss";

// Desktop surface: the WebView's own right-click menu must never appear
// (it is the casual devtools door) — see utils/nativeMenu.
installNativeMenuBlock();

// Same locale files the Vue app consumes — one source of truth for the hint
// copy, bundled eagerly into this tiny page (a few KB across 8 locales).
interface OverlayMessages {
  /** Failed-locate copy (the centered hint box IS the failure). */
  locateHint: string;
  /** Locating copy: detection is on, the table just isn't pinned yet. */
  locatingHint: string;
  /** Table located but the roster data has not landed (no arena event and
   *  no readable tempArenaInfo): the honest waiting card that replaced the
   *  old EMPTY body — an empty body read on screen as "the window is just
   *  transparent" (feedback 2026-10-23). */
  rosterHint: string;
  /** Badge while the batched stats lookup is still working and at least
   *  one rendered row has no numbers yet. */
  queryingBadge: string;
  /** The muted badge for AI rows (`:Name:` co-op fills), rendered in a
   *  bot row's stat cell (rowFace/statFace). Count-less by design — the
   *  face IS a bot, and the game's own table marks its bot rows anyway. */
  botLabel: string;
  /** The per-row battle-count face (chipColumns) as a pattern carrying
   *  the count in `{n}`: the copy owns the unit word AND its placement,
   *  which is what lets one pattern serve all eight locales (the Chinese
   *  measure word hugs the number, Korean's noun reads before it). `{n}`
   *  is mandatory — scripts/check_i18n.py enforces placeholder parity.
   *  The unit is fixed per locale — no count inflects it, as these counts
   *  run to the thousands. */
  battlesCount: string;
  /** Team-intel card copy (the two-sided consumable summary): side
   *  labels, the three family names, and the longest-range prefix. */
  intelAlly: string;
  intelEnemy: string;
  intelRadar: string;
  intelHydro: string;
  intelSmoke: string;
  intelRange: string;
  /** Team-average line labels (the per-side summary card's averages
   *  line — its second line, or the first on the story layout). */
  avgWinrate: string;
  avgPr: string;
  avgDmg: string;
  /** Column-scope words the per-side COLUMN HEAD row prefixes onto a
   *  non-global column's metric word (headRow — the muted 单排/单船/单船单排/
   *  舰种 prefixes; global columns carry their metric word unprefixed). */
  colScopeSolo: string;
  colScopeShip: string;
  colScopeShipSolo: string;
  colScopeClass: string;
  /** The head row's metric words (colHeadWinrate → 胜率 / WR …; the K/D
   *  word is the locale's short term or the literal "K/D"). */
  colHeadWinrate: string;
  colHeadPr: string;
  colHeadBattles: string;
  colHeadDmg: string;
  colHeadKd: string;
  /** How a scope prefix joins its metric word in the head row — empty for
   *  the CJK locales (单排胜率 concatenates), one space for the spaced
   *  scripts ("Solo WR"). */
  colHeaderJoin: string;
  /** Caption of the live win-probability chip (the gap between the two
   *  column heads) — the figure beside it is the estimate itself. */
  winprobLabel: string;
}
const MESSAGES = import.meta.glob<OverlayMessages>(
  "../../../../res/i18n/locales/*/overlay.json",
  { eager: true },
);
const hintMessages = new Map<string, OverlayMessages>();
for (const [path, mod] of Object.entries(MESSAGES)) {
  const m = path.match(/locales\/([a-zA-Z-]+)\/overlay\.json$/);
  if (m && mod?.locatingHint) hintMessages.set(m[1], mod);
}

function localized(key: keyof OverlayMessages): string {
  // Empty string is a legitimate VALUE (colHeaderJoin is "" across the CJK
  // locales), so presence is judged against undefined, not truthiness —
  // a truthiness gate would silently borrow another locale's joiner.
  const exact = hintMessages.get(locale)?.[key];
  if (exact != null) return exact;
  const lang = locale.split("-")[0];
  const byLang = [...hintMessages.entries()].find(([k]) => k.split("-")[0] === lang);
  const byLangValue = byLang ? byLang[1][key] : undefined;
  if (byLangValue != null) return byLangValue;
  return hintMessages.get("en-US")?.[key] ?? [...hintMessages.values()][0]?.[key] ?? "";
}

interface OverlayTauriApi {
  core: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
  event: {
    listen: (ev: string, h: (e: { payload: unknown }) => void) => Promise<() => void>;
  };
}

interface Vehicle {
  id: number;
  name: string;
  relation: number;
  shipId: number;
  /** Client-truth localized ship name on the synthesized record lift. */
  shipName?: string | null;
}

interface ArenaInfo {
  matchGroup?: string | null;
  dateTime?: string | null;
  /** Operation scenarios (行动) carry the PCVO* battle script here. */
  scenario?: string | null;
  eventType?: string | null;
  vehicles: Vehicle[];
}

interface OverlayAnchor {
  overlayRect: { x: number; y: number; width: number; height: number };
  rosterRect: { x: number; y: number; width: number; height: number };
  rowCenters: number[];
  teamSplit: number;
  /** False → the anchor used fallback geometry (table not located); the
   *  page renders a hint box instead of (mis)placed stat chips. */
  tableDetected?: boolean;
  /** Per-row alive classification read off the name strips (sunk rows
   *  render dim gray in-game). Same length/order as rowCenters; true =
   *  alive; null/absent = unknown (treat every row as alive). */
  rowAlive?: boolean[] | null;
  /** Roster mode in force backend-side — "plugin" (the in-game probe
   *  telemetry drives the sets/keys) | "passive". Gates the telemetry
   *  listener (the authoritative sunk sets + the game-true sort keys) and
   *  the reconcile pass; the row list itself always renders. An absent
   *  field (older backend) behaves as passive. */
  rosterMode?: string;
}

/** The cached per-player stat (the wire row below, with the per-mode
 *  payloads nested the way `rosterStatView` reads them). */
type Stat = RawStat;

/** Wire shape of one `lookup_players_stats_batch` row — flat per-mode
 *  fields; the batch handler below nests them into a cached `Stat`. */
interface BatchStat {
  /** WG account id — the key the ship-scoped pipeline fetches through. */
  accountId?: number | null;
  winrate?: number | null;
  avgDamage?: number | null;
  pr?: number | null;
  battles?: number | null;
  /** Kills / deaths over the randoms career (the game's own caliber). */
  kdRatio?: number | null;
  rankedWinrate?: number | null;
  rankedPr?: number | null;
  rankedBattles?: number | null;
  rankedAvgDamage?: number | null;
  rankedKdRatio?: number | null;
  globalWinrate?: number | null;
  globalPr?: number | null;
  globalBattles?: number | null;
  globalAvgDamage?: number | null;
  globalKdRatio?: number | null;
  /** The career solo split (randoms-solo) — the solo-scope columns read
   *  this instead of summing per-ship split documents. */
  soloWr?: number | null;
  soloBattles?: number | null;
  /** The solo split's own K/D; null when the split carried no frags/
   *  survival detail (CN answers battles/wins only). */
  soloKdRatio?: number | null;
  /** Clan id from the batch answer (null = clanless / not found) — joins
   *  the hidden-profile 过街老鼠 clan gate below. */
  clanId?: number | null;
  /** Clan tag from the same answer — feeds the Tab sort key's display-name
   *  segment ('[TAG]name', exactly what the game's table sorts by). */
  clanTag?: string | null;
  /** The cluster the stats resolved on — a cross-server Clan-Battles pass
   *  can adopt a foreign-realm account; its per-ship fetch and clan gate
   *  must ride THIS realm, not the window's. */
  realm?: string | null;
  hidden: boolean;
}

/** One settled slot of the CN roster batch on the backend's
 *  `wowsp://roster-stats-progress` event (mirrors
 *  commands::wg_api::RosterStatsProgress; only the CN arm resolves
 *  per-name, so events arrive for CN batches only). `stats` is EXACTLY the
 *  row the batch answer array carries for `name` (null = settled
 *  not-found), so an event-applied row and the resolve-applied row are
 *  interchangeable; `algo` is the PR algorithm the batch ran under. */
interface RosterStatsProgress {
  realm: string;
  name: string;
  algo: string;
  stats: BatchStat | null;
}

/** The settled "no data" cache entry (the null batch-answer row's shape). */
const NO_DATA_STAT: Stat = {
  accountId: null,
  winrate: null,
  avgDamage: null,
  pr: null,
  battles: null,
  kd: null,
  ranked: null,
  global: null,
  solo: null,
  clanId: null,
  clanTag: null,
  hidden: false,
};

/** Map one batch-answer row onto the cached `Stat` shape — shared by the
 *  chunk-apply path and the roster-stats progress event, so an
 *  event-applied row and the resolve-applied row are interchangeable by
 *  construction. */
function statOfBatchRow(r: BatchStat): Stat {
  return {
    accountId: r.accountId ?? null,
    winrate: r.winrate ?? null,
    avgDamage: r.avgDamage ?? null,
    pr: r.pr ?? null,
    battles: r.battles ?? null,
    kd: r.kdRatio ?? null,
    ranked:
      r.rankedBattles != null || r.rankedWinrate != null
        ? {
            winrate: r.rankedWinrate ?? null,
            pr: r.rankedPr ?? null,
            battles: r.rankedBattles ?? null,
            avgDamage: r.rankedAvgDamage ?? null,
            kd: r.rankedKdRatio ?? null,
          }
        : null,
    global:
      r.globalBattles != null || r.globalWinrate != null
        ? {
            winrate: r.globalWinrate ?? null,
            pr: r.globalPr ?? null,
            battles: r.globalBattles ?? null,
            avgDamage: r.globalAvgDamage ?? null,
            kd: r.globalKdRatio ?? null,
          }
        : null,
    // The career solo split, data-only (PR derives per algorithm in the
    // view — utils/shipStatsScope). A split the reliability guard rejects
    // (soloSplitReliable — a transport that mirrors the unsplit pvp node
    // into pvp_solo answers a "solo" share equal to the whole career)
    // caches as null: the solo column shows the honest dash instead of the
    // career numbers wearing a 单排 tag.
    solo:
      soloSplitReliable(r.soloBattles, r.battles) &&
      (r.soloBattles != null || r.soloWr != null)
        ? {
            winrate: r.soloWr ?? null,
            pr: null,
            battles: r.soloBattles ?? null,
            avgDamage: null,
            kd: r.soloKdRatio ?? null,
          }
        : null,
    clanId: r.clanId ?? null,
    clanTag: r.clanTag ?? null,
    // The cluster the answer resolved on — the window realm for same-realm
    // rows, a foreign cluster for cross-server CW rows.
    realm: r.realm ?? null,
    hidden: r.hidden,
  };
}

/** Composition-seal verdict from `lookup_players_composition` (mirrors
 *  `wowsp_tauri_shared::PlayerComposition`; the >200 battles gate, the >20%
 *  minor share and the >50% veteran tier are enforced backend-side — a
 *  veteran flag implies its base flag). null = no data / hidden profile /
 *  that player's lookup failed. */
interface PlayerComposition {
  air: boolean;
  sub: boolean;
  airVeteran: boolean;
  subVeteran: boolean;
}

// main.ts declares Window.__TAURI__ as `unknown` for the whole project —
// name the surface this entry uses instead of redeclaring the global.
const tauri = (window as HostWindow<{ __TAURI__?: OverlayTauriApi }>).__TAURI__;

// Realm is forwarded by create_overlay_window only when it was detected; an
// empty value DISABLES the batch lookups below instead of falling back to a
// guess — querying a wrong realm would silently pin lookalike accounts'
// stats onto the chips. The ONE sanctioned unlock is the probe's ground
// truth (below): a realm-reporting plugin telemetry payload carries the
// local player's cluster straight off the game's roster records.
let realm = new URLSearchParams(window.location.search).get("realm") ?? "";
// ── Probe identity (realm-reporting plugin builds) ──────────────────────
// Per-name ground-truth realms off the game's own roster records, plus the
// local player's cluster. Roster stats route each name to its reported
// cluster (cross-realm guessing stays off for those rows); the per-battle
// map resets on the telemetry's battle id so rows from the previous battle
// cannot bleed into the next one's routing. Validation rides the shared
// utils/realms list (the bare page cannot load Pinia stores, but it can
// load the util).
let identityRealms: Record<string, string> = {};
let identityBattle = "";
// App locale forwarded by create_overlay_window — picks the hint copy.
const locale = new URLSearchParams(window.location.search).get("locale") || "en-US";
// Whether this battle's Tab table is the SINGLE-team layout — the shared
// descriptor + roster classifier (isSingleTeamTabLayout), the SAME layout
// truth the live panel's pill and telemetryExactOrder use. Both the
// verdict and the overlay's own SORT/static gates read this one flag, so
// a CN single-team road can never drop names while the row order took
// another road. Before 2026-12-24 the overlay read anchor.teamSplit here;
// that could disagree with the pill's classifier on the documented rare
// tail (a story battle whose descriptor carries no operation fingerprint),
// leaving the pill and the chips with different layout models. The overlay
// now follows the classifier on that tail too: an accepted calibration
// trade-off recorded in modeColors' docs (anchor still drives geometry). (The
// 2026-10-07 CN calibration and issue #1360's two-team capture remain the
// behavioural basis: the descriptor classifier calls co-op/operation
// single-team and pvp/ranked two-team.)
function singleTeamTable(): boolean {
  if (!arena) return false;
  return isSingleTeamTabLayout(
    arena.matchGroup,
    arena.scenario,
    arena.eventType,
    arena.vehicles.map((v) => v.name),
    hasSingleTeamRoster(arena.vehicles),
  );
}
// CN client static layout — realm 'cn' (the 360 client) on its
// SINGLE-team table only: that table NEVER re-sorts mid-battle — sunk
// rows dim in place at their battle-start positions (observed on the
// real 2026-10-07 co-op Tab capture: a 5-dead ally block still
// interleaving alive rows; see utils/shipClass's module docs). Its
// two-team table moves like every WG-family client (the decompiled key
// carries the alive prefix), so the blockwise machinery runs there.
// The realm can also be unlocked later by the probe's ground-truth self
// realm, so derive the flag per render.
const cnLayout = () => realm === "cn" && singleTeamTable();
// The row-ORDER half (localized ship name, never the nation rank) is the
// CN build's alone now, and SINGLE-team only: the 2026-10-10 Lesta live
// capture showed that client rendering its OWN sort-key order (the
// probe's keys reproduced the table row for row), retiring the "shared
// with Lesta" reading of the 2026-10-09 capture (Bogatyr leading two
// St. Louis rows was Lesta's own nation rank putting russia first — see
// utils/realms's realmUsesShipNameOrder). The never-re-sorts half stays
// CN-only as well. Issue #1360: on a two-team table the 360 client
// renders the decompiled nation rank like the WG family (the capture's
// group ordered Salem(usa), Stalingrad(russia), Napoli(italy) — the
// pinyin reading contradicted 4/4 there), so the permutation stands down
// on that layout and the WG-family key inference takes over.
const nameOrderLayout = () => realmUsesShipNameOrder(realm) && singleTeamTable();
// The Lesta realm breaks EQUAL client keys by the roster's own order
// (live 2026-10-10), so the exact-key sorts compare the keys alone there.
const tieByRosterOrder = () => realm === "ru";

// ── Display prefs (chips / stats source / intel / team averages / seals) ─
// One tolerant read of the statsPrefs blob the main window's store owns
// (see overlayPrefs.ts for the contract): the seal gates, the per-row chip
// content toggles, the three-dimension stats source, the team-intel items
// and the team-average line. The snapshot is RE-read whenever the main
// window's store broadcasts a write (`wowsp://stats-prefs-changed`, see
// refreshPrefs below) — a settings flip applies to the live window, not
// just the next one. The chips follow the same AND-composition as the
// webui surfaces: no PR rating, no seals, and a seal switched off
// individually never renders either.
let PREFS = readOverlayDisplayPrefs();
// The live win-probability estimate's opt-in flag (winprobState.ts) reads
// the SAME blob — hydrated here at boot exactly like the rest, and
// re-synced by refreshPrefs below. Off (the shipped default): the chip
// never paints and the state listener stays inert.
refreshWinprobEnabled();
// Paint the saved plate opacity before the first chip renders: the plates
// read the property off documentElement (backdrop.ts), and a window created
// after the setting was written gets no broadcast to wait for.
applyOverlayBackdropPercent(PREFS.backdropOpacityPct);
// The seal wording is Chinese-community vocabulary — RatingStamp.tsx
// renders nothing under a non-zh UI locale, and the overlay chips follow
// suit.
let SEALS_SHOWN = PREFS.sealsOn && locale.startsWith("zh");
// Whether ANY per-row number (winrate / PR / battles / avg damage) can
// render — gates the placeholder faces and the "querying" badge. PR
// columns drop out while the rating master is off, exactly like the
// webui's rosterColumns().
let ANY_CHIP_ON = effectiveOverlayColumns(PREFS.columns, PREFS.prOn).length > 0;
// Which battle-mode career the chip columns + team averages render,
// resolved per battle in render() ("follow" tracks the arena's mode key;
// the fixed scopes and the global merge pin it).
let statsMode: ResolvedStatsMode = "random";
// Any configured column resolves past the account careers (a ship,
// ship-solo or class column — the plain solo scope reads the career solo
// split): every landed human stat then also carries the player's full
// per-ship list, and the
// column views aggregate it through the SAME utils/shipStatsScope the
// main-window panels use. Re-derived on every prefs refresh (refreshPrefs
// below).
let SHIP_SCOPE_ON = columnsNeedShipStats(PREFS.columns, PREFS.prOn);
// Bumped whenever the stats cache is invalidated wholesale (a PR-algo
// param flip): in-flight batches snapshot it and discard answers computed
// under the previous algo instead of re-caching stale numbers.
let statsGeneration = 0;
// The effective PR-algo param the stats pipeline last ran under (the batch
// RPC takes prAlgo; omitted while PR is off = the backend's winrate
// default). Tracked as its own variable — NOT re-derived from PREFS — so a
// flip chain like expected → PR off → winrate still sees the off step's
// invalidation and never shows expected-computed PRs under the winrate
// label (the main window's roster cache keys carry the algo and re-fetch
// through the same chain).
let statsAlgo: PrAlgo = PREFS.prAlgo ?? "winrate";

/** Re-read the statsPrefs blob after the main window's store wrote it (the
 *  `wowsp://stats-prefs-changed` broadcast — see stores/statsPrefs.ts) and
 *  re-derive the module gates, so a settings flip applies to the live
 *  window instead of only the next one. The career batch needs no re-query
 *  for the stats-source dims (one answer carries all three battle modes)
 *  and neither do the display toggles — a re-render through the refreshed
 *  snapshot is the whole update. The plate opacity needs no render either:
 *  it is a CSS property apply on <html> (backdrop.ts). The PR-algo param is
 *  the one pref the cached numbers BAKED IN at fetch time: an effective
 *  flip invalidates the cached careers and per-ship lists so the chips
 *  re-query under the new algo, matching the main window's roster pipeline.
 *  The wholesale clear also drops the cached clan tags, so the believed Tab
 *  order degrades to tag-less for the re-query's span — the same face a
 *  battle start has, and re-heals the moment the batch lands; cheaper to
 *  accept than showing old-algo numbers. */
function refreshPrefs(): void {
  const prevAlgo = statsAlgo;
  PREFS = readOverlayDisplayPrefs();
  // The glass re-styles from the same snapshot: a custom property repaint
  // needs no render pass (see the doc above).
  applyOverlayBackdropPercent(PREFS.backdropOpacityPct);
  SEALS_SHOWN = PREFS.sealsOn && locale.startsWith("zh");
  ANY_CHIP_ON = effectiveOverlayColumns(PREFS.columns, PREFS.prOn).length > 0;
  SHIP_SCOPE_ON = columnsNeedShipStats(PREFS.columns, PREFS.prOn);
  // The estimate's opt-in flag rides the same blob: a flip mid-battle drops
  // the held frame (so the chip goes out on this repaint) or lets the next
  // frame start it.
  refreshWinprobEnabled();
  const nextAlgo = PREFS.prAlgo ?? "winrate";
  if (nextAlgo !== prevAlgo) {
    statsGeneration += 1;
    stats.clear();
    shipFetched.clear();
    statsAlgo = nextAlgo;
  }
}

// Custom seal pictures (settings' seal customizer → commands::stamps):
// kind → asset-protocol URL. Read at startup and RE-read whenever the main
// window broadcasts a stamps-folder write (`wowsp://stamps-changed`, see
// stores/stampOverrides.ts). A kind absent from this map shows the plain
// text seal; the kind-keyed file name in the stamps folder IS the state,
// so a plain list call is the whole sync.
const CUSTOM_STAMPS: Partial<Record<StampKind, string>> = {};
let stampsSequence = 0;
async function loadCustomStamps(invoke: OverlayTauriApi["core"]["invoke"]) {
  const sequence = ++stampsSequence;
  try {
    const files = (await invoke("stamp_list")) as Array<{ kind: string; path: string }>;
    const { convertFileSrc } = await import("@tauri-apps/api/core");
    // Rebuild wholesale, like the main window's refreshStampOverrides: the
    // listing IS the state, and a reset deletes the kind's file — a
    // merge-only update would keep the reset kind's stale URL rendering a
    // dead image instead of falling back to the text seal.
    const next: Partial<Record<StampKind, string>> = {};
    for (const f of files) {
      if ((Object.keys(STAMP_WORDING) as string[]).includes(f.kind)) {
        next[f.kind as StampKind] = convertFileSrc(f.path);
      }
    }
    // A newer import/reset owns the display even if this read finishes last.
    if (sequence !== stampsSequence) return;
    for (const key of Object.keys(CUSTOM_STAMPS) as StampKind[]) {
      if (next[key] === undefined) delete CUSTOM_STAMPS[key];
    }
    Object.assign(CUSTOM_STAMPS, next);
  } catch {
    // shell without the stamp commands / no customizations — defaults show
  }
}

let arena: ArenaInfo | null = null;
let anchor: OverlayAnchor | null = null;
// Per-battle trusted sunk sets, fed by the `wowsp://sink-attrib` events
// (the Rust sink solver names WHO sank by strip-fingerprint matching).
// While a side stays exact, render()'s row list re-sorts and flags by the
// set (the game's own mid-battle regroup) — see utils/sunkTracker.ts.
const sunk = new SunkTracker();
// True while plugin telemetry is the authoritative sink source for the
// current battle (a valid event applied under roster mode "plugin"): the
// anchor's capture-derived alive vector then LAGS the plugin (it only
// updates on Tab holds), so its reconcile must not degrade the sets.
let telemetryAuthoritative = false;
/** The plugin's trusted sunk names, flat — the authoritative dim/split
 *  source read this instead of the capture alive vector. */
let pluginSunkNames: Set<string> | null = null;
/** The plugin's game-true TAB sort keys (telemetry `sortKeys`, read off
 *  the avatars' ship components — the client's own ShipSystem key string).
 *  When the map covers a side's roster, the row list's sort switches to
 *  key + '[TAG]nickname' — the exact string the game's Tab sort compares —
 *  instead of the offline per-realm inference. Dropped with the alive sets
 *  on a stale stream (a dead plugin must not keep pinning rows
 *  game-true). */
let telemetrySortKeys: Record<string, string> | null = null;
/** The probe-bridged roster order (telemetry `rosterOrder` — the game's
 *  own records sequence): the tie base for EQUAL client keys and equal
 *  offline segments, pre-ordering each side's list. Dropped with the
 *  sort keys on a stale stream. */
let telemetryRosterOrder: string[] | null = null;
/** The records' localized ship names (telemetry `shipNames`) — the CN
 *  name-order segment verbatim off the game's own roster data; empty on
 *  a build whose records carry no such field (the DB name then stays).
 *  Same lifecycle as the sort keys. A row absent from this map falls back
 *  to its synthesized record's `shipName` (resolveClientShipName, the
 *  same shared rule the live panel uses). */
let telemetryShipNames: Record<string, string> | null = null;
// Latest `wowsp://overlay-status` detection state (mirrors OverlayState on
// the wire; null before the first event). Picks the two-level hint copy:
// only `fallback` is a tried-and-failed state, everything else still reads
// as "locating".
let statusState: string | null = null;
const stats = new Map<string, Stat>();
const pending = new Set<string>();
let batchTimer: ReturnType<typeof setTimeout> | null = null;
// Composition seals get their OWN cache + batch pipeline: the lookup rides
// behind the stats batch (only names whose stats already landed are queued)
// but retries independently — a failed seal batch must not stretch the
// stats backoff and vice versa.
const compositions = new Map<string, PlayerComposition | null>();
const compPending = new Set<string>();
let compBatchTimer: ReturnType<typeof setTimeout> | null = null;
let compInFlight = false;
let compRetryTimer: ReturnType<typeof setTimeout> | null = null;
let compRetryDelayMs = 2000;

// Hidden-profile 过街老鼠 clan gate: the verdict map is keyed by
// `${realm}:${clanId}` (not by name — two hidden clanmates share one
// verdict, and the shared lookupClanWinrate module dedupes them onto one
// clans/info request too). An ABSENT key = verdict not in yet → the chip
// holds its rat stamp; a stored null = the lookup failed → fail-open stamp;
// a number goes straight into careerStamp's gate.
const clanWinrates = new Map<string, number | null>();
const clanGateOut = new Set<string>();

/** Resolve the clan gate for every roster name whose stats already landed
 *  hidden with a clan. Gated on SEALS_SHOWN like the composition pipeline:
 *  with seals off no stamp ever renders, so the verdict would be dead
 *  weight. Verdicts land asynchronously and re-render — battle switches
 *  don't invalidate them (clan aggregate winrates don't churn mid-session). */
function scheduleClanGates() {
  if (!SEALS_SHOWN || !realm || !arena) return;
  for (const v of arena.vehicles) {
    if (AI_NAME.test(v.name)) continue;
    const st = stats.get(cacheKey(v.name));
    if (!st?.hidden || st.clanId == null) continue;
    // Cross-server CW rows resolved on a foreign cluster gate on THAT
    // realm's clans/info.
    const gateRealm = st.realm ?? realm;
    const key = clanWinrateKey(gateRealm, st.clanId);
    if (clanWinrates.has(key) || clanGateOut.has(key)) continue;
    clanGateOut.add(key);
    void lookupClanWinrate(gateRealm, st.clanId).then((wr) => {
      clanGateOut.delete(key);
      // Only the first verdict for a clan wins the slot — later duplicates
      // (there shouldn't be any) must not resurrect a failed verdict.
      if (!clanWinrates.has(key)) clanWinrates.set(key, wr);
      render();
    });
  }
}

const cacheKey = (name: string) => `${realm}:${name}`;

/** Whether the current battle is a Clan Battle (军团战) — those can be
 *  cross-server, so the batch rides the backend's cross-realm pass for
 *  names the window realm cannot explain. Same semantics as the webui's
 *  modeKey clan bucket (matchGroup containing "clan"). */
const crossRealmBattle = () => (arena?.matchGroup ?? "").toLowerCase().includes("clan");

/** The row's ship id by nickname (the chips are name-keyed; the arena's
 *  vehicles carry the id — per-row scoping keys off the ship that player
 *  is sailing in THIS battle). Rosters are small and renders are
 *  anchor-driven, so a fresh scan per call beats keeping a map in sync. */
function shipIdOfName(name: string): number | null {
  for (const v of arena?.vehicles ?? []) {
    if (v.name === name) return v.shipId ?? null;
  }
  return null;
}

/** The roster's account ids for one batch chunk, index-aligned with
 *  `names` (null slot = unknown). The probe's roster records carry every
 *  player's real account id in `vehicles[].id`, and ONE account/info
 *  request resolves a whole chunk of them — versus one account/list per
 *  nickname, which bursts past Lesta's 10 requests/second per-IP budget
 *  and leaves the rejected chunks blank for the rest of the battle. A slot
 *  stays null when the roster has no usable id (a walk-sourced frame
 *  writes 0, bots carry negative placeholders) or when the name matches
 *  MORE than one roster row: the first-match pick used to hand BOTH
 *  same-named rows one id, and while the name path live-verifies its
 *  answer, a shipped id pins a stranger's row — ambiguity resolves to
 *  null instead (unique names keep theirs). A chunk that knows NONE
 *  answers null, so the RPC keeps its name-only shape. */
function rosterAccountIds(names: string[]): (number | null)[] | null {
  const ids = names.map((name) => {
    const matches = (arena?.vehicles ?? []).filter((v) => v.name === name);
    if (matches.length !== 1) return null;
    const id = matches[0]?.id ?? 0;
    return id > 0 ? id : null;
  });
  return ids.some((id) => id != null) ? ids : null;
}

/** One player's display numbers for ONE column scope: the account
 *  careers for "global" and "solo" (the career carries the solo split),
 *  the per-ship aggregate otherwise — the same utils/shipStatsScope
 *  module the main-window panels resolve through. */
function columnStatView(name: string, scope: OverlayColumnScope): RosterModeNumbers {
  const st = stats.get(cacheKey(name));
  return scopedRosterView(
    st,
    shipIdOfName(name),
    overlayColumnDims(scope, PREFS.battleScope),
    statsMode,
    PREFS.prAlgo ?? "winrate",
  );
}

/** The row plate's skill-emphasis triplet ("R G B", the value overlay.scss
 *  slots into `rgb(var(--overlay-chip-tint) / …)`), or null when the row
 *  gets the fixed gray plate instead. The emphasis is the settings' two-
 *  option choice (PREFS.plateEmphasis, already AND-composed with the PR
 *  master switch): `"color"` mixes in the player's PR band, `"neutral"`
 *  leaves the triplet unset so every row keeps ONE gray plate — the older
 *  look, for users who do not want the background to grade people.
 *
 *  The rating follows the FIRST configured PR column's scope — the PR the
 *  user actually put on screen — with the account career as the fallback
 *  when no PR column is configured, exactly the rule the live roster's
 *  prTintVars keeps. Rows without stats yet, hidden profiles and PR
 *  columns still owing their per-ship list answer null (the gray plate) in
 *  both modes instead of guessing. */
function rowTint(name: string): string | null {
  if (PREFS.plateEmphasis !== "color") return null;
  const column = PREFS.columns.find((c) => c.metric === "pr");
  const st = stats.get(cacheKey(name));
  if (!st || st.hidden) return null;
  return prTintTriplet(columnStatView(name, column?.scope ?? "global").pr);
}

function fmtDamage(avg: number): string {
  return avg >= 100000 ? `${Math.round(avg / 1000)}k` : `${(avg / 1000).toFixed(1)}k`;
}

function fmtBattles(n: number): string {
  return n >= 100000 ? `${Math.round(n / 1000)}k` : n >= 10000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

/** One battle count wearing its locale's unit ("1234 场" / "1234 battles")
 *  — split around the {n} placeholder so the count itself stays a pure
 *  ASCII run on the mono face (.overlay-num n-battles), while the unit
 *  word drops into .overlay-unit (the text face, one size down) beside
 *  it. Both halves sit INSIDE the bold value, so the whole face keeps
 *  one color (including the thin-sample red) and the measured column
 *  covers the whole face. Every battle-count chip face carries the unit:
 *  with all four chip toggles on, a bare number between the PR and the
 *  damage figures is exactly what a Tab-glance misreads. The count itself
 *  keeps fmtBattles' compaction — a unit must not widen the chip by
 *  digits the roster table already has no room for. */
function battlesText(n: number): string {
  const pattern = localized("battlesCount");
  const at = pattern.indexOf("{n}");
  const number = `<span class="overlay-num n-battles">${fmtBattles(n)}</span>`;
  if (at < 0) return number;
  // Empty slices (a pattern ending exactly in {n}) emit no unit box.
  const unit = (text: string) =>
    text ? `<span class="overlay-unit">${text}</span>` : "";
  return (
    (at > 0 ? unit(pattern.slice(0, at)) : "") + number + unit(pattern.slice(at + 3))
  );
}

/** The chasing three-dot loading face: three beads whose brightness runs
 *  one after the other in an unbroken loop while a lookup is still owed.
 *  render() rebuilds the whole DOM on every event, which would restart a
 *  plain CSS loop on each anchor/telemetry pass — so every bead's
 *  animation-delay comes in inline, phase-locked to the shared clock (a
 *  negative delay starts the loop mid-cycle): each rebuild lands the chase
 *  exactly where the previous tree left it and the run reads as one
 *  unbroken marquee. The beats sit a third of the period apart, so exactly
 *  one bead peaks at a time. */
const DOTS_PERIOD_MS = 1200;

function loadingDots(): string {
  const phase = performance.now() % DOTS_PERIOD_MS;
  const step = DOTS_PERIOD_MS / 3;
  const beads = [0, 1, 2]
    .map(
      (i) =>
        `<i style="animation-delay:${(
          -((phase + i * step) % DOTS_PERIOD_MS) /
          1000
        ).toFixed(3)}s"></i>`,
    )
    .join("");
  return `<span class="overlay-dots">${beads}</span>`;
}

/** The ABSENCE face for a figure cell (and the whole-cell one in statFace):
 *  a short rule PAINTED as a box (.overlay-dash), not the "—" glyph. The
 *  em-dash's ink rides high and off-center inside its advance width, so a
 *  column of absent cells read as dashes floating toward one edge of their
 *  measured cells; the drawn rule is an inline block that centers against
 *  the figure line itself (overlay.scss), and it takes the cell's muted
 *  color through currentColor like any figure would. */
const DASH_HTML = `<i class="overlay-dash" aria-hidden="true"></i>`;

/** Whether this roster name's stat answer is still OWED by the query
 *  pipeline — queued, in flight, or under a live backoff / not-found
 *  re-queue — the state the chasing dots render. A name outside these
 *  states with no cached stat is a FINAL absence this battle (lookups
 *  disabled — no detected realm — or the retry budgets spent) and keeps
 *  the honest muted dash: dots that can never resolve would lie. */
function statPending(name: string): boolean {
  return (
    realm !== "" &&
    (pending.has(name) ||
      inFlight ||
      batchTimer != null ||
      retryTimer != null ||
      notFoundRetry.has(name))
  );
}

/** The seal node beside the chip numbers: the seal's wording as PLAIN
 *  TEXT in cinnabar — the overlay deliberately skips the calligraphy
 *  bitmaps the in-app RatingStamp faces press (chips are too small for
 *  the 2x2 face) — or the user's custom picture for a PRIMARY-tier seal
 *  (the secondary tier has no icon capability; its wording is what the
 *  customizer's label editor edits, and stampWording applies that map).
 *  The stamps carry no tooltip. data-stamp carries the kind to chipFit's
 *  trim pass (comp seals before career verdicts when a chip must shrink
 *  to stay inside the window). */
function stampNode(kind: StampKind): string {
  if (PREFS.sealsDisabled.has(kind)) return "";
  const label = stampWording(kind, PREFS.sealLabels);
  const custom = stampTier(kind) === "primary" ? CUSTOM_STAMPS[kind] : undefined;
  if (custom != null) {
    return `<img class="overlay-stamp" data-stamp="${kind}" src="${custom}" alt="${label}">`;
  }
  return `<span class="overlay-stamp" data-stamp="${kind}">${label}</span>`;
}

/** Scope → the muted word the COLUMN HEAD row prefixes onto a non-global
 *  column's metric word (overlay.json carries the wording per locale; the
 *  global scope answers "" — the unprefixed metric word IS the account
 *  career). */
function scopeWord(scope: OverlayColumnScope): string {
  if (scope === "solo") return localized("colScopeSolo");
  if (scope === "ship") return localized("colScopeShip");
  if (scope === "shipSolo") return localized("colScopeShipSolo");
  if (scope === "class") return localized("colScopeClass");
  return "";
}

/** Metric → the head row's word (colHeadWinrate → 胜率 / WR …; the K/D
 *  word is the locale's short term, "K/D" itself wherever the translated
 *  phrase would run long). */
function headWord(metric: OverlayColumnMetric): string {
  if (metric === "winrate") return localized("colHeadWinrate");
  if (metric === "pr") return localized("colHeadPr");
  if (metric === "battles") return localized("colHeadBattles");
  if (metric === "kd") return localized("colHeadKd");
  return localized("colHeadDmg");
}

/** The per-side COLUMN HEAD row: one muted word per configured column,
 *  prefixed with its scope when the column is not the global career
 *  (单排胜率 / Solo WR), riding the SAME data-col cells the figures do so
 *  chipFit's alignMetricColumns pins header and figures to one width per
 *  column — the head line then reads as the top of the very table the
 *  rows form, and the ENEMY side mirrors the column order exactly like
 *  the rows (the reversal happens here too). The scope tags used to ride
 *  inside every figure cell; one head word per column says it once,
 *  cleaner, and stays legible even when the column's figures are all
 *  dashes. */
function headRow(side: "ally" | "enemy"): string {
  const cols = effectiveOverlayColumns(PREFS.columns, PREFS.prOn);
  const ordered = side === "enemy" ? [...cols].reverse() : cols;
  const colIndex = new Map(cols.map((c, i) => [c, i] as const));
  const join = localized("colHeaderJoin");
  return ordered
    .map((col) => {
      const scope = scopeWord(col.scope);
      const label = scope === "" ? headWord(col.metric) : scope + join + headWord(col.metric);
      return `<b data-col="${colIndex.get(col) ?? 0}">${label}</b>`;
    })
    .join("");
}

/** The per-row number block, one COLUMN per configured scope × metric
 *  pair. Each metric is its own right-aligned cell (the bold value; the
 *  data-col hook lets alignMetricColumns pin every row's cell to the
 *  column's widest face across the roster), and the cells keep only
 *  their own 4px side margins between them — no dot separators. A metric
 *  with no value renders its drawn dash in the same cell, keeping the
 *  column — EXCEPT a ship/class cell whose per-ship list is still owed,
 *  which keeps the chasing dots in its own cell instead: the parts of the
 *  row that already hold numbers (the career columns — global/solo — land
 *  with the stats batch) render immediately, so a slow per-ship transport
 *  holds back only its own columns, never the whole row. Which column is
 *  which scope is the head row's job (headRow above), never a per-cell
 *  tag. The ENEMY side renders the columns REVERSED so the two sides
 *  mirror each other around the game's table (config order reads
 *  left→right on the ally block); the data-col key stays the config
 *  column, so the shared measured widths keep the mirrored halves
 *  symmetric. */
function chipColumns(name: string, side: "ally" | "enemy", st: RawStat): string {
  const cols = effectiveOverlayColumns(PREFS.columns, PREFS.prOn);
  const ordered = side === "enemy" ? [...cols].reverse() : cols;
  const colIndex = new Map(cols.map((c, i) => [c, i] as const));
  const parts: string[] = [];
  const fig = (cls: string, text: string) =>
    `<span class="overlay-num ${cls}">${text}</span>`;
  for (const col of ordered) {
    const slot = `data-col="${colIndex.get(col) ?? 0}"`;
    const v = columnStatView(name, col.scope);
    // A ship, ship-solo or class column whose per-ship list is still owed
    // keeps the dots; everything else settles to the drawn dash (see
    // statFace for the whole-row states — the batch itself still owed, or
    // spent). The waiting face rides a col-waiting cell (CENTERED, bright)
    // instead of the muted right-aligned dash face: beads pressed to the
    // column's right edge with a hole to their left read as a gap in the
    // row, not as "this column is coming".
    const shipsOwed =
      (col.scope === "ship" || col.scope === "shipSolo" || col.scope === "class") &&
      st.accountId != null &&
      st.ships === undefined;
    const absent = shipsOwed ? loadingDots() : DASH_HTML;
    const absentCls = shipsOwed ? "col-waiting" : "muted";
    if (col.metric === "winrate") {
      parts.push(
        v.winrate != null
          ? `<b ${slot} style="color:${winrateColor(v.winrate)}">${fig("n-wr", `${v.winrate.toFixed(1)}%`)}</b>`
          : `<b ${slot} class="${absentCls}">${fig("n-wr", absent)}</b>`,
      );
    } else if (col.metric === "pr") {
      parts.push(
        v.pr != null
          ? `<b ${slot} style="color:${prTier(v.pr).color}">${fig("n-pr", `${Math.round(v.pr)}`)}</b>`
          : `<b ${slot} class="${absentCls}">${fig("n-pr", absent)}</b>`,
      );
    } else if (col.metric === "battles") {
      // Red under 200 battles (thin-sample warning), plain above — on the
      // ACCOUNT column only: a scoped count under 200 is the norm (most
      // ships never see 200 battles), the same rule the roster panels'
      // battles cells keep (utils/winrate battlesColor). The count lands
      // with its localized unit (battlesText), inside the same measured
      // cell.
      const color = col.scope === "global" ? battlesColor(v.battles) : undefined;
      parts.push(
        v.battles != null
          ? `<b ${slot}${color ? ` style="color:${color}"` : ""}>${battlesText(v.battles)}</b>`
          : `<b ${slot} class="${absentCls}">${fig("n-battles", absent)}</b>`,
      );
    } else if (col.metric === "kd") {
      // The game's two-decimal K/D face, plain ink — no color band exists
      // for a kills/deaths ratio, unlike the tier-colored figures.
      parts.push(
        v.kd != null
          ? `<b ${slot}>${fig("n-kd", v.kd.toFixed(2))}</b>`
          : `<b ${slot} class="${absentCls}">${fig("n-kd", absent)}</b>`,
      );
    } else {
      parts.push(
        v.avgDamage != null
          ? `<b ${slot} style="color:${damageColor(v.avgDamage)}">${fig("n-dmg", fmtDamage(v.avgDamage))}</b>`
          : `<b ${slot} class="${absentCls}">${fig("n-dmg", absent)}</b>`,
      );
    }
  }
  return parts.join("");
}

/** HTML-escape one game-controlled string (roster names are game data). */
function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** The row's display name — the game's own '[TAG]nickname' string: the
 *  roster name verbatim when it already carries its clan tag, the landed
 *  stats' clan tag filling a bare one the moment the batch arrives (the
 *  same reactive rule the sort keys follow). Escaped.
 *
 *  The name column is the FALLBACK row's identity and the overlay's whole
 *  failure visibility: a stats outage (wrong realm baked into the window
 *  URL, unreachable API, lookups disabled) can empty the numbers, never
 *  the name — on a Lesta client whose realm the main window had not
 *  detected, an anonymous face here used to read as "the overlay never
 *  appeared at all". Game-true rows (battleOrderExact) carry no name
 *  cell — the game's own table names those rows at the same Y. */
function displayNameOf(name: string): string {
  const tagged = name.startsWith("[") && name.includes("]");
  const tag = tagged ? null : stats.get(cacheKey(name))?.clanTag;
  return escapeHtml(tag ? `[${tag}]${name}` : name);
}

/** The stat column's face for one player: the configured number block, or
 *  the loading/absence placeholders — the chasing three-dot marquee while
 *  the batch is still owed, the drawn dash for a settled row whose lookups
 *  are disabled or budget-spent, the red dot for a hidden profile, the
 *  muted bot label for AI rows (they carry no lookup). Once the batch has
 *  landed, the number block renders PER COLUMN: a ship/class cell whose
 *  per-ship list is still owed keeps the dots inside its own cell while
 *  the career columns (global/solo) already show their numbers — the row
 *  displays every part it has instead of waiting on the slowest dimension
 *  (see chipColumns). Nothing at all with every number toggle off (the row
 *  then carries seals/name only). A story-layout bot row never reaches
 *  here — the render loop drops it. */
function statFace(name: string, side: "ally" | "enemy"): string {
  if (!ANY_CHIP_ON) return "";
  if (AI_NAME.test(name)) return `<span class="muted">${localized("botLabel")}</span>`;
  const st = stats.get(cacheKey(name));
  if (!st) return statPending(name) ? loadingDots() : `<span class="muted">${DASH_HTML}</span>`;
  if (st.hidden) return `<span class="hidden">●</span>`;
  return chipColumns(name, side, st);
}

/** The row's seal cluster (career verdict + composition tags through the
 *  shared merge rule, resolveStamps). Every seal of a side sits on ONE
 *  flank — the outermost one, past the name column — so the stats and name
 *  columns stay clean for every row; the cluster rides the same merge
 *  semantics as ever: a 神了 or 猴 verdict alongside comp tags collapses
 *  into the merged 空中神人 / 水下神人 / 空中小猴 / 水下小猴 seals, which
 *  replace (consume) their constituents; 蛆 and 过街老鼠 each suppress the
 *  comp tags entirely, and a >50% class share upgrades the minor tag to
 *  the veteran 奶龙 / 奶蛙 seal in the career-leads-then-air-then-sub order.
 *  A name without stats yet shows no seal at all — the verdicts are
 *  derived from data the stats/composition batches bring. Hidden profiles
 *  with a clan additionally HOLD their seal until the clan verdict lands
 *  (absent map entry): a strong clan (beating the 53% gate) excuses them,
 *  and a stamp that flashes first and retracts a beat later would be worse
 *  than none. A failed verdict arrives as null and stamps fail-open, same
 *  as a clanless profile. Verdicts always grade the OVERALL career — even
 *  when the numbers beside them render the ranked source. AI rows carry no
 *  seals (they carry no account). */
function sealNodes(name: string): string {
  if (!SEALS_SHOWN || AI_NAME.test(name)) return "";
  const st = stats.get(cacheKey(name));
  let career: StampKind | null = null;
  if (st) {
    // Non-null clanId on a hidden profile = gated: an absent verdict
    // (undefined) holds the seal; a landed one (number, or null = failed
    // lookup) goes into the gate.
    const clanId = st.hidden ? st.clanId : null;
    const verdict =
      clanId != null
        ? clanWinrates.get(clanWinrateKey(st.realm ?? realm, clanId))
        : undefined;
    if (!(clanId != null && verdict === undefined)) {
      career = careerStamp(st.pr, st.battles, st.winrate, st.hidden, verdict);
    }
  }
  const comp = compositions.get(cacheKey(name)) ?? null;
  return resolveStamps(career, comp).map(stampNode).join("");
}

/** Whether this row's stat face is a PLACEHOLDER carrying no figures at
 *  all: the bot label, the hidden profile's red dot, the whole-row loader
 *  (batch still owed) or the settled dash (lookups spent). Placeholder
 *  rows mark their stat cell sparse (overlay-chip__stat--sparse) so
 *  chipFit's alignStatColumns leaves the cell at its own compact width
 *  instead of stretching it to the side's pinned figure width — a lone
 *  dot floating in a figures-wide cell reads as a hole in the middle of
 *  the row, while the compact [dot][name][seal] cluster reads as that
 *  row's whole answer. The row rejoins the pin the moment figures land. */
function statFaceSparse(name: string): boolean {
  if (!ANY_CHIP_ON) return false;
  if (AI_NAME.test(name)) return true;
  const st = stats.get(cacheKey(name));
  return st == null || st.hidden;
}

/** One player's line face: the stat column, the seals, and — only while
 *  the row order is NOT game-confirmed (`exactOrder` false — the
 *  BATTLE-level verdict battleOrderExact, the pill's grade) — the name
 *  column, arranged so the STATS column sits against the table's
 *  edge, the NAME column outside it and the seals on the outermost flank.
 *  A confirmed game-true row hangs beside a table line the game itself has
 *  named at the same Y, so its chip drops the name column outright; the
 *  moment key coverage or the plugin degrades, the self-describing line
 *  returns: enemies read [stats][name][seals] growing rightward (stats
 *  innermost against the table, names left-aligned), allies mirror it
 *  [seals][name][stats] growing leftward (stats innermost against the
 *  table, names right-aligned).
 *
 *  The 过街老鼠 verdict only lands on a hidden profile, whose stat face is
 *  the lone red dot — the row carries BOTH: the badge in the seals flank
 *  and the dot riding a COMPACT (sparse) stat cell that hugs the table's
 *  edge (the render loop marks the chip overlay-chip--rat so chipFit's
 *  trim pass keeps the verdict). An exact row with nothing
 *  visible at all (every number toggle off, no seals landed yet) still
 *  returns the EMPTY STRING — the render loop skips the row instead of
 *  painting an empty chip pill. */
// ── Player markers (玩家标记) ── the LOCAL colored marker list, fetched
// once through the same bare invoke the stamps use. Every row matches by
// nickname (the user typed the name); the resolved account id sharpens the
// match when the stats batch brought one. A failed fetch cools down for a
// minute instead of retrying on every render pass.
type OverlayMarkerColor = "red" | "yellow" | "purple";
const markersByNickname = new Map<string, OverlayMarkerColor>();
const markersByAccountId = new Map<number, OverlayMarkerColor>();
let markersLoaded = false;
let markersLoading = false;
let markersFailedAt = 0;
/** An edit arrived while the initial fetch was in flight — refetch when
 *  it settles (see the changed listener). */
let markersDirty = false;
const MARKERS_RETRY_MS = 60_000;

function normNick(name: string): string {
  return name.trim().toLowerCase();
}

function ensureMarkers(): void {
  if (markersLoaded || markersLoading) return;
  if (markersFailedAt !== 0 && Date.now() - markersFailedAt < MARKERS_RETRY_MS) return;
  if (!tauri) {
    // Browser dev (no Tauri runtime): no markers — no dots, no fetches.
    markersLoaded = true;
    return;
  }
  markersLoading = true;
  void (async () => {
    try {
      const list = (await tauri.core.invoke("markers_list")) as Array<{
        nickname: string;
        color: OverlayMarkerColor;
        accountId?: number | null;
      }>;
      // Refetch path (markers-changed): clear before filling so a
      // removed marker cannot survive in the maps.
      markersByNickname.clear();
      markersByAccountId.clear();
      for (const entry of list ?? []) {
        markersByNickname.set(normNick(entry.nickname), entry.color);
        if (entry.accountId != null) {
          markersByAccountId.set(entry.accountId, entry.color);
        }
      }
      markersLoaded = true;
      render();
    } catch {
      markersFailedAt = Date.now();
    } finally {
      markersLoading = false;
      if (markersDirty) {
        markersDirty = false;
        markersLoaded = false;
        ensureMarkers();
      }
    }
  })();
}

/** The row's marker dot — nickname (the user's typed judgment) first, the
 *  resolved account id second. */
function markerDot(name: string): string {
  if (AI_NAME.test(name)) return "";
  const st = stats.get(cacheKey(name));
  const color =
    markersByNickname.get(normNick(name)) ??
    (st?.accountId != null ? markersByAccountId.get(st.accountId) : undefined);
  if (!color) return "";
  return `<span class="overlay-chip__mk overlay-chip__mk--${color}"></span>`;
}

function rowFace(name: string, side: "ally" | "enemy", exactOrder: boolean): string {
  const stat = statFace(name, side);
  const seals = sealNodes(name);
  const cell = `<span class="overlay-chip__stat${
    statFaceSparse(name) ? " overlay-chip__stat--sparse" : ""
  }">${stat}</span>`;
  if (exactOrder) {
    // Nothing visible at all (every number toggle off, no seals landed yet,
    // no name cell on a game-true row): an empty string — the render loop
    // skips the row instead of painting an empty chip pill.
    if (!stat && !seals) return "";
    return side === "ally" ? seals + cell : cell + seals;
  }
  const label = `<span class="overlay-chip__name">${displayNameOf(name)}${markerDot(name)}</span>`;
  return side === "ally" ? seals + label + cell : cell + label + seals;
}

/** One side's team aggregate + the loading state around it (see
 *  teamAggregateFor) — what both summary cards consume for the averages
 *  line, their OWN side's and (for the comparative tone) the opposing
 *  side's alike. */
interface SideTeamStats {
  agg: TeamAggregate;
  loading: boolean;
}

/** One side's team averages + the loading state around them. Called once
 *  per side in the render block, BEFORE either card renders, so each card
 *  can color its figures against the other's (see teamSummaryCard). The
 *  aggregate grades the ACCOUNT careers (the global column scope) — the
 *  per-column scoped numbers ride the rows and the live panel's per-column
 *  headers instead. The loading flag: any human on the side still owes the
 *  batch (or, ship-scoped, its per-ship list). A mean over the rows landed
 *  so far would read as a verdict and then shift as the rest arrives, so
 *  while the loading holds every average renders the chasing dots; a side
 *  whose lookups are disabled or budget-spent (statPending false
 *  everywhere) settles to the partial mean with the honest dashes, exactly
 *  as before. */
function teamAggregateFor(vehicles: Vehicle[]): SideTeamStats {
  const loading = vehicles.some((v) => {
    if (AI_NAME.test(v.name)) return false;
    const st = stats.get(cacheKey(v.name));
    if (!st) return statPending(v.name);
    return SHIP_SCOPE_ON && !st.hidden && st.accountId != null && st.ships === undefined;
  });
  const agg = aggregateTeamStats(
    vehicles
      .filter((v) => !AI_NAME.test(v.name))
      .map((v) => {
        const st = stats.get(cacheKey(v.name));
        const v2 = st && !st.hidden ? rosterStatView(st, statsMode) : null;
        return {
          winrate: v2?.winrate ?? null,
          pr: v2?.pr ?? null,
          battles: v2?.battles ?? null,
          damage: v2?.avgDamage ?? null,
          kd: v2?.kd ?? null,
          tier: shipTierOf(v.shipId),
        };
      }),
    PREFS.weightedTeamWr,
  );
  return { agg, loading };
}

/** One side's summary card, directly below that side's column — two lines.
 *  Line 1 carries the side label and the consumable intel (radar / hydro /
 *  smoke estimate counts, then the LONGEST radar range — the distance a
 *  player must respect — joined into the same separator chain), one
 *  unconditional line with no settings switch. Line 2 carries the optional
 *  team averages (mean winrate — tier-weighted per the stats prefs, the
 *  same aggregate the live panel's column titles use — mean PR gated by
 *  the PR master, and mean avg damage) behind the single `teamAvgEnabled`
 *  switch, everything on it unconditional. When the averages render they
 *  color COMPARATIVELY: per metric the higher side's settled figure goes
 *  green and the lower red (the winrate-tier pair) — equal figures,
 *  missing ones ("—"), a missing opposite card (`other` null) or a
 *  still-loading side on EITHER end keep the warm accent: the other
 *  side's mean owed rows would shift as they land, and a verdict painted
 *  off a partial aggregate would flip with them (see teamAvgTone).
 *  On the story layout (storyLayout — single-team, co-op excluded) line 1
 *  is skipped wholesale: radar/hydro/smoke counting is a versus-human aid,
 *  and a script-driven roster's numbers are aux noise. The averages half
 *  stays — it grades the human roster — and the side label then rides it;
 *  with the averages off too, the card is gone (null).
 *  Styled and anchored as a chip of the same side, so chipFit's clamp pass
 *  covers this card exactly like the row chips; `topCss` is the desired
 *  CSS-px TOP edge — `.overlay-chip--intel` opts out of the base chip's
 *  centering transform, so a tall card grows downward from it instead of
 *  straddling the anchor. `own` is this side's aggregate + loading state
 *  (see teamAggregateFor), `other` the opposing side's — null when the
 *  opposing card will not render. */
function teamSummaryCard(
  side: "ally" | "enemy",
  vehicles: Vehicle[],
  topCss: number,
  fontSize: number,
  storyLayout: boolean,
  own: SideTeamStats,
  other: SideTeamStats | null,
): HTMLDivElement | null {
  const sideLabel = `<span class="overlay-intel-team">${localized(
    side === "ally" ? "intelAlly" : "intelEnemy",
  )}</span>`;
  const lines: string[] = [];
  if (!storyLayout) {
    const intel = teamIntelFor(vehicles.map((v) => v.shipId));
    const intelItem = (label: string, c: TeamIntelCount) =>
      `<span class="overlay-intel-k">${label}</span><b>${formatIntelCount(c)}</b>`;
    // One consumables line, every item unconditional: label · radar ·
    // hydro · smoke, and the longest radar range joined into the same
    // separator chain when the side fields a radar at all.
    const range =
      intel.radarMaxM != null && intel.radarMaxM > 0
        ? `<span class="overlay-intel-range">${localized("intelRange")} <span class="overlay-intel-num">${formatIntelKm(intel.radarMaxM)}km</span></span>`
        : "";
    const items = [
      sideLabel,
      intelItem(localized("intelRadar"), intel.radar),
      intelItem(localized("intelHydro"), intel.hydro),
      intelItem(localized("intelSmoke"), intel.smoke),
      ...(range === "" ? [] : [range]),
    ];
    lines.push(
      `<span class="overlay-intel-line">${items.join(`<span class="sep" aria-hidden="true"></span>`)}</span>`,
    );
  }
  if (PREFS.teamAvgEnabled) {
    // Per-metric comparative tone against the opposite card's settled
    // figure: mine higher → hi (green), mine lower → lo (red); equal,
    // either side missing, or EITHER side still loading → no tone (the
    // warm accent stands; see teamAvgTone).
    const tone = (mine: number | null, theirs: number | null): string =>
      teamAvgTone(mine, theirs, own.loading || (other?.loading ?? false));
    const avgItem = (label: string, value: string, toneCls = "") =>
      `<span class="overlay-intel-k">${label}</span><b${
        toneCls === "" ? "" : ` class="${toneCls}"`
      }>${value}</b>`;
    // While the side's stats load, every average shows the chasing dots
    // (see teamAggregateFor); the branches below are the settled faces.
    const value = (settled: string) => (own.loading ? loadingDots() : settled);
    const items = [
      avgItem(
        localized("avgWinrate"),
        value(own.agg.winrate != null ? `${own.agg.winrate.toFixed(1)}%` : DASH_HTML),
        tone(own.agg.winrate, other?.agg.winrate ?? null),
      ),
      PREFS.prOn
        ? avgItem(
            localized("avgPr"),
            value(own.agg.avgPr != null ? `${Math.round(own.agg.avgPr)}` : DASH_HTML),
            tone(own.agg.avgPr, other?.agg.avgPr ?? null),
          )
        : "",
      avgItem(
        localized("avgDmg"),
        value(own.agg.avgDamage != null ? fmtDamage(own.agg.avgDamage) : DASH_HTML),
        tone(own.agg.avgDamage, other?.agg.avgDamage ?? null),
      ),
    ].filter(Boolean);
    if (items.length > 0) {
      const label = lines.length === 0 ? sideLabel : "";
      lines.push(
        `<span class="overlay-intel-line overlay-intel-line--avg">${label}${items.join(
          `<span class="sep" aria-hidden="true"></span>`,
        )}</span>`,
      );
    }
  }
  if (lines.length === 0) return null;
  const el = document.createElement("div");
  el.className = `overlay-chip overlay-chip--${side} overlay-chip--intel`;
  el.innerHTML = lines.join("");
  el.style.top = `${topCss}px`;
  el.style.fontSize = `${fontSize.toFixed(1)}px`;
  return el;
}

/** The ONE transient-status presentation: a spinner + a single line of
 *  copy, centered over the table. Every "something is settling" notice —
 *  locating, querying — renders as this
 *  card. DOM twin of hikari's centered HkSpinner (same circle geometry,
 *  rotation and stacking), which this bare page cannot import. */
function statusCard(text: string): HTMLDivElement {
  const card = document.createElement("div");
  card.className = "overlay-status";
  const spinner = document.createElement("div");
  spinner.className = "overlay-spinner";
  const label = document.createElement("span");
  label.className = "overlay-status-text";
  label.textContent = text;
  card.append(spinner, label);
  return card;
}

/** The battle's LIVE side split — scripted scenario NPCs filtered out iff
 *  this is a real operation (行动), where the game's own Tab table renders
 *  the human team only (the story-table capture of PCVO011_OP_10 shows 7
 *  human rows while the roster carries 2 scripted allies); every other
 *  battle — the tutorial-family scripted layouts included — keeps the raw
 *  relation split, because there the game DOES field the scripted units as
 *  team rows. Every consumer on this page (the row list, the
 *  sink-attribution orders) resolves against THIS split, and the Rust sink
 *  solver's ally-row count mirrors it (arena_info's note_arena_seen). */
function liveRosterSides(): RosterSides<Vehicle> {
  if (!arena) return { allies: [], enemies: [] };
  return splitLiveRosterSides(
    arena.vehicles,
    isOperationBattle(
      arena.matchGroup,
      arena.scenario,
      arena.eventType,
      arena.vehicles.map((v) => v.name),
      // Full roster at hand: the single-team shape (players, no enemy side)
      // is a story operation even with no descriptor fingerprint.
      hasSingleTeamRoster(arena.vehicles),
    ),
  );
}

/** The client's own localized ship names for a side, gated to FULL side
 *  coverage (a side mixing client names with DB names would misorder):
 *  only the CN permutation consumes the segment. Telemetry `shipNames`
 *  first, then the synthesized row's `shipName` — the live panel's
 *  `clientShipName` rule. Returns the resolver when every row carries
 *  one, else null. */
function clientNameResolver(
  list: readonly { name: string; shipName?: string | null }[],
): ((v: { name: string; shipName?: string | null }) => string) | null {
  const resolve = (v: { name: string; shipName?: string | null }): string =>
    resolveClientShipName(telemetryShipNames, v) ?? "";
  return list.every((v) => resolve(v) !== "") ? resolve : null;
}

/** Whether the side's row sort switches to the client's OWN keys: the
 *  probe's telemetry sort keys cover EVERY row of the side (a partial
 *  map must never interleave game-true and inferred rows) on a layout
 *  that renders key order — the CN ship-name-order layout (the 360
 *  client's SINGLE-team table) re-sorts by localized ship name, an order
 *  the keys cannot express, so the key override never engages there
 *  (nameOrderLayout above). */
function keyCoverageExact(side: SunkSide): boolean {
  if (!arena || !telemetrySortKeys || nameOrderLayout()) return false;
  const list = side === "enemy" ? liveRosterSides().enemies : liveRosterSides().allies;
  return (
    list.length > 0 &&
    list.every((v) => {
      const key = telemetrySortKeys![v.name];
      return typeof key === "string" && key.length > 0;
    })
  );
}

/** Whether the battle's believed row order is the game's OWN — the
 *  BATTLE-level verdict the live panel's telemetry pill mirrors and the
 *  contract the chip name column rides: both surfaces call the ONE shared
 *  predicate `tabOrderExact` (utils/tabOrderExact) with the same layout
 *  classifier, realm rule, live split, sort keys and ship names. Only when
 *  the whole battle is exact does every chip hang beside a table line the
 *  game itself has named, so the name column drops (rowFace); anything
 *  less — one unkeyed name on EITHER side, a stale stream — keeps the
 *  nicknames on BOTH sides. Per-side coverage still decides the SORT
 *  (keyCoverageExact inside sideFullOrder: a covered side keeps the
 *  client's own keys); only the name column is all-or-nothing. Two roads
 *  to exact shared with the pill: the WG family's sort-key coverage, and
 *  the CN single-team name-order arrangement (every row carrying a
 *  client-truth localized ship name — telemetry `shipNames` or the
 *  synthesized record's `shipName`). */
function battleOrderExact(): boolean {
  if (!arena) return false;
  const { allies, enemies } = liveRosterSides();
  const rows = [...allies, ...enemies];
  return tabOrderExact({
    realmUsesShipNameOrder: realmUsesShipNameOrder(realm),
    singleTeamLayout: singleTeamTable(),
    rows,
    sortKeys: telemetrySortKeys,
    shipNames: telemetryShipNames,
  });
}

/** The roster's believed full-key order for one side — the ordering the
 *  row list below draws from (see utils/shipClass for the decompiled
 *  rule and its CN ship-name permutation) over the live side split
 *  above. When this battle's telemetry sort-key map covers the side's
 *  roster, the client's OWN comparison takes over entirely (the exact
 *  string __sortKeyAlive compares — no inference; the Lesta realm
 *  compares the keys alone so equal keys keep the roster order, live
 *  2026-10-10). A ship-name-order layout (the CN single-team table)
 *  never renders the key order, so there the override stands down. */
function sideFullOrder(side: SunkSide): string[] {
  if (!arena) return [];
  const list = side === "enemy" ? liveRosterSides().enemies : liveRosterSides().allies;
  // The client's own localized ship names, gated to FULL side coverage
  // (a side mixing client names with DB names would misorder): only the
  // CN permutation consumes the segment. Telemetry `shipNames` first,
  // then the synthesized record's `shipName` — the shared resolver.
  const clientShipNameOf = clientNameResolver(list) ?? undefined;
  const compareOptions: TabRowCompareOptions = {
    locale,
    clanTagOf: (v) => stats.get(cacheKey(v.name))?.clanTag ?? null,
    shipNameOrder: nameOrderLayout(),
    clientShipNameOf,
  };
  // The probe-bridged roster order pre-orders the side (stable): every
  // tie below — equal client keys, equal offline segments — resolves to
  // the roster's own record order instead of the arena-file array order.
  const rankMap = telemetryRosterOrder
    ? new Map(telemetryRosterOrder.map((n, i) => [n, i] as const))
    : null;
  const tieRank = rankMap ? (name: string) => rankMap.get(name) : null;
  const baseList =
    tieRank && list.length > 1
      ? list
          .map((v, i) => ({ v, i }))
          .sort(
            (a, b) =>
              (tieRank(a.v.name) ?? Number.MAX_SAFE_INTEGER) -
              (tieRank(b.v.name) ?? Number.MAX_SAFE_INTEGER),
          )
          .map(({ v }) => v)
      : list;
  // Game-true sort keys: only a FULLY covered list switches the sort
  // (game-true and inferred rows must never interleave) — the verdict
  // lives in keyCoverageExact above (full per-side coverage, never a
  // ship-name-order client).
  const keyOf = telemetrySortKeys
    ? (v: (typeof list)[number]) => telemetrySortKeys![v.name]
    : undefined;
  const useClientKeys = keyCoverageExact(side);
  const clientKeyOf = useClientKeys
    ? (v: (typeof list)[number]) => {
        const key = keyOf!(v) as string;
        return tieByRosterOrder()
          ? key
          : key + tabDisplayName(v.name, stats.get(cacheKey(v.name))?.clanTag ?? null);
      }
    : null;
  return baseList
    .map((v, i) => ({ v, i }))
    .sort((a, b) => {
      if (clientKeyOf) {
        const ka = clientKeyOf(a.v);
        const kb = clientKeyOf(b.v);
        return ka < kb ? -1 : ka > kb ? 1 : a.i - b.i;
      }
      const c = gameTabRowCompare(a.v, b.v, compareOptions);
      return c !== 0 ? c : a.i - b.i;
    })
    .map(({ v }) => v.name);
}

/** The side's believed CURRENT alive order (full order minus the trusted
 *  sunk set) — what sink-attrib row indices resolve against. While the
 *  side is exact this is the game's alive block, verbatim. The channel is
 *  dormant on the CN single-team static layout (the capture's alive vector
 *  is never blockwise there, so the Rust solver's gate rejects every
 *  transition and emits no rows) — should that ever change, its indices
 *  assume the WG blockwise model and must NOT be resolved against that
 *  static order. */
function sideAliveOrder(side: SunkSide): string[] {
  const sunkSet = sunk.sunkNames(side);
  const full = sideFullOrder(side);
  return sunkSet ? full.filter((n) => !sunkSet.has(n)) : full;
}

// ── Presentation self-diagnostics (the Rust watcher's `diag.rs`) ────────
// The page reports what it painted (reportPaint below) and paints a solid
// corner marker on `wowsp://overlay-verify` for the watcher's
// layered-inclusive screen capture to find — together they close the loop
// "the page painted / the pixels really reached the screen" that a broken
// transparent-window composition path (modded systems disabling MPO or
// transparency effects and the like) silently severs.

/** Report the last VISIBLE paint to the Rust diagnostics mailbox
 * (`report_overlay_paint`): fire-and-forget, skipped while the page is
 * hidden (nothing is on screen to verify) or outside the Tauri shell. */
function reportPaint(
  kind: "hint" | "waitingRoster" | "chips",
  rows: number | null,
): void {
  if (!tauri || document.documentElement.classList.contains("overlay-hidden")) return;
  void tauri.core.invoke("report_overlay_paint", { kind, rows }).catch(() => undefined);
}

/** Report an uncaught page error to the Rust log. An exception thrown inside
 *  render() leaves an EMPTY body — a blank overlay — while the window, the
 *  verify marker and every Rust-side signal stay green; that is exactly the
 *  2026-10-29 shape ("only the pink dot shows"), and nothing but the page
 *  itself can name the reason. */
function reportPageError(origin: string, message: string): void {
  if (!tauri) return;
  void tauri.core
    .invoke("report_overlay_page_error", { message: `${origin}: ${message}` })
    .catch(() => undefined);
}

/** The verify marker node — attached to documentElement, NOT body:
 * render() wipes body on every event and the marker must survive the
 * verify window intact. */
let verifyMarker: HTMLDivElement | null = null;
/** The marker's self-remove timer (the marker never lingers on screen). */
let verifyMarkerTimer: ReturnType<typeof setTimeout> | null = null;

/** Paint (or re-arm) the solid corner marker: the watcher photographs the
 * window's corner box looking for exactly this color (diag.rs's
 * MARKER_RGB — keep the two in lockstep). */
function armVerifyMarker(): void {
  if (!verifyMarker) {
    verifyMarker = document.createElement("div");
    verifyMarker.className = "overlay-verify-marker";
    document.documentElement.appendChild(verifyMarker);
  }
  if (verifyMarkerTimer) clearTimeout(verifyMarkerTimer);
  verifyMarkerTimer = setTimeout(removeVerifyMarker, 1500);
}

/** Drop the marker — its lifetime ran out, or the window went hidden. */
function removeVerifyMarker(): void {
  if (verifyMarkerTimer) {
    clearTimeout(verifyMarkerTimer);
    verifyMarkerTimer = null;
  }
  verifyMarker?.remove();
  verifyMarker = null;
}

/** Rebuild every chip from the current roster + anchor. */
function render() {
  const root = document.body;
  root.textContent = "";
  // Local player markers (玩家标记): lazy one-shot fetch, re-rendered once
  // the list lands (the same late-arrival pattern as the stamps).
  ensureMarkers();
  if (!anchor) return;
  // Battle is on but the table itself wasn't located — show the centered
  // status card instead of chips that would sit on guessed rows. Two copy
  // levels: `fallback` is the one state that means a detection was TRIED
  // and failed — the failure-tone copy; still-searching (or no status
  // event yet) gets the softer "hold Tab, locating the roster" copy.
  if (!anchor.tableDetected) {
    root.appendChild(
      statusCard(localized(statusState === "fallback" ? "locateHint" : "locatingHint")),
    );
    reportPaint("hint", null);
    return;
  }
  // Table located but the roster itself has not landed (no arena event and
  // no readable tempArenaInfo — mid-battle app start, a ghost-gated file):
  // the honest waiting card, never the old EMPTY body — an empty body on a
  // transparent window read on screen as "nothing happened at all"
  // (feedback 2026-10-23).
  //
  // An arena whose roster is EMPTY is the same state: Lesta announces every
  // battle with a vehicles-less tempArenaInfo.json and the probe's roster
  // lands a beat later, so the first event can carry zero players. Without
  // this guard that case fell through every later branch (no chips to loop
  // over, no side cards, no "querying" badge) and painted a completely empty
  // body for the whole battle — the 2026-10-29 report, where the Tab panel
  // showed nothing but the verify marker from the second battle on.
  if (!arena || arena.vehicles.length === 0) {
    root.appendChild(statusCard(localized("rosterHint")));
    reportPaint("waitingRoster", null);
    return;
  }
  // Which battle-mode stats this battle renders ("follow" resolves per
  // battle — ranked battles show the ranked career, everything else the
  // randoms career; the fixed scopes pin it).
  statsMode = resolveRosterBattleScope(PREFS.battleScope, arena);
  const dpr = window.devicePixelRatio || 1;
  const rows = anchor.rowCenters;
  if (rows.length === 0) {
    root.appendChild(statusCard(localized("rosterHint")));
    reportPaint("waitingRoster", null);
    return;
  }

  // The anchor carries TWO grid blocks concatenated: allies first, then
  // enemies (asymmetrical battles 12v6 render sub-tables of different
  // heights). Each side maps onto its OWN block — the enemy block starts
  // where the ally block ends. The sides come from the live split
  // (liveRosterSides above): a real operation (行动) fields its human team
  // only — the game's story table never draws the scripted allies, so they
  // hold no row here — and its enemy block is dropped entirely (all
  // scripted spawns, and mid-battle waves grow past the roster
  // tempArenaInfo ever sees).
  const rosterNames = arena.vehicles.map((v) => v.name);
  const singleTeamRoster = hasSingleTeamRoster(arena.vehicles);
  const operation = isOperationBattle(
    arena.matchGroup,
    arena.scenario,
    arena.eventType,
    rosterNames,
    singleTeamRoster,
  );
  const { allies, enemies } = liveRosterSides();
  const allyBlock = rows.slice(0, allies.length);
  const enemyBlock = rows.slice(allies.length);
  // The single-team table: the shared descriptor+roster classifier, the
  // same layout truth the verdict and the live panel's pill use.
  const singleTable = singleTeamTable();
  // The AUX gate on top of the layout: the "bot" fill labels and the
  // radar/hydro/smoke intel lines are versus-human aids — noise on a
  // script-driven story/operation roster, but meaningful on plain co-op
  // (your own team's bot fill, your team's consumable spread), so co-op
  // battles keep them even though their Tab screen is the same single
  // column (isCoopBattle: coop-family descriptor + zero scripted units).
  const storyLayout = singleTable && !isCoopBattle(
    arena.matchGroup,
    arena.scenario,
    arena.eventType,
    rosterNames,
    singleTeamRoster,
  );
  // The anchor's per-row alive classification: the reconcile check below
  // reads the sunk COUNT off it (never a name), and the CN single-team
  // static layout — the one layout whose rows never move — also uses it
  // as its sunk flag source (vector row i IS player i there).
  const aliveArr: boolean[] | null = anchor.rowAlive ?? null;
  // The CN single-team static layout never re-sorts its table (see
  // cnLayout above): sunk rows dim IN PLACE, and the reconcile machinery
  // below — whose blockwise alive-vector assumption is false there — must
  // not run.
  const staticLayout = cnLayout();
  if (anchor.rosterMode) {
    const allyN = allies.length;
    const enemyN = enemies.length;
    const reconcileSide = (rel: "ally" | "enemy", n: number, off: number) => {
      // Plugin telemetry outranks the capture alive vector: its sets are
      // updated off-Tab, so reconciling them against a STALE vector would
      // wrongly degrade the side on every sink between Tab holds. The CN
      // static layout has no blockwise vector to reconcile against at all.
      if (telemetryAuthoritative || staticLayout) return;
      const slice = aliveArr == null ? null : aliveArr.slice(off, off + n);
      const aliveCount = slice == null ? n : slice.lastIndexOf(true) + 1;
      sunk.reconcile(rel, n - aliveCount);
    };
    // The ally block always reconciles (its roster is complete). The ops
    // enemy block does not: its Tab rows grow mid-battle as waves spawn
    // past the roster tempArenaInfo captured, so a fixed-count reconcile
    // would misfire. Same for ANY single-table anchor — its grid carries
    // NO enemy rows at all (green-only header, co-op included), so an
    // empty slice would read "everyone alive" and wrongly degrade the
    // side.
    reconcileSide("ally", allyN, 0);
    if (!operation && !singleTable) reconcileSide("enemy", enemyN, allyN);
  }
  /** The side's display rows: EVERY roster player, one line each, in the
   *  believed client Tab order (sideFullOrder — the game's own keys when
   *  the telemetry carries them, the offline per-realm rule otherwise),
   *  split [alive] ++ [sunk] by the side's trusted sunk set so the list
   *  mirrors the game's own mid-battle regroup, and flagging the sunk
   *  members for the dim pass. A side without a trusted set (the solver
   *  degraded on a sink it could not explain) keeps the full order
   *  un-flagged — the flag is a claim about a KNOWN sunk set, never a
   *  guess. The CN single-team static layout is the exception both ways:
   *  its table never re-sorts, so the order stays battle-start and the
   *  flag rides membership first (the authoritative plugin set when
   *  telemetry is live) and the row-aligned luma vector otherwise. */
  const sideRows = (side: "ally" | "enemy", blockOffset: number): RosterRow[] => {
    const full = sideFullOrder(side);
    const set = sunk.sunkNames(side);
    if (staticLayout) {
      return full.map((name, i) => ({
        name,
        sunk:
          telemetryAuthoritative && pluginSunkNames
            ? pluginSunkNames.has(name)
            : aliveArr?.[blockOffset + i] === false,
      }));
    }
    return splitRowsBySunk(full, set);
  };

  const pitch = allyBlock.length >= 2 ? Math.abs(allyBlock[1] - allyBlock[0]) / dpr : 24;
  const fontSize = Math.min(15, Math.max(9, pitch * 0.42));
  // Rows sit OUTSIDE the table — inside they cover the ship names (live
  // report). Ally rows grow LEFT from the table's left edge; enemy rows
  // grow RIGHT from the right edge. The window reserves a side pad for this
  // (overlay_padding_x on the Rust side).
  const gap = Math.max(4, Math.round(pitch * 0.1));
  const tableLeft = anchor.rosterRect.x / dpr;
  const tableRight = (anchor.rosterRect.x + anchor.rosterRect.width) / dpr;
  const overlayW = anchor.overlayRect.width / dpr;

  const sides: Array<["ally" | "enemy", number[], number]> = [
    ["ally", allyBlock, 0],
    ["enemy", enemyBlock, allies.length],
  ];
  // At least one row below renders a known name whose stats have not
  // landed yet — the face the "querying" badge (bottom of this function)
  // is about. Tracked while the rows are built so it cannot drift from
  // what is actually on screen.
  let chipsMissingStats = false;
  // The sides that painted at least one row — only those get the column
  // head row (a floating header over an empty block would be noise).
  const paintedSides = new Set<"ally" | "enemy">();
  // The name-column verdict is BATTLE-level (battleOrderExact, the pill's
  // grade): a game-true whole battle drops the name column on BOTH sides;
  // one uncovered row anywhere keeps every nickname (rowFace). The
  // per-side key sort above is unchanged — a covered side still orders by
  // the client's own keys.
  const exactOrder = battleOrderExact();
  for (const [side, block, blockOffset] of sides) {
    sideRows(side, blockOffset).forEach((row, i) => {
      // The player's own grid row — the anchor caps each block at the
      // expected team size, so a row past the grid (a phantom grid row, a
      // roster the detector counted short) gets no line rather than a
      // guessed position.
      const top = block[i];
      if (top == null) return;
      const { name, sunk: isSunk } = row;
      // Bots: aux noise on a script-driven story table (the game's own
      // table marks them anyway), and nothing to show with every number
      // toggle off — their only face is the bot label.
      if (AI_NAME.test(name) && (storyLayout || !ANY_CHIP_ON)) return;
      // Every switch off = nothing this overlay could say.
      if (!ANY_CHIP_ON && !SEALS_SHOWN) return;
      // The badge speaks about RENDERED content: with both the numbers and
      // the seals switched off nothing on this row can ever appear, so a
      // missing stat must not spin the "querying" card all battle.
      if (!AI_NAME.test(name) && !stats.has(cacheKey(name))) {
        chipsMissingStats = true;
      }
      const face = rowFace(name, side, exactOrder);
      // Nothing visible this row (exact mode: numbers off, no seals yet) —
      // skip it rather than paint an empty chip pill.
      if (!face) return;
      paintedSides.add(side);
      const el = document.createElement("div");
      el.innerHTML = face;
      // The rat verdict's marker (the lone 过街老鼠 stamp on a hidden
      // profile's row — read off the emitted face, so class and markup
      // cannot drift): chipFit's trim pass keeps that verdict and clamps
      // the row instead of shedding it.
      const stamps = el.querySelectorAll<HTMLElement>(".overlay-stamp[data-stamp]");
      el.className =
        `overlay-chip overlay-chip--${side}` +
        (stamps.length === 1 && stamps[0].dataset.stamp === "rat"
          ? " overlay-chip--rat"
          : "") +
        (isSunk ? " overlay-chip--sunk" : "");
      el.style.top = `${top / dpr}px`;
      el.style.fontSize = `${fontSize.toFixed(1)}px`;
      // The skill-emphasis plate color (see rowTint): a custom property
      // rather than an inline background, so the chip's own rules keep
      // owning the fill and the dial's alpha still applies to the mixed
      // triplet. Every other row (and every row in the fixed-gray mode)
      // leaves the property unset and inherits the stylesheet's gray.
      const tint = rowTint(name);
      if (tint != null) el.style.setProperty("--overlay-chip-tint", tint);
      if (side === "ally") {
        // Right edge of the row just left of the table's left edge — the
        // stats column innermost (hugging the table), the fallback name
        // column outside it (right-aligned), seals outermost.
        el.style.right = `${Math.max(0, overlayW - tableLeft + gap)}px`;
      } else {
        // Left edge of the row just right of the table's right edge — the
        // stats column innermost (hugging the table), the fallback name
        // column outside it (left-aligned), seals outermost.
        el.style.left = `${tableRight + gap}px`;
      }
      root.appendChild(el);
    });
  }
  // The per-side COLUMN HEAD row — one muted word per configured column
  // (headRow), centered one full row pitch ABOVE the side's first row:
  // the block then reads as a table with its header, while the band it
  // occupies is the empty side space beside the game table's own top
  // frame. Clamped so a table that starts at the very window top cannot
  // push the header off-screen (the header then hugs the top edge).
  if (ANY_CHIP_ON) {
    for (const [side, block] of sides) {
      if (!paintedSides.has(side)) continue;
      const first = block[0];
      if (first == null) continue;
      const el = document.createElement("div");
      el.className = `overlay-chip overlay-chip--${side} overlay-chip--head`;
      el.innerHTML = `<span class="overlay-chip__stat">${headRow(side)}</span>`;
      el.style.top = `${Math.max(fontSize * 0.75, first / dpr - pitch)}px`;
      el.style.fontSize = `${fontSize.toFixed(1)}px`;
      if (side === "ally") {
        el.style.right = `${Math.max(0, overlayW - tableLeft + gap)}px`;
      } else {
        el.style.left = `${tableRight + gap}px`;
      }
      root.appendChild(el);
    }
  }
  // The live win-probability chip, in the gap BETWEEN the two column heads.
  // Those heads sit one row pitch above each side's first row, outside the
  // game table's own left/right edges — so the space between them is the
  // overlay's version of the /live panel's centre band, and the number
  // straddles the table rather than belonging to either team's column.
  // Skipped for a single-team table (an operation has no second head to sit
  // between, and its model reading is refused anyway) and whenever Rust has
  // not published a state frame for this battle.
  // The PvE verdict decides whether there is a number at all (an operation's
  // scripted opposition has no meaningful odds); the two-head requirement
  // only decides whether the CENTRE GAP exists to put it in. The opt-in
  // pref gates the whole block: off, no element is ever created (the
  // render after a flip to off then finds none to replace).
  const winprobText =
    winprobEnabled() && paintedSides.size === 2 && !storyLayout
      ? formatWinprob(
          overlayWinprob(
            arena,
            (name) => stats.get(cacheKey(name)),
            (name) => AI_NAME.test(name),
          ),
        )
      : null;
  if (winprobText != null) {
    const firstRow = allyBlock[0];
    const el = document.createElement("div");
    el.className = "overlay-chip overlay-chip--winprob";
    el.innerHTML =
      `<span class="overlay-chip__winprob-label">${localized("winprobLabel")}</span>` +
      `<b class="overlay-chip__winprob-value">${winprobText}</b>`;
    // Same baseline band as the two head rows (one pitch above the first
    // row), centered on the table's own horizontal midpoint.
    const top =
      firstRow != null
        ? Math.max(fontSize * 0.75, firstRow / dpr - pitch)
        : fontSize * 0.75;
    el.style.top = `${top}px`;
    el.style.left = `${(tableLeft + tableRight) / 2}px`;
    el.style.fontSize = `${fontSize.toFixed(1)}px`;
    root.appendChild(el);
  }
  // One width per METRIC column first (the widest face across the roster —
  // chipFit.ts), then one stat column width per side around those cells:
  // the numbers sit in evenly separated columns on ONE alignment line, the
  // seals' flank holds a fixed x, and the fallback rows' name column starts
  // at a fixed x — the column contract of the row layout, among the FIGURE
  // rows; sparse placeholder rows (rowFace's marker) keep a compact stat
  // cell and cluster against the table's edge instead.
  alignMetricColumns(root);
  alignStatColumns(root);

  // Two-sided summary cards — each side's consumable intel (radar/hydro/
  // smoke estimates plus its longest radar range, ONE unconditional line)
  // and — behind the single teamAvgEnabled switch — the team averages
  // (mean winrate / PR / avg damage, colored comparatively: per metric the
  // higher side's figure green, the lower red), one card directly BELOW
  // its own column (ally card under the allies, enemy card under the
  // enemies) in the empty band the game leaves under the table, aligned to
  // the column's outer edge and growing inward. The card is TOP-anchored a
  // full row pitch under the last row's center: that clears the table's
  // bottom frame whatever the card's line count (center-anchoring let a
  // multi-line card ride back up onto the frame). Match-start capability
  // BY DESIGN: the intel numbers do not decrement as ships sink — the
  // mid-battle row→ship attribution is inferred, and silently
  // miscounting radars would be worse than a static "what each team
  // brought" summary. Both sides' aggregates are computed BEFORE either
  // card renders, and each card receives the opposing side's aggregate +
  // loading state (or null when that card will not render) so its averages
  // can color against the other side's — with the loading flag riding
  // along so a side still owing rows suppresses the verdict on BOTH cards
  // until it settles (see teamAvgTone). Operations (行动) render no enemy
  // list — the ally card alone, with nothing to compare against. On the
  // story layout (storyLayout) the ally card carries the averages only —
  // the consumable-intel half is aux noise on a script-driven
  // story/operation roster — and the enemy card has no column to hang
  // under anyway (no enemy rows).
  {
    const intelFontSize = Math.min(13, Math.max(9, pitch * 0.4));
    // The window's top/bottom edges can crowd the table in odd aspect
    // ratios — keep each card fully inside, measured post-append (the
    // horizontal fit pass below covers both cards already). The card is
    // top-anchored (no centering transform), so style.top IS the box's
    // top edge.
    const clampVertically = (el: HTMLDivElement): void => {
      const box = el.getBoundingClientRect();
      if (box.top < 0) el.style.top = "2px";
      if (box.bottom > document.documentElement.clientHeight) {
        el.style.top = `${Math.max(
          2,
          document.documentElement.clientHeight - box.height - 2,
        )}px`;
      }
    };
    const allyCardRenders = allyBlock.length > 0 && allies.length > 0;
    const enemyCardRenders =
      !operation && !singleTable && enemies.length > 0 && enemyBlock.length > 0;
    const allyStats = teamAggregateFor(allies);
    const enemyStats = teamAggregateFor(enemies);
    if (allyCardRenders) {
      const el = teamSummaryCard(
        "ally",
        allies,
        // Top edge one full row pitch below the last row's center —
        // clears the table's bottom frame at any line count.
        allyBlock[allyBlock.length - 1] / dpr + pitch,
        intelFontSize,
        storyLayout,
        allyStats,
        enemyCardRenders ? enemyStats : null,
      );
      if (el) {
        el.style.left = `${tableLeft + gap}px`;
        root.appendChild(el);
        clampVertically(el);
      }
    }
    if (enemyCardRenders) {
      const el = teamSummaryCard(
        "enemy",
        enemies,
        // Same top-edge anchor as the ally card.
        enemyBlock[enemyBlock.length - 1] / dpr + pitch,
        intelFontSize,
        storyLayout,
        enemyStats,
        allyCardRenders ? allyStats : null,
      );
      if (el) {
        el.style.right = `${Math.max(0, overlayW - tableRight + gap)}px`;
        root.appendChild(el);
        clampVertically(el);
      }
    }
  }
  // A chip wider than its side pad would run past the window edge and get
  // clipped flat (rounded cap gone, numbers cut) — pull overflowing chips
  // back inside: seals trim first, the free edge clamps last (chipFit.ts).
  fitChips(root, document.documentElement.clientWidth);
  // Seal bitmaps decode (or fail) after this layout — re-run the fit pass
  // as each settles so the clamp stays honest on the first seal-bearing
  // render.
  refitWhenSealsSettle(root, () => document.documentElement.clientWidth);

  // Transient-status card, centered over the table, rebuilt on every
  // render: one spinner + the "querying" copy while at least one chip
  // renders from a known name whose stats are still in flight. The chips
  // live OUTSIDE the left/right edges, so the card only ever crosses the
  // table's own columns, and it disappears with its trigger on the next
  // event (render() rebuilds from scratch each time). An undetected realm
  // disables the lookups entirely, which leaves the query pipeline
  // inactive — no card for it, by design.
  const statusText =
    chipsMissingStats && (pending.size > 0 || inFlight || retryTimer != null)
      ? localized("queryingBadge")
      : null;
  if (statusText != null) {
    root.appendChild(statusCard(statusText));
  }
  reportPaint(
    "chips",
    // Player rows only — the head and summary cards are furniture, not
    // rows (the count is the paint report's roster signal).
    root.querySelectorAll(
      ".overlay-chip:not(.overlay-chip--intel):not(.overlay-chip--head)",
    ).length || null,
  );
}

/** Backoff state for a FAILED batch. The backend fails the WHOLE batch on
 *  any error (WG rate limit, transient network — one flaky name in a CN
 *  vortex batch is enough) and tempArenaInfo.json never changes mid-battle
 *  — no arena-info event will ever re-queue the names. Without this retry
 *  the affected chips stay on the loading faces for the entire battle even after the API
 *  recovers (the main window's roster pipeline has its own retry; this is
 *  the same contract for the overlay page). The ceiling stays low on
 *  purpose: a batch that keeps failing must keep re-filling within a
 *  Tab-hold or two, not a half-minute out.
 *
 *  The timer-driven retries are also BUDGETED per battle (`retriesLeft`,
 *  the main window's `retriesLeft` contract): a hard-down or rate-limited
 *  API must not be probed all battle long — an unbounded loop here kept the
 *  "querying" status card spinning forever. When the budget runs out the
 *  chips stay honestly on the dashes and the card goes away; a fresh anchor event
 *  (the user holding Tab again) still gets one prompt attempt through
 *  scheduleBatch, only the timed loop stops. */
let inFlight = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelayMs = 2000;
const RETRY_DELAY_MAX_MS = 10000;
const RETRIES_PER_BATTLE = 2;
let retriesLeft = RETRIES_PER_BATTLE;

// ── Query lanes (the overlay page's mirror of the main window's shared
// statsQuery pipeline) ───────────────────────────────────────────────────
// Roster sub-batches and per-ship lookups dispatch in FIFO order but run
// up to QUERY_LANES at once, each result rendering the moment it lands —
// the chips fill in first-arrived-first-shown instead of one block when a
// single mega-batch resolves. Lanes × the backend's own bounded fan-out
// keeps the request width in the same envelope the chunked fetchers of
// old already held.
const QUERY_LANES = 3;
/** Roster sub-batch width (see useRosterStats' ROSTER_QUERY_CHUNK). */
const ROSTER_QUERY_CHUNK = 6;

/** Run `fn` over `items`, at most QUERY_LANES at a time, dispatching in
 *  order. `fn` failures are the caller's to catch inside itself. */
async function runLanes<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(QUERY_LANES, items.length) }, lane));
}

// A "not found" answer (null result, cached as the "—" no-data stat) is not
// always final: WG/vortex lookups occasionally answer empty for a name the
// same API resolves moments later, and the main window's panel would then
// show stats the overlay chip never picks up. Cache the null answer (chips
// stay honest immediately) but re-queue the name while a small per-battle
// budget lasts — bounded, so a genuinely absent account stops being probed
// after the retries run out. The budget counts EVERY attempt (the initial
// lookup included), so this is "up to 1 initial + 2 re-queues per battle".
const NOT_FOUND_ATTEMPTS_MAX = 3;
const NOT_FOUND_RETRY_DELAY_MS = 20000;
const notFoundLeft = new Map<string, number>();
const notFoundRetry = new Set<string>();
let notFoundTimer: ReturnType<typeof setTimeout> | null = null;

/** Spend one attempt from a name's per-battle budget. Every LOOKUP against
 *  a suspected-absent name costs one — a null answer and a thrown batch
 *  alike — so a hard-down API cannot keep the re-queue alive indefinitely
 *  (a throwing batch consumes its budget without producing an answer). */
function spendNotFoundRetry(name: string) {
  const left = (notFoundLeft.get(name) ?? NOT_FOUND_ATTEMPTS_MAX) - 1;
  if (left > 0) {
    notFoundLeft.set(name, left);
    notFoundRetry.add(name);
  } else {
    notFoundLeft.delete(name);
    notFoundRetry.delete(name);
  }
}

/** Arm the delayed re-queue of "not found" names (one timer regardless of
 *  batch size). The set keeps its names until they resolve or run out of
 *  budget; on fire, only names still on the current roster re-join the
 *  pending set — a battle switch clears the bookkeeping instead. */
function scheduleNotFoundRetry() {
  if (!arena || !tauri || !realm || notFoundRetry.size === 0 || notFoundTimer) return;
  notFoundTimer = setTimeout(() => {
    notFoundTimer = null;
    if (!arena) return;
    for (const name of notFoundRetry) {
      if (arena.vehicles.some((v) => v.name === name)) pending.add(name);
    }
    if (pending.size > 0 && !batchTimer && !inFlight && !retryTimer) {
      batchTimer = setTimeout(runBatch, 250);
    }
  }, NOT_FOUND_RETRY_DELAY_MS);
}

// ── Ship-scoped pipeline (the SHARED per-ship source) ───────────────────
// While SHIP_SCOPE_ON, every landed human stat additionally carries the
// player's full per-ship list. The fetch rides the backend's shared
// facility — the SAME single-flight + process-lifetime session cache the
// main window's roster uses (lookup_player_ship_stats with sessionCache) —
// so both windows together cost ONE WG request per player per process,
// whichever asks first; the manual "refresh stats" button wipes that
// shared cache Rust-side, keeping a forced refresh forced. Failures budget
// at one attempt per account per battle (reset on battle switch), the
// same discipline the main pipeline keeps. Keyed `${realm}:${accountId}`:
// ids are unique per realm, not globally, and a cross-server roster can
// field two same-numbered accounts.
const shipFetched = new Set<string>();
let shipTimer: ReturnType<typeof setTimeout> | null = null;
let shipsInFlight = false;

/** True when at least one roster stat still owes its per-ship list. */
function shipListsPending(): boolean {
  if (!arena) return false;
  for (const v of arena.vehicles) {
    if (AI_NAME.test(v.name)) continue;
    const st = stats.get(cacheKey(v.name));
    if (!st || st.hidden || st.accountId == null) continue;
    if (st.ships !== undefined || shipFetched.has(`${st.realm ?? realm}:${st.accountId}`))
      continue;
    return true;
  }
  return false;
}

function scheduleShipLists() {
  if (!SHIP_SCOPE_ON || !tauri || !realm) return;
  if (shipTimer || shipsInFlight) return;
  if (shipListsPending()) shipTimer = setTimeout(runShipBatch, 300);
}

/** Write one account's list into every same-account stat. The name-keyed
 *  cache persists across battles and so does the attached list — per-ship
 *  careers are session-stable. The realm guard keeps a same-numbered
 *  account on another cluster (ids are unique per realm, not globally)
 *  from receiving this list. */
function applyShips(
  accountId: number,
  entryRealm: string,
  ships: NonNullable<RawStat["ships"]> | null,
) {
  for (const st of stats.values()) {
    if (
      st.accountId === accountId &&
      (st.realm ?? realm) === entryRealm &&
      st.ships === undefined
    ) {
      st.ships = ships;
    }
  }
}

async function runShipBatch() {
  shipTimer = null;
  if (!tauri || !realm || shipsInFlight) return;
  // `${realm}:${accountId}` → fetch target: the cluster that player's
  // stats resolved on (cross-server CW rows fetch through THEIR realm).
  const ids = new Map<string, { id: number; entryRealm: string }>();
  for (const v of arena?.vehicles ?? []) {
    if (AI_NAME.test(v.name)) continue;
    const st = stats.get(cacheKey(v.name));
    if (!st || st.hidden || st.accountId == null) continue;
    const entryRealm = st.realm ?? realm;
    const key = `${entryRealm}:${st.accountId}`;
    if (st.ships !== undefined || shipFetched.has(key)) continue;
    ids.set(key, { id: st.accountId, entryRealm });
  }
  if (ids.size === 0) return;
  shipsInFlight = true;
  const gen = statsGeneration;
  try {
    // One lane slot per account: each list lands and renders the moment
    // it resolves (the main window's pipeline keeps the same contract).
    await runLanes([...ids.values()], async ({ id, entryRealm }) => {
      try {
        const ships = (await tauri.core.invoke("lookup_player_ship_stats", {
          accountId: id,
          realm: entryRealm,
          // Tauri v2 matches command args camelCase (ArgumentCase::Camel):
          // a snake_case key here is silently dropped and the command
          // would run the winrate algorithm under an expected-PR pref.
          ...(PREFS.prAlgo != null ? { prAlgo: PREFS.prAlgo } : {}),
          sessionCache: true,
        })) as NonNullable<RawStat["ships"]>;
        // Currency guard (the same one useRosterStats keeps): a
        // stale-algo answer must not adopt the refetched entries —
        // ships !== undefined reads as "answered" and would block
        // their refetch for the rest of the session.
        if (gen === statsGeneration) {
          applyShips(id, entryRealm, ships ?? null);
          render();
        }
      } catch {
        // One attempt per battle — a hard-down API must not be probed
        // on every anchor event (the battle switch re-arms below). The
        // mark and the null verdict only stick while this batch is
        // still current: after a prefs flip neither may survive into
        // the refetch (a stale null would block it the same way).
        if (gen === statsGeneration) {
          shipFetched.add(`${entryRealm}:${id}`);
          applyShips(id, entryRealm, null);
          render();
        }
      }
    });
  } finally {
    shipsInFlight = false;
    scheduleShipLists();
  }
}

function scheduleBatch() {
  if (!arena || !tauri) return;
  // Names whose stats already landed may still owe a composition verdict or
  // a hidden-profile clan gate — give both pipelines their trigger here,
  // before the stats-specific guards below (they are about the STATS
  // cadence, not the seals').
  scheduleCompBatch();
  scheduleClanGates();
  scheduleShipLists();
  // No detected realm → no lookups; chips stay muted dashes rather than
  // showing numbers fetched from a guessed realm.
  if (!realm) return;
  // A failed batch owns the retry cadence (backoff below) — a fresh event
  // (new anchor, new roster read) must not bypass it and hammer the API.
  if (retryTimer) return;
  for (const v of arena.vehicles) {
    if (AI_NAME.test(v.name)) continue;
    if (!stats.has(cacheKey(v.name))) pending.add(v.name);
  }
  if (pending.size === 0 || batchTimer || inFlight) return;
  batchTimer = setTimeout(runBatch, 250);
}

async function runBatch() {
  batchTimer = null;
  if (!tauri || !arena || pending.size === 0 || inFlight) return;
  const names = [...pending];
  pending.clear();
  inFlight = true;
  const gen = statsGeneration;
  let anyFailed = false;
  // Names riding chunks that THREW (transport / WG limits) — only these
  // spend their not-found budget below; a sibling chunk's failure must not
  // tax the names that already settled their own null answers.
  const failedChunkNames: string[] = [];
  try {
    // Ground-truth per-name realms (the realm-reporting probe reports each
    // player's cluster straight off the game's roster records): routed
    // groups resolve on their REPORTED realm with the cross pass off (the
    // realm is known — probing would be guessing); rows the probe could
    // not report ride the window realm + the cross pass.
    const groups: Array<{ realm: string; names: string[]; cross: boolean }> = [];
    const rest: string[] = [];
    for (const name of names) {
      const reported = identityRealms[name];
      if (reported) {
        const group = groups.find((g) => g.realm === reported);
        if (group) group.names.push(name);
        else groups.push({ realm: reported, names: [name], cross: false });
      } else {
        rest.push(name);
      }
    }
    if (rest.length > 0) {
      groups.push({ realm, names: rest, cross: crossRealmBattle() });
    }
    // Sub-batches: every group splits into ROSTER_QUERY_CHUNK-sized chunks
    // that run through the lanes — each landed chunk caches and renders
    // immediately, so the chips fill in as the answers arrive (the
    // first-arrived-first-shown contract the main window's shared pipeline
    // keeps).
    const chunks: Array<{ realm: string; names: string[]; cross: boolean }> = [];
    for (const group of groups) {
      for (let i = 0; i < group.names.length; i += ROSTER_QUERY_CHUNK) {
        chunks.push({
          realm: group.realm,
          names: group.names.slice(i, i + ROSTER_QUERY_CHUNK),
          cross: group.cross,
        });
      }
    }
    await runLanes(chunks, async (chunk) => {
      // pr_algo rides along while the PR rating is on — the same param the
      // main window injects (prAlgoForRequest), so chip PRs never disagree
      // with the app's cards under the expected algorithm.
      try {
        const results = (await tauri.core.invoke("lookup_players_stats_batch", {
          names: chunk.names,
          // This chunk's account ids (see rosterAccountIds): the backend
          // resolves them in one account/info sweep instead of one
          // account/list per nickname. Null = none known for the chunk.
          ids: rosterAccountIds(chunk.names),
          realm: chunk.realm,
          // camelCase key (Tauri v2 ArgumentCase::Camel) — the snake_case
          // spelling that used to live here was silently dropped, so chip PRs
          // kept the winrate proxy while the expected algorithm was selected.
          ...(PREFS.prAlgo != null ? { prAlgo: PREFS.prAlgo } : {}),
          // Cross-server Clan Battles probe the other WG clusters for names
          // this realm cannot explain; adopted rows carry their true realm.
          ...(chunk.cross ? { crossRealm: true } : {}),
        })) as Array<BatchStat | null>;
        // A prefs flip mid-flight bumped statsGeneration (the cache was
        // cleared for the new PR-algo param) — these answers were computed
        // under the previous one; drop them instead of re-caching stale
        // numbers (the finally below re-runs the pipeline under the fresh
        // prefs right away).
        if (gen !== statsGeneration) return;
        chunk.names.forEach((name, i) => {
          const r = results[i] ?? null;
          if (r) {
            stats.set(cacheKey(name), statOfBatchRow(r));
            notFoundLeft.delete(name);
            notFoundRetry.delete(name);
          } else {
            stats.set(cacheKey(name), { ...NO_DATA_STAT });
            // Cache the "—" now, but keep a bounded re-queue armed: an empty
            // answer is sometimes a hiccup, not a verdict (see the retry
            // bookkeeping above).
            spendNotFoundRetry(name);
          }
        });
        render();
        // Freshly landed stats unlock the composition-seal lookups for
        // those names (seals only queue names that already have their
        // stats), the hidden-profile clan gates and the ship-scoped lists
        // alike — per chunk, so a slow chunk no longer delays the unlock
        // for names that already landed (all three are idempotent).
        scheduleCompBatch();
        scheduleClanGates();
        scheduleShipLists();
      } catch {
        anyFailed = true;
        failedChunkNames.push(...chunk.names);
      }
    });
    // Success: restore the initial cadence for any future failure.
    if (!anyFailed) retryDelayMs = 2000;
    scheduleNotFoundRetry();
    render();
  } catch {
    anyFailed = true;
  } finally {
    inFlight = false;
    if (anyFailed && gen === statsGeneration) {
      // Transient WG hiccup: retry the same (still-uncached) names after a
      // capped, doubling pause — but only while the per-battle retry budget
      // lasts (see RETRIES_PER_BATTLE). The chips honestly stay on their loading dots until a
      // retry lands — never a silently wrong "no data". A batch the prefs
      // flip already discarded (statsGeneration moved under it) pays no
      // retry / not-found budget — its names re-queue through the
      // scheduleBatch below, under the fresh prefs.
      if (retriesLeft > 0) {
        retriesLeft -= 1;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          scheduleBatch();
        }, retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, RETRY_DELAY_MAX_MS);
      }
      // A thrown chunk is still an ATTEMPT against the suspected-absent
      // names riding in it: spend their budget and re-arm, so their
      // re-queue stays bounded even while the API is hard-down (the
      // backoff above never re-queues them — their null answers are
      // cached).
      for (const name of failedChunkNames) {
        if (notFoundRetry.has(name)) spendNotFoundRetry(name);
      }
      scheduleNotFoundRetry();
    }
    // A discarded batch (statsGeneration moved under it) left the roster
    // uncached — re-run the pipeline under the fresh prefs immediately
    // instead of waiting for the next anchor event.
    if (gen !== statsGeneration) scheduleBatch();
  }
}

/** Early-apply one settled CN batch slot from the backend's
 *  `wowsp://roster-stats-progress` event (this page's non-Vue pipeline
 *  mirrors the main window's roster stream): the chip lands in the cache
 *  and renders the moment its name resolves instead of waiting for the
 *  whole chunk. The chunk apply (runBatch) stays the authoritative barrier
 *  — the event row is the SAME data, so this is idempotent. Guards mirror
 *  the batch's own bookkeeping: the row's PR-algo caliber must equal the
 *  one the window currently renders under (the statsGeneration contract —
 *  a mid-flight prefs flip cleared the cache for the new caliber, and a
 *  stale-caliber row here would pin itself AND block the re-query, since a
 *  cached name never re-queues), and the name must be on the current
 *  arena. The not-found re-queue budget stays the chunk path's business —
 *  its response owns the retry bookkeeping. Registered in start(); a
 *  no-tauri context (browser) never gets here. */
function applyRosterStatsProgress(p: RosterStatsProgress): void {
  if (!arena || !realm) return;
  if (p.algo !== statsAlgo) return;
  if (!arena.vehicles.some((v) => v.name === p.name)) return;
  stats.set(cacheKey(p.name), p.stats ? statOfBatchRow(p.stats) : { ...NO_DATA_STAT });
  render();
  // The unlocks are idempotent (see the chunk path) — run them early too.
  scheduleCompBatch();
  scheduleClanGates();
  scheduleShipLists();
}

/** Queue one composition-seal batch: every roster name whose career stats
 *  already landed but whose verdict is not cached yet. Seals off (or an
 *  empty realm) never queue, so the whole pipeline stays dormant. */
function scheduleCompBatch() {
  if (!arena || !tauri || !SEALS_SHOWN || !realm) return;
  // A failed seal batch owns its retry cadence (backoff below) — fresh
  // events must not bypass it and hammer the API, same contract as stats.
  if (compRetryTimer) return;
  for (const v of arena.vehicles) {
    if (AI_NAME.test(v.name)) continue;
    // Only names the stats batch already answered — the seal lookup rides
    // behind it instead of racing a name still in flight there.
    if (stats.has(cacheKey(v.name)) && !compositions.has(cacheKey(v.name))) {
      compPending.add(v.name);
    }
  }
  if (compPending.size === 0 || compBatchTimer || compInFlight) return;
  compBatchTimer = setTimeout(runCompBatch, 250);
}

async function runCompBatch() {
  compBatchTimer = null;
  if (!tauri || compPending.size === 0 || compInFlight) return;
  const names = [...compPending];
  compPending.clear();
  compInFlight = true;
  try {
    // One entry per input name, in order. null = hidden / no data / that
    // player's per-name lookup failed (the backend degrades per-name
    // failures instead of failing the batch). Cached as-is: null is
    // indistinguishable from "no stamp" here and a seal is decoration.
    const results = (await tauri.core.invoke("lookup_players_composition", {
      names,
      realm,
    })) as Array<PlayerComposition | null>;
    names.forEach((name, i) => compositions.set(cacheKey(name), results[i] ?? null));
    // Success: restore the initial cadence for any future failure.
    compRetryDelayMs = 2000;
    render();
  } catch {
    // WHOLE-batch failure (WG hiccup): the same capped doubling backoff as
    // the stats batch, on its own timer. Nothing was cached on failure, so
    // the retry's scheduleCompBatch() re-queues the same names.
    compRetryTimer = setTimeout(() => {
      compRetryTimer = null;
      scheduleCompBatch();
    }, compRetryDelayMs);
    compRetryDelayMs = Math.min(compRetryDelayMs * 2, RETRY_DELAY_MAX_MS);
  } finally {
    compInFlight = false;
  }
}

/** The runtime kit copy for THIS window's battle realm (the shell's
 *  `data-latest` cache, read through `get_ship_kit`) overlaid onto the
 *  baked asset. Module-level: the plugin-telemetry realm unlock (which
 *  re-reads when the window was created without a realm) lives outside
 *  `start()`'s scope. */
async function loadRuntimeKit(): Promise<void> {
  try {
    // `tauri` is the window-injected global (no Pinia on this bare page);
    // a web-context without it (browser dev) keeps the bundled kit.
    const invoke = tauri?.core?.invoke;
    if (!invoke) return;
    const cached = (await invoke("get_ship_kit", {
      realm: branchFromPlayerRealm(realm),
    })) as string | null;
    if (typeof cached === "string" && setRuntimeKit(cached, branchFromPlayerRealm(realm)))
      render();
  } catch {
    // shell without the command — bundled kit stays
  }
}

/** Push the estimate's opt-in flag to the Rust live-state poller
 *  (`live_winprob_set_enabled`, commands/live_winprob.rs): an opted-out
 *  install must never tail the in-progress container, whichever window is
 *  open. The main window pushes the same flag from its statsPrefs store;
 *  this window pushes it at boot and on every prefs broadcast so the poller
 *  agrees with the blob even when the main window has not synced yet.
 *  Fire-and-forget — an older shell without the command rejects quietly. */
function syncWinprobPoller(invoke: OverlayTauriApi["core"]["invoke"]): void {
  void invoke("live_winprob_set_enabled", { enabled: winprobEnabled() }).catch(
    () => undefined,
  );
}

async function start() {
  if (!tauri) return;
  const { core, event } = tauri;
  const invoke = core.invoke;
  const listen = event.listen;
  // The poller gate mirrors this window's prefs snapshot from the first
  // moment (see syncWinprobPoller) — before any listener can repaint.
  syncWinprobPoller(invoke);

  // Attach ALL listeners before any awaited call — the window may be shown
  // within milliseconds of creation, and an event missed during the await
  // gap would leave the page stuck hidden. The custom-seal read below is
  // therefore fire-and-forget: chips read CUSTOM_STAMPS at render time and
  // the trailing render() picks late-loaded pictures up.
  await listen("wowsp://overlay-visibility", (e: { payload: unknown }) => {
    // The load-bearing hide: the Rust watcher flips the page itself, so
    // content vanishes even when the native window hide is delayed.
    document.documentElement.classList.toggle("overlay-hidden", e.payload !== true);
    // Going hidden voids any armed presentation verify — its marker must
    // never linger on a window the watcher just hid.
    if (e.payload !== true) removeVerifyMarker();
  });
  await listen("wowsp://overlay-verify", () => {
    // The watcher's presentation-verify arm: paint the corner marker for
    // the layered-inclusive capture (see reportPaint's block comment).
    armVerifyMarker();
  });
  await listen("wowsp://roster-stats-progress", (e: { payload: unknown }) => {
    // The CN roster batch's per-slot settlements (commands/wg_api/roster.rs)
    // — early-apply so chips fill mid-chunk; see applyRosterStatsProgress.
    const p = e.payload as RosterStatsProgress | null;
    if (p && typeof p.name === "string") applyRosterStatsProgress(p);
  });
  await listen("wowsp://arena-info", (e: { payload: unknown }) => {
    const next = e.payload as ArenaInfo;
    // Whether the page held a roster BEFORE this delivery — the repaint at the
    // end of this handler only fires on the empty↔filled TRANSITION.
    const hadRoster = (arena?.vehicles.length ?? 0) > 0;
    // A frame for another battle must never paint over this one (the overlay
    // can outlive a battle switch while the main window re-computes).
    syncWinprobBattle(next?.dateTime ?? null);
    // A different battle's roster: drop the remembered sets (they belong
    // to the old battle) and reset the retry cadence — the new battle's
    // lookups start fresh.
    if (next?.dateTime !== arena?.dateTime) {
      sunk.reset(next?.dateTime ?? null);
      retryDelayMs = 2000;
      retriesLeft = RETRIES_PER_BATTLE;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      // The "not found" re-queue belongs to the old battle's answer set —
      // drop it with the rest of the cadence state.
      notFoundLeft.clear();
      notFoundRetry.clear();
      if (notFoundTimer) {
        clearTimeout(notFoundTimer);
        notFoundTimer = null;
      }
      // The seal pipeline resets its cadence the same way (its cache
      // persists — career composition does not change battle to battle).
      compRetryDelayMs = 2000;
      if (compRetryTimer) {
        clearTimeout(compRetryTimer);
        compRetryTimer = null;
      }
      // Ship-scoped lists retry their failures with the new battle: drop
      // this battle's marks and the null verdicts they wrote (successful
      // attachments persist — the data is session-stable).
      if (SHIP_SCOPE_ON) {
        shipFetched.clear();
        for (const st of stats.values()) {
          if (st.ships === null) st.ships = undefined;
        }
      }
    }
    arena = next;
    // Repaint ONLY when the roster's presence flipped: a payload that lands
    // after the first (possibly empty) one must replace the waiting card with
    // chips, while every other delivery stays render-free on purpose — the
    // sink-attrib handler relies on no interim render (a render between a sink
    // transition and the anchor of the same Rust pass reconciles the new set
    // against the PRE-sink alive vector and degrades the side for the whole
    // battle).
    const hasRoster = (next?.vehicles.length ?? 0) > 0;
    if (hadRoster !== hasRoster) render();
    scheduleBatch();
  });
  await listen("wowsp://overlay-status", (e: { payload: unknown }) => {
    // Detection-state broadcast (the same event the live-battle panel
    // badges). Only steers the hint copy; a re-render keeps a hint box
    // already on screen current without waiting for the next anchor event.
    statusState = (e.payload as { state?: string } | null)?.state ?? null;
    render();
  });
  await listen("wowsp://stats-prefs-changed", () => {
    // The main window's statsPrefs store re-wrote the shared localStorage
    // blob and broadcast (stores/statsPrefs.ts). Re-read it and re-render:
    // the stats-source dims, chip toggles, intel/average items and the PR
    // + seal gates all apply to the live window now, not the next one.
    // refreshPrefs also invalidates the cached careers when the PR-algo
    // param flipped; scheduleBatch re-arms every pipeline the flip
    // switched on (per-ship lists, composition seals, clan gates) and is a
    // cheap no-op otherwise (cached answers, existing backoffs respected).
    refreshPrefs();
    scheduleBatch();
    render();
    // The poller gate follows the blob too (the main window pushes the same
    // flag; this window's copy keeps a shell whose main window has not
    // synced yet honest).
    syncWinprobPoller(invoke);
  });
  await listen(WINPROB_STATE_EVENT, (e: { payload: unknown }) => {
    // The Rust live-state source's battle frame (commands/live_winprob.rs).
    // This page is click-through and runs no decode of its own, so it simply
    // folds the frame with its OWN roster stats and repaints. A frame for a
    // battle this page is no longer showing paints nothing (the render path
    // re-checks the stamp), so an unconditional render here is safe and keeps
    // the chip current the moment the state moves. While the estimate is
    // opted out the listener is INERT — no accept, no repaint (the Rust
    // poller stands down too, so frames soon stop arriving anyway).
    if (!winprobEnabled()) return;
    acceptWinprobState((e.payload ?? null) as OverlayWinprobState | null);
    render();
  });
  await listen("wowsp://stamps-changed", () => {
    // The settings seal customizer imported or reset a custom picture
    // (stores/stampOverrides.ts). Re-read the stamps folder — chips read
    // CUSTOM_STAMPS at render time, so a re-render as the read lands swaps
    // the pictures in (and a reset falls back to the plain text seal).
    void loadCustomStamps(invoke).then(() => render());
  });
  await listen("wowsp://markers-changed", () => {
    // The main window edited the local marker list (Rust store broadcasts
    // after every successful write) — drop the one-shot copy and re-fetch
    // so the row dots track the list mid-session.
    markersLoaded = false;
    markersFailedAt = 0;
    markersDirty = true;
    ensureMarkers();
  });
  await listen("wowsp://sink-attrib", (e: { payload: unknown }) => {
    // One sink transition, solved Rust-side: row indices into each side's
    // PRE-sink alive order. Resolve them against this page's believed
    // layout (the sort-key order minus the current sunk set). NO render
    // here: the anchor of the same Rust pass follows this event and
    // renders with counts that MATCH the grown set — an interim render
    // would reconcile the new set against the PRE-sink alive vector and
    // degrade the side for the whole battle.
    const attrib = e.payload as { allyRows?: number[]; enemyRows?: number[] };
    sunk.applyAttribution(
      { ally: attrib?.allyRows ?? [], enemy: attrib?.enemyRows ?? [] },
      (side) => sideAliveOrder(side),
    );
  });
  await listen("wowsp://ingame-telemetry", (e: { payload: unknown }) => {
    // The in-game plugin's alive broadcast — the priority-chain top when
    // the anchor's roster mode is "plugin": isAlive observed inside the
    // client REPLACES the luma solver's sets (applyNamedSunk). No poller
    // file → no events → the inference chain stays untouched. A render
    // follows so visible chips re-grade immediately; the next anchor
    // carries the matching alive vector.
    const payload = e.payload as {
      t?: number;
      battle?: string;
      players?: Record<string, boolean>;
      sortKeys?: Record<string, string>;
      rosterOrder?: string[];
      shipNames?: Record<string, string>;
      self?: { name?: string; realm?: string };
      identity?: Record<string, { account_id?: number; realm?: string }>;
    } | null;
    // Ground truth first, in every roster mode: the realm-reporting probe
    // carries each player's cluster (identity) and the local player's
    // (self) straight off the game's roster records. Roster stats route
    // per name, and a window created with NO detected realm (lookups
    // normally stay disabled rather than guess) unlocks on the probe's
    // self realm.
    // One gate per frame, decided ONCE (the live panel's own): stale
    // releases the lock even when the frame carries no `players` map, a
    // fresh players-less frame (the probe's fail-safe body) holds the last
    // state, and only an "apply" gate carries the map.
    const gate = payload ? telemetryFrameVerdict(payload) : null;
    if (payload && gate?.verdict !== "stale" && payload.identity) {
      if (payload.battle && payload.battle !== identityBattle) {
        identityBattle = payload.battle;
        identityRealms = {};
      }
      const map: Record<string, string> = { ...identityRealms };
      for (const [name, row] of Object.entries(payload.identity)) {
        const realmCode = (row?.realm ?? "").trim().toLowerCase();
        if (isKnownRealm(realmCode)) map[name] = realmCode;
      }
      identityRealms = map;
      const selfRealmCode = (payload.self?.realm ?? "").trim().toLowerCase();
      if (isKnownRealm(selfRealmCode) && !realm) {
        // No detected realm (the "don't guess" gate): the probe's ground
        // truth replaces it — batch lookups unlock on the next schedule.
        realm = selfRealmCode;
        scheduleBatch();
        // The kit was read while the realm was still unknown (it defaulted
        // to WG) — re-read it for the now-known battle realm.
        void loadRuntimeKit();
      }
    }
    if (gate?.verdict === "stale") {
      // Stale stream (the Rust poller normally pre-filters these — this is
      // the defensive belt). The release deliberately runs BEFORE the
      // roster-mode and arena gates below (the live panel releases after
      // its own): a dead stream must unpin the rows in every mode, arena
      // or not — render() is arena-null-safe.
      // Release the authoritative lock so the inference chain resumes, and
      // drop the trusted sets + the game-true sort keys with it (a dead
      // plugin must not keep pinning rows).
      telemetryAuthoritative = false;
      pluginSunkNames = null;
      telemetrySortKeys = null;
      telemetryRosterOrder = null;
      telemetryShipNames = null;
      render();
      return;
    }
    // A fresh frame without its map is an outage, not a verdict: hold.
    if (gate?.verdict !== "apply" || !payload || !arena) return;
    if ((anchor?.rosterMode ?? "") !== "plugin") {
      telemetryAuthoritative = false;
      return;
    }
    // The live split's membership — the same convention as sideFullOrder
    // and the Rust sink solver. A scripted unit a real operation dropped
    // does not enter a side set here, so the sets stay size-consistent
    // with the drawn rows even after telemetry authority is lost. Bots
    // (`:Name:`) ride the sets like humans through the shared helper:
    // a dead bot joins the side's sunk block and dims, and its chip face
    // stays the bot label (statFace) with no stat column.
    const { ally, enemy, rosterNames } = telemetrySunkSets(
      gate.players,
      liveRosterSides(),
    );
    telemetryAuthoritative = true;
    sunk.applyNamedSunk({ ally, enemy }, rosterNames);
    pluginSunkNames = new Set([...ally, ...enemy]);
    telemetrySortKeys = payload.sortKeys ?? null;
    // The ordering raw material rides the same freshness gate (see the
    // globals above); empty values read as "probe build predates it".
    telemetryRosterOrder = payload.rosterOrder?.length ? payload.rosterOrder : null;
    telemetryShipNames =
      payload.shipNames && Object.keys(payload.shipNames).length > 0
        ? payload.shipNames
        : null;
    render();
  });
  await listen("wowsp://overlay-anchor", async (e: { payload: unknown }) => {
    anchor = e.payload as OverlayAnchor;
    // An anchor always precedes a show — reveal even if the visibility
    // event raced the listener registration above.
    document.documentElement.classList.remove("overlay-hidden");
    // Also re-read while the roster itself is still EMPTY: a battle whose
    // first event delivered zero players (the Lesta shape) heals on the next
    // Tab press even if the backend's own re-delivery never ran.
    if (!arena || arena.vehicles.length === 0) {
      try {
        const info = await invoke("read_temp_arena_info", { dir: null });
        if (info) arena = info as ArenaInfo;
      } catch {
        // nothing to read — chips stay on their loading dots until an arena event arrives
      }
    }
    // The user is LOOKING at the table right now — give any chip still on
    // its loading face a prompt fill round. The call is cheap when everything is cached
    // and stays behind the failed-batch backoff when one is running (no API
    // hammering); it exists for the window-lifecycle gaps where the roster
    // landed without a stats batch ever being scheduled.
    scheduleBatch();
    render();
  });

  // One-shot read + live watcher for the roster (same commands the Vue
  // store used; the static page just drives them directly).
  try {
    const info = await invoke("read_temp_arena_info", { dir: null });
    if (info) {
      arena = info as ArenaInfo;
      scheduleBatch();
    }
  } catch {
    // no replay dir resolved — the watcher event may still deliver
  }
  try {
    await invoke("start_arena_watcher", { dir: null });
  } catch {
    // already running
  }

  // Custom seal pictures: one fire-and-forget read so the first render
  // already carries them (chips read CUSTOM_STAMPS at render time); later
  // imports/resets in the settings window arrive as `wowsp://stamps-changed`
  // events and re-run this read (see the listener above). A failure here
  // costs nothing (the bundled glyphs show).
  void loadCustomStamps(invoke).then(() => render());

  // Consumable-kit hot update: the main window's boot refresh warms the
  // shell's cache; this window (created per battle) overlays THE BATTLE'S
  // OWN realm's copy onto the baked asset — the two clients share ship
  // ids while their consumable loadouts and radii have diverged. Cache
  // read only — no network here, and a miss (older shell, nothing
  // downloaded yet) keeps the bundled numbers. A realm the window was
  // created without (URL param empty) is unlocked later by the probe's
  // ground truth — re-read then, so a Lesta client's overlay never keeps
  // WG numbers.
  void loadRuntimeKit();
}

// Re-render when the webview's own devicePixelRatio changes. The overlay
// window is placed in PHYSICAL px on the game's monitor, and chips convert
// anchor coordinates with `devicePixelRatio`; when the window moves between
// monitors of different scale factors (mixed-DPI setups — or the game
// dragging the overlay along), WebView2 updates its ratio ASYNCHRONOUSLY,
// and chips positioned with the stale ratio sit off the rows until the next
// anchor event. A fixed-resolution media query flips exactly when the ratio
// moves; the listener detaches before re-arming so dpr ping-pong cannot
// accumulate stale queries.
function armDprWatch() {
  const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
  const onChange = () => {
    mq.removeEventListener("change", onChange);
    render();
    armDprWatch();
  };
  mq.addEventListener("change", onChange);
}
armDprWatch();

// Uncaught page errors must reach the field log: the diagnostics channels
// (paint report, verify marker) cannot see a thrown render(), and a blank
// overlay with all app-side signals green was undiagnosable in the
// 2026-10-29 bundle. Fire-and-forget — a dead page must not throw again
// while reporting its own death.
window.addEventListener("error", (e) => {
  reportPageError("error", e.message || String(e.error ?? "unknown error"));
});
window.addEventListener("unhandledrejection", (e) => {
  const reason = e.reason as { message?: string } | undefined;
  reportPageError("unhandledrejection", reason?.message ?? String(e.reason ?? "unknown"));
});

// Start hidden: the native window is created invisible, but a dev reload or
// a late event could otherwise leave stale content painted over the game.
document.documentElement.classList.add("overlay-hidden");
void start();
