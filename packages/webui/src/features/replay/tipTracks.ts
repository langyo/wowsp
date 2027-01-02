/**
 * Tip track plots (失误复盘态势图) — turn the AI's suspicious moments plus
 * the settled replay's entity trajectories into one self-contained plot
 * payload per tip: every rostered ship that was observable during the
 * LAST MINUTE before the flagged moment (never the whole battle — the
 * full track is unreadable at card size), the own-ship position AT the
 * moment (the marker) and the nearest-enemy snapshot position, over the
 * REAL map rectangle when the baked bounds know it (falling back to the
 * window's own fitted box for maps the bounds index lacks).
 *
 * Pure data only — no i18n, no Vue, no DOM: LiveKudosTipMap renders it
 * and the unit tests pin every slicing rule here.
 */
import type { ArenaPlayer, EntityTrajectory, PositionSample, StaticMoment } from "@/api";
import type { MapBounds } from "@/features/holographic/modelLoader";
import { shipTypeOf } from "@/utils/shipClass";

/** How far back a plot looks, in battle seconds. */
export const TIP_TRACK_WINDOW_S = 60;
/** Per-entity stride target — a 60 s window at the decoder's sample rate
 *  can exceed the card's pixel budget; the kept endpoint may add one. */
const MAX_TRACK_POINTS = 80;

/** The slice of the settled stream the plots need. `ReplayStream` is
 *  structurally assignable; liveSelf retains just this — the shell,
 *  torpedo and explosion arrays stay collectable. */
export interface ReplayTrackSource {
  trajectories: EntityTrajectory[];
  arenaPlayers?: ArenaPlayer[] | null;
  selfTeam?: number | null;
  recorderVehicleId?: number | null;
  mapName?: string | null;
  /** The BattleLogic team-score timeline (the settled stream's decoded
   *  missions events; domination modes only). The plot resolves each tip
   *  moment against it for the score-at-that-instant readout. */
  scoreEvents?: { time: number; teamId: number; score: number }[] | null;
  /** The score ceiling the stream carried (1000 in domination). */
  teamWinScore?: number | null;
}

/** One ship's recent path, in world coordinates, ready to draw. Each
 *  point carries the hull's yaw at that sample — the painter draws the
 *  replay renderer's own class glyph rotated to the LAST point's yaw,
 *  with a small bow arrow indicating the heading. */
export interface TipTrack {
  entityId: number;
  /** "self" = the recorder (the marker anchor); "ally" / "enemy" split
   *  by the recorder's team; "unknown" when no roster side is derivable. */
  side: "self" | "ally" | "enemy" | "unknown";
  /** Ship-class string for the replay renderer's glyph (shipTypeOf),
   *  "" when the roster carries no shipParamsId (glyphClassOf falls
   *  back to the cruiser shape, the same unknown-hull rule as the map). */
  type: string;
  points: { x: number; z: number; yaw: number }[];
}

/** One tip's drawable situation. */
export interface TipPlot {
  /** The flagged battle second (the marker's clock). */
  t: number;
  /** The own ship's position AND heading at `t` — the problem location
   *  marker (the bow arrow doubles as the heading indicator). */
  marker: { x: number; z: number; yaw: number } | null;
  /** The nearest-enemy snapshot's position at `t`, when that ship is in
   *  the track data — the small secondary marker. */
  enemyMarker: { x: number; z: number; yaw: number } | null;
  tracks: TipTrack[];
  /** The viewport the plot was fitted to: the REAL map rectangle when
   *  `bounds` knows this map, otherwise the window points' own box. */
  view: MapBounds;
  /** The marker's in-game 10x10 grid cell over the real map ("E6" —
   *  columns A..J west to east, row 1 north), null when no real bounds
   *  exist (a battle-fitted box has no honest grid to speak of). */
  cell: string | null;
  /** Both teams' score AT `t` (the last event at or before the moment),
   *  split relative to the recorder's team, with the mode's ceiling —
   *  null when the stream carried no score timeline (non-domination
   *  modes, unpinned client versions) or the recorder's team is unknown. */
  score?: { self: number | null; enemy: number | null; win: number | null } | null;
}

