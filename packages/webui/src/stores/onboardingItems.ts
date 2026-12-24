/**
 * VERSIONED ONBOARDING ITEMS.
 *
 * Every optional feature that needs a deliberate user answer is an
 * "onboarding item" with a VERSION (`ONBOARDING_ITEMS`, key → current
 * version). The wizard asks each item once: brand-new users walk the full
 * wizard, existing users (completed marker present) get a DELTA wizard at
 * boot that shows only the items not yet configured. Answering an item —
 * here, or later by changing the matching setting in Settings — records the
 * version the user CONFIGURED under one localStorage key; bumping an item's
 * version in the registry re-asks it. An unanswered item keeps its safe
 * default (off) — the feature itself gates on its own pref, never on this
 * record.
 *
 * Storage shape (`wowsp-onboarding-items`): `{ [key]: number }` — the
 * configured version per item. Corrupt JSON, a non-object or junk values
 * read as EMPTY (every item pending): the wizard then simply asks again,
 * which is the safe failure mode for a record we could not trust.
 */
import { defineStore } from "pinia";
import { computed, reactive } from "vue";

export const ONBOARDING_ITEMS = {
  liveWinprob: 1,
  matchSharing: 1,
} as const;

export type OnboardingItemKey = keyof typeof ONBOARDING_ITEMS;

/** The registry order — the order `pendingItems()` answers in and the delta
 *  wizard lays its steps out in. Object key order of a string-keyed literal
 *  is insertion order, so the table above IS the order. */
export const ONBOARDING_ITEM_KEYS: readonly OnboardingItemKey[] = Object.keys(
  ONBOARDING_ITEMS,
) as OnboardingItemKey[];

export const ONBOARDING_ITEMS_STORAGE_KEY = "wowsp-onboarding-items";

/** The stored shape: item key → the version the user configured. */
export type OnboardingItemVersions = Partial<Record<OnboardingItemKey, number>>;

/** Validate a raw blob into the configured map: known keys only, finite
 *  numbers only. Anything else — corrupt JSON, an array, a string, junk
 *  values — answers EMPTY (see the module doc). */
export function parseConfiguredItems(raw: string | null): OnboardingItemVersions {
  if (raw == null) return {};
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return {};
  }
  if (j == null || typeof j !== "object" || Array.isArray(j)) return {};
  const src = j as Record<string, unknown>;
  const out: OnboardingItemVersions = {};
  for (const key of ONBOARDING_ITEM_KEYS) {
    const v = src[key];
    if (typeof v === "number" && Number.isFinite(v)) out[key] = v;
  }
  return out;
}

