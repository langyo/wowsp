/**
 * The export card's phase ladder and the export-only 3D symbol scaling —
 * split out of HolographicMap so the phase model can be reasoned about (and
 * unit-tested) without the map component; HolographicMap re-exports the
 * public names, so existing importers need not change.
 *
 * Everything here is pure: the phase readout is a lookup over the i18n
 * table, the wait helper races a promise against a cancel token and a cap,
 * and the symbol scale measures marker extents once per take and restores
 * every touched marker afterwards. Nothing touches the live scene before
 * the caller constructs a scale for its own markers.
 */
import * as THREE from "three";

import { shipClassTargetLen } from "./shipMarker";
import { GOD_SYMBOL_TARGET_PX, godViewSymbolScale } from "./sceneUtils";
import type { PlaybackExportPhase } from "./playbackExport";
import { t as i18nT } from "@/i18n";
/** Upper bound on how long an export waits for the replay's one-shot
 *  roster-stats batch before its first frame. The batch resolves only when
 *  the WHOLE roster (and any per-ship lists the configured columns need)
 *  has answered, which a cold replay view can take well past the old 5 s
 *  poll; a provider that never answers must still not strand the take, so
 *  the await is raced against this and the clip keeps its honest dashes. */
export const EXPORT_STATS_WAIT_MS = 20_000;

/** Hard cap on the export's medal-feed warm-up (the composition lookup).
 *  The batch has no cancellation channel of its own, so a hostile/slow
 *  provider may only ever cost this long before the feed proceeds — the
 *  clip then paints the seals it has (or none) instead of stranding the
 *  take on a lookup. */
export const EXPORT_FEED_WAIT_MS = 15_000;

/** Bounded drain of the 3D take's ship hulls (the models phase). The scene
 *  installs a cone first and swaps the GLB in when it lands; a clip
 *  rendered before that bakes placeholders into every frame, so the export
 *  waits — but never forever: a hull whose GLB is missing renders as the
 *  scene's own stand-in, exactly as the live view does. */
export const EXPORT_MODEL_WAIT_MS = 60_000;
/** ...and a model that stops ARRIVING ends the wait early: a failed/hung
 *  load (no model pack installed, a dead mount) must not hold the take for
 *  the full cap when nothing is coming. */
export const EXPORT_MODEL_STALL_MS = 8_000;
/** How often the models phase re-reads the scene's counts. */
export const EXPORT_MODEL_POLL_MS = 150;

/** The export card's phase: the renderer's own coarse phases plus the
 *  caller's final file-write stage. `feed` and `models` run BEFORE the
 *  encode loop and report no percentage — the card shows their label over
 *  an indeterminate bar instead of freezing at 0% · 0/N while the feed is
 *  assembled and the 3D hulls load. */
export type ExportCardPhase = PlaybackExportPhase | "save";

/** One reading of the 3D scene's hull state. `loaded` = markers wearing
 *  their real GLB (or a pooled stand-in); `total` = every ship marker the
 *  scene built; `pending` = the subset still in flight (not loaded AND not
 *  already parked in the map's modelWaiters — a waiter can only resolve
 *  when some OTHER hull's load finishes, so it is not work the export can
 *  wait on). */
export interface ShipModelProgress {
  loaded: number;
  total: number;
  pending: number;
}

/** The card's live readout for one phase: the meta line and the bar fill
 *  (null = indeterminate). Only the frame loop has a percentage; the
 *  pre-render stages and the encoder flush / file write are label-only.
 *  Kept module-level and pure (bar the i18n lookup) so the phase ladder
 *  feed → models (3D hulls) → render → finalize → save is unit-tested. */
export function exportCardReadout(
  phase: ExportCardPhase,
  counts: { done: number; total: number },
  models: { loaded: number; total: number } | null = null,
): { meta: string; progress: number | null } {
  if (phase === "feed") {
    return { meta: i18nT("replay.export.phaseFeed"), progress: null };
  }
  if (phase === "models") {
    return {
      meta:
        models && models.total > 0
          ? i18nT("replay.export.phaseModelsCount", {
              done: models.loaded,
              total: models.total,
            })
          : i18nT("replay.export.phaseModels"),
      progress: null,
    };
  }
  if (phase === "finalize") {
    return { meta: i18nT("replay.export.phaseFinalize"), progress: null };
  }
  if (phase === "save") {
    return { meta: i18nT("replay.export.phaseSave"), progress: null };
  }
  const { done, total } = counts;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return { meta: `${pct}% · ${done}/${total}`, progress: pct };
}

/** Which phase follows the feed assembly. Only the 3D take needs the hull
 *  wait (its map layer is the live scene); the 2D take's layer is the same
 *  painter every frame, and a fully-loaded scene skips the wait too. */
export function exportPhaseAfterFeed(
  view: "2d" | "3d",
  models: ShipModelProgress | null,
): "models" | "render" {
  if (view !== "3d" || !models) return "render";
  // `pending` (in-flight loads), NOT `total - loaded`: a hull whose GLB is
  // missing never resolves, and waiting on it would stall the take for the
  // whole cap on every export.
  return models.pending > 0 ? "models" : "render";
}

/** Await one pre-render step while honouring the export's cancel token and
 *  a hard cap. The roster batch / composition lookup have no cancel
 *  channel of their own, so a cancel stops WAITING on them instead of
 *  abandoning them (the token is polled); a step that never settles costs
 *  at most `capMs`. A rejected step resolves "done" — a failed warm-up
 *  keeps the clip's honest dashes, exactly as before. */
