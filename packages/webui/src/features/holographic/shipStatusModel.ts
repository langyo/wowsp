/**
 * Per-ship combat status rows for the holographic map's below-hull chips
 * (shown when the camera is close enough): row one tracks what a ship DOES
 * — gunfire / torpedo launches with their reload countdown, smoke and repair
 * windows — and row two what it SUFFERS — shell / torpedo hits with the
 * damage they took, plus persistent fire / flooding dots with their
 * remaining burn time.
 *
 * The decoded replay stream carries no consumable-activation events, so
 * everything here is derived from the signals it DOES carry: artillery /
 * torpedo launches (exact, replay lookahead makes the next salvo — and thus
 * the reload end — knowable), joined shell-flight kills and torpedo
 * detonations (impact points), smoke-screen entity spawns (attributed by
 * proximity) and the HP step timeline (rises = repair ticks, small
 * repeating drops = burn/flood dots). Pure data-in/data-out — no Vue, no
 * DOM, no THREE — so the heuristics are unit-testable.
 */
import type { EntityTrajectory, ShellLaunchEvent, TorpedoLaunch } from "@/api";
import { shellAmmoOf } from "./tactical/shellTypes";
import { sampleAt } from "./trajectoryMath";

// ── Public shape ────────────────────────────────────────────────────────

export type ShipActionKey = "gun" | "torp" | "smoke" | "repair";

/** One row-one chip: a square icon with an LoL-style progress bar under it.
 *  `flash` = just fired (no reload info, brief highlight); `cooldown` =
 *  draining reload bar with countdown; `active` = effect in progress
 *  (smoke / repair), the bar shows the remaining effect time. */
export interface ShipActionChip {
  key: ShipActionKey;
  phase: "flash" | "cooldown" | "active";
  /** 0..1 remaining fraction of the current phase. */
  frac: number;
  /** Remaining seconds (fractional — the view renders sub-10 s values
   *  with one decimal); null when the end is unknowable. */
  secs: number | null;
  /** Shell family of the gun chip's salvo (drives the game-art icon);
   *  null for non-gun chips / unresolvable params ids. */
  ammo?: string | null;
  /** Torpedo launch-position digit (1-based, bow first) on a ship whose
   *  tube rooms are tracked separately (submarine bow/stern layout) —
   *  rendered as the tile's bottom-right corner mark, mirroring the
   *  game's own numbered reload pips. Undefined on the merged chip. */
  tube?: number;
}

/** One row-two hit pill: shell ammo family (or torpedo) + damage taken.
 *  Impacts are MERGED by damage source — (attacker entity id, kind, ammo
 *  family): one attacker's same-ammo hits inside the display TTL read as a
 *  single pill with the summed damage and a hit count. A different
 *  attacker, or the same attacker switching shell family (HE → AP), is a
 *  different damage source and stays its own pill. */
export interface ShipHitChip {
  key: string;
  kind: "shell" | "torpedo";
  /** HE / AP / SAP / CS for shells; null/unknown when the params id
   *  didn't resolve (the pill then omits the sprite). */
  ammo: string | null;
  /** Summed damage of the merged impacts. */
  dmg: number;
  /** Number of impacts merged into this pill. */
  count: number;
  /** Attacker entity id (the "who" half of the damage source). */
  sourceId: number;
  /** Time of the newest impact in the group. */
  t: number;
}

/** One row-two damage-over-time chip: counts down from the class base
 *  duration (fire 60/30 s, flood 40/30 s) while its ticks keep landing;
 *  `frac` is the remaining fraction of that base. */
export interface ShipDotChip {
  key: "fire" | "flood";
  secs: number;
  frac: number;
}

export interface ShipStatusSnapshot {
  actions: ShipActionChip[];
  hits: ShipHitChip[];
  dots: ShipDotChip[];
  /** Active fighter-patrol cover (a consumable fighter the ship or its
   *  carrier put up): one chip per live ward, so the effect reads under
   *  the hull exactly like a repair-party chip. */
  wards?: { key: string; remaining: number }[];
}

// ── Tuning constants ────────────────────────────────────────────────────

/** Launch bursts inside this window count as one salvo (matches the
 *  tactical timeline's grouping). */
const SALVO_WINDOW_S = 2;
/** The just-fired highlight lingers this long before the reload bar takes
 *  over (torpedoes read longer — the launch itself is the spectacle). */
