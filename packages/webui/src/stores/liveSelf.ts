import { defineStore } from "pinia";
import { ref, shallowRef, watch } from "vue";

import { api, type ArenaInfo, type PlayerBuild } from "@/api";
import { useLanguage } from "@/i18n/useLanguage";
import { buildSelfStats, type SelfStatsModel } from "@/features/replay/liveSelfStats";
import { sanitizeReplayStream } from "@/features/replay/streamSanitize";
import type { ReplayTrackSource } from "@/features/replay/tipTracks";

/** Snapshot poll cadence while the mine tab is open. The decode itself is
 *  seconds-scale CPU work on late-battle streams, so the interval is
 *  deliberately relaxed; growth-gating (below) skips quiet ticks entirely. */
const POLL_MS = 5000;

/**
 * Live self-stats feed (我的战绩): tails the game's in-progress
 * `temp.wowsreplay` into the pure `buildSelfStats` model. The store outlives
 * the panel — switching tabs mid-battle (or after it ends) keeps the model,
 * matching the roster panel's own retention of the last battle.
 *
 * Lifecycle: the panel `attach()`es on mount / `detach()`es on unmount (the
 * heavy decode only runs while the mine tab is actually open — the game has
 * first claim on the CPU); `setArena()` mirrors the live roster in (a new
 * battle's dateTime wipes the previous model); `settle()` swaps in the full
 * authoritative parse once the finished replay lands.
 */
