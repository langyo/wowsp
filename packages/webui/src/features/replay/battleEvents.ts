/**
 * Notable battle-event markers (战斗事件标记) — pure derivation of the
 * highlight dots the timelines draw: capture-zone ownership changes
 * (点位被占领 / 被抢占) and the sinking of specially-notable hulls
 * (航母 / 超战被击沉). Everything is derived from fields already on the
 * decoded wire (`capSamples` ownership changes, trajectory `deathTime`,
 * the offline ship database) — nothing is invented.
 *
 * The SAME event list feeds the post-battle card's tip axis and the AI
 * report's `ReportTimeline` (2027-01-02: 两边同源), so the derivation is
 * pure data here and each host renders its own dots.
 */
import type { ArenaPlayer, EntityTrajectory } from "@/api";
import { capLetter, isCaptureZone } from "@/features/holographic/capZones";
import { shipTierOf, shipTypeOf } from "@/utils/shipClass";
import { selfTeamOf as trackSelfTeamOf } from "./tipTracks";

/** The event kinds a timeline may mark. */
type BattleEventKind =
  | "capture"
  | "flip"
  | "cv-sunk"
  | "super-bb-sunk";

/** One notable battle event, in battle-time order. */
export interface BattleEvent {
  /** Battle seconds of the event (ownership change or sinking). */
  t: number;
  kind: BattleEventKind;
  /** Recorder-relative side for coloring. "neutral" = the hull's team
   *  could not be attributed (the dot draws in muted ink instead of
   *  guessing a side). */
  side: "self" | "enemy" | "neutral";
  /** Capture-zone letter — the game's point index or the list position
   *  (capLetter; unbounded past "J" on layouts with more points). */
  zone?: string;
}

/** The stream families the derivation reads — a subset of ReplayStream
 *  (structurally satisfied by both the settled stream and the slim live
 *  slice, same contract as tipTracks' ReplayTrackSource). */
export interface BattleEventSource {
  trajectories?: EntityTrajectory[] | null;
  arenaPlayers?: ArenaPlayer[] | null;
  selfTeam?: number | null;
  /** The recorder's own ship vehicle id — the third fallback the plots'
   *  self-side chain reads when neither the stream nor an isSelf row
   *  names the recorder's team. */
  recorderVehicleId?: number | null;
}

/** GameParams id of one trajectory: EntityCreate state first, then the
 *  arena broadcast row. Null when neither knows (the hull is then not
 *  classifiable and sinks of it stay unmarked — never guessed). */
function shipIdOf(
  traj: EntityTrajectory,
  players: BattleEventSource["arenaPlayers"],
): number | null {
  return (
    traj.kind?.shipId ??
    players?.find((p) => p.entityId === traj.entityId)?.shipParamsId ??
    null
  );
}

/** Derive the notable battle events, ascending by battle time (stable for
 *  equal stamps: zone letter, then kind). Returns an empty list when the
 *  source carries neither zone streams nor sinkable trajectories. */
export function battleEventsOf(source: BattleEventSource): BattleEvent[] {
  const events: BattleEvent[] = [];
  // The recorder's team slot — the SAME three-step fallback the plots use
  // (tipTracks.selfTeamOf: explicit side → the isSelf row → the recorder
  // vehicle's arena row), so a dot the plots color never goes muted here.
  const selfTeam = trackSelfTeamOf({
    trajectories: source.trajectories ?? [],
    arenaPlayers: source.arenaPlayers ?? null,
    selfTeam: source.selfTeam ?? null,
    recorderVehicleId: source.recorderVehicleId ?? null,
  });

  // ── zone ownership changes ────────────────────────────────────────────
  // Zones are whatever the holographic map draws rings for — the SAME
  // three-part filter as its capZones computed (HolographicMap.tsx): an
  // InteractiveZone entity (type 14 on modern clients, 13 before 14.5.0),
  // passing capZones.isCaptureZone (the control-point component when the
  // create state carries it, else the ownership/progress-stream shapes —
  // strike and event regions never pass), and not a degenerate row with
  // neither coordinates nor samples. The decoder writes capSamples for ANY
  // entity's property-0 stream, so the entity-type gate is what keeps a
  // stray vehicle sample from fabricating a capture dot. Lettering is
  // capLetter itself (index first, else stable encounter order — the map
  // sorts the same way), so the timeline's "B" is the map ring's "B" even
  // on old replays whose create state carries no point index. When a next
  // consumer needs this list, extract the filter into capZones.
  const zones = (source.trajectories ?? [])
    .filter(
      (t) =>
        t.kind != null &&
        (t.kind.entityType === 13 || t.kind.entityType === 14) &&
        isCaptureZone(t) &&
        !(t.kind.initialX == null &&
          t.kind.initialZ == null &&
          t.samples.length === 0),
    )
    // Deterministic lettering: explicit index first, then stable encounter
    // order (the map's ring list relies on the same sort stability).
    .sort(
      (a, b) =>
        (a.kind?.controlPointIndex ?? 999) -
        (b.kind?.controlPointIndex ?? 999),
    );

  for (const [order, zone] of zones.entries()) {
    const letter = capLetter(zone, order);
    // Match-start ownership is the SEED, not an event: zones held from
    // battle start never emit cap samples for it. Operation points spawn
    // mid-battle — samples cannot predate the zone's own creation.
    const birth = zone.kind?.creationTime ?? -1;
    let owner: number | null =
      zone.kind?.initialTeam === 0 || zone.kind?.initialTeam === 1
        ? zone.kind.initialTeam
        : null;
    for (const s of zone.capSamples ?? []) {
      // Ownership samples only ever name a team slot (0/1); anything else
      // is a mis-parsed property and is dropped. A zone created mid-battle
      // (operation spawns) cannot be captured before it exists.
      if (birth >= 0 && s.time < birth) continue;
      if (s.value !== 0 && s.value !== 1) continue;
      if (owner != null && s.value === owner) continue;
      events.push({
        t: s.time,
        kind: owner == null ? "capture" : "flip",
        side: selfTeam != null ? (s.value === selfTeam ? "self" : "enemy") : "neutral",
        zone: letter,
      });
      owner = s.value;
    }
  }

  // ── notable sinkings (carriers and super battleships) ─────────────────
  for (const traj of source.trajectories ?? []) {
    if (traj.kind?.entityType !== 2 || traj.deathTime == null) continue;
    const shipId = shipIdOf(traj, source.arenaPlayers);
    if (shipId == null) continue;
    const type = shipTypeOf(shipId);
    const tier = shipTierOf(shipId);
    // Exact class match — tier XI alone would sweep in super cruisers,
    // destroyers and carriers, which are not 超战.
    const isCarrier = type === "AirCarrier";
    const isSuperBb = tier === 11 && type === "Battleship";
    if (!isCarrier && !isSuperBb) continue;
    const team =
      source.arenaPlayers?.find((p) => p.entityId === traj.entityId)?.teamId ??
      // The create packet's own team covers hulls the arena broadcast never
      // lists (scripted operation waves) — the same fallback the map's
      // roster side reads.
      traj.kind?.teamId ??
      null;
    events.push({
      t: traj.deathTime,
      kind: isCarrier ? "cv-sunk" : "super-bb-sunk",
      side:
        team != null && selfTeam != null
          ? team === selfTeam
            ? "self"
            : "enemy"
          : "neutral",
    });
  }

  return events.sort(
    (a, b) =>
      a.t - b.t ||
      (a.zone ?? "").localeCompare(b.zone ?? "") ||
      a.kind.localeCompare(b.kind),
  );
}