const GUN_FLASH_S = 1.2;
const TORP_FLASH_S = 2;
/** Salvo gaps beyond this stop rendering as a reload bar — a 5-minute lull
 *  draining a bar is noise, not information. Per weapon: DD torpedo tubes
 *  legitimately reload 40–150 s, so the gun cap hid the fish countdown the
 *  row exists to show (user report: zooming in showed no 再装填). */
const MAX_RELOAD_S = 60;
const MAX_TORP_RELOAD_S = 180;
/** Impact positions within this distance of a ship count as hits on it
 *  (hull + a little splash tolerance; far misses stay misses). */
const HIT_RADIUS = 160;
/** A shell impact only renders when HP actually dropped in this window
 *  around it (filters joined kills that were water splashes / bounces). */
const HIT_DAMAGE_WINDOW_S = 1.6;
/** How long an impact feeds the hit pills; impacts from the same damage
 *  source inside this window merge into one pill. */
const HIT_TTL_S = 2.5;
/** Max hit pills (damage-source groups) shown at once (newest wins). */
const HIT_CAP = 3;
/** HP rises merged with gaps up to this are one repair window. */
const REPAIR_GAP_S = 1.5;
/** Small-drop ticks merged with gaps up to this form one burn window. */
const DOT_GAP_S = 2.5;
/** A drop is a DoT tick (not a shell hit) when it takes at most this
 *  fraction of max HP — HE pens / torps dwarf burn ticks. */
const DOT_TICK_FRAC = 0.025;
/** A burn window needs at least this many ticks to read as a dot. */
const DOT_MIN_TICKS = 3;
/** Flooding can only follow a torpedo hit this recently. */
const FLOOD_ARM_S = 15;
/** DoT base durations (live-game values): fires burn 60 s on battleships
 *  and carriers, 30 s on everyone else; flooding lasts 40 s, 30 s on
 *  carriers and submarines. The countdown counts down from these bases —
 *  build modifiers (fire/flood-duration upgrades and skills, -15 %ish)
 *  are unknowable from the replay, so the base is the best projection. */
const FIRE_BASE_BB_CV_S = 60;
const FIRE_BASE_OTHER_S = 30;
const FLOOD_BASE_S = 40;
const FLOOD_BASE_CV_SUB_S = 30;

/** Fire countdown base for a ship's WG class string ("Battleship", …).
 *  Hybrids carry the Auxiliary species in GameParams but burn like the
 *  battleships they are built on (60 s). */
function fireBaseS(type: string | null | undefined): number {
  return type === "Battleship" || type === "AirCarrier" || type === "Auxiliary"
    ? FIRE_BASE_BB_CV_S
    : FIRE_BASE_OTHER_S;
}

/** Flooding countdown base for a ship's WG class string. */
function floodBaseS(type: string | null | undefined): number {
  return type === "AirCarrier" || type === "Submarine"
    ? FLOOD_BASE_CV_SUB_S
    : FLOOD_BASE_S;
}

// ── Build-time inputs ───────────────────────────────────────────────────

/** Joined shell flight end (a receiveShotKills impact), pre-resolved to the
 *  ammo family — derived from the map's ShellTraceStates at rebuild time. */
export interface ShellImpact {
  t: number;
  x: number;
  z: number;
  ownerId: number;
  ammo: string;
}

/** A short-lived torpedo (endT < launch + 240 = joined detonation). */
export interface TorpedoImpact {
  t: number;
  x: number;
  z: number;
  ownerId: number;
}

/** A smoke-screen cluster with its owner-attribution still pending. */
export interface SmokeCluster {
  t0: number;
  endT: number;
  x: number;
  z: number;
}

export interface ShipStatusSource {
  trajectories: EntityTrajectory[];
  shellLaunches: ShellLaunchEvent[];
  torpedoes: TorpedoLaunch[];
  shellImpacts: ShellImpact[];
  torpImpacts: TorpedoImpact[];
  smokes: SmokeCluster[];
  /** Fighter-patrol wards (receive_wardAdded/Removed, E27). A consumable
   *  fighter's patrol effect belongs on the OWNING SHIP's status row —
   *  the same place a repair-party window shows — not on an aircraft
   *  card (user request). ward.ownerId is the ship; squadronId names the
   *  wing that laid it. */
  wards?: { time: number; ownerId: number; squadronId: number; radius: number }[];
  wardRemoves?: { time: number; planeId: number }[];
  /** entityId → WG class string ("Battleship"/"Cruiser"/…), driving the
   *  per-class DoT countdown bases. Missing entries read as "other". */
  shipTypes?: Map<number, string | null>;
  /** entityId → authoritative total HP (the arena's build health; see
   *  shipHp.ts). Preferred over the HP stream's peak for the DoT-tick
   *  threshold — a late-spotted ship's peak is a fraction of its true
   *  total and misclassifies every tick as a shell hit. */
  maxHpByEntity?: Map<number, number>;
}