/** The game grid cell ("A1".."J10") of a point over `view`, or null when
 *  `view` is degenerate. Exported for vitest. */
export function gridCellOf(
  x: number,
  z: number,
  view: { minX: number; maxX: number; minZ: number; maxZ: number },
): string | null {
  const w = view.maxX - view.minX;
  const h = view.maxZ - view.minZ;
  if (!(w > 0) || !(h > 0)) return null;
  const col = Math.min(9, Math.max(0, Math.floor(((x - view.minX) / w) * 10)));
  const row = Math.min(9, Math.max(0, Math.floor(((view.maxZ - z) / h) * 10)));
  return String.fromCharCode(65 + col) + String(row + 1);
}

/** The recorder's team slot off a track source, by the SAME fallback chain
 *  the plots use: the explicit side first, then the arena broadcast's
 *  `isSelf` row, then the recorder-vehicle id's roster row. Exported so the
 *  card's score chart colors the own side with the exact same attribution
 *  the plots draw (2027-01-02 review: two resolvers drifted into muted
 *  lines next to a colored score row). */
export function selfTeamOf(source: ReplayTrackSource): number | null {
  let selfTeam = source.selfTeam ?? null;
  for (const p of source.arenaPlayers ?? []) {
    if (p.isSelf && selfTeam == null) selfTeam = p.teamId;
  }
  const selfEntity = source.recorderVehicleId ?? null;
  if (selfTeam == null && selfEntity != null) {
    const own = (source.arenaPlayers ?? []).find((q) => q.entityId === selfEntity);
    if (own) selfTeam = own.teamId;
  }
  return selfTeam;
}

/** Strip the "spaces/" prefix the map packet may carry — the id both
 *  baked indexes key on. Exported for vitest. */
