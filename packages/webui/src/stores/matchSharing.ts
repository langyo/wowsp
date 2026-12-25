/** Match-summary sharing consent (docs/en/designs/match-sharing.md §§1–4).
 *
 *  One shared source for the onboarding wizard's sharing step and the
 *  Settings → Cache servers pane. The Rust record (`match_sharing_get` /
 *  `match_sharing_set_consent`) is the ONLY source of truth: the store is
 *  just its reactive mirror. Nothing is enabled while `state` is null (not
 *  loaded, or the shell rejected the read) — silence is off.
 *
 *  `setConsent(version)` / `revoke()` write immediately, then adopt the
 *  shell's echoed state (never an optimistic local guess). A failed write
 *  leaves the last confirmed state in place and refuses — callers surface
 *  the error and the user can retry. */
import { defineStore } from "pinia";
import { computed, ref } from "vue";

import { api, type MatchSharingState } from "@/api";
import { notifySettingsSaved } from "@/stores/settingsSavedFlash";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export const useMatchSharingStore = defineStore("matchSharing", () => {
  /** True once a read has succeeded at least once. */
  const loaded = ref(false);
  /** The last state the shell confirmed — null before the first read. */
  const state = ref<MatchSharingState | null>(null);
  /** Plain message of the last failed read/write, null when healthy. */
  const error = ref<string | null>(null);
  /** Which operation failed — a failed reload keeps the last confirmed state
   *  and is labelled as a read error, not a save error. */
  const errorKind = ref<"read" | "write" | null>(null);
  /** A read or write is in flight (switches show busy, not a stale flip). */
  const busy = ref(false);
  /** Monotonic request sequence: a slow get must not overwrite a newer
   *  write's echo, and a slower write must not overwrite a newer one. */
  let seq = 0;
  /** Explicit reads + writes still in flight. Silent background refreshes do
   *  not hold the control busy; a superseded read/write still drains here so
   *  busy stays true until every user-visible request has settled. */
  let pendingUser = 0;

  /** The consent is in force NOW: only `enabled` (current version
   *  accepted) counts. Not loaded / failed read / old version all = false. */
  const isEnabled = computed(() => state.value?.enabled === true);
  /** A recorded consent exists but predates the version this build asks
   *  for — the user must re-consent (nothing is enabled until then). */
  const isStale = computed(
    () =>
      state.value != null &&
      state.value.consentVersion != null &&
      state.value.consentVersion !== state.value.currentVersion,
  );
  /** The version the shell asks for — the only version grant may write. */
  const currentVersion = computed(() => state.value?.currentVersion ?? null);

  /** Read the Rust record. `silent` keeps an existing state on screen while
   *  a background refresh fails; a first/forced failure reports `error` and
   *  leaves `state` as it was (null → everything off). Never clears a
   *  confirmed enabled state because a transient re-read failed. */
  async function load(opts: { silent?: boolean } = {}): Promise<boolean> {
    const ticket = ++seq;
    if (!opts.silent) {
      pendingUser += 1;
      busy.value = true;
    }
    try {
      const next = await api.matchSharingGet();
      // A get that was started before a write must not clobber the write's
      // echo — only an answer to THIS latest ticket lands.
      if (ticket !== seq) return false;
      state.value = next;
      loaded.value = true;
      error.value = null;
      errorKind.value = null;
      return true;
    } catch (e) {
      // A silent probe for another surface does not hide the explicit
      // control's error: the explicit load records the failure even if a
      // newer silent refresh superseded it.
      if (!opts.silent) {
        error.value = errorMessage(e);
        errorKind.value = "read";
      }
      return false;
    } finally {
      if (!opts.silent) {
        pendingUser = Math.max(0, pendingUser - 1);
        busy.value = pendingUser > 0;
      }
    }
  }

  /** Persist one explicit answer (`version` = grant that version, null =
   *  revoke). Resolves the echoed state on success, null on failure (the
   *  error is recorded in `error`). */
  async function write(version: number | null): Promise<MatchSharingState | null> {
    const ticket = ++seq;
    pendingUser += 1;
    busy.value = true;
    try {
      const next = await api.matchSharingSetConsent(version);
      if (ticket !== seq) return null;
      state.value = next;
      loaded.value = true;
      error.value = null;
      errorKind.value = null;
      notifySettingsSaved();
      return next;
    } catch (e) {
      if (ticket !== seq) return null;
      error.value = errorMessage(e);
      errorKind.value = "write";
      return null;
    } finally {
      // Decrement even when superseded: the newer request holds its own slot,
      // so busy drops only once the last explicit request settles.
      pendingUser = Math.max(0, pendingUser - 1);
      busy.value = pendingUser > 0;
    }
  }

  /** Grant consent for the current version the shell reported. Refuses
   *  when the state was not loaded (no version to consent to). */
  async function setConsent(): Promise<MatchSharingState | null> {
    const version = state.value?.currentVersion;
    if (version == null) {
      error.value = "match sharing state not loaded";
      return null;
    }
    return write(version);
  }

  /** Revoke consent (`match_sharing_set_consent(null)`). Stops the next
   *  upload and returns lookups to the direct chain; already-sent summaries
   *  cannot be recalled. */
  async function revoke(): Promise<MatchSharingState | null> {
    return write(null);
  }

  return {
    loaded,
    state,
    error,
    errorKind,
    busy,
    isEnabled,
    isStale,
    currentVersion,
    load,
    setConsent,
    revoke,
  };
});