// ── Per-ship index ──────────────────────────────────────────────────────

interface TimeWindow {
  t0: number;
  t1: number;
}

interface StoredHit {
  t: number;
  kind: "shell" | "torpedo";
  ammo: string | null;
  dmg: number;
  /** Attacker entity id — the "who" half of the damage-source identity
   *  that `shipStatusAt` merges by. */
  sourceId: number;
}

/** One ignition: the first/last observed DoT ticks plus the countdown base
 *  the chip counts down from (NOT the observed burn length — an early DCP
 *  just cuts the countdown short; the display still starts at the base). */
interface DotWindow {
  kind: "fire" | "flood";
  t0: number;
  lastTick: number;
  base: number;
}

/** One main-battery salvo: start time + the burst's shell family (first
 *  resolvable shell of the burst, like the tactical timeline's grouping). */
export interface GunSalvo {
  t: number;
  ammo: string | null;
}

/** One torpedo launch position's salvos: the tube room's grouped bursts
 *  plus its 1-based display index (bow first). Rooms only exist when the
 *  hull's launches split cleanly into bow + stern sets — see
 *  submarineTorpedoRooms. */
export interface TorpedoRoomSalvos {
  index: number;
  salvos: { t: number }[];
}

export interface ShipStatusIndex {
  /** Main-battery salvos, time-sorted. */
  gun: GunSalvo[];
  /** Torpedo-tube salvo starts, time-sorted (plane drops excluded). The
   *  item shape mirrors GunSalvo so the shared weaponChip reads both
   *  without per-frame adapter allocations. When `torpRooms` splits the
   *  armament into bow/stern rooms this merged list rides along unused —
   *  the per-room chips replace it. */
  torp: { t: number }[];
  /** Per-launch-position room chips (submarine bow/stern layout), bow
   *  first. Absent when the armament reads as one room — surface ships
   *  and one-sided subs keep the merged single chip. */
  torpRooms?: TorpedoRoomSalvos[];
  repairs: TimeWindow[];
  smokes: TimeWindow[];
  hits: StoredHit[];
  dots: DotWindow[];
  /** Live fighter-patrol windows owned by this ship (absent = none, which
   *  keeps hand-built fixtures in the existing tests valid). */
  wards?: TimeWindow[];
}

/** Build the per-entity index consumed by `shipStatusAt`. Ships without any
 *  signal get no entry (their rows simply never render). */
export function buildShipStatusIndex(src: ShipStatusSource): Map<number, ShipStatusIndex> {
  const shipTrajs = src.trajectories.filter(
    (tr) => tr.kind?.entityType === 2 && tr.samples.length > 1,
  );
  const shipIds = new Set(shipTrajs.map((tr) => tr.entityId));
  const out = new Map<number, ShipStatusIndex>();
  for (const tr of shipTrajs) {
    const maxHp = src.maxHpByEntity?.get(tr.entityId) || peakHp(tr);
    const type = src.shipTypes?.get(tr.entityId) ?? null;
    const torpLaunches = ownerTorpedoLaunches(src.torpedoes, tr.entityId, shipIds);
    const idx: ShipStatusIndex = {
      gun: gunSalvosFor(src.shellLaunches, tr.entityId),
      torp: salvoTimesFor(torpLaunches).map((t) => ({ t })),
      torpRooms: submarineTorpedoRooms(torpLaunches, tr, type),
      repairs: repairWindows(tr, maxHp),
      smokes: [],
      hits: [],
      dots: dotWindows(tr, maxHp, src.torpImpacts, tr.entityId, type),
      wards: wardWindows(src, tr.entityId),
    };
    out.set(tr.entityId, idx);
  }
  attributeSmokes(src, out, shipTrajs);
  attributeHits(src, out, shipTrajs);
  return out;
}

/** Fighter-patrol windows for ONE ship: each ward from its add until the
 *  first remove for the same squadron after it (a re-deployed ward keeps
 *  the same squadronId, exactly like `activeWards`'s rule for the 3D
 *  rings). Kept as [t0, t1) windows so the per-tick query is a scan over
 *  a handful of entries. */
