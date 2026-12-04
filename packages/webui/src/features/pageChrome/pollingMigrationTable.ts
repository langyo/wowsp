/**
 * The page-chrome polling migration TABLE — one row per `useAutoRefresh`
 * registration in `packages/webui/src`, each with the ONE disposition it
 * carries. The contract test beside this file checks every row against the
 * source and derives the row set mechanically, so a page that gains or loses
 * a lane without touching this table goes red.
 *
 * WHAT A ROW PINS. #2162 retired the list refresh buttons in favour of these
 * lanes; the judgement worth keeping is what each lane is GATED on, because
 * that is where the PR's 16-row classification table (kept in the PR that
 * shipped it, and in PR #2162's residuals) put the serial-work:
 *
 *   - `visible` — a lane that must not run unless its pane is on stage. The
 *     settings shell swaps content under one window, so an ungated lane there
 *     re-reads its list from every other settings page. Three of the rows are
 *     gated this way (`section` names the settings pane).
 *   - `operationGate` — a lane parked while a mod operation owns the tree
 *     (sync / migrate / import writing files). The resources page is the only
 *     one today.
 *   - `loading` — a lane that must SKIP its beat while its own fetch (or the
 *     store's second poll of the same endpoint) is in flight.
 *   - `error` — a lane that reads a failure signal after the poll. hikari's
 *     freshness contract counts a settled promise as `fresh` unless this
 *     reader says otherwise, and every callback here can swallow its own
 *     failure, so this column is the honest answer per lane: TRUE where the
 *     lane now reads a failure (`crash`, `sharing-status`), FALSE as recorded
 *     RESTRAINT — with its reason on the row — where the store's error has no
 *     surface yet (`playtime`, `resources`, `overlayCalibration`,
 *     `sharing-results`). The four retrained lanes' visible symptom until
 *     then is the corner's own message row, not a yellow dot.
 *
 * WHAT THIS TABLE IS NOT. It does not claim these lanes are equivalent to the
 * local stand-in some earlier plans assumed: there is no `useVisiblePolling`
 * in this tree (it was deleted in #2162 round 2 — `git log --all` finds no
 * file of that name), and every lane below is already hikari's own
 * `useAutoRefresh`. What is added beside the table is the OTHER half of the
 * 2026-12-03 ruling: the status light's real probe and the status-message
 * channel the pages post into.
 *
 * MAINTAINED BY HAND, checked by `pollingMigration.contract.test.ts`:
 *   MUT:lane-row-lost      — a lane without a row (or a row without a lane)
 *                            fails, both directions;
 *   MUT:table-row-drift    — a row's `interval` / `visible` / `loading` /
 *                            `error` disagrees with what the source declares.
 */

/** A lane's gate on its own pane being visible. `"operation"` is the
 *  resources page's own predicate (a sync / migration / import owns the
 *  tree); the `settings:*` values name the settings pane the lane is gated
 *  on; `"always"` is a routed page, which IS its pane while mounted. */
export type LaneVisibility =
  | "always"
  | "operation"
  | "settings:sharing"
  | "settings:crash"
  | "settings:overlayCalibration";

export interface PollingLaneRow {
  /** Path relative to `packages/webui/src`. */
  file: string;
  /** The lane's `label` source (what the status popover names it by). */
  label: string;
  /** The family period, or `"none"` — no `intervalMs` means no poll at all,
   *  and the contract fails every such lane here (a settings lane is gated,
   *  never silent). */
  interval: "PAGE_POLL_INTERVAL_MS";
  visible: LaneVisibility;
  /** Parked while a mod operation owns the tree. */
  operationGate: boolean;
  loading: boolean;
  error: boolean;
}

/**
 * The lanes as they stand: one per `useAutoRefresh(...)` registration on the
 * family period, SIX lanes over FIVE files (`SharingSection` owns two — its
 * status card and the wizard's replay list). Every lane here is already
 * hikari's `useAutoRefresh`; no page registers a local polling hook.
 */
