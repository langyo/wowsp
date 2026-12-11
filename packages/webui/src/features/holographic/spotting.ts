/**
 * 点亮 / 灭点 sighting model — who is lit up right now, and when they go
 * dark, derived purely from the decoded replay streams.
 *
 * A replay only carries the RECORDER's side of the battle, so the two
 * families are judged differently:
 *
 *  - ENEMIES are seen through the recorder's team. A ship's position stream
 *    ticks every 0.1–2 s while it is observed and simply stops when the
 *    server takes it dark (the existing un-spotted rule: any gap past
 *    UNSEEN_GAP_S, see trajectoryMath.sampleAt's freeze). So an enemy is
 *    "lit" while its last sample is still fresh; its 灭点 instant comes from
 *    the explicit E11 vision stream (the hidden-marker sentinel) when the
 *    replay carries one, and is the sample gap itself otherwise.
 *  - ALLIES and the RECORDER are always visible, so visibility says nothing
 *    about them. The one thing a replay can prove is the FIRING BLOOM: a
 *    main-battery salvo lights the shooter up for 20 s — the game's own
 *    「开火后倒计时 20s」 rule (mod-hub Shot Timer description).
 *
 * The badge means (user spec, 2026-12-11): the yellow exclamation mark at the
 * right of the floating ship card = "this ship is lit right now"; the
 * countdown under the mark's lower-right corner = the remaining ACTIVE
 * exposition seconds of a firing bloom, reaching zero exactly at 灭点.
 *
 * Pure data in / data out (no Vue, THREE or DOM) so the heuristics are
 * unit-testable.
 */
import type { ShellLaunchEvent, VisionEvent } from "@/api";
import { UNSEEN_GAP_S } from "./trajectoryMath";
import type { TeamRole } from "./teamColors";

/** Seconds a main-battery salvo keeps its shooter lit: the game's
 *  「开火后倒计时 20s」 灭点 window. */
export const FIRING_BLOOM_S = 20;

/**
 * Main-battery upper bound on `gunBarrelID` (the same empirical cut the Rust
 * side uses): observed ids cluster as 0..~11 for main barrels, then 32/64/96
 * groups and a 0x7FFF sentinel for secondaries and AA. Secondary and flak
 * fire never produces the 20 s bloom.
 */
export const MAIN_BATTERY_MAX_BARREL_ID = 32;

/**
 * Muzzle-height cut (world units, 1 unit ≈ 5.86 m) separating ship guns from
 * aircraft ordnance: ship muzzles sit a few units above the water, aircraft
 * drop from tens of units. Same cut as the Rust side.
 */
export const AIRBORNE_MUZZLE_Y_UNITS = 15;

/** One main-battery firing bloom. */
export interface FiringBloom {
  /** Battle second the salvo's first shell left the muzzle. */
  t0: number;
  /** Bloom end (t0 + FIRING_BLOOM_S). */
  t1: number;
}

/** One ship's sighting reading at one instant. */
export interface SpotState {
  /** Lit right now — the badge renders. */
  spot: boolean;
  /** Remaining ACTIVE exposition seconds of a firing bloom; null when the
   *  sighting is a passive enemy observation (its 灭点 is not predictable, so
   *  there is no countdown). */
  remain: number | null;
  /** The bloom this reading sits in (diagnostics / icon); null = none. */
  bloom: FiringBloom | null;
}

/** entityId → that ship's main-battery firing blooms, time-sorted. */
export type FiringBloomIndex = Map<number, FiringBloom[]>;

/** Salvo grouping window, anchored at the BURST's first shell: the barrels of
 *  one click arrive as several packs 0.1–0.3 s apart (sequential turret fire —
 *  the same evidence fire_dataset.rs groups on), so a 2.0 s window keeps one
 *  click whole. Anchoring at the burst start (not the last shell) also bounds
 *  the bloom: sustained rolling fire opens a fresh bloom per burst and the 灭点
 *  countdown restarts with it, exactly like the game's shot timer. The same
 *  2.0 s cut shipStatusModel / tactical actions use. */