function wardWindows(src: ShipStatusSource, shipId: number): TimeWindow[] {
  const wards = src.wards;
  if (!wards || wards.length === 0) return [];
  const out: TimeWindow[] = [];
  for (const w of wards) {
    if (w.ownerId !== shipId) continue;
    let t1 = Number.POSITIVE_INFINITY;
    for (const rm of src.wardRemoves ?? []) {
      if (rm.planeId !== w.squadronId || rm.time <= w.time) continue;
      if (rm.time < t1) t1 = rm.time;
    }
    out.push({ t0: w.time, t1 });
  }
  return out;
}

/** Query one ship's rows at playhead `t`. Returns null when nothing is
 *  showing — the common case, so callers can skip the DOM patch. */
export function shipStatusAt(idx: ShipStatusIndex | undefined, t: number): ShipStatusSnapshot | null {
  if (!idx) return null;
  const actions: ShipActionChip[] = [];
  const gun = weaponChip(idx.gun, t, GUN_FLASH_S, MAX_RELOAD_S, "gun", (s) => s.ammo);
  if (gun) actions.push(gun);
  // Torpedoes: rooms tracked separately (submarine bow/stern tubes) each
  // render their own countdown with the room's corner digit; a one-room
  // armament keeps the historical merged chip.
  const rooms = idx.torpRooms;
  if (rooms && rooms.length >= 2) {
    for (const room of rooms) {
      const chip = weaponChip(
        room.salvos,
        t,
        TORP_FLASH_S,
        MAX_TORP_RELOAD_S,
        "torp",
        () => null,
      );
      if (chip) actions.push({ ...chip, tube: room.index });
    }
  } else {
    const torp = weaponChip(idx.torp, t, TORP_FLASH_S, MAX_TORP_RELOAD_S, "torp", () => null);
    if (torp) actions.push(torp);
  }
  for (const w of idx.smokes) {
    if (t < w.t0 || t > w.t1) continue;
    actions.push({
      key: "smoke",
      phase: "active",
      frac: (w.t1 - t) / Math.max(0.001, w.t1 - w.t0),
      secs: w.t1 - t,
    });
    break;
  }
  for (const w of idx.repairs) {
    if (t < w.t0 || t > w.t1) continue;
    actions.push({
      key: "repair",
      phase: "active",
      frac: (w.t1 - t) / Math.max(0.001, w.t1 - w.t0),
      secs: w.t1 - t,
    });
    break;
  }
  // Merge the TTL window's impacts by DAMAGE SOURCE = (attacker entity id,
  // kind, ammo family). Scanning newest-first keeps each group's newest
  // impact as its anchor and yields groups newest-first for the row. The
  // key is the source identity itself, so a source's pill keeps its DOM
  // node while follow-up hits add to dmg/count.
  const hitGroups = new Map<string, ShipHitChip>();
  for (let i = idx.hits.length - 1; i >= 0; i--) {
    const h = idx.hits[i];
    if (h.t > t) continue; // not landed yet (defensive; hits are t-sorted)
    if (h.t < t - HIT_TTL_S) break; // older than every displayed impact
    const sourceKey = `${h.kind}|${h.sourceId}|${h.ammo ?? ""}`;
    const group = hitGroups.get(sourceKey);
    if (group) {
      group.dmg += h.dmg;
      group.count++;
    } else {
      hitGroups.set(sourceKey, {
        key: sourceKey,
        kind: h.kind,
        ammo: h.ammo,
        dmg: h.dmg,
        count: 1,
        sourceId: h.sourceId,
        t: h.t,
      });
    }
  }
  const hits = [...hitGroups.values()].slice(0, HIT_CAP);
  const dots: ShipDotChip[] = [];
  for (const d of idx.dots) {
    if (t < d.t0) continue;
    // Countdown runs from the ignition + class base — NOT from the observed
    // tick span (a 3-second DCP'd fire still starts its chip at 60/30 and
    // then simply disappears once the ticks fall silent).
    const rem = d.t0 + d.base - t;
    if (rem <= 0) continue;
    // Ticks stream continuously while the effect lives; silence longer than
    // the tick gap means it was extinguished — end the chip there.
    if (t - d.lastTick > DOT_GAP_S) continue;
    dots.push({ key: d.kind, secs: rem, frac: rem / d.base });
  }
  const wards: { key: string; remaining: number }[] = [];
  const wardWindows = idx.wards ?? [];
  for (let i = 0; i < wardWindows.length; i++) {
    const w = wardWindows[i];
    if (t < w.t0 || t > w.t1) continue;
    wards.push({
      key: "ward" + i,
      remaining: Number.isFinite(w.t1) ? Math.max(0, w.t1 - t) : -1,
    });
  }
  // A ward-only ship still renders (the fighter cover is a real row item).
  if (
    actions.length === 0 &&
    hits.length === 0 &&
    dots.length === 0 &&
    wards.length === 0
  ) {
    return null;
  }
  return { actions, hits, dots, ...(wards.length > 0 ? { wards } : {}) };
}