export function mapSpaceIdOf(mapName: string | null | undefined): string | null {
  if (!mapName) return null;
  return mapName.replace(/^spaces\//i, "") || null;
}

/** Box the given points with a 12% margin — the fitted fallback view. */
function fittedView(points: { x: number; z: number }[]): MapBounds {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  if (!Number.isFinite(minX)) return { minX: 0, maxX: 1, minZ: 0, maxZ: 1 };
  const mx = Math.max((maxX - minX) * 0.12, 25);
  const mz = Math.max((maxZ - minZ) * 0.12, 25);
  return { minX: minX - mx, maxX: maxX + mx, minZ: minZ - mz, maxZ: maxZ + mz };
}

/** Both teams' score at `t`: the last score event at or before the moment
 *  per team slot, split relative to the recorder's team (self first), with
 *  the mode's ceiling. Null when no timeline exists or the recorder's team
 *  is unknown — the readout must never guess which side is "self". */
function scoreAt(
  events: { time: number; teamId: number; score: number }[] | null | undefined,
  selfTeam: number | null,
  win: number | null,
  t: number,
): TipPlot["score"] {
  if (!events || events.length === 0 || selfTeam == null) return null;
  let self: number | null = null;
  let enemy: number | null = null;
  for (const e of events) {
    if (e.time > t) break;
    if (e.teamId === selfTeam) self = e.score;
    else enemy = e.score;
  }
  if (self === null && enemy === null) return null;
  return { self, enemy, win };
}

/** Sample a trajectory's position at `t`: the last sample at or before
 *  the moment. Null when the entity has no sample yet. */
function positionAt(samples: PositionSample[], t: number): { x: number; z: number; yaw: number } | null {
  let found: { x: number; z: number; yaw: number } | null = null;
  for (const s of samples) {
    if (s.time > t) break;
    found = { x: s.x, z: s.z, yaw: s.yaw };
  }
  return found;
}

/** One plot per tip, in tip order. A tip the track data cannot cover still
 *  returns — with `marker` null the map renders tracks only and the card
 *  drops the cell label. */
export function tipTrackPlots(
  source: ReplayTrackSource | null,
  tips: StaticMoment[],
  bounds: MapBounds | null,
): TipPlot[] | null {
  if (!source || tips.length === 0) return null;
  const selfEntity = source.recorderVehicleId ?? null;
  // Roster side table: the arena broadcast is authoritative (it also
  // carries isSelf). The self-team resolution is the SHARED helper so the
  // score chart colors the same sides the plots draw.
  const sideByEntity = new Map<number, TipTrack["side"]>();
  const typeByEntity = new Map<number, string>();
  const selfTeam = selfTeamOf(source);
  for (const p of source.arenaPlayers ?? []) {
    const side: TipTrack["side"] =
      p.isSelf === true || (selfEntity != null && p.entityId === selfEntity)
        ? "self"
        : selfTeam == null ? "unknown"
        : p.teamId === selfTeam ? "ally"
    : "enemy";
    sideByEntity.set(p.entityId, side);
    // The replay renderer's class glyph needs the hull-class string
    // (shipTypeOf over the broadcast's shipParamsId; "" = cruiser
    // fallback, the map's own unknown-hull rule).
    typeByEntity.set(p.entityId, shipTypeOf(p.shipParamsId ?? -1));
  }

  return tips.map((tip) => {
    const from = Math.max(0, tip.t - TIP_TRACK_WINDOW_S);
    const tracks: TipTrack[] = [];
    const windowPoints: { x: number; z: number }[] = [];
    let marker: TipPlot["marker"] = null;
    let enemyMarker: TipPlot["enemyMarker"] = null;
    const enemyId = tip.nearestEnemy?.entityId ?? null;

    for (const tr of source.trajectories) {
      // Only rostered ships are drawn: the arena broadcast lists the
      // battle's participants, so everything else (squadrons, scripted
      // units) stays out of the plot by construction.
      if (source.arenaPlayers != null && source.arenaPlayers.length > 0 &&
          !sideByEntity.has(tr.entityId) &&
          tr.entityId !== selfEntity) {
        continue;
      }
      // Sunk before the window opened: gone, nothing to draw.
      if (tr.deathTime != null && tr.deathTime <= from) continue;
      // Streams without the broadcast (none in practice) stay neutral.
      const side: TipTrack["side"] = sideByEntity.get(tr.entityId) ?? "unknown";
      const pts: { x: number; z: number; yaw: number }[] = [];
      for (const s of tr.samples) {
        if (s.time < from) continue;
        if (s.time > tip.t) break;
        // Sunk mid-window: the track ends at the wreck, never past it.
        if (tr.deathTime != null && s.time > tr.deathTime) break;
        pts.push({ x: s.x, z: s.z, yaw: s.yaw });
      }
      if (pts.length === 0) continue;
      windowPoints.push(...pts);
      const finalSide: TipTrack["side"] =
        selfEntity != null && tr.entityId === selfEntity ? "self" : side;
      // Stride long paths down to the pixel budget, keeping the endpoint.
      const stride = Math.max(1, Math.ceil(pts.length / MAX_TRACK_POINTS));
      const drawn =
        stride === 1
          ? pts
          : pts.filter((_, i) => i % stride === 0 || i === pts.length - 1);
      tracks.push({
        entityId: tr.entityId,
        side: finalSide,
        type: typeByEntity.get(tr.entityId) ?? "",
        points: drawn,
      });
      if (finalSide === "self") marker = positionAt(tr.samples, tip.t);
      if (enemyId != null && tr.entityId === enemyId) {
        enemyMarker = positionAt(tr.samples, tip.t);
      }
    }

    const view = bounds ?? fittedView(windowPoints);
    const cell = bounds && marker ? gridCellOf(marker.x, marker.z, bounds) : null;
    const score = scoreAt(
      source.scoreEvents,
      selfTeam,
      source.teamWinScore ?? null,
      tip.t,
    );
    return { t: tip.t, marker, enemyMarker, tracks, view, cell, score };
  });
}