export const POLLING_LANES: readonly PollingLaneRow[] = [
  {
    file: "views/PlaytimeView.tsx",
    label: "nav.playtime",
    interval: "PAGE_POLL_INTERVAL_MS",
    // A routed page: it IS the pane while mounted, so there is nothing to
    // gate on. Hikari parks it while the window is hidden.
    visible: "always",
    operationGate: false,
    // The playtime store runs its own 30 s overview poll; this lane shares
    // the cadence over the same store and must not stack a second refresh.
    loading: true,
    // RESTRAINT: the playtime store keeps its failure on its own error ref
    // with no lane-facing surface yet, so the lane settles `fresh` after a
    // failed read. Recorded, not approved — giving it a reader is a
    // per-store change.
    error: false,
  },
  {
    file: "views/ResourcesView.tsx",
    label: "nav.resources",
    interval: "PAGE_POLL_INTERVAL_MS",
    // Parked while a sync / migration / import writes the tree: a periodic
    // rescan must never race an install that is still moving files.
    visible: "operation",
    operationGate: true,
    loading: true,
    // RESTRAINT: `hub.refresh()` resolves through the hub's own error refs;
    // none is a single failure flag the lane could read yet.
    error: false,
  },
  {
    file: "components/settings/sections/CrashSection.tsx",
    label: "crash.section.title",
    interval: "PAGE_POLL_INTERVAL_MS",
    visible: "settings:crash",
    operationGate: false,
    loading: true,
    // The store records a failed history read (`lastReadFailed`), so the
    // lane can say "stale" instead of "fresh" over leftovers.
    error: true,
  },
  {
    file: "components/settings/sections/OverlayCalibrationSection.tsx",
    label: "settings.overlayCalibration",
    interval: "PAGE_POLL_INTERVAL_MS",
    visible: "settings:overlayCalibration",
    operationGate: false,
    loading: true,
    // RESTRAINT: the callback never rejects (it toasts and keeps the failure
    // in `lastReadFailed` for its status row, which names the count on
    // screen as the PREVIOUS read's), so the lane still settles `fresh`
    // after a failed read. Do NOT "fix" this by wiring that flag as an error
    // reader: it would paint the LIGHT stale for a pane whose row already
    // says why, and the light's rule is that amber means the link. Sharing
    // an error reader is a separate decision, not a consistency sweep.
    error: false,
  },
  {
    file: "components/settings/sections/SharingSection.tsx",
    label: "sharing.status.title",
    interval: "PAGE_POLL_INTERVAL_MS",
    visible: "settings:sharing",
    operationGate: false,
    loading: true,
    // `refreshState` swallows its failure into `stateReadFailed`, which this
    // lane reads after the poll.
    error: true,
  },
  {
    file: "components/settings/sections/SharingSection.tsx",
    label: "sharing.select.rescan",
    interval: "PAGE_POLL_INTERVAL_MS",
    visible: "settings:sharing",
    operationGate: false,
    loading: true,
    // RESTRAINT: the results read is the replay store's; it has no failure
    // ref the lane could read (the rescan toasts instead).
    error: false,
  },
] as const;

/**
 * Each lane's CALLBACK as registered, keyed by `<file>#<ordinal>` — pinned
 * separately from the gates because a wrong callback is invisible in the
 * row above (both `hub.refresh()` and a hand-retyped `scan()` satisfy
 * "polling"). The resources lane is the case that mattered in #2162:
 * `hub.refresh()` is the entry point the retired button used, and the
 * hand-retyped pair silently dropped the layer stack's re-read.
 */
export const POLLING_CALLBACKS: Readonly<Record<string, string>> = {
  "views/PlaytimeView.tsx#0": "() => store.refreshAll()",
  "views/ResourcesView.tsx#0": "() => hub.refresh()",
  "components/settings/sections/CrashSection.tsx#0": "() => refreshAll()",
  "components/settings/sections/OverlayCalibrationSection.tsx#0": "() => refresh()",
  // The status card's lane wraps its read in its own in-flight guard, so the
  // callback is the block form rather than a bare reference — pinned as such.
  "components/settings/sections/SharingSection.tsx#0":
    "async () => { if (stateLoading.value) return; stateLoading.value = true; try { await refreshState(); } finally { stateLoading.value = false; } }",
  "components/settings/sections/SharingSection.tsx#1": "() => refreshList()",
};

/**
 * The host's hand-rolled, visibility-gated pollers that are NOT page lanes
 * and deliberately stay off `useAutoRefresh`: neither owns a transparent
 * full-page list (`TitlebarUpstreamFault` polls one badge's health;
 * the stale-bins store polls one prompt's identity). Registering them as
 * lanes would colour a list's status light for a background probe the
 * operator never opened — so they are named here, with the reason, instead
 * of being folded in. Anything else that hand-rolls a `setInterval` poll goes
 * red in the contract test.
 */
export const HAND_ROLLED_POLLERS: Readonly<Record<string, string>> = {
  "components/layout/TitlebarUpstreamFault.tsx":
    "the title bar's upstream-health badge: a background probe of ONE badge, not a page list (the now-ticker beside it is a clock, not a poll)",
  "stores/staleBins.ts":
    "the stale-bin prompt's identity poll: a single backend question feeding a prompt, and its own comment already notes it should ride the family's interval bus after the family settles that story",
  "views/replay/LiveView.tsx":
    "the live battle's replay-file watcher: a sub-second in-battle filesystem observation, not page data (the arena timer beside it is its own cadence)",
};

/**
 * The surfaces that must NOT poll: their data is what the operator is
 * editing, and a background re-read would write over a draft. Derived in the
 * same test (a settings `*Section` / editor with no lane) and pinned here so a
 * well-meaning "make it live" change has to delete a row to pass.
 */
export const NON_POLLING_SURFACES: readonly string[] = [
  "components/settings/sections/AccountSection.tsx",
  "components/settings/sections/AppearanceSection.tsx",
  "components/settings/sections/GamePathSection.tsx",
  "components/settings/sections/LanguageSection.tsx",
  "components/settings/sections/NetworkSection.tsx",
  "components/settings/sections/ResourcesSection.tsx",
];