// ── Row one: launches, reloads, smoke, repair ───────────────────────────

function weaponChip<T extends { t: number }>(
  salvos: T[],
  t: number,
  flashS: number,
  maxReloadS: number,
  key: "gun" | "torp",
  ammoOf: (salvo: T) => string | null,
): ShipActionChip | null {
  // Last salvo at or before the playhead (arrays are tiny — tail scan wins
  // over a binary search).
  let last: T | null = null;
  for (let i = salvos.length - 1; i >= 0; i--) {
    if (salvos[i].t <= t) {
      last = salvos[i];
      break;
    }
  }
  if (last == null) return null;
  const ammo = ammoOf(last);
  if (t - last.t <= flashS) {
    return { key, phase: "flash", frac: 1, secs: null, ammo };
  }
  let next: T | null = null;
  for (const s of salvos) {
    if (s.t > last.t) {
      next = s;
      break;
    }
  }
  const reload = next != null
    ? next.t - last.t
    // Trailing salvo: the next shot is unknowable, but THIS ship's own
    // recent gaps project it — the bar keeps draining toward the expected
    // next salvo instead of vanishing right after the flash (user report:
    // the reload readout disappeared mid-load). A first-ever salvo has no
    // gap to project from.
    : projectedReloadS(salvos, last);
  if (reload == null || reload > maxReloadS) return null;
  const remain = next != null ? next.t - t : last.t + reload - t;
  if (remain <= 0) return null;
  return {
    key,
    phase: "cooldown",
    frac: remain / reload,
    secs: remain,
    ammo,
  };
}

/** Median of the ship's last three consecutive-salvo gaps — the steadiest
 *  projection of the reload a trailing salvo is still serving (a single
 *  gap swings with reload boosters; the median absorbs one-off shifts). */
function projectedReloadS<T extends { t: number }>(
  salvos: T[],
  last: T,
): number | null {
  const gaps: number[] = [];
  for (let i = 1; i < salvos.length; i++) {
    gaps.push(salvos[i].t - salvos[i - 1].t);
    if (salvos[i] === last) break;
  }
  const recent = gaps.slice(-3);
  if (recent.length === 0) return null;
  recent.sort((a, b) => a - b);
  return recent[Math.floor(recent.length / 2)];
}

/** Group one owner's launches into salvo start times (bursts within
 *  SALVO_WINDOW_S collapse; each burst is timestamped at its first event). */
function salvoTimesFor<T extends { time: number }>(events: T[]): number[] {
  const times: number[] = [];
  let lastT = -1e9;
  for (const e of events) {
    if (e.time < lastT) continue; // unsorted guard
    if (e.time - lastT <= SALVO_WINDOW_S) continue;
    times.push(e.time);
    lastT = e.time;
  }
  return times;
}

/** Main-battery salvos with each burst's shell family — the first
 *  resolvable shell of the burst (the same ammo rule the tactical timeline
 *  uses). Grouping is a per-owner rolling window (each of THIS owner's
 *  shells extends the burst by SALVO_WINDOW_S — an enemy firing inside the
 *  burst doesn't split it), and the salvo is timestamped at its FIRST
 *  shell: the flash highlights the moment the guns go off. */
function gunSalvosFor(launches: ShellLaunchEvent[], ownerId: number): GunSalvo[] {
  const salvos: GunSalvo[] = [];
  let burstT0: number | null = null;
  let lastT = -1e9;
  let ammo: string | null = null;
  const flush = (): void => {
    if (burstT0 != null) salvos.push({ t: burstT0, ammo });
  };
  for (const e of launches) {
    if (e.ownerId !== ownerId) continue;
    if (burstT0 != null && e.time - lastT <= SALVO_WINDOW_S) {
      // A later shell may resolve what the burst's first didn't.
      if (ammo == null || ammo === "unknown") {
        ammo = shellAmmoOf(e.paramsId).ammo;
      }
      lastT = e.time;
      continue;
    }
    flush();
    burstT0 = e.time;
    lastT = e.time;
    ammo = shellAmmoOf(e.paramsId).ammo;
  }
  flush();
  return salvos;
}