const SALVO_WINDOW_S = 2;

/** Whether one shell belongs to a main-battery firing bloom: a ship gun
 *  (muzzle near the water) fired from a main-battery barrel id. */
export function isMainBatteryShell(launch: {
  y: number;
  gunBarrelId: number;
}): boolean {
  return (
    launch.y < AIRBORNE_MUZZLE_Y_UNITS &&
    launch.gunBarrelId < MAIN_BATTERY_MAX_BARREL_ID
  );
}

/**
 * Group the shell-launch stream into "one main-battery salvo" blooms. Shells
 * of the same owner that leave within SALVO_WINDOW_S are one salvo (one click
 * fires a turret's barrels almost together); the bloom starts at the salvo's
 * FIRST shell.
 *
 * Only isMainBatteryShell-approved shells count: secondaries, flak and
 * aircraft ordnance never light a ship up for 20 s.
 */
export function buildFiringBloomIndex(
  launches: readonly ShellLaunchEvent[] | null | undefined,
): FiringBloomIndex {
  const out: FiringBloomIndex = new Map();
  if (!launches || launches.length === 0) return out;
  // The decoder emits shells time-sorted, but grouping still buckets per
  // owner so one ship's salvo can never swallow another's.
  const lastByOwner = new Map<number, FiringBloom>();
  for (const sh of launches) {
    if (!isMainBatteryShell(sh)) continue;
    const last = lastByOwner.get(sh.ownerId);
    // The grouping cursor is the BURST's first shell: every shell within the
    // window of that start belongs to the same click, while anything later —
    // the next click of a rolling broadside — opens its own bloom.
    if (last && sh.time - last.t0 <= SALVO_WINDOW_S) continue;
    const bloom: FiringBloom = { t0: sh.time, t1: sh.time };
    const blooms = out.get(sh.ownerId);
    if (blooms) blooms.push(bloom);
    else out.set(sh.ownerId, [bloom]);
    lastByOwner.set(sh.ownerId, bloom);
  }
  // Close every bloom: the exposition window runs a full FIRING_BLOOM_S
  // from its first shell.
  for (const blooms of out.values()) {
    for (const b of blooms) b.t1 = b.t0 + FIRING_BLOOM_S;
  }
  return out;
}

/** The firing bloom active at `t`, or null. Binary search — every ship asks
 *  once per tick, so this stays O(log n). */
export function firingBloomAt(
  blooms: readonly FiringBloom[] | undefined,
  t: number,
): FiringBloom | null {
  if (!blooms || blooms.length === 0) return null;
  // Last bloom whose t0 is at or before t.
  let lo = 0;
  let hi = blooms.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blooms[mid].t0 <= t) lo = mid + 1;
    else hi = mid;
  }
  const cand = blooms[lo - 1];
  if (!cand) return null;
  return t < cand.t1 ? cand : null;
}

/**
 * What the E11 vision stream says about instant `t`: true when its last event
 * is a live marker, false when that event is the hidden sentinel, null when
 * the stream has no opinion (no event at or before t).
 */
function explicitVisibleAt(
  vision: readonly VisionEvent[] | null | undefined,
  t: number,
  lastSampleT: number,
): boolean | null {
  if (!vision || vision.length === 0) return null;
  let lo = 0;
  let hi = vision.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (vision[mid].time <= t) lo = mid + 1;
    else hi = mid;
  }
  const ev = vision[lo - 1];
  if (!ev) return null;
  // An event older than the sighting window (the last observed sample minus
  // the gap) belongs to an EARLIER sighting: no opinion — the sample-gap rule
  // decides. This covers both stale directions: a leftover `visible` from the
  // previous sighting cannot pin a long-gone hull lit, and a leftover
  // `hidden` cannot darken a hull that is streaming position samples again.
  // Inside the window the stream is authoritative in BOTH directions — the
  // 89/89 evidence (every >4 s sample gap has a hidden event at its start)
  // says it agrees with the gap rule; when a decoder miss makes them
  // disagree, the explicit call wins.
  if (ev.time < lastSampleT - UNSEEN_GAP_S) return null;
  return ev.visible;
}

