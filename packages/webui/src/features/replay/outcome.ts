/**
 * Battle-outcome presentation for the replay list — pure mappers from the
 * wire shape (`ReplayOutcome`, api/modules/replay.ts) onto the list card's
 * badge face and the `replay.outcome.*` i18n keys. Shared by the card, the
 * post-battle window's truncation badge and the tests.
 */
import type { ReplayMetaLite, ReplayOutcome, ReplayOutcomeReason } from "@/api";
import type { AppTagTone } from "@/components/base/AppTag";

/** The reasons each verdict can carry — exactly the hint keys the locale
 *  files define. An off-contract reason (a future wire addition the UI has
 *  not learnt yet) falls back to the generic hint instead of rendering a
 *  raw i18n key. */
const WIN_REASONS: ReadonlySet<ReplayOutcomeReason> = new Set([
  "points",
  "base",
  "extermination",
  "timeout",
  "missionSuccess",
]);
const LOSS_REASONS: ReadonlySet<ReplayOutcomeReason> = new Set([
  "points",
  "base",
  "extermination",
  "timeout",
  "missionFailed",
]);

/** The verdicts the locale files define a label for. An off-contract
 *  `result` reads as the undecidable verdict instead of a raw key (its
 *  tone and hint already fall through to the unknown faces). */
const KNOWN_RESULTS: ReadonlySet<string> = new Set([
  "win",
  "loss",
  "draw",
  "truncated",
  "unknown",
]);

/** The badge's AppTag tone: green for a win, red for a loss, the info ink
 *  for a draw, the warning voice for a truncated recording, and the quiet
 *  neutral for an undecidable result. */
export function outcomeTone(o: ReplayOutcome): AppTagTone {
  switch (o.result) {
    case "win":
      return "success";
    case "loss":
      return "danger";
    case "draw":
      return "info";
    case "truncated":
      return "warning";
    default:
      return "default";
  }
}

/** The badge's label key — `replay.outcome.<result>`. */
export function outcomeLabelKey(o: ReplayOutcome): string {
  return `replay.outcome.${KNOWN_RESULTS.has(o.result) ? o.result : "unknown"}`;
}

/** The badge's tooltip key (a plain `data-hint`, pre-localized at the call
 *  site): the how-it-ended sentence for a decided battle, the reason it
 *  could not be decided for a truncated or unknown one. */
export function outcomeHintKey(o: ReplayOutcome): string {
  switch (o.result) {
    case "truncated":
      return "replay.outcome.hint.truncated";
    case "draw":
      return o.reason === "timeout"
        ? "replay.outcome.hint.draw.timeout"
        : "replay.outcome.hint.draw.generic";
    case "win":
    case "loss": {
      const known = o.result === "win" ? WIN_REASONS : LOSS_REASONS;
      return o.reason && known.has(o.reason)
        ? `replay.outcome.hint.${o.result}.${o.reason}`
        : `replay.outcome.hint.${o.result}.generic`;
    }
    default:
      return "replay.outcome.hint.unknown";
  }
}

/** Same verdict AND same reason — a merge that changes nothing keeps the
 *  row object (so its card's prop comparison bails out and the rail's
 *  paging watcher stays quiet). */
export function sameOutcome(
  a: ReplayOutcome | null | undefined,
  b: ReplayOutcome | null | undefined,
): boolean {
  if (!a || !b) return false;
  return a.result === b.result && a.reason === b.reason;
}

/** The paths of the given rows still waiting for an outcome, in order —
 *  rows without a usable path (a mock entry, a torn pick) and picked files
 *  renamed away from their container extension (replay.txt) can never be
 *  resolved and are skipped rather than asked for — they simply never get
 *  a badge. */
export function pendingOutcomePaths(
  rows: readonly Pick<ReplayMetaLite, "path" | "outcome">[],
): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (r.outcome) continue;
    if (isReplayContainerPath(r.path)) out.push(r.path);
  }
  return out;
}

/** The replay container extensions the two clients write — `.wowsreplay`
 *  (WG) and `.korablireplay` (Lesta). A user-picked file renamed to
 *  anything else is no container the outcome decoder can read. */
const REPLAY_CONTAINER_RE = /\.(wowsreplay|korablireplay)$/i;

/** Is this a replay container path (case-insensitive extension)? Type
 *  guard: a non-string never is. */
export function isReplayContainerPath(path: unknown): path is string {
  return typeof path === "string" && REPLAY_CONTAINER_RE.test(path);
}