/** This ship's own tube launches — air-dropped fish belong to squadrons,
 *  not to the below-hull action row. */
function ownerTorpedoLaunches(
  launches: TorpedoLaunch[],
  ownerId: number,
  shipIds: Set<number>,
): TorpedoLaunch[] {
  if (!shipIds.has(ownerId)) return [];
  return launches.filter((e) => e.ownerId === ownerId);
}

// ── Submarine torpedo rooms (bow / stern) ────────────────────────────────

/** Heading probe half-window and minimum drift for the velocity-based
 *  heading. A sub at bare steerage way (~2 kn) covers ~6 m across the
 *  2×3 s probe — anything less falls back to the yaw unit vector. */
const HEADING_PROBE_S = 3;
const HEADING_MIN_DRIFT_M = 6;

/** Split a submarine's tube launches into bow/stern rooms: each fish
 *  spawns at its tube, so the spawn offset along the hull's heading
 *  signs the room (ahead of the hull = bow, behind = stern — front and
 *  rear torpedo rooms reload independently and the game shows both
 *  countdowns side by side, which is exactly what the corner digit
 *  disambiguates). Rooms become chips only when BOTH sides actually
 *  fired: a one-sided battle adds nothing over the merged chip.
 *  Returns rooms bow-first with 1-based indices. */
function submarineTorpedoRooms(
  launches: TorpedoLaunch[],
  tr: EntityTrajectory,
  type: string | null,
): TorpedoRoomSalvos[] | undefined {
  if (type !== "Submarine" || launches.length === 0) return undefined;
  const bow: TorpedoLaunch[] = [];
  const stern: TorpedoLaunch[] = [];
  for (const e of launches) {
    const s = sampleAt(tr, e.time);
    if (!s) continue;
    const fwd = headingAt(tr, e.time, s);
    const off = (e.x - s.x) * fwd.x + (e.z - s.z) * fwd.z;
    (off >= 0 ? bow : stern).push(e);
  }
  if (bow.length === 0 || stern.length === 0) return undefined;
  const roomSalvos = (events: TorpedoLaunch[]): { t: number }[] =>
    salvoTimesFor(events).map((t) => ({ t }));
  return [
    { index: 1, salvos: roomSalvos(bow) },
    { index: 2, salvos: roomSalvos(stern) },
  ];
}

/** The hull's heading in stream coordinates at time `t`: the displacement
 *  direction across the neighboring samples (convention-free — the yaw
 *  unit-vector fallback matches the `atan2(dx, dz)` aim convention the
 *  shell fallback already relies on). Tube spawn offsets (~±30 m) dwarf
 *  the residual wobble of either estimate. */
function headingAt(
  tr: EntityTrajectory,
  t: number,
  s: { x: number; z: number; yaw: number },
): { x: number; z: number } {
  const a = sampleAt(tr, t - HEADING_PROBE_S);
  const b = sampleAt(tr, t + HEADING_PROBE_S);
  if (a && b) {
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len >= HEADING_MIN_DRIFT_M) return { x: dx / len, z: dz / len };
  }
  return { x: Math.sin(s.yaw), z: Math.cos(s.yaw) };
}

function repairWindows(tr: EntityTrajectory, maxHp: number): TimeWindow[] {
  const hp = tr.hpSamples;
  if (!hp || hp.length < 2 || maxHp <= 0) return [];
  const wins: TimeWindow[] = [];
  // A window spans the maximal run of rising samples with gaps ≤
  // REPAIR_GAP_S. Small granularity: HP streams step per heal tick.
  let open: TimeWindow | null = null;
  let prevT = hp[0].time;
  for (let i = 1; i < hp.length; i++) {
    const gap = hp[i].time - prevT;
    if (hp[i].value > hp[i - 1].value) {
      if (open && gap <= REPAIR_GAP_S + 0.5) open.t1 = hp[i].time;
      else {
        if (open) wins.push(open);
        open = { t0: prevT, t1: hp[i].time };
      }
    } else if (open && gap > REPAIR_GAP_S) {
      wins.push(open);
      open = null;
    }
    prevT = hp[i].time;
  }
  if (open) wins.push(open);
  // Windows shorter than one heal tick of visibility are noise.
  return wins.filter((w) => w.t1 - w.t0 >= 1);
}

// ── Row two: hits and damage-over-time ──────────────────────────────────

interface HpDrop {
  t: number;
  amount: number;
  small: boolean;
}