export const useLiveSelfStore = defineStore("liveSelf", () => {
  const { dataLanguage } = useLanguage();

  const model = ref<SelfStatsModel | null>(null);
  /** idle = no battle; waiting = battle on but nothing decodable yet;
   *  live = snapshots flowing; final = BattleResults merged (settling). */
  const phase = ref<"idle" | "waiting" | "live" | "final">("idle");
  const error = ref<string | null>(null);

  /** The live roster mirror + the battle it belongs to. */
  const arena = ref<ArenaInfo | null>(null);
  const battleStamp = ref<string | null>(null);

  /** Ally builds decoded off the live container (per-battle set, ally-only).
   *  The roster panel (/live 全员) consumes these through stores/liveBuilds;
   *  the self panel ignores them. */
  const allyBuilds = ref<PlayerBuild[]>([]);
  const allyBuildsBattle = ref<string | null>(null);

  /** The current parse's track slice (trajectories + roster side table) —
   *  what the review card's situation maps draw from. Replaced by every
   *  successful parse; the shell/torpedo/explosion arrays stay
   *  collectable, and a new battle's roster wipes it like the model. */
  /* shallowRef: the slice is replaced wholesale per parse and never read
   *  property-by-property on the reactive proxy — a 46k-sample track pays
   *  deep-proxy cost for nothing (the ReplayView precedent). */
  const track = shallowRef<ReplayTrackSource | null>(null);

  /** Temp-file size at last decode — the growth gate. */
  let lastSize: number | null = null;
  /** The settled replay path already parsed (re-arm per battle). */
  let settledPath: string | null = null;
  /** Async reads belong to one battle/session, even if paths are reused. */
  let generation = 0;
  let inFlight: number | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let consumers = 0;
  /** The settled parse has claimed the track slice (set where parseSettled
   *  writes it). The live tick's slim projection (no mapName) may write the
   *  slice BEFORE that claim, never after — a settled stream that yields no
   *  stats model still owns its map layer. */
  let settledTrack = false;

  /** New battle → wipe the previous model (the roster panel re-arms the
   *  same way on a fresh dateTime). */
  watch(
    () => arena.value?.dateTime ?? null,
    (stamp) => {
      if (stamp != null && stamp !== battleStamp.value) {
        generation += 1;
        model.value = null;
        error.value = null;
        phase.value = arena.value ? "waiting" : "idle";
        battleStamp.value = stamp;
        lastSize = null;
        settledPath = null;
        allyBuilds.value = [];
        allyBuildsBattle.value = null;
        track.value = null;
        settledTrack = false;
      } else if (stamp == null && battleStamp.value != null) {
        // Roster cleared (battle-cap guard / next-battle transition): keep
        // the last model on screen — the ended battle's report stays useful.
        battleStamp.value = null;
      }
    },
    // Re-arm before a caller can immediately start settle()/attach().
    { flush: "sync" },
  );

  function setArena(next: ArenaInfo | null): void {
    arena.value = next;
    if (!next && phase.value === "idle") return;
    if (!next && phase.value !== "final") phase.value = model.value ? "final" : "idle";
  }

  /** Drop everything, retention rules aside (session-identity switch — see
   *  features/replay/useLiveSessionGuard): when the client or the logged-in
   *  account changed underneath the shown battle, the previous battle's
   *  report must not linger the way an ordinary ended one does. */
  function reset(): void {
    generation += 1;
    arena.value = null;
    model.value = null;
    phase.value = "idle";
    error.value = null;
    battleStamp.value = null;
    lastSize = null;
    settledPath = null;
    allyBuilds.value = [];
    allyBuildsBattle.value = null;
    track.value = null;
    settledTrack = false;
  }

  /** Read phase behind a call so control-flow narrowing from tick()'s
   *  early return cannot hide a settle() that landed mid-decode. */
  function phaseIsFinal(): boolean {
    return phase.value === "final";
  }

  async function tick(): Promise<void> {
    if (inFlight === generation || phaseIsFinal()) return;
    const roster = arena.value;
    if (!roster || roster.vehicles.length === 0) return;
    const seq = generation;
    inFlight = seq;
    try {
      const temp = await api.liveTempReplay();
      if (seq !== generation) return;
      if (!temp) {
        // No container = no battle in progress: a stale read error from the
        // previous one is history, not a current condition.
        if (!model.value) {
          phase.value = "waiting";
          error.value = null;
        }
        return;
      }
      if (lastSize === temp.size) return; // no growth → skip the decode
      const stream = await api.readLiveReplaySnapshot(temp.path);
      if (seq !== generation) return;
      // The read itself is what failed before: a successful one clears the
      // stale error even while the snapshot is still empty (mid-write).
      error.value = null;
      // Record the decoded size only once the read succeeded: a failed
      // read must be retried on the next tick even if the file has not
      // grown yet (otherwise one transient failure pins the gate shut
      // until the battle happens to write more).
      lastSize = temp.size;
      // Loadouts are static per battle: once a decoded snapshot carries them,
      // keep the set (an early snapshot can predate the create states, and a
      // later one simply repeats the same builds).
      if (stream.allyBuilds?.length) {
        allyBuilds.value = stream.allyBuilds;
        allyBuildsBattle.value = battleStamp.value;
      }
      const next = buildSelfStats({
        stream,
        roster: roster.vehicles,
        dataLang: dataLanguage.value,
      });
      if (next) {
        // A tick that raced settle() (its decode straddled the settled
        // parse) must not regress the authoritative model back to the
        // older live snapshot — the settle pass is idempotent and would
        // never re-run.
        if (phaseIsFinal() && !next.final) return;
        // Same non-regression rule for the card's track slice: the live
        // slim projection carries no mapName (sides still derive from the
        // broadcast's isSelf), and the real map arrives with the settled
        // parse — so once THAT parse has claimed the slice, it owns the
        // field. The claim is the explicit settledTrack flag rather than
        // phaseIsFinal(): a settled stream with no stats model leaves the
        // phase non-final while its map layer must still survive. A live
        // snapshot carrying a parseable BattleResults may still upgrade the
        // model, but its slim projection must never downgrade the map layer.
        if (!settledTrack) {
          track.value = {
            trajectories: stream.trajectories,
            arenaPlayers: stream.arenaPlayers ?? null,
            selfTeam: null,
            recorderVehicleId: stream.recorderVehicleId ?? null,
            mapName: null,
            scoreEvents: stream.scoreEvents ?? null,
            teamWinScore: stream.teamWinScore ?? null,
          };
        }
        model.value = next;
        error.value = null;
        phase.value = next.final ? "final" : "live";
      } else if (!model.value) {
        phase.value = "waiting";
      }
    } catch (e) {
      if (seq !== generation) return;
      // A torn read racing the game's append is routine mid-battle — keep
      // the last good model and retry on the next tick; surface only as
      // transient state, never a user-facing error for it.
      if (!model.value) error.value = String(e);
    } finally {
      if (inFlight === seq) inFlight = null;
    }
  }

  /** Swap in the finished replay's authoritative parse (the settling signal:
   *  a fresh .wowsreplay landed). Idempotent per battle; one delayed retry —
   *  the game can still be flushing the file when the settling poll first
   *  sees it. */
  async function settle(path: string): Promise<void> {
    if (settledPath === path) return;
    settledPath = path;
    await parseSettled(path, true, generation);
  }

  async function parseSettled(path: string, allowRetry: boolean, seq: number): Promise<void> {
    // A delayed retry must not outlive its battle: if a new arena already
    // re-armed the feed (settledPath moved on), the stale parse would
    // overwrite the new battle's model and pin it "final".
    if (seq !== generation || settledPath !== path) return;
    const roster = arena.value;
    try {
      const stream = await api.readReplayPositions(path);
      // Same boundary rule as the replay view's apply(): the settled parse
      // of a just-finished container can still carry degenerate samples
      // (the tail the game was flushing), and the stats model must never
      // see them.
      sanitizeReplayStream(stream);
      if (seq !== generation || settledPath !== path) return;
      if (stream.allyBuilds?.length) {
        allyBuilds.value = stream.allyBuilds;
        allyBuildsBattle.value = battleStamp.value;
      }
      track.value = {
        trajectories: stream.trajectories,
        arenaPlayers: stream.arenaPlayers ?? null,
        selfTeam: stream.selfTeam ?? null,
        recorderVehicleId: stream.recorderVehicleId ?? null,
        mapName: stream.mapName ?? null,
        scoreEvents: stream.scoreEvents ?? null,
        teamWinScore: stream.teamWinScore ?? null,
      };
      settledTrack = true;
      const next = buildSelfStats({
        stream,
        roster: roster?.vehicles ?? [],
        dataLang: dataLanguage.value,
      });
      if (next) {
        model.value = next;
        phase.value = "final";
        error.value = null;
      }
    } catch (e) {
      if (seq !== generation || settledPath !== path) return;
      if (allowRetry) {
        window.setTimeout(() => void parseSettled(path, false, seq), 2500);
        return;
      }
      // The settled file parse is the authoritative one — worth surfacing,
      // but the live model (if any) stays on screen regardless.
      error.value = String(e);
    }
  }

  /** One-shot load of this battle's ally builds for the ROSTER panel: the
   *  heavy decode above only runs while the 我的 tab is open (the game has
   *  first claim on the CPU), so the roster view asks for the loadout set
   *  itself once instead of attaching the whole poll. Seconds-scale CPU per
   *  call — callers retry on a slow timer only until the set lands. */
  let buildsInFlight = false;
  async function refreshBuilds(): Promise<void> {
    const roster = arena.value;
    const stamp = battleStamp.value;
    if (!roster || !stamp || buildsInFlight) return;
    if (allyBuildsBattle.value === stamp && allyBuilds.value.length > 0) return;
    buildsInFlight = true;
    const seq = generation;
    try {
      const temp = await api.liveTempReplay();
      if (seq !== generation || temp == null) return;
      const stream = await api.readLiveReplaySnapshot(temp.path);
      if (seq !== generation) return;
      if (stream.allyBuilds?.length) {
        allyBuilds.value = stream.allyBuilds;
        allyBuildsBattle.value = battleStamp.value;
      }
    } catch {
      // A torn read while the game still flushes the container is routine —
      // the caller retries; a persistent failure simply keeps the card
      // spec-only.
    } finally {
      buildsInFlight = false;
    }
  }

  /** Panel mounted → start polling (first tick immediate). */
  function attach(): void {
    consumers += 1;
    if (timer == null) {
      void tick();
      timer = setInterval(() => void tick(), POLL_MS);
    }
  }

  /** Panel unmounted → stop once the last consumer is gone. */
  function detach(): void {
    consumers = Math.max(0, consumers - 1);
    if (consumers === 0 && timer != null) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    model,
    phase,
    error,
    arena,
    track,
    allyBuilds,
    allyBuildsBattle,
    setArena,
    settle,
    attach,
    detach,
    refreshBuilds,
    reset,
  };
});