/**
 * An enemy's sighting reading at instant `t`. `lastSampleT` is the ship's
 * last position sample (the caller freezes it at the death instant); null, or
 * a playhead before it, reads as never seen.
 *
 * The explicit vision stream wins when it has an opinion; otherwise the
 * sample gap decides — the two agree on the 15.8 reference replay (see
 * VisionEvent's rustdoc).
 */
export function enemySpotStateAt(args: {
  t: number;
  lastSampleT: number | null;
  /** This ship's vision events, time-sorted; empty = the stream is absent. */
  vision?: readonly VisionEvent[] | null;
}): SpotState {
  const { t, lastSampleT, vision } = args;
  if (lastSampleT == null || t < lastSampleT) {
    return { spot: false, remain: null, bloom: null };
  }
  const explicit = explicitVisibleAt(vision, t, lastSampleT);
  const spot = explicit != null ? explicit : t - lastSampleT <= UNSEEN_GAP_S;
  return { spot, remain: null, bloom: null };
}

/**
 * An ally's / the recorder's sighting reading at instant `t`: only a main-
 * battery firing bloom counts as lit, and that bloom carries its 灭点
 * countdown.
 */
export function friendlySpotStateAt(args: {
  t: number;
  blooms: readonly FiringBloom[] | undefined;
}): SpotState {
  const bloom = firingBloomAt(args.blooms, args.t);
  if (!bloom) return { spot: false, remain: null, bloom: null };
  return {
    spot: true,
    remain: Math.max(0, bloom.t1 - args.t),
    bloom,
  };
}

/**
 * One ship's badge reading at instant `t`, split by role.
 *
 * `lastSampleT` only feeds the enemy branch, `blooms` only the friendly one.
 */
export function spotStateAt(args: {
  role: TeamRole;
  t: number;
  /** The ship's last position sample (the enemy visibility test). */
  lastSampleT?: number | null;
  /** The ship's E11 vision events, time-sorted; null when absent. */
  vision?: readonly VisionEvent[] | null;
  /** The ship's main-battery firing blooms (the friendly test). */
  blooms?: readonly FiringBloom[] | undefined;
}): SpotState {
  if (args.role === "enemy") {
    return enemySpotStateAt({
      t: args.t,
      lastSampleT: args.lastSampleT ?? null,
      vision: args.vision,
    });
  }
  return friendlySpotStateAt({ t: args.t, blooms: args.blooms });
}

/**
 * The badge's countdown text: 19.6 s into a bloom still reads 20, the last
 * second reads 1, and the badge then disappears with the bloom — a 0 never
 * freezes on screen.
 */
export function formatSpotRemain(remain: number): string {
  return String(Math.max(0, Math.ceil(remain)));
}

/**
 * entityId → that ship's E11 minimap-vision events, time-sorted. The wire is
 * time-ordered except for the opening packet's burst, so each bucket is
 * sorted defensively — the lookups above binary-search these.
 */
export function indexVisionByEntity(
  vision: readonly VisionEvent[] | null | undefined,
): Map<number, VisionEvent[]> {
  const out = new Map<number, VisionEvent[]>();
  if (!vision || vision.length === 0) return out;
  for (const ev of vision) {
    const bucket = out.get(ev.entityId);
    if (bucket) bucket.push(ev);
    else out.set(ev.entityId, [ev]);
  }
  for (const bucket of out.values()) {
    bucket.sort((a, b) => a.time - b.time);
  }
  return out;
}