function hpDrops(tr: EntityTrajectory, maxHp: number): HpDrop[] {
  const hp = tr.hpSamples;
  if (!hp || hp.length < 2) return [];
  const smallLimit = maxHp > 0 ? maxHp * DOT_TICK_FRAC : Infinity;
  const drops: HpDrop[] = [];
  for (let i = 1; i < hp.length; i++) {
    const d = hp[i - 1].value - hp[i].value;
    if (d > 0) drops.push({ t: hp[i].time, amount: d, small: d <= smallLimit });
  }
  return drops;
}

function peakHp(tr: EntityTrajectory): number {
  const hp = tr.hpSamples;
  if (!hp || hp.length === 0) return 0;
  let m = 0;
  for (const s of hp) if (s.value > m) m = s.value;
  return m;
}

/** Ignition windows: maximal runs of SMALL hp drops with gaps ≤ DOT_GAP_S,
 *  needing DOT_MIN_TICKS ticks. Each window keeps its LAST tick — the query
 *  uses it to detect early extinguish (ticks fall silent) while the chip
 *  countdown runs from the ignition + class base, not the observed span.
 *  Classification: flooding can only exist when a torpedo detonated ON this
 *  ship (within reach and FLOOD_ARM_S before the first tick); everything
 *  else is fire. */
function dotWindows(
  tr: EntityTrajectory,
  maxHp: number,
  torpImpacts: TorpedoImpact[],
  entityId: number,
  type: string | null,
): DotWindow[] {
  const drops = hpDrops(tr, maxHp).filter((d) => d.small);
  const wins: DotWindow[] = [];
  let run: HpDrop[] = [];
  const flush = (): void => {
    // A run can outlive one base duration (chained fires: natural expiry +
    // instant re-light never splits the run). Slice it into successive
    // ignitions: ticks at/after t0 + base start the NEXT window, so the
    // chip counts each fire's own full countdown instead of vanishing at
    // the first boundary. A tail too short to read as its own ignition is
    // dropped (no 1-tick phantom chips).
    while (run.length >= DOT_MIN_TICKS) {
      const t0 = run[0].t;
      const flooded = torpImpacts.some(
        (k) =>
          k.ownerId !== entityId &&
          k.t <= t0 &&
          t0 - k.t <= FLOOD_ARM_S &&
          landedOn(tr, k),
      );
      const base = flooded ? floodBaseS(type) : fireBaseS(type);
      const expire = t0 + base;
      let cut = run.length;
      for (let i = 0; i < run.length; i++) {
        if (run[i].t >= expire) {
          cut = i;
          break;
        }
      }
      const chunk = run.slice(0, Math.max(cut, DOT_MIN_TICKS));
      wins.push({
        kind: flooded ? "flood" : "fire",
        t0,
        lastTick: chunk[chunk.length - 1].t,
        base,
      });
      run = run.slice(chunk.length);
    }
    run = [];
  };
  for (const d of drops) {
    if (run.length > 0 && d.t - run[run.length - 1].t > DOT_GAP_S) flush();
    run.push(d);
  }
  flush();
  // No window merging: an extinguished effect re-lit later is a NEW
  // ignition (own 60/30 s countdown), and the query's silence rule already
  // ends the previous chip at its last tick.
  return wins;
}

/** Whether a torpedo detonation landed on this ship: the impact point must
 *  sit within hull reach of the ship's own position at that instant — an
 *  unrelated fish connecting across the map must not turn a fire into a
 *  flood. */
function landedOn(tr: EntityTrajectory, k: TorpedoImpact): boolean {
  const s = sampleAt(tr, k.t);
  if (!s) return false;
  return Math.hypot(s.x - k.x, s.z - k.z) <= HIT_RADIUS;
}

/** Impacts become hit pills on the nearest ship within HIT_RADIUS; each HP
 *  drop inside an impact's damage window is assigned to exactly ONE impact
 *  — the nearest in time — so two near-simultaneous pens split the drops
 *  instead of the first swallowing both. */
