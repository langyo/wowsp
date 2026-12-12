/**
 * Map the backend's known English refusal sentences onto their localized
 * message keys, and turn any IPC rejection into display text.
 *
 * Backend Tauri commands reject with raw anyhow Display sentences (see
 * tauri_shared/src/error.rs, whose Serialize deliberately emits the plain
 * outermost message), and the webui's shared error contract is key-or-raw
 * (see tError): a message KEY renders localized, a raw sentence renders
 * verbatim. The stores that pre-check a guard locally store their own keys
 * (pluginUpdates, ingamePlugin), but a race between the pre-check and the
 * command — or a flow with no pre-check at all — can let the real refusal
 * through as an English toast or card. Recognizing the known guard
 * sentences here closes that gap without touching the backend, whose
 * Display string is kept stable for exactly this kind of matching.
 *
 * The mapping is deliberately narrow: ONLY the catalogued sentences below,
 * each matched by a short interpolation-free needle (case-insensitive —
 * the sentences are assembled from several anyhow contexts, and a
 * capitalized variant must not slip through as an untranslated English
 * line). A loose match would swallow unrelated backend errors into a
 * misleading localized line, and an honest English sentence is still
 * better than a wrong localized one. Everything unrecognized stays raw.
 * Operational failures (I/O errors with embedded paths, HTTP statuses,
 * internal invariants) are deliberately NOT catalogued — their raw text is
 * the diagnostic truth a bug report needs.
 */

import { t } from "@/i18n";

/**
 * Refusals whose sentences carry a NUMBER the user needs (a retry budget,
 * a size cap): matched by anchored regex, the captures become vue-i18n
 * params. Checked before GUARD_SENTENCES by guardRefusalMatch; guardRefusalKey
 * (the substring API the stores use) deliberately does NOT see these — a
 * key without its params would render the placeholder literally.
 */
const PARAM_REFUSALS: ReadonlyArray<{
  re: RegExp;
  key: string;
  params: (m: RegExpMatchArray) => Record<string, unknown>;
}> = [
  {
    // commands/gateway/mod.rs gateway_rate_limited: "gateway rate limited,
    // retry after {N}s".
    re: /^gateway rate limited, retry after (\d+)s$/,
    key: "gateway.rateLimited",
    params: (m) => ({ seconds: m[1] }),
  },
  {
    // commands/stamps.rs import cap: "stamp image is {N} bytes (max {M})".
    re: /^stamp image is (\d+) bytes \(max (\d+)\)$/,
    key: "crash.errors.stampTooLarge",
    params: (m) => ({ size: m[1], max: m[2] }),
  },
];