function readStored(): string | null {
  try {
    return localStorage.getItem(ONBOARDING_ITEMS_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** The ONE reactive source: the in-memory mirror of the stored map,
 *  hydrated once at import and kept in step by `markConfigured`. The Pinia
 *  store (below) hands this same object out, so a component can watch
 *  `configured.<key>` — or the store's `pending` — and re-evaluate the
 *  moment an item gets configured, with no storage re-read. */
const configuredState = reactive<OnboardingItemVersions>(
  parseConfiguredItems(readStored()),
);

/** Test-only: forget every recorded answer (the in-memory mirror AND the
 *  stored blob). The registry hydrates once at import, so a test cannot
 *  reset it through localStorage alone. */
export function resetConfiguredForTest(): void {
  for (const key of ONBOARDING_ITEM_KEYS) delete configuredState[key];
  try {
    localStorage.removeItem(ONBOARDING_ITEMS_STORAGE_KEY);
  } catch {
    // see readStored
  }
}

/** Whether the user configured `key` at the CURRENT version (a stored
 *  version ≥ the registry's). */
export function isConfigured(key: OnboardingItemKey): boolean {
  const stored = configuredState[key];
  return typeof stored === "number" && stored >= ONBOARDING_ITEMS[key];
}

/** The items still unconfigured (or configured at an older version), in
 *  registry order. */
export function pendingItems(): OnboardingItemKey[] {
  return ONBOARDING_ITEM_KEYS.filter((key) => !isConfigured(key));
}

/** Record that the user configured `key` — writes the CURRENT version.
 *  A throwing storage (quota / disabled) keeps the in-memory answer for
 *  the session only; the item is asked again next launch, which is the
 *  safe failure mode for an answer we could not persist. */
export function markConfigured(key: OnboardingItemKey): void {
  configuredState[key] = ONBOARDING_ITEMS[key];
  try {
    localStorage.setItem(ONBOARDING_ITEMS_STORAGE_KEY, JSON.stringify({ ...configuredState }));
  } catch {
    // see readStored
  }
}

/** The DELTA wizard's raise decision — pure, so the shell's boot rule is
 *  unit-tested without mounting the shell. A delta is raised for an
 *  EXISTING user (completed marker present) who has at least one pending
 *  item, while no full wizard is up and neither wizard has run this
 *  boot: the full flow asks every item itself, so anything still pending
 *  after it waits for the next boot rather than popping a second wizard
 *  straight after the first.
 *
 *  RAISED ONCE PER BOOT on purpose: once raised, the wizard's own
 *  finish is what closes it. Answering an item mid-run (flipping the
 *  estimate's switch calls `markConfigured`) drops it out of `pending`,
 *  and that must not snap the window shut under the user — on a one-item
 *  delta the switch would otherwise close the wizard the instant it is
 *  flipped, before the copy under it is read. */
export function shouldRaiseDelta(input: {
  /** The full wizard is up (full wins — it asks every item). */
  fullUp: boolean;
  /** A delta already ran, or is up, this boot. */
  deltaAskedThisBoot: boolean;
  /** The full wizard already ran this boot. */
  fullRanThisBoot: boolean;
  /** The completed marker is present — an existing user. */
  completed: boolean;
  /** How many items are pending. */
  pending: number;
}): boolean {
  if (input.fullUp || input.deltaAskedThisBoot || input.fullRanThisBoot) return false;
  return input.completed && input.pending > 0;
}

/** The inputs the shell's delta raise rule watches. */
export interface DeltaRaiseInput {
  /** The full wizard is up (full wins — it asks every item). */
  fullUp: boolean;
  /** The full wizard already ran this boot (its finish marked every shown item). */
  fullRanThisBoot: boolean;
  /** The completed marker is present — an existing user. */
  completed: boolean;
  /** How many items are still pending. */
  pending: number;
}

/** Stateful once-per-boot latch for the delta wizard. `up` is what AppShell
 *  binds to the wizard's visibility; `raisedThisBoot` survives `close()` so
 *  a delta answers at most one run per boot. */
export interface DeltaRaiseLatch {
  /** Whether the delta wizard is currently shown. */
  up: boolean;
  /** Whether this boot already raised a delta (stays true after close). */
  raisedThisBoot: boolean;
  /** Feed the current rule inputs; returns whether `up` changed. */
  update(input: DeltaRaiseInput): boolean;
  /** The delta wizard closed (its finish, or the shell dismissing it). */
  close(): void;
}

/** Testable state machine behind AppShell's delta-raise watcher. */
export function createDeltaRaiseLatch(): DeltaRaiseLatch {
  let state = { up: false, raisedThisBoot: false };
  return {
    get up() {
      return state.up;
    },
    get raisedThisBoot() {
      return state.raisedThisBoot;
    },
    update(input) {
      const raise = shouldRaiseDelta({
        fullUp: input.fullUp,
        deltaAskedThisBoot: state.raisedThisBoot,
        fullRanThisBoot: input.fullRanThisBoot,
        completed: input.completed,
        pending: input.pending,
      });
      const next = raise ? { up: true, raisedThisBoot: true } : state;
      const changed = next.up !== state.up;
      state = next;
      return changed;
    },
    close() {
      state = { ...state, up: false };
    },
  };
}

export const useOnboardingItemsStore = defineStore("onboardingItems", () => {
  /** The reactive configured map (the module-level singleton) — the store
   *  is the write API; `configured` is what components watch. */
  const configured = configuredState;

  /** Registry-ordered items awaiting an answer. */
  const pending = computed(() => pendingItems());

  function mark(key: OnboardingItemKey) {
    markConfigured(key);
  }

  return { configured, pending, mark };
});