function attributeHits(
  src: ShipStatusSource,
  out: Map<number, ShipStatusIndex>,
  shipTrajs: EntityTrajectory[],
): void {
  type Impact = {
    t: number;
    x: number;
    z: number;
    ownerId: number;
    kind: "shell" | "torpedo";
    ammo: string | null;
    victimId: number | null;
  };
  const impacts: Impact[] = [
    ...src.shellImpacts.map((s) => ({ ...s, kind: "shell" as const, ammo: s.ammo })),
    ...src.torpImpacts.map((s) => ({ ...s, kind: "torpedo" as const, ammo: null })),
  ]
    .map((im) => ({ ...im, victimId: victimOf(im, shipTrajs) }))
    .filter((im) => im.victimId != null);
  // Bucket by victim once, so each ship's drop scan only walks its own
  // attackers — a full drops × impacts cross product is tens of millions
  // of iterations on a heavy 12v12.
  const byVictim = new Map<number, Impact[]>();
  for (const im of impacts) {
    const list = byVictim.get(im.victimId!);
    if (list) list.push(im);
    else byVictim.set(im.victimId!, [im]);
  }
  // Assign every drop to its nearest victim impact, then sum per impact.
  const dmgByImpact = new Map<Impact, number>();
  for (const tr of shipTrajs) {
    const mine = byVictim.get(tr.entityId);
    if (!mine || mine.length === 0) continue;
    for (const drop of hpDrops(tr, peakHp(tr))) {
      let best: Impact | null = null;
      let bestDt = Infinity;
      for (const im of mine) {
        if (drop.t < im.t - 0.4 || drop.t > im.t + HIT_DAMAGE_WINDOW_S) continue;
        const dt = Math.abs(drop.t - im.t);
        if (dt < bestDt) {
          bestDt = dt;
          best = im;
        }
      }
      if (best) dmgByImpact.set(best, (dmgByImpact.get(best) ?? 0) + drop.amount);
    }
  }
  for (const im of impacts) {
    const dmg = dmgByImpact.get(im);
    if (dmg == null || im.victimId == null) continue; // splash / bounce / dud
    out.get(im.victimId)?.hits.push({
      t: im.t,
      kind: im.kind,
      ammo: im.kind === "shell" ? im.ammo : null,
      dmg: Math.round(dmg),
      sourceId: im.ownerId,
    });
  }
  for (const idx of out.values()) idx.hits.sort((a, b) => a.t - b.t);
}

/** Nearest alive-at-impact ship that is not the shooter, within reach. */
function victimOf(
  im: { t: number; x: number; z: number; ownerId: number },
  shipTrajs: EntityTrajectory[],
): number | null {
  let victim: number | null = null;
  let bestD = HIT_RADIUS;
  for (const tr of shipTrajs) {
    if (tr.entityId === im.ownerId) continue;
    const s = sampleAt(tr, im.t);
    if (!s) continue;
    const death = tr.deathTime;
    if (death != null && im.t > death + 1) continue;
    const d = Math.hypot(s.x - im.x, s.z - im.z);
    if (d < bestD) {
      bestD = d;
      victim = tr.entityId;
    }
  }
  return victim;
}

/** Smoke SCREEN ENTITIES join to the ship nearest their own spawn point
 *  (each entity spawns at the generator's stern, so a smoker that steams
 *  away from its first puff keeps its chip — the old cluster-anchor join
 *  measured every entity against the merged cluster's start and dropped
 *  ships >400 m from it). Per-owner windows then merge while they touch,
 *  so one continuous lay reads as a single chip. No ship within reach →
 *  unattributed, no chip. */
function attributeSmokes(
  src: ShipStatusSource,
  out: Map<number, ShipStatusIndex>,
  shipTrajs: EntityTrajectory[],
): void {
  const byOwner = new Map<number, { t0: number; t1: number }[]>();
  for (const cl of src.smokes) {
    let owner: number | null = null;
    let bestD = 400;
    for (const tr of shipTrajs) {
      const s = sampleAt(tr, cl.t0);
      if (!s) continue;
      const death = tr.deathTime;
      if (death != null && cl.t0 > death) continue;
      const d = Math.hypot(s.x - cl.x, s.z - cl.z);
      if (d < bestD) {
        bestD = d;
        owner = tr.entityId;
      }
    }
    if (owner == null) continue;
    const list = byOwner.get(owner);
    if (list) list.push({ t0: cl.t0, t1: cl.endT });
    else byOwner.set(owner, [{ t0: cl.t0, t1: cl.endT }]);
  }
  for (const [owner, wins] of byOwner) {
    wins.sort((a, b) => a.t0 - b.t0);
    const merged: TimeWindow[] = [];
    for (const w of wins) {
      const cur = merged[merged.length - 1];
      // A 10 s slack bridges recorder-stream hiccups between an active
      // layer's consecutive entities without gluing separate uses.
      if (cur && w.t0 <= cur.t1 + 10) cur.t1 = Math.max(cur.t1, w.t1);
      else merged.push({ ...w });
    }
    const idx = out.get(owner);
    if (idx) idx.smokes = merged;
  }
}
