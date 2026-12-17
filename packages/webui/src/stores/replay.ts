import { defineStore } from "pinia";
import { ref } from "vue";

import { api, type ReplayMeta, type ReplayMetaLite, type ReplayOutcome } from "@/api";
import { sameOutcome } from "@/features/replay/outcome";
import { ipcErrorText } from "@/utils/refusalKey";
import { isListedPlayer } from "@/utils/rosterSides";

/** Project a parsed replay header into the list-card shape (same fields the
 *  Rust lite reader produces), so externally picked files render with the
 *  regular card markup. */
function liteFromMeta(m: ReplayMeta): ReplayMetaLite {
  const own = m.vehicles.find((v) => v.relation === 0);
  return {
    path: m.path,
    dateTime: m.dateTime,
    matchGroup: m.matchGroup,
    mapName: m.mapName,
    mapId: m.mapId,
    scenario: m.scenario,
    eventType: m.eventType,
    botCount: m.botCount,
    scriptedUnitCount: m.scriptedUnitCount,
    // The same enemy-side roster count the Rust lite reader projects — the
    // single-team operation rule reads it to keep a picked co-op replay on
    // its co-op label (an absent count must not read as "no enemy side").
    enemyCount: m.enemyCount,
    ownShipId: own?.shipId ?? null,
    // The relation-0 roster entry's `name` IS the recorder's nickname —
    // the same value the lite reader's playerName carries for scanned
    // files (the descriptor's playerName in Rust).
    playerName: own?.name ?? null,
    // A picked file can sit anywhere on disk — it belongs to no DETECTED
    // client, so the install tags stay null (the unowned-root state of the
    // list shape) and the card omits its server tag.
    installPath: null,
    installKind: null,
    installRealm: null,
    // Listed players only — mirrors the Rust lite reader's count.
    playerCount: m.vehicles.filter(isListedPlayer).length,
  };
}

/**
 * Holds the replay currently open for review (Mode 1). The holographic map
 * reads `current` to render the match; the replay list carries the parsed
 * descriptor metadata (date/mode/map/own ship) so the list view can render
 * info cards without opening each replay's packet stream.
 *
 * `external` holds session-temporary entries picked from anywhere on disk
 * (shared replays outside the game's replays folder). They queue-jump the
 * list right after the live card and disappear when closed or on reload —
 * never persisted, never mixed into the scanned list.
 */
export const useReplayStore = defineStore("replay", () => {
  const list = ref<ReplayMetaLite[]>([]);
  const external = ref<ReplayMetaLite[]>([]);
  const current = ref<ReplayMeta | null>(null);
  // Keep the pending/loaded selection in the store so a remounted view uses
  // the same card and server realm even before its header has finished.
  const selectedPath = ref<string | null>(null);
  const loading = ref(false);
  const error = ref<string | null>(null);
  // IPC reads cannot be aborted, but only the latest selection may publish
  // its result (including errors/loading). Clearing a card invalidates it too.
  let openGeneration = 0;

  /** Refresh the rail's DEFAULT list: every detected install's `replays/`
   *  folder in one scan, each entry tagged with its owning install
   *  (installPath/installKind/installRealm; unowned roots stay null) so the
   *  rail can tag cards and filter by client. */
  async function refreshAll() {
    list.value = await api.listReplaysMeta(undefined, undefined, true);
  }

  async function open(path: string) {
    const generation = ++openGeneration;
    selectedPath.value = path;
    loading.value = true;
    error.value = null;
    current.value = null;
    try {
      const meta = await api.readReplayHeader(path);
      if (generation !== openGeneration) return;
      current.value = meta;
    } catch (e) {
      if (generation !== openGeneration) return;
      error.value = e instanceof Error ? e.message : String(e);
      current.value = null;
    } finally {
      if (generation === openGeneration) {
        loading.value = false;
      }
    }
  }

  /** Header-parse picked files and queue them as external entries. Already
   *  open paths are skipped; unreadable files are reported back per path so
   *  the caller can toast them. */
  async function addExternal(paths: string[]): Promise<{
    added: string[];
    failed: { path: string; error: string }[];
  }> {
    const added: string[] = [];
    const failed: { path: string; error: string }[] = [];
    for (const p of paths) {
      if (external.value.some((e) => e.path === p)) continue;
      try {
        external.value.push(liteFromMeta(await api.readReplayHeader(p)));
        added.push(p);
      } catch (e) {
        failed.push({ path: p, error: ipcErrorText(e) });
      }
    }
    return { added, failed };
  }

  /** Drop an external entry (its card's ✕). Closes the viewer if that file
   *  is the one currently open. */
  function removeExternal(path: string) {
    external.value = external.value.filter((e) => e.path !== path);
    if (current.value?.path === path || selectedPath.value === path) clear();
  }

  /** Merge resolved battle outcomes into the scanned list and the
   *  session's external entries, keyed by path (a resolver round's reply —
   *  see features/replay/useReplayOutcomeResolver.ts). Rows are replaced
   *  immutably so the rail's computeds and the cards' prop comparison see
   *  the change; a row that already carries the same verdict keeps its
   *  object (only the cards that changed re-render), and a block with
   *  nothing to change keeps its array (no reactive traffic at all). */
  function applyOutcomes(entries: { path: string; outcome: ReplayOutcome }[]) {
    const byPath = new Map<string, ReplayOutcome>();
    for (const e of entries) {
      // Defensive against a malformed reply entry (no outcome, no usable
      // path): nothing to merge for it — the resolver's progress guard then
      // ends the chain instead of re-asking for it.
      if (e && e.outcome && typeof e.path === "string" && e.path !== "") {
        byPath.set(e.path, e.outcome);
      }
    }
    if (byPath.size === 0) return;
    const merge = (rows: ReplayMetaLite[]): ReplayMetaLite[] => {
      let changed = false;
      const next = rows.map((r) => {
        const outcome = byPath.get(r.path);
        if (!outcome || sameOutcome(r.outcome, outcome)) return r;
        changed = true;
        return { ...r, outcome };
      });
      return changed ? next : rows;
    };
    list.value = merge(list.value);
    external.value = merge(external.value);
  }

  function clear() {
    ++openGeneration;
    selectedPath.value = null;
    loading.value = false;
    current.value = null;
    error.value = null;
  }

  return {
    list,
    external,
    current,
    selectedPath,
    loading,
    error,
    refreshAll,
    open,
    addExternal,
    removeExternal,
    applyOutcomes,
    clear,
  };
});