export function awaitExportStep(
  work: Promise<unknown>,
  token: { cancelled: boolean },
  capMs: number,
  pollMs = 100,
): Promise<"done" | "cancelled" | "timeout"> {
  return new Promise((resolve) => {
    let settled = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    let cap: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: "done" | "cancelled" | "timeout"): void => {
      if (settled) return;
      settled = true;
      if (poll !== undefined) clearInterval(poll);
      if (cap !== undefined) clearTimeout(cap);
      resolve(result);
    };
    poll = setInterval(() => {
      if (token.cancelled) finish("cancelled");
    }, pollMs);
    cap = setTimeout(() => finish("timeout"), capMs);
    void work.then(
      () => finish("done"),
      () => finish("done"),
    );
  });
}

/** The marker's own XZ footprint in scene units — the basis the god view's
 *  symbol scale divides its target screen length by.
 *
 *  Measured in MARKER-LOCAL space (each geometry child's matrix relative to
 *  the marker's own), so the hull's position/yaw at take start can never
 *  inflate or shrink the cached length, and nothing about the live transform
 *  is touched. Every geometry child counts: the installed GLB, or — on a hull
 *  whose model never arrived — the class-scaled hull outline + cone/dot
 *  placeholder, which are laid out at the same true class length (so the
 *  fallback marker gets the same symbol treatment from its own extent). */
function markerSymbolWorldLength(marker: THREE.Group): number {
  marker.updateWorldMatrix(true, true);
  const inverse = new THREE.Matrix4().copy(marker.matrixWorld).invert();
  const local = new THREE.Matrix4();
  const box = new THREE.Box3();
  const part = new THREE.Box3();
  marker.traverse((child) => {
    const geometry = (child as THREE.Mesh).geometry as
      | THREE.BufferGeometry
      | undefined;
    if (!geometry) return;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    if (!geometry.boundingBox) return;
    part
      .copy(geometry.boundingBox)
      .applyMatrix4(local.multiplyMatrices(inverse, child.matrixWorld));
    box.union(part);
  });
  const size = box.isEmpty() ? null : box.getSize(new THREE.Vector3());
  const length = size ? Math.max(size.x, size.z) : 0;
  if (Number.isFinite(length) && length > 1e-3) return length;
  // Unmeasurable marker (no geometry): fall back to the class table the
  // placeholder art is built from, which keeps the division finite.
  return shipClassTargetLen(marker.userData.type as string | null);
}

/** Export-only symbol scaling for the 3D god view (sceneUtils.
 *  godViewSymbolScale): the fixed full-map camera turns a true-scale hull
 *  into a ~2 px sliver, so the take draws each hull as a TACTICAL-MAP SYMBOL
 *  whose longest world dimension holds a constant screen length — the label
 *  cards are already screen-constant, and a 56 px symbol under their 92 px
 *  width keeps the card strictly dominant, as in the live view.
 *
 *  The markers are the LIVE scene's own objects (the clip renders the replay
 *  scene itself, not a copy), so a symbol scale may never outlive its one
 *  render: `apply` only scales the markers for the coming render, `restore`
 *  puts every touched marker back to its take-start scale, and `dispose` —
 *  the take's finally, cancellation and exception paths included — restores
 *  anything still outstanding and drops the cached extents.
 *
 *  The extents are measured ONCE at take start (after the hull-model wait, so
 *  every installed GLB is in place) and cached per marker: the per-frame work
 *  is then one distance and one multiply per hull. */
export class GodViewSymbolScale {
  /** Cached marker footprint in scene units. */
  private readonly lengths = new Map<THREE.Group, number>();
  /** The live scale each marker had at take start. */
  private readonly originals = new Map<THREE.Group, THREE.Vector3>();
  /** Markers scaled for the current frame's render. */
  private readonly applied: THREE.Group[] = [];
  private readonly tmp = new THREE.Vector3();

  constructor(markers: readonly THREE.Group[]) {
    for (const marker of markers) {
      this.lengths.set(marker, markerSymbolWorldLength(marker));
      this.originals.set(marker, marker.scale.clone());
    }
  }

  /** Apply one export frame's symbol scales for `camera` (`bufferWidth` is
   *  the logical map square the target length is measured against). */
  apply(camera: THREE.PerspectiveCamera, bufferWidth: number): void {
    // A previous restore normally ran in the render's finally; run it again
    // so a throw between the two can never compound the scaling.
    this.restore();
    for (const [marker, length] of this.lengths) {
      const distance = camera.position.distanceTo(
        this.tmp.copy(marker.position),
      );
      marker.scale.setScalar(
        godViewSymbolScale(
          distance,
          camera.fov,
          GOD_SYMBOL_TARGET_PX,
          bufferWidth,
          length,
        ),
      );
      this.applied.push(marker);
    }
  }

  /** Put every touched marker back to the scale it had at take start. */
  restore(): void {
    for (const marker of this.applied) {
      const original = this.originals.get(marker);
      if (original) marker.scale.copy(original);
    }
    this.applied.length = 0;
  }

  /** Take end: restore everything outstanding, then drop the cache. */
  dispose(): void {
    this.restore();
    this.lengths.clear();
    this.originals.clear();
  }
}

/** Format the replay header's `YYYYMMDD[_HHMMSS]` date-time as the clip
 *  header's "YYYY-MM-DD HH:MM" start stamp. Returns null when the field is
 *  absent or unparseable (the clip then omits the line instead of printing
 *  a raw filename fragment). Same rendering as the replay list card's
 *  timestamp (ReplayView.formatDateTime, which is page-scoped). */
export function replayStampLabel(dt: string | null): string | null {
  if (!dt) return null;
  const m = dt.match(/^(\d{4})(\d{2})(\d{2})(?:_(\d{2})(\d{2})\d{2})?$/);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}${m[4] ? ` ${m[4]}:${m[5]}` : ""}`;
}