/** The known backend refusal sentences and their message keys. */
const GUARD_SENTENCES: ReadonlyArray<readonly [needle: string, key: string]> = [
  // Mod-hub mutation guards — commands/mod_hub/mod.rs: the shared
  // "game client running" refusal (ensure_game_closed; the sentence names
  // the install the client runs from) and the safe-mode quarantine
  // (ensure_res_mods_active).
  ["safe mode is active", "resources.safeModeBlock"],
  ["is running from", "resources.gameRunningBlock"],
  // The backend's install-root guard (audit H-3): a stale webui snapshot
  // can name a root the backend no longer vouches for.
  ["unknown game install root", "resources.unknownGameRoot"],
  // Catalog entry / preview-staging guards — commands/mod_catalog/assets.rs.
  ["has been delisted from the catalog", "resources.modDelisted"],
  ["not staged yet", "resources.previewNotStaged"],
  ["staged for another scheme", "resources.previewStale"],
  // Archive safety caps — commands/mod_catalog/extract.rs. Three distinct
  // guards, one honest refusal: the archive exceeds the safe extraction
  // limits. The entries needle also matches the res-pack tar cap in
  // commands/model_pack.rs — the noun-neutral copy covers both.
  ["too many entries", "resources.archiveTooBig"],
  ["per-file extraction cap", "resources.archiveTooBig"],
  ["total extraction cap", "resources.archiveTooBig"],
  // Archive path-traversal guard — commands/mod_catalog/install.rs.
  ["illegal path segment", "resources.unsafeArchivePath"],
  // Replay-sharing guards — commands/contribution/mod.rs. The wizard
  // pre-checks identity/consent locally; these are the race fallbacks.
  ["set your sharing identity first", "sharing.refusals.identityMissing"],
  ["record the sharing consent first", "sharing.refusals.consentMissing"],
  ["nothing selected to share", "sharing.refusals.nothingSelected"],
  ["nothing to share", "sharing.refusals.nothingNew"],
  ["a share run is already in flight", "sharing.refusals.runInFlight"],
  ["share run cancelled", "sharing.refusals.runCancelled"],
  ["collection rules require a newer app version", "sharing.refusals.needsNewerApp"],
  ["relay is busy", "sharing.refusals.relayBusy"],
  ["relay rejected the upload", "sharing.refusals.relayRejected"],
  ["share member was rejected", "sharing.refusals.membersRejected"],
  // App-update guards — commands/update.rs (check + begin_install).
  ["no newer release to install", "settings.updatesNoNewer"],
  ["no update source reachable", "settings.updatesNoSource"],
  ["cannot verify the update", "settings.updatesVerifyFailed"],
  // Duplicate-install cleanup guard — commands/duplicate_install.rs.
  ["not an installed build", "settings.dupNotInstalled"],
  // Chat-translation guard — commands/chat_translate/translate.rs.
  ["no api key configured", "settings.chatTranslate.noApiKey"],
  // Replay-file guards — commands/replay/hash.rs + reveal.rs (external
  // picks header-parse through the same reader).
  ["not a replay file", "replay.notAReplayFile"],

  // Gateway guards — commands/gateway/mod.rs constants (the session and
  // health paths append diagnostic suffixes after them; the needles stop
  // before those). The /captcha/ and /password/ flow tests in the dial
  // sheets run on the RAW message before any mapping — never feed these
  // keys back into that detection.
  ["gateway unreachable", "gateway.unreachable"],
  ["unsupported gateway protocol", "gateway.unsupportedProtocol"],
  ["gateway requires a newer app version", "gateway.tooOld"],
  ["captcha verification failed", "gateway.captchaFailed"],
  ["password rejected", "gateway.passwordRejected"],
  // Self-host wizard guard — commands/gateway/selfhost.rs.
  ["self-host needs the wowsp repo checkout", "gateway.selfhostRepoMissing"],

  // Crash-analysis guards — commands/game_crash.rs.
  ["no crash history yet", "crash.errors.noHistory"],
  ["crash record", "crash.errors.recordNotFound"],
  ["no numeric bin", "crash.errors.noBinVersion"],
  ["no known game install to restart", "crash.errors.noInstallToRestart"],
  // Career-stamp guards — commands/stamps.rs.
  ["stamp is not a regular file", "crash.errors.stampNotFile"],
  ["stamp image is empty", "crash.errors.stampEmpty"],
  ["unsupported stamp image type", "crash.errors.stampUnsupported"],

  // Download-hub worker guards — commands/download_hub.rs: the queue
  // itself died; the pass is retryable.
  ["download hub worker is gone", "settings.downloadWorkerLost"],
  ["dropped by the hub worker", "settings.downloadWorkerLost"],

  // Resource-pack cache corruption guards — resource_pack.rs.
  ["invalid resource cache", "settings.resCacheInvalid"],
];

/**
 * The message key (plus vue-i18n params when the sentence carried a
 * number) for a recognized backend refusal, or null when the text is not
 * one of the known sentences (the caller keeps it raw per the key-or-raw
 * contract).
 */
export function guardRefusalMatch(
  text: string,
): { key: string; params?: Record<string, unknown> } | null {
  for (const { re, key, params } of PARAM_REFUSALS) {
    const m = text.match(re);
    if (m) return { key, params: params(m) };
  }
  const key = guardRefusalKey(text);
  return key ? { key } : null;
}

/**
 * The message key for a recognized backend refusal, or null when the text
 * is not one of the known sentences (the caller keeps it raw per the
 * key-or-raw contract). Substring table only — a parameterized refusal
 * must never resolve to a bare key (its placeholder would render
 * literally); use guardRefusalMatch when params matter.
 */
export function guardRefusalKey(text: string): string | null {
  const lower = text.toLowerCase();
  for (const [needle, key] of GUARD_SENTENCES) {
    if (lower.includes(needle)) return key;
  }
  return null;
}

/** Normalize any IPC rejection to its raw message text — the same shape
 *  every catch site used to spell out inline. */
export function ipcErrorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Localize an IPC rejection for immediate display (toasts, inline
 * reasons): a known refusal sentence renders as its localized message NOW,
 * everything else stays raw. The text is frozen at catch time — a later
 * locale switch does not re-translate an already-shown toast. Surfaces
 * that re-render from state (an ErrorCard) should instead keep the raw
 * text and let the card's own guardRefusalKey pass localize at render.
 */
export function ipcErrorText(e: unknown): string {
  const raw = ipcErrorMessage(e);
  const match = guardRefusalMatch(raw);
  if (!match) return raw;
  return match.params ? t(match.key, match.params) : t(match.key);
}
