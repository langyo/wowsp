import {
  defineComponent,
  computed,
  getCurrentInstance,
  onBeforeUnmount,
  nextTick,
  onMounted,
  ref,
  shallowRef,
  watch,
} from "vue";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { mergeVertices } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { computeSmoothNormals } from "@/features/holographic/smoothNormals";
import { pruneModelDebris } from "@/features/holographic/debrisPrune";
import { healAntennaGaps } from "@/features/holographic/antennaHeal";
import { deinterleaveGeometry } from "@/features/holographic/deinterleave";
import { Pause, Play, RotateCcw, X, ChevronDown, Plane } from "@lucide/vue";

import { HkScrollContainer, HkSelectPanel, HkSpinner, HkTabs, useBreakpoint, useToast } from "@celestia-island/hikari";
import { readStageThemeMode, useImage, watchStageThemeMode, type StageThemeMode } from "@wowsp/holo";
import { asModelChainError, isModelPackReady, initModelPack, shipModelUrlCandidates, shipArmorUrlCandidates, resolveFallbackModel, resolvePlaneModelUrl, loadGlbModel, type ShipModelSpec } from "@/features/holographic/modelLoader";
import { api } from "@/api";
import { makeHoloMaterial as sharedMakeHoloMaterial, makeHoloDepthMaterial, tickHoloUniforms, type HoloShaderMaterial, type HoloUniforms } from "@/features/holographic/holoShader";
import { applyStageLook, colorForCategory, categoryBase, WEAPON_NAMES, HOLO_BASE_ALPHA } from "@/features/holographic/stageLook";
import { useAppliedDpiScale } from "@/theme/dpiPrefs";
import ErrorCard from "@/components/base/ErrorCard";
import { useEncyclopediaStore } from "@/stores/encyclopedia";
import { isResPackCancelledError, useCacheStore } from "@/stores/cache";
import { useUpdaterStore } from "@/stores/updater";
import { isMobileApp } from "@/utils/platform";
import { useRouter } from "vue-router";
import { resolveShipImage } from "@/utils/shipImages";
import { t, i18n } from "@/i18n";
import type { ShipInfo } from "@/api";
import {
  groupPlaneModelOptions,
  showsVersionTag,
  type PlaneConfigRank,
  type PlaneModelOption,
} from "./shipSquadrons";
import PlaneModelMenu from "./PlaneModelMenu";
import "./ShipStage.scss";

/** Armor-zone data fed from GameParams via the parent. */
export interface ArmorZone {
  name: string;       /** "citadel", "mainBelt", "deck", "bow", "stern", … */
  thickness: number;  /** mm — 0 if unknown */
}

/**
 * Holographic ship viewer — the big interactive 3D stage at the top of the
 * ship detail modal.
 *
 * Replaces the old inline `init3dViewer` (fixed 150px, no interaction). This
 * stage renders the ship as a glass-projection hologram — a translucent
 * category-tinted shell with a Fresnel silhouette rim, stacked slice lines,
 * scanlines and a climbing sweep band (palette + gains live in
 * `features/holographic/stageLook.ts`) — and is fully orbit-controlled:
 * left-drag to rotate, wheel to zoom, right-drag to pan. Auto-rotates gently
 * until the user grabs it.
 *
 * `focusZone(zone)` flies the camera to a preset view of a ship region
 * (bow / midship / stern / deck / waterline), used by the WeaponBar to focus
 * a weapon module. The transition is a hand-rolled eased tween (no GSAP).
 *
 * The ship GLB is resolved via `shipModelUrlCandidates`, an ordered chain
 * (ship_models index → baseName → display name → offline-DB English name →
 * CLR-suffix-stripped base, then the tier/nation/type substitute hull) that
 * `loadGlbModel` walks until one candidate loads — so ARP/AZUR/Black
 * variants reuse their base ship's model via the skin→base redirect in
 * `ship_models.json`, and Lesta "CLR" clones land on their base hull.
 */

/** Ship regions the camera can focus on (relative to model bbox). */
export type FocusZone = "default" | "bow" | "midship" | "stern" | "deck" | "waterline";

// ── Armor thickness scale ────────────────────────────────────────────────
// Mirrors the exporter's ARMOR_COLOR_SCALE (game-assets gltf_export.rs) —
// the authoritative table baked into the *_armor.glb vertex colors. Each
// entry: (maxThickness_mm, r, g, b); assignment uses bisect_left.
const ARMOR_SCALE: [number, number, number, number][] = [
  [14,  110, 209, 176], // teal
  [16,  149, 210, 127], // light green
  [24,  170, 201, 102], // yellow-green
  [26,  192, 193,  80], // olive
  [28,  226, 195,  62], // gold
  [33,  225, 171,  54], // orange-gold
  [75,  227, 144,  49], // orange
  [160, 230, 115,  49], // dark orange
  [399, 220,  78,  48], // red-orange
  [999, 185,  47,  48], // dark red
];
const ARMOR_UNKNOWN_COLOR = 0xcccccc; // light grey for unknown thickness

function armorColor(mm: number): number {
  if (mm <= 0) return ARMOR_UNKNOWN_COLOR;
  const [r, g, b] = ARMOR_SCALE.find(([bp]) => mm <= bp) ?? ARMOR_SCALE[ARMOR_SCALE.length - 1];
  return (r << 16) | (g << 8) | b;
}

/** Legend rows for the color axis — one per bucket, evenly divided. */
const ARMOR_LEGEND = ARMOR_SCALE.map(([max, r, g, b], i) => {
  const min = i === 0 ? null : ARMOR_SCALE[i - 1][0];
  const hex = (r << 16) | (g << 8) | b;
  return {
    hex,
    css: legendCss(hex),
    label: min == null ? `≤ ${max}` : i === ARMOR_SCALE.length - 1 ? `${min}+` : `${min} – ${max}`,
    range: `${min ?? 1} – ${max} mm`,
  };
});

/** CSS color matching how a baked vertex color RENDERS: three treats vertex
 *  colors as linear-sRGB and the renderer encodes output to sRGB, so raw
 *  palette values would read visibly darker than the plates on screen. */
function legendCss(hex: number): string {
  const ch = (c: number) => {
    const v = c / 255;
    const enc = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
    return Math.round(255 * enc);
  };
  return `rgb(${ch((hex >> 16) & 255)} ${ch((hex >> 8) & 255)} ${ch(hex & 255)})`;
}

/** Bucket index (into ARMOR_SCALE) for a baked 0xRRGGBB vertex color. */
const armorBucketByRgb = new Map<number, number>(ARMOR_LEGEND.map((s, i) => [s.hex, i]));
/** Sentinel bucket for plates with no game thickness (exporter bakes them
 *  light grey) — kept out of the legend and not class-hideable. */
const ARMOR_BUCKET_UNKNOWN = 0xffff;
function armorBucketForRgb(rgb: number): number {
  if (rgb === ARMOR_UNKNOWN_COLOR) return ARMOR_BUCKET_UNKNOWN;
  const hit = armorBucketByRgb.get(rgb);
  if (hit != null) return hit;
  // Off-palette color: nearest bucket by channel distance.
  const r = (rgb >> 16) & 255, g = (rgb >> 8) & 255, b = rgb & 255;
  let best = ARMOR_LEGEND.length - 1;
  let bestD = Infinity;
  ARMOR_LEGEND.forEach((s, i) => {
    const d = (((s.hex >> 16) & 255) - r) ** 2 + (((s.hex >> 8) & 255) - g) ** 2 + ((s.hex & 255) - b) ** 2;
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

/** Invisible depth anchor shared by every holographic mesh: colorWrite off,
 *  so it renders in the opaque queue first and only fills the depth buffer.
 *  The transparent holo pass then depth-tests against it. It MUST share the
 *  holo material's vertex shader — a different vertex pipeline (e.g. a
 *  MeshBasicMaterial's CPU-premultiplied modelViewMatrix) rounds depth
 *  differently, and the depth test then rejects arbitrary whole triangles
 *  ("half the hull missing"). See makeHoloDepthMaterial. */
const ShipStageDepthMaterial = makeHoloDepthMaterial();

/** userData bookkeeping written onto armor overlay meshes. */
interface ArmorMeshUserData {
  /** Heuristic zone boxes: raw zone name ("deck"). */
  zone?: string;
  /** Heuristic zone boxes: zone thickness in mm (0 if unknown). */
  thickness?: number;
  /** Baked GLBs: draw-group slot → ARMOR_SCALE bucket index. */
  armorBuckets?: number[];
  /** Baked GLBs: triangle index → bucket index (raycast lookup). */
  armorTriBucket?: Uint16Array;
  /** Heuristic zone boxes: stable key ("z:deck"). */
  armorZoneKey?: string;
  /** Material(s) to restore on un-hide. */
  armorBaseMat?: THREE.Material | THREE.Material[];
}

/** Shared "hidden" look for armor parts toggled off (grey ghost). */
const armorHiddenMat = new THREE.MeshBasicMaterial({
  color: 0x9aa3ae,
  side: THREE.DoubleSide,
  transparent: true,
  opacity: 0.22,
  depthWrite: false,
});

/** Regroup a baked armor mesh's triangles by thickness bucket: the index
 *  buffer is reordered bucket-ascending and one draw group (material slot)
 *  is declared per bucket, so each thickness class can be swapped to the
 *  hidden material independently. Returns the raycast/lookup tables. */
function splitArmorMeshByBucket(
  mesh: THREE.Mesh,
): { triBucket: Uint16Array; buckets: number[] } | null {
  const geo = mesh.geometry;
  const color = geo.getAttribute("color");
  const index = geo.getIndex();
  if (!color || !index || index.count % 3 !== 0) return null;

  const triCount = index.count / 3;
  const triBucket = new Uint16Array(triCount);
  const bucketSet = new Set<number>();
  for (let f = 0; f < triCount; f++) {
    const v = index.getX(f * 3);
    const rgb =
      (Math.round(color.getX(v) * 255) << 16) |
      (Math.round(color.getY(v) * 255) << 8) |
      Math.round(color.getZ(v) * 255);
    const bucket = armorBucketForRgb(rgb);
    triBucket[f] = bucket;
    bucketSet.add(bucket);
  }

  const buckets = [...bucketSet].sort((a, b) => a - b);
  const counts = new Map<number, number>();
  for (const bucket of triBucket) counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  const slotOf = new Map<number, number>(buckets.map((b, i) => [b, i]));
  // Per-slot write cursors and group start offsets.
  const cursor = buckets.map(() => 0);
  const startAt: number[] = [];
  let acc = 0;
  for (const b of buckets) { startAt.push(acc); acc += counts.get(b) ?? 0; }

  const srcIndex = index;
  // Reorder the index buffer bucket-ascending; the per-triangle bucket table
  // must be reordered alongside it so raycast faceIndex (which addresses the
  // NEW triangle order) maps back to the right class.
  const newTriBucket = new Uint16Array(triCount);
  const newIndex = new (srcIndex.array.constructor as new (n: number) => typeof srcIndex.array)(srcIndex.count);
  for (let f = 0; f < triCount; f++) {
    const slot = slotOf.get(triBucket[f])!;
    const w = startAt[slot] + cursor[slot]++;
    newTriBucket[w] = triBucket[f];
    newIndex[w * 3] = srcIndex.getX(f * 3);
    newIndex[w * 3 + 1] = srcIndex.getX(f * 3 + 1);
    newIndex[w * 3 + 2] = srcIndex.getX(f * 3 + 2);
  }
  // Release the replaced index's GPU buffer (geometry.dispose only frees the
  // CURRENT index attribute, so the old one would leak across rebuilds).
  srcIndex.dispose();
  geo.setIndex(new THREE.BufferAttribute(newIndex, 1));
  geo.clearGroups();
  for (let i = 0; i < buckets.length; i++) {
    geo.addGroup(startAt[i] * 3, (counts.get(buckets[i]) ?? 0) * 3, i);
  }
  return { triBucket: newTriBucket, buckets };
}

export default defineComponent({
  name: "ShipStage",
  props: {
    ship: { type: Object as () => ShipInfo | null, required: true },
    armorZones: { type: Array as () => ArmorZone[], default: () => [] },
    waterlineDraft: { type: Number as () => number | null, default: null },
    /** Ships with embarked squadrons (carriers, hybrids like Kearsarge) the
     *  viewer can swap to. Empty for ships without squadrons — the model
     *  picker dropdown hides then. */
    planeModels: { type: Array as () => PlaneModelOption[], default: () => [] },
    /** Collapse the stage (water-table contexts open the modal with the
     *  hologram hidden): the canvas unmounts and only the control row —
     *  3D/2D toggle + this visibility switch — remains. */
    hidden: { type: Boolean, default: false },
  },
  emits: {
    // Underscore param keeps the payload type in Vue's TSX inference while
    // satisfying the unused-param lint.
    "update:hidden": (_v: boolean) => true,
    /** The staged model changed ("hull" or an airframe stem). Every change
     *  surfaces here — picker clicks, the ship-switch reset and the
     *  scene-dispose reset — so the parent's spec cards can follow. */
    "update:modelSelection": (_v: string) => true,
    /** The stage's current view mode. Emitted immediately on mount (so the
     *  parent starts in sync with the portable-forced "2d" default) and on
     *  every 2D/3D toggle. */
    "update:viewMode": (_v: "2d" | "3d") => true,
  },
  // `focusZone` is stashed on the instance from inside setup() and surfaced
  // here via `exposed` so parents can call stageRef.value?.focusZone(...).
  // (setup() returns a render fn, not a state object, so this is the route.)
  exposed: {} as { focusZone?: (zone: FocusZone) => void },
  setup(props, { emit }) {
    const inst = getCurrentInstance();
    const toast = useToast();
    const cacheStore = useCacheStore();
    const updater = useUpdaterStore();
    const containerRef = ref<HTMLElement | null>(null);
    // The portable (便捷版) build has no 3D: default to the 2D portrait so
    // no scene is ever initialized, and (below) a late-flipping portable
    // probe still tears a live one down. setViewMode blocks the way back.
    const viewMode = ref<"2d" | "3d">(updater.portable ? "2d" : "3d");
    const loading = ref(false);
    /** Any async stage load (hull or airframe). A counter, so concurrent
     *  loads keep the spinner up until the LAST one settles. */
    let busyCount = 0;
    function busyStart() {
      busyCount++;
      loading.value = true;
    }
    function busyEnd() {
      busyCount = Math.max(0, busyCount - 1);
      if (busyCount === 0) loading.value = false;
    }
    /** Set while the model pack downloads after a 3D toggle on a lite install. */
    const modelPackDownloading = ref(false);
    const errorMsg = ref<string | null>(null);
    /** Friendly presentation for a MISSING model — every candidate file
     *  proved absent from the pack (the chain error says so structurally).
     *  The card then shows a localized situation line plus the compact
     *  file list in the JSON tree, instead of the raw percent-encoded
     *  fetch-chain sentence (2026-11 user direction); null = raw error. */
    const missingModelError = ref<string[] | null>(null);
  // Resource-jump affordance for the phone error overlay (see the error
  // card's actionLabel): lands on the resource downloads.
  const router = useRouter();
    /** Whether a baked 3D model resolves for this ship. */
    const hasModel = ref(true);

    // Three.js state (kept in shallowRefs / closure vars; not reactive).
    const scene = shallowRef<THREE.Scene | null>(null);
    const camera = shallowRef<THREE.PerspectiveCamera | null>(null);
    const renderer = shallowRef<THREE.WebGLRenderer | null>(null);
    const controls = shallowRef<OrbitControls | null>(null);
    const modelGroup = shallowRef<THREE.Group | null>(null);
    /** Uniforms for the animated holographic shader (time + scan offset). */
    const uniforms = shallowRef<HoloUniforms | null>(null);
    /** Bounding box of the loaded model (for focus-zone camera placement). */
    const modelBox = shallowRef<THREE.Box3 | null>(null);
    /** Armor-zone overlay group (visible when showArmor is true). */
    const armorGroup = shallowRef<THREE.Group | null>(null);
    const showArmor = ref(false);
    // Layout-aware gesture hint: the desktop hint names mouse-only affordances
    // (scroll zoom, right-drag pan) — touch users get the touch wording.
    const { isMobile } = useBreakpoint();
    /** Generation token for syncArmorOverlay: the async GLB load must not
     *  commit state if a newer sync (or a teardown) superseded it. */
    let armorSyncGen = 0;
    let gridRef: THREE.GridHelper | null = null;
    /** Shared normalization frame of the loaded visual model. Baked visual
     *  GLBs keep the game's own model space, whose origin plane IS the
     *  waterline (keel depth reads back the real draft across hulls), so the
     *  normalized scene keeps native Y=0 at world Y=0. The armor overlay and
     *  the waterline plane both lock onto this frame — centering each model's
     *  own bbox instead is what made holo ↔ armor toggling shift the hull. */
    const normScale = shallowRef(1);
    /** Hull length (Z extent) of the visual model in native units. */
    const normLenZ = shallowRef(200);
    /** World Y of the keel after normalization (waterline sits at 0). */
    const hullMinY = shallowRef(-25);
    /** Normalized bounding box of the HULL (vs. modelBox, which tracks
     *  whatever is staged — hull or airframe). */
    const hullBox = shallowRef<THREE.Box3 | null>(null);
    /** Currently staged model: "hull" or a baked plane GLB stem ("PAAB002").
     *  Resets to the hull whenever the scene rebuilds (2D↔3D, hide, ship
     *  switch) — same per-session semantics as showArmor. */
    const modelSelection = ref<string>("hull");
    // Mirror every selection change (picker click, ship-switch reset,
    // scene-dispose reset) to the parent — it swaps the ship detail's spec
    // cards between the hull and the staged airframe off this event. The ref
    // stays the source of truth; the parent only observes. Immediate so a
    // fresh mount (always the hull, empty planeCache) resyncs the parent:
    // a stage torn down by unmount — e.g. the Skill-tab round trip — drops
    // its disposeScene reset emit with the component scope, leaving the
    // parent on a stale airframe.
    watch(modelSelection, (v) => emit("update:modelSelection", v), { immediate: true });
    // Surface the stage's view mode to the parent (immediate: the portable
    // build's forced "2d" default must reach it before the first paint) so
    // the aircraft hint can point at a control that is actually rendered.
    watch(viewMode, (v) => emit("update:viewMode", v), { immediate: true });
    const modelPickOpen = ref(false);
    const modelPickRef = ref<HTMLElement | null>(null);
    /** Loaded airframes, kept mounted (visible=false) so toggling back is
     *  instant; disposed with the scene / on ship switch. */
    const planeCache = new Map<string, { group: THREE.Group; box: THREE.Box3 }>();
    /** In-flight plane GLB loads (stem → promise) so re-picking the same
     *  entry can't kick off a second fetch. */
    const planeLoads = new Map<string, Promise<void>>();

    // 2D fallback portrait: tracked via the shared useImage hook so a failed
    // CDN image lands in the same graceful noimg block as a missing one.
    const img2d = useImage(() =>
      props.ship ? resolveShipImage(props.ship.shipId, props.ship.images?.large) : null,
    );

    /** Whether the camera turntable is running. Single source of truth for the
     *  toolbar's play/pause button: OrbitControls' own "start" listener clears
     *  it when the user grabs the view, and a weapon focus parks it, so the
     *  icon always matches what the camera is actually doing. */
    const autoRotate = ref(true);
    function setAutoRotate(on: boolean) {
      autoRotate.value = on;
      const c = controls.value;
      if (c) c.autoRotate = on;
    }

    // No holo↔armor auto-cycle here. In a detail modal an unprompted flip
    // every ~15s reads as "the mode I picked reverted" — and while the armor
    // rebuild is in flight the toggle no longer matches the scene. Both modes
    // are strictly user-driven through the 全息/装甲 switch.

    /** Deep-dispose a detached group's geometries + materials. The shared
     *  depth-anchor material is module-level and outlives every group —
     *  disposing it here would force a shader recompile mid-session. */
    function disposeGroupDeep(g: THREE.Group) {
      g.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
        const mat = m.material as THREE.Material | THREE.Material[];
        if (Array.isArray(mat)) mat.forEach((x) => { if (x !== ShipStageDepthMaterial) x.dispose(); });
        else if (mat && mat !== ShipStageDepthMaterial) mat.dispose();
      });
    }

    function disposeArmorScene() {
      // Any in-flight sync is now stale — including the "armour off" path,
      // where a late GLB load must not commit against showArmor=false.
      armorSyncGen++;
      const g = armorGroup.value;
      const sc = scene.value;
      if (g && sc) sc.remove(g);
      if (g) disposeGroupDeep(g);
      armorGroup.value = null;
      armorReady.value = false;
      // Restore main model visibility.
      const model = modelGroup.value;
      if (model) {
        model.visible = true;
        model.traverse((c) => ((c as THREE.Mesh).visible = true));
      }
    }

    async function syncArmorOverlay() {
      const sc = scene.value;
      const model = modelGroup.value;
      if (!showArmor.value || !sc || !model) {
        disposeArmorScene();
        return;
      }
      // Build a fresh armour-scene group: uniform-dark hull clones,
      // coloured armour boxes, and a waterline plane. disposeArmorScene
      // bumps the generation (invalidating any in-flight sync); claim the
      // NEW generation after it.
      disposeArmorScene();
      const gen = ++armorSyncGen;

      // Hide the main model — the armour group replaces it visually.
      model.visible = false;

      const armorSc = new THREE.Group();
      armorSc.name = "armor-scene";

      // Load the pre-baked armor GLB (per-vertex coloured from game data) —
      // walked as a candidate chain like the hull, so a stem the pack lacks
      // falls through to the next candidate before the heuristic plates.
      if (props.ship) {
        const armorUrls = shipArmorUrlCandidates(props.ship.shipId);
        if (armorUrls.length > 0) {
          try {
            const armorModel = await loadGlbModel(armorUrls);
            // Superseded mid-load (toggle / rebuild / teardown): the newer
            // sync owns the scene — drop this load, touching nothing.
            if (gen !== armorSyncGen) {
              armorModel.traverse((child) => {
                const mesh = child as THREE.Mesh;
                if (mesh.isMesh) mesh.geometry?.dispose();
              });
              return;
            }
            if (armorModel) {
              armorModel.traverse((child) => {
                const mesh = child as THREE.Mesh;
                if (mesh.isMesh) {
                  const geo = mesh.geometry;
                  const mat = new THREE.MeshBasicMaterial({
                    vertexColors: (geo.getAttribute('color') != null),
                    side: THREE.DoubleSide,
                    transparent: true,
                    opacity: 0.85,
                    // Opaque-like compositing: nearer plates must occlude
                    // farther ones (the game's own armor view does the same).
                    // With depthWrite off, every interior face blends through
                    // and the wash of summed layers hides the real thickness.
                    depthWrite: true,
                  });
                  mesh.material = mat;
                  mesh.renderOrder = 1;
                  // Split the mesh into thickness classes so each bucket can
                  // be hidden independently (and hit-tested via raycast).
                  const split = splitArmorMeshByBucket(mesh);
                  if (split) {
                    const ud = mesh.userData as ArmorMeshUserData;
                    ud.armorBuckets = split.buckets;
                    ud.armorTriBucket = split.triBucket;
                    ud.armorBaseMat = mat;
                    mesh.material = split.buckets.map(() => mat);
                  }
                  // Armor GLBs come from game-assets in the game's own
                  // orientation (bow at -Z), while visual GLBs from
                  // wows-gltf-exporter face bow at +Z — rotate 180° about Y so
                  // the two models face the same way. The rotation must live
                  // on the mesh node: the reparent below keeps only the local
                  // transform, and any group-level transform would be dropped.
                  mesh.rotation.y = Math.PI;
                  armorSc.add(mesh);
                }
              });
              // Lock the armor shell into the visual model's normalized frame
              // (hull on a 200-unit length, waterline at world Y=0). Both
              // shells span the whole hull, so scaling by HULL LENGTH is the
              // one axis that matches 1:1; the keel is then lined up with the
              // visual model's lowest point. Centering the armor bbox on the
              // origin (the old behavior) parked the hull at a
              // mast-height-dependent height — the holo ↔ armor jump.
              const box = new THREE.Box3().setFromObject(armorSc);
              const size = box.getSize(new THREE.Vector3());
              const armorLen = Math.max(size.z, 1);
              const scale = (normScale.value * normLenZ.value) / armorLen;
              armorSc.scale.setScalar(scale);
              const center = box.getCenter(new THREE.Vector3());
              armorSc.position.set(
                -center.x * scale,
                hullMinY.value - box.min.y * scale,
                -center.z * scale,
              );
            }
          } catch { /* fall back to heuristic */ }
        }
      }

      // Fall back: hull clones + heuristic plates if no armor GLB.
      if (armorSc.children.length === 0) {

      // Clone hull meshes with a uniform dark material.
      const hullNames = new Set(["hull_body","hull_bow","hull_mid","hull_stern","deck_house","funnel","superstructure"]);
      const sections = new Map<string, THREE.Box3>();
      const cloneMat = new THREE.MeshBasicMaterial({
        color: 0x0d4a6a, transparent: true, opacity: 0.55, depthWrite: false, side: THREE.DoubleSide,
      });
      let cloneCount = 0;
      model.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (!mesh.isMesh || !hullNames.has(mesh.name)) return;
        mesh.updateWorldMatrix(true, false);
        const clone = new THREE.Mesh(mesh.geometry, cloneMat);
        clone.position.copy(mesh.getWorldPosition(new THREE.Vector3()));
        clone.quaternion.copy(mesh.getWorldQuaternion(new THREE.Quaternion()));
        clone.scale.copy(mesh.getWorldScale(new THREE.Vector3()));
        clone.renderOrder = -1;
        armorSc.add(clone);
        cloneCount++;
        // Accumulate section bounding boxes.
        let b = sections.get(mesh.name);
        if (!b) { b = new THREE.Box3(); sections.set(mesh.name, b); }
        mesh.geometry.computeBoundingBox();
        const mb = new THREE.Box3().setFromObject(mesh);
        b.expandByPoint(mb.min).expandByPoint(mb.max);
      });
      if (import.meta.env.DEV) console.log("[armor] cloned", cloneCount, "hull meshes, sections:", [...sections.keys()]);

      // Armour zone boxes.
      const boxes = buildArmorOverlay(sections, props.armorZones ?? []);
      if (import.meta.env.DEV) console.log("[armor] boxes:", boxes ? boxes.children.length : "null", "zones:", props.armorZones?.map(z => `${z.name}=${z.thickness}mm`) ?? []);
      if (boxes) armorSc.add(boxes);
      } // end fallback block

      if (armorSc.children.length === 0) {
        // Nothing resolvable (no baked GLB, no zones): nothing to legend or pick.
        for (const key of hiddenArmorKeys.value) if (key.startsWith("z:")) hiddenArmorKeys.value.delete(key);
        armorReady.value = false;
        // ...and no class to solo, so drop any isolation the caller had on.
        soloBucket.value = null;
        // Keep the plain hologram visible instead of an empty stage.
        model.visible = true;
        return;
      }

      // Superseded while the fallback path built (or a newer rebuild started):
      // drop this group untouched.
      if (gen !== armorSyncGen) {
        disposeGroupDeep(armorSc);
        return;
      }

      sc.add(armorSc);
      armorGroup.value = armorSc;
      armorReady.value = true;
      // Re-apply the hide/solo state after the rebuild (rebuilds happen on a
      // manual holo↔armor switch and on ship-zone changes).
      applyArmorVisibility();
    }

    function setArmor(on: boolean) {
      if (showArmor.value === on) return;
      showArmor.value = on;
      syncArmorOverlay();
    }

    // ── Waterline plane toggle ────────────────────────────────────────────
    const showWaterline = ref(false);
    const waterlineGroup = shallowRef<THREE.Group | null>(null);
    /** DOM tag tracking the gauge line's midpoint. It is a plain HTML
     *  overlay (projected to screen px every frame), so its pixel size stays
     *  constant no matter how far the camera zooms — same treatment as the
     *  holographic map's point labels. */
    let waterlineLabel: HTMLElement | null = null;
    /** The gauge line's material — recolored in place on a live theme flip
     *  (the material itself dies with its group's deep dispose). */
    let waterlineGaugeMat: THREE.LineBasicMaterial | null = null;
    /** World-space point the label tracks (gauge line midpoint). */
    const _wlAnchor = new THREE.Vector3();
    const _wlScreen = new THREE.Vector3();

    /** Tear the waterline group down without rebuilding (label hidden too). */
    function clearWaterline() {
      const sc = scene.value;
      if (waterlineGroup.value && sc) {
        sc.remove(waterlineGroup.value);
        disposeGroupDeep(waterlineGroup.value);
        waterlineGroup.value = null;
      }
      if (waterlineLabel) waterlineLabel.style.display = "none";
      waterlineGaugeMat = null;
    }

    /** (Re)build the waterline group after the visual model normalizes: one
     *  big translucent purple slab slicing the hull at its native waterline,
     *  plus a midship gauge hairline down to the keel. World Y=0 anchors it,
     *  so both the holo hull and the armor shell read against the same
     *  plane. */
    function rebuildWaterline() {
      clearWaterline();
      const box = modelBox.value;
      if (!scene.value || !box) return;
      const keelY = box.min.y;
      const g = new THREE.Group();
      g.name = "waterline";
      g.visible = showWaterline.value;
      const plane = new THREE.Mesh(
        new THREE.PlaneGeometry(600, 600),
        new THREE.MeshBasicMaterial({
          color: 0xa855f7,
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.22,
          depthWrite: false,
        }),
      );
      plane.rotation.x = -Math.PI / 2;
      // Draw after the hull's transparent passes: the near half then composes
      // over the ship while the far half loses the depth test against the
      // hull's opaque depth anchors — a genuine "slice" rather than a sheet.
      plane.renderOrder = 2;
      g.add(plane);
      // Midship gauge: waterline → keel, depthTest off so it stays readable
      // straight through the hull. Lavender on the dark scene, deep purple on
      // the light one (same mode split the holo opacity uses — shared
      // stageTheme source, recolored live on flips via waterlineGaugeMat).
      const gauge = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(0, keelY, 0),
        ]),
        new THREE.LineBasicMaterial({
          color: WL_GAUGE[readStageThemeMode()],
          transparent: true,
          opacity: 0.9,
          depthTest: false,
        }),
      );
      waterlineGaugeMat = gauge.material as THREE.LineBasicMaterial;
      gauge.renderOrder = 10;
      g.add(gauge);
      _wlAnchor.set(0, keelY / 2, 0);
      scene.value!.add(g);
      waterlineGroup.value = g;
      if (waterlineLabel) waterlineLabel.style.display = showWaterline.value ? "block" : "none";
    }

    function toggleWaterline() {
      showWaterline.value = !showWaterline.value;
      if (waterlineGroup.value) {
        waterlineGroup.value.visible = showWaterline.value;
        // Only park the label once the group exists — before the model loads
        // it has no anchor yet and would hang at the canvas edge.
        if (waterlineLabel) waterlineLabel.style.display = showWaterline.value ? "block" : "none";
      }
    }

    function updateWaterlineLabelText() {
      if (!waterlineLabel) return;
      const draft = props.waterlineDraft;
      waterlineLabel.textContent = draft != null
        ? `${t("ships.detail.stage.draft")} ${draft.toFixed(1)} m`
        : `${t("ships.detail.stage.draft")} —`;
    }

    /** Project the gauge anchor to screen px for the HTML label. */
    function updateWaterlineLabel() {
      const el = waterlineLabel;
      const cam = camera.value;
      const g = waterlineGroup.value;
      if (!el || !cam || !g || !g.visible) return;
      _wlScreen.copy(_wlAnchor).project(cam);
      if (_wlScreen.z < 1) {
        el.style.display = "block";
        el.style.left = `${((_wlScreen.x * 0.5 + 0.5) * 100).toFixed(2)}%`;
        el.style.top = `${((-_wlScreen.y * 0.5 + 0.5) * 100).toFixed(2)}%`;
      } else {
        el.style.display = "none";
      }
    }

    watch(
      () => [props.waterlineDraft, i18n.global.locale.value] as const,
      () => updateWaterlineLabelText(),
    );

    watch(
      () => [props.armorZones?.length ?? 0, modelGroup.value != null] as const,
      () => { if (showArmor.value) syncArmorOverlay(); },
    );

    // ── Armor color axis + class isolation ────────────────────────────────
    /** Whether the armor overlay actually has content to show (baked GLB or
     *  heuristic zones) — gates the legend and the hidden-parts panel. */
    const armorReady = ref(false);
    /** Thickness classes / zone boxes currently toggled off. Keys: "b3"
     *  (ARMOR_SCALE bucket) or "z:deck" (heuristic zone box). Re-applied on
     *  every overlay rebuild; cleared on ship change and scene teardown. */
    const hiddenArmorKeys = ref<Set<string>>(new Set());
    /** Soloed thickness class ("只看该厚度"): clicking a legend swatch shows
     *  that class alone, clicking it again shows everything. Independent of
     *  the per-class hides above — both feed applyArmorVisibility(). */
    const soloBucket = ref<number | null>(null);

    const hiddenArmorChips = computed(() => {
      const chips: { key: string; label: string; css: string }[] = [];
      for (const key of hiddenArmorKeys.value) {
        const chip = resolveArmorChip(key);
        if (chip) chips.push(chip);
      }
      return chips;
    });
    /** The soloed class as a chip, so the state is visible and clearable next
     *  to the hidden ones (a solo has no entry in hiddenArmorKeys). */
    const soloChip = computed(() => {
      const i = soloBucket.value;
      const entry = i == null ? null : ARMOR_LEGEND[i];
      return entry ? { label: `${t("ships.detail.armor.solo")} ${entry.label}`, css: entry.css } : null;
    });
    /** Classes effectively hidden right now (explicit hides + solo's dump) —
     *  drives the restore button's count. */
    const armorHiddenCount = computed(
      () => hiddenArmorChips.value.length + (soloChip.value ? ARMOR_LEGEND.length - 1 : 0),
    );

    /** Chip metadata for a hidden-part key, derived from the legend table or
     *  the zone boxes currently in the overlay. */
    function resolveArmorChip(key: string): { key: string; label: string; css: string } | null {
      if (key.startsWith("b")) {
        const entry = ARMOR_LEGEND[Number(key.slice(1))];
        return entry ? { key, label: entry.label, css: entry.css } : null;
      }
      if (key.startsWith("z:")) {
        const zone = key.slice(2);
        let thickness = 0;
        armorGroup.value?.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh && (m.userData as ArmorMeshUserData).armorZoneKey === key) {
            thickness = (m.userData as { thickness?: number }).thickness ?? 0;
          }
        });
        const nameKey = `ships.detail.armor.zone.${zone}`;
        // Dynamic key paths blow up vue-i18n's schema inference — go through
        // plain signatures.
        const hasZone = (i18n.global.te as (k: string) => boolean)(nameKey);
        const label = hasZone ? (t as (k: string) => string)(nameKey) : zone;
        return { key, label, css: legendCss(armorColor(thickness)) };
      }
      return null;
    }

    /** Whether a class/zone renders greyed out: explicitly hidden, or excluded
     *  by the soloed thickness class. */
    function isArmorHidden(key: string, bucket: number): boolean {
      if (hiddenArmorKeys.value.has(key)) return true;
      return soloBucket.value != null && bucket !== soloBucket.value;
    }

    /** Push the current hide/solo state onto every armor mesh — the single
     *  place that decides what is grey, so a hide toggle and a solo can never
     *  disagree about a slot. Baked GLBs carry one material slot per thickness
     *  class; the heuristic fallback carries one mesh per zone box. */
    function applyArmorVisibility() {
      armorGroup.value?.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        const ud = mesh.userData as ArmorMeshUserData;
        if (ud.armorBuckets && Array.isArray(mesh.material)) {
          const mats = mesh.material as THREE.Material[];
          ud.armorBuckets.forEach((bucket, slot) => {
            mats[slot] = isArmorHidden(`b${bucket}`, bucket)
              ? armorHiddenMat
              : (ud.armorBaseMat as THREE.Material);
          });
        } else if (ud.armorZoneKey) {
          // Zone boxes have no draw-group slot: their thickness maps back to a
          // class so solo isolates them the same way.
          const bucket = armorBucketForRgb(armorColor(ud.thickness ?? 0));
          const hidden = isArmorHidden(ud.armorZoneKey, bucket);
          mesh.material = hidden ? armorHiddenMat : (ud.armorBaseMat as THREE.Material);
          // The highlight edges are children of the box — fade them with it.
          for (const child of mesh.children) {
            if ((child as THREE.LineSegments).isLineSegments) child.visible = !hidden;
          }
        }
      });
    }

    /** Click on a legend swatch: show only that thickness class; clicking the
     *  same swatch again (or 还原) brings every class back. */
    function toggleArmorSolo(index: number) {
      soloBucket.value = soloBucket.value === index ? null : index;
      applyArmorVisibility();
    }

    function toggleArmorPart(key: string) {
      const on = !hiddenArmorKeys.value.has(key);
      if (on) hiddenArmorKeys.value.add(key);
      else hiddenArmorKeys.value.delete(key);
      // New Set identity so the computed chip list re-runs.
      hiddenArmorKeys.value = new Set(hiddenArmorKeys.value);
      applyArmorVisibility();
    }

    function restoreArmorParts() {
      hiddenArmorKeys.value = new Set();
      soloBucket.value = null;
      applyArmorVisibility();
    }

    // ── Canvas picking (click to hide, hover cursor) ──────────────────────
    const _raycaster = new THREE.Raycaster();
    const _ndc = new THREE.Vector2();

    /** Topmost armor part under the pointer, or null. */
    function pickArmorPart(clientX: number, clientY: number): string | null {
      const g = armorGroup.value;
      const cam = camera.value;
      const rnd = renderer.value;
      if (!g || !cam || !rnd) return null;
      const rect = rnd.domElement.getBoundingClientRect();
      _ndc.set(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1,
      );
      _raycaster.setFromCamera(_ndc, cam);
      const hits = _raycaster.intersectObjects(g.children, true);
      for (const hit of hits) {
        const mesh = hit.object as THREE.Mesh;
        if (!mesh.isMesh) continue;
        const ud = mesh.userData as ArmorMeshUserData;
        if (ud.armorTriBucket && hit.faceIndex != null) {
          const bucket = ud.armorTriBucket[hit.faceIndex];
          // No-thickness plates carry no legend color — let the pick fall
          // through to whatever is behind them.
          if (bucket === ARMOR_BUCKET_UNKNOWN) continue;
          return `b${bucket}`;
        }
        if (ud.armorZoneKey) return ud.armorZoneKey;
      }
      return null;
    }

    // Click-vs-drag: OrbitControls consumes drags, so only treat a press /
    // release pair that stayed within a few pixels as a pick.
    let downAt: { x: number; y: number } | null = null;
    let hoverRaf = 0;

    function onCanvasPointerDown(e: PointerEvent) {
      downAt = { x: e.clientX, y: e.clientY };
    }

    function onCanvasPointerUp(e: PointerEvent) {
      const down = downAt;
      downAt = null;
      if (!down || !showArmor.value || e.button !== 0) return;
      if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
      const key = pickArmorPart(e.clientX, e.clientY);
      if (key) toggleArmorPart(key);
    }

    function onCanvasPointerMove(e: PointerEvent) {
      const rnd = renderer.value;
      if (!rnd) return;
      const setCursor = (c: string) => {
        if (rnd.domElement.style.cursor !== c) rnd.domElement.style.cursor = c;
      };
      if (!showArmor.value || e.buttons !== 0) {
        setCursor("");
        return;
      }
      if (hoverRaf) return;
      const { clientX, clientY } = e;
      hoverRaf = requestAnimationFrame(() => {
        hoverRaf = 0;
        setCursor(pickArmorPart(clientX, clientY) ? "pointer" : "");
      });
    }

    function detachCanvasListeners() {
      cancelAnimationFrame(hoverRaf);
      hoverRaf = 0;
      downAt = null;
      const dom = renderer.value?.domElement;
      if (dom) {
        dom.removeEventListener("pointerdown", onCanvasPointerDown);
        dom.removeEventListener("pointerup", onCanvasPointerUp);
        dom.removeEventListener("pointermove", onCanvasPointerMove);
      }
    }
    function buildArmorOverlay(
      hullSectionBoxes: Map<string, THREE.Box3>,
      zones: ArmorZone[],
    ): THREE.Group | null {
      if (!zones.length) return null;
      const group = new THREE.Group();
      group.name = "armor-overlay";
      group.renderOrder = 2;

      const bowBox = hullSectionBoxes.get("hull_bow");
      const midBox = hullSectionBoxes.get("hull_mid");
      const sternBox = hullSectionBoxes.get("hull_stern");
      if (!bowBox || !midBox || !sternBox) return null;

      // The ship model is oriented along Z (bow=+Z, stern=-Z).
      // Use Z as the length axis, X as beam (width), Y as height.
      const bowZ = bowBox.max.z;  // bow tip
      const sternZ = sternBox.min.z; // stern tip
      // Split points between sections along Z.
      const b2mSplit = (bowBox.min.z + midBox.max.z) * 0.5;
      const m2sSplit = (midBox.min.z + sternBox.max.z) * 0.5;
      const hullZLen = bowZ - sternZ;
      if (hullZLen <= 0) return null;

      // X / Y extents: envelope of all hull sections.
      const hullXMin = Math.min(bowBox.min.x, midBox.min.x, sternBox.min.x);
      const hullXMax = Math.max(bowBox.max.x, midBox.max.x, sternBox.max.x);
      const hullXLen = hullXMax - hullXMin;
      const hullXCtr = (hullXMin + hullXMax) * 0.5;
      const hullYMin = Math.min(bowBox.min.y, midBox.min.y, sternBox.min.y);
      const hullYMax = Math.max(bowBox.max.y, midBox.max.y, sternBox.max.y);
      const hullYLen = hullYMax - hullYMin;
      const hullYCtr = (hullYMin + hullYMax) * 0.5;

      const byName = new Map<string, number>();
      for (const z of zones) byName.set(z.name, z.thickness);

      // Z ratio: 0→stern, 1→bow.
      function zRel(zr: [number, number]): [number, number] {
        return [sternZ + hullZLen * zr[0], sternZ + hullZLen * zr[1]];
      }
      // X ratio:  centred around hullXCtr, positive→starboard.
      function xRel(xr: [number, number]): [number, number] {
        const half = hullXLen * 0.5;
        return [hullXCtr + half * xr[0], hullXCtr + half * xr[1]];
      }
      // Y ratio:  0→keel, 1→mast (hullYMin is keel).
      function yRel(yr: [number, number]): [number, number] {
        return [hullYMin + hullYLen * yr[0], hullYMin + hullYLen * yr[1]];
      }

      const b2mR = (b2mSplit - sternZ) / hullZLen;
      const m2sR = (m2sSplit - sternZ) / hullZLen;

      function add(
        zoneName: string,
        zr: [number, number], yr: [number, number], xr: [number, number],
      ) {
        const [z1, z2] = zRel(zr);
        const [y1, y2] = yRel(yr);
        const [x1, x2] = xRel(xr);
        const dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
        if (dx <= 0 || dy <= 0 || dz <= 0) return;
        const mm = byName.get(zoneName) ?? 0;
        const color = armorColor(mm);
        const geo = new THREE.BoxGeometry(dx, dy, dz);
        const mat = new THREE.MeshBasicMaterial({
          color, transparent: true, opacity: 0.28, depthWrite: false, side: THREE.DoubleSide,
        });
        const box = new THREE.Mesh(geo, mat);
        box.position.set(x1 + dx / 2, y1 + dy / 2, z1 + dz / 2);
        box.userData = { zone: zoneName, thickness: mm, armorZoneKey: `z:${zoneName}`, armorBaseMat: mat } satisfies ArmorMeshUserData;
        group.add(box);
        const edge = new THREE.EdgesGeometry(geo);
        const line = new THREE.LineSegments(
          edge,
          new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.55, depthTest: false }),
        );
        line.raycast = () => {};
        box.add(line);
      }

      // Stern section (Z: 0 → b2mR)
      add("stern",     [0.00, b2mR], [0.00, 0.40], [-1.0, 1.0]);
      add("sternBelt", [0.00, b2mR * 0.85], [0.04, 0.30], [-1.0, 1.0]);
      const PLATE_THICKNESS = 2.0; // thin shell, visible from any angle

      function addPlate(
        zoneName: string,
        width: number, height: number, depth: number,
        cx: number, cy: number, cz: number,
        rotY: number,
      ) {
        const mm = byName.get(zoneName) ?? 0;
        const color = armorColor(mm);
        const geo = new THREE.BoxGeometry(width, height, depth);
        const mat = new THREE.MeshBasicMaterial({
          color, transparent: true, opacity: 0.35, depthWrite: false, depthTest: false, side: THREE.DoubleSide,
        });
        const box = new THREE.Mesh(geo, mat);
        box.position.set(cx, cy, cz);
        box.rotation.y = rotY;
        box.userData = { zone: zoneName, thickness: mm, armorZoneKey: `z:${zoneName}`, armorBaseMat: mat } satisfies ArmorMeshUserData;
        group.add(box);
        const edge = new THREE.EdgesGeometry(geo);
        const line = new THREE.LineSegments(
          edge,
          new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.55, depthTest: false }),
        );
        line.raycast = () => {};
        box.add(line);
      }

      function addVerticalBelt(zoneName: string, zr: [number, number], yr: [number, number]) {
        const [z1, z2] = zRel(zr);
        const [y1, y2] = yRel(yr);
        const dz = z2 - z1, dy = y2 - y1;
        if (dz <= 0 || dy <= 0) return;
        const cy = (y1 + y2) * 0.5;
        const cz = (z1 + z2) * 0.5;
        // Port plate
        const portX = xRelPort();
        addPlate(zoneName, PLATE_THICKNESS, dy, dz, portX, cy, cz, 0);
        // Starboard plate
        const stbdX = xRelStbd();
        addPlate(zoneName, PLATE_THICKNESS, dy, dz, stbdX, cy, cz, 0);
      }

      function addHorizontal(zoneName: string, zr: [number, number], xr: [number, number]) {
        const [z1, z2] = zRel(zr);
        const [x1, x2] = xRel(xr);
        const dz = z2 - z1, dx = x2 - x1;
        if (dz <= 0 || dx <= 0) return;
        const cy = hullYCtr + hullYLen * 0.48; // near top of mid section
        const cz = (z1 + z2) * 0.5;
        const cx = (x1 + x2) * 0.5;
        addPlate(zoneName, dx, PLATE_THICKNESS, dz, cx, cy, cz, 0);
      }

      // Hull outline ports: where the vertical belt plates sit (outer hull surface).
      const hullXHalf = hullXLen * 0.5;
      function xRelPort() { return hullXCtr - hullXHalf * 0.85; }
      function xRelStbd() { return hullXCtr + hullXHalf * 0.85; }

      const GAP = 0.4;
      const m0 = b2mR, m1 = m2sR;
      const THIRD = (m1 - m0) / 3;
      const bLen = 1.0 - m1;

      // Stern
      addVerticalBelt("stern",     [0.00, b2mR], [0.00, 0.40]);
      addVerticalBelt("sternBelt", [0.00, b2mR - GAP], [0.04, 0.30]);
      // Midsection belts
      addVerticalBelt("forwardBelt", [m0, m0 + THIRD - GAP],  [0.04, 0.38]);
      addVerticalBelt("mainBelt",    [m0 + THIRD, m1 - THIRD], [0.04, 0.38]);
      addVerticalBelt("aftBelt",     [m1 - THIRD + GAP, m1],  [0.04, 0.38]);
      addVerticalBelt("casemate",    [m0, m1], [0.36, 0.50]);
      // Citadel: 4 thin walls (not a solid block)
      const citZr: [number, number] = [m0 + THIRD * 0.5, m1 - THIRD * 0.5];
      const citYr: [number, number] = [0.02, 0.34];
      function _czr() { const [z1,z2]=zRel(citZr); const [y1,y2]=yRel(citYr); const cy=(y1+y2)*0.5; const cz=(z1+z2)*0.5; const dy=y2-y1, dz=z2-z1;
        addPlate("citadel", PLATE_THICKNESS, dy, dz, hullXCtr - hullXHalf*0.28, cy, cz, 0);
        addPlate("citadel", PLATE_THICKNESS, dy, dz, hullXCtr + hullXHalf*0.28, cy, cz, 0);
        addPlate("citadel", dz, dy, PLATE_THICKNESS, hullXCtr, cy, z1, Math.PI/2);
        addPlate("citadel", dz, dy, PLATE_THICKNESS, hullXCtr, cy, z2, Math.PI/2);
      }
      _czr();
      addHorizontal("deck", [m0, m1], [-0.55, 0.55]);
      // Torpedo belt — low vertical plates
      addVerticalBelt("torpedoBelt", [m0, m1], [0.00, 0.14]);
      // Bow
      addVerticalBelt("bow", [m1, 1.00], [0.00, 0.40]);
      addVerticalBelt("bowBelt", [m1 + bLen * 0.15, 1.00], [0.04, 0.30]);
      // Superstructure
      addHorizontal("superstructure", [m0 + 0.02, m1 - 0.02], [-0.20, 0.20]);

      return group;
    }

    let rafId = 0;
    let resizeObs: ResizeObserver | null = null;
    /** Stops the applied-DPI watcher armed by initScene (null before). */
    let stopDpiWatch: (() => void) | null = null;
    /** Stops the shared stage-theme watcher armed in onMounted (null
     *  before / after) — one subscription per component lifetime. */
    let stopStageTheme: (() => void) | null = null;
    /** Active focus tween; cancelled if a new focus starts mid-flight. */
    let focusTween: (() => void) | null = null;
    const _allHoloUniforms: HoloUniforms[] = [];

    // ── Holographic shader ────────────────────────────────────────────────
    // The shader source + material factory live in the shared `holoShader`
    // module (also used by the replay's recorder-ship panel). This thin wrapper
    // also stashes the uniforms on the component ref so the render loop can
    // drive the scanline animation each frame via `tickHoloUniforms`.
    function makeHoloMaterial(): HoloShaderMaterial {
      const mat = sharedMakeHoloMaterial();
      _allHoloUniforms.push(mat.uniforms);
      if (!uniforms.value) uniforms.value = mat.uniforms;
      return mat;
    }

    /** Shared holographic dressing for any baked GLB (hull or carrier
     *  airframe): welds the bake's per-cluster vertices, drops the artifacts
     *  the bake left behind (see `pruneModelDebris`), rebuilds winding-agnostic
     *  normals, then assigns per-category holo materials with an opaque
     *  depth-anchor twin per mesh. NOT normalized here — hull and plane
     *  anchoring differ. */
    function prepareHoloModel(model: THREE.Object3D): void {
      // The baked GLBs drop POSITION accessor min/max (smaller files), so
      // Box3.setFromObject can't infer bounds — compute them per-geometry first.
      model.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (mesh.geometry && mesh.geometry.attributes.position) {
          // Attributes other than position are stripped BEFORE the weld —
          // mergeVertices only fuses vertices whose attributes all match —
          // except the armour thickness vertex colours, which must survive
          // for the armor overlay.
          const welded = mesh.geometry.clone();
          // Meshopt-compressed pack GLBs load as INTERLEAVED attributes, and
          // mergeVertices' scratch copy misconstructs those (its
          // `new attr.constructor(array, itemSize, normalized)` is not the
          // InterleavedBufferAttribute signature) — the first write throws
          // and the whole model dies as "3D model failed: Cannot set
          // properties of undefined (setting 'NaN')". Flatten first; plain
          // float geometries pass through untouched. getComponent inside
          // also decodes the pack's normalized-integer attributes, so the
          // weld tolerance and the prune ratios see the model's own units.
          deinterleaveGeometry(welded);
          for (const attr of Object.keys(welded.attributes)) {
            if (attr !== "position" && attr !== "color") welded.deleteAttribute(attr);
          }
          welded.morphAttributes = {};
          mesh.geometry = mergeVertices(welded, 1e-4);
        }
      });

      // Bake artifacts, gone before normals are built: needle triangles left
      // by the clustering (they paint as floating hairlines over the
      // superstructure) and fragments the bake cut loose from the hull. Runs
      // across the whole model — an AA mount touches the deck in another mesh
      // than its own.
      const pruned = pruneModelDebris(model);
      if (import.meta.env.DEV && pruned.trianglesBefore !== pruned.trianglesAfter) {
        console.log(
          "[holo model] pruned", pruned.needleTriangles, "needle +",
          pruned.detachedGroups, "detached fragment(s) /", pruned.detachedTriangles,
          "tris of", pruned.trianglesBefore,
          pruned.largestDropped.map((d) => `${d.mesh}(${d.triangles}t)`).join(" "),
        );
      }

      // The bake also drops the thin whip between a masthead and its antenna
      // pole — the yardarm floats a visible gap above the tower and reads as
      // a broken mast. Bridge those gaps with a thin tube (in the pole's own
      // mesh, so it takes the same palette colour) before normals are built.
      const healed = healAntennaGaps(model);
      if (import.meta.env.DEV && healed.connectors > 0) {
        console.log("[holo model] healed", healed.connectors, "antenna gap(s)");
      }

      model.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (mesh.geometry && mesh.geometry.attributes.position) {
          // The baked collision shells ship POSITION only and their triangle
          // winding is essentially random (~72% of shared edges disagree),
          // so any winding-trusting normal shades the hull as per-triangle
          // patches under the holographic lighting. Rebuild winding-agnostic
          // crease-aware normals for EVERY mesh: continuous panel runs share
          // a normal, hard edges stay split. The crease angle must sit
          // ABOVE the mesh's quantization step (~30–50° between adjacent
          // faces on a curved region) and BELOW the real edges — right-
          // angled chines, deck-to-side corners, box structures. 80° merged
          // those true 90° structure edges into the smooth cluster too,
          // smearing T-posts and deck steps into the plating; 65° keeps the
          // whole quantized curve range merged while every ≈90° edge splits.
          mesh.geometry = computeSmoothNormals(mesh.geometry, 65);
          mesh.geometry.computeBoundingBox();
          mesh.geometry.computeBoundingSphere();
        }
      });

      // ── Per-mesh-group holographic materials with deterministic colour ──
      // Each mesh is named after its semantic category and gets a distinct hue
      // drawn from pre-defined pools so the same part type is always the same
      // colour across every ship, but different types are clearly separable.
      const materialCache = new Map<string, HoloShaderMaterial>();

      const meshes: THREE.Mesh[] = [];
      model.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) meshes.push(child as THREE.Mesh);
      });
      if (import.meta.env.DEV) console.log("[holo model] meshes:", meshes.length, "names:", meshes.map(m => m.name));

      const lookMode = readStageThemeMode();
      for (const mesh of meshes) {
        const name = mesh.name || "misc";
        let mat = materialCache.get(name);
        if (!mat) {
          mat = makeHoloMaterial();
          // The whole material look — palette + gains — lives in the shared
          // stageLook module (tuned in the holo lab; see that header for why
          // the normal-driven lighting terms stay dark). The category is
          // tagged onto the material so a live theme flip can re-dress the
          // colours without rebuilding the scene (applyStageTheme).
          const c = colorForCategory(name, lookMode);
          mat.uniforms.baseColor.value.copy(c.base);
          mat.uniforms.fresnelColor.value.copy(c.fresnel);
          applyStageLook(mat.uniforms, lookMode);
          mat.userData.holoCategory = categoryBase(name);
          materialCache.set(name, mat);
        }
        mesh.material = mat;
        // Instance-suffixed names ("main_battery_249") must match their
        // category for the render-order bump too, same as for the colour.
        mesh.renderOrder = WEAPON_NAMES.has(categoryBase(name)) ? 1 : 0;

        // Depth anchor: the holo material is transparent and writes no
        // depth, so without an opaque anchor every interior / far-side face
        // paints over the near hull (draw order decides — the classic
        // "faces poking through the hull" artifact). An invisible
        // colorWrite-off twin renders in the opaque queue first, and the
        // transparent pass depth-tests against it: nearer surfaces now
        // occlude farther ones while the ghost layering is preserved.
        const depthAnchor = new THREE.Mesh(
          mesh.geometry,
          ShipStageDepthMaterial,
        );
        depthAnchor.renderOrder = mesh.renderOrder;
        mesh.add(depthAnchor);

        // No structural-edge overlay: the baked hull is a coarse mesh, so an
        // 8° crease threshold catches nearly every plate boundary and the
        // line network reads as bright triangle edges drawn over the faces.
        // Recolouring it to the part's own hue does not hide it either — the
        // faces vary with Fresnel, so a constant-colour line still stands out.
        // The shader's rim light already carries the shape; the silhouette
        // comes from the geometry itself.
      }
    }

    // ── Stage scene palette (shared stageTheme source) ────────────────────
    /** Per-mode scene look. The 3D viewport follows the app theme: dark
     *  keeps the deep-space hologram look, light switches to a soft paper
     *  panel so the stage doesn't read as a dark island inside a light UI.
     *  The mode comes from the shared stageTheme module (@wowsp/holo) —
     *  the one data source + refresh logic every 3D renderer follows — and
     *  applyStageTheme re-applies it live on flips. */
    const STAGE_SCENES = {
      dark: { bg: 0x0c121e, gridA: 0x1a3a55, gridB: 0x0e1f30, gridOpacity: 0.4 },
      light: { bg: 0xf5f8fc, gridA: 0x2f7fc2, gridB: 0xaec3d6, gridOpacity: 0.5 },
    } as const;
    /** Waterline gauge hue per mode: lavender reads on the dark scene,
     *  deep purple on the light one (rebuildWaterline + applyStageTheme). */
    const WL_GAUGE = { dark: 0xd8b4fe, light: 0x7e22ce } as const;

    /** Build the ground grid for a mode (defaults to the live one for the
     *  scene-creation path; the theme flip passes its own mode so every
     *  piece of one applyStageTheme call dresses from the same value). */
    function buildStageGrid(mode: StageThemeMode = readStageThemeMode()): THREE.GridHelper {
      const p = STAGE_SCENES[mode];
      const g = new THREE.GridHelper(1200, 40, p.gridA, p.gridB);
      (g.material as THREE.Material).transparent = true;
      (g.material as THREE.Material).opacity = p.gridOpacity;
      return g;
    }

    /** Live theme follow: re-apply the mode-dependent scene pieces in
     *  place — background + fog tint, ground grid (rebuilt: GridHelper
     *  bakes its colors into vertex attributes), waterline gauge hue, and
     *  the holographic fill alpha across every cached material. Armed once
     *  per component in onMounted and kept across scene rebuilds (2D↔3D,
     *  re-show): initScene re-reads the shared source itself, so a flip
     *  while no scene exists is a no-op until the scene returns. */
    function applyStageTheme(mode: StageThemeMode): void {
      const palette = STAGE_SCENES[mode];
      const sc = scene.value;
      if (!sc) return;
      (sc.background as THREE.Color | null)?.setHex(palette.bg);
      (sc.fog as THREE.Fog | null)?.color.setHex(palette.bg);
      if (gridRef) {
        // Carry the keel-follow position the loaded model fixed (initScene
        // parks the fresh grid at -25 until then).
        const y = gridRef.position.y;
        sc.remove(gridRef);
        gridRef.geometry.dispose();
        (gridRef.material as THREE.Material).dispose();
        gridRef = buildStageGrid(mode);
        gridRef.position.y = y;
        sc.add(gridRef);
      }
      waterlineGaugeMat?.color.setHex(WL_GAUGE[mode]);
      // Holographic fill alpha + palette across every staged model — walk
      // the live scene instead of a material cache (prepareHoloModel's
      // cache is per-load): every holo material carries uBaseAlpha, every
      // non-holo material (wire, waterline, armor, depth anchors) lacks
      // it, so the uniform's presence is the discriminator. Covers the
      // hidden airframes too — they sit in the scene with visible=false.
      // The palette is mode-aware (saturated azure glass on the light
      // stage, translucent cyan on the dark one), so a flip re-dresses the
      // category colours tagged onto the materials as well as the alpha.
      sc.traverse((o) => {
        const mat = (o as THREE.Mesh).material as
          | THREE.Material
          | THREE.Material[]
          | undefined;
        const list = Array.isArray(mat) ? mat : mat ? [mat] : [];
        for (const m of list) {
          const uniforms = (m as THREE.ShaderMaterial).uniforms;
          if (uniforms?.uBaseAlpha) uniforms.uBaseAlpha.value = HOLO_BASE_ALPHA[mode];
          const category = m.userData?.holoCategory as string | undefined;
          if (category && uniforms?.baseColor && uniforms?.fresnelColor) {
            const c = colorForCategory(category, mode);
            (uniforms.baseColor as { value: THREE.Color }).value.copy(c.base);
            (uniforms.fresnelColor as { value: THREE.Color }).value.copy(c.fresnel);
          }
        }
      });
    }

    // ── Scene lifecycle ───────────────────────────────────────────────────
    function initScene() {
      const el = containerRef.value;
      if (!el) return;
      const w = el.clientWidth || 600;
      const h = el.clientHeight || 320;

      const sc = new THREE.Scene();
      const palette = STAGE_SCENES[readStageThemeMode()];
      sc.background = new THREE.Color(palette.bg);
      // Subtle radial fog for depth.
      sc.fog = new THREE.Fog(palette.bg, 400, 1400);

      const cam = new THREE.PerspectiveCamera(45, w / h, 0.1, 5000);
      // Initial view before a model loads — matches the `default` focus-zone
      // framing (starboard-bow ~2 o'clock, elevated). focusZone("default")
      // re-positions precisely once the model bounds are known.
      cam.position.set(230, 215, 400);

      const rnd = new THREE.WebGLRenderer({ antialias: true, alpha: false });
      // The root's CSS `zoom` (theme/dpiPrefs DPI preference) enlarges the
      // canvas element visually WITHOUT adding backing-store pixels — scale
      // the pixel ratio by the applied zoom so the stage stays crisp at
      // non-Auto scales; stopDpiWatch below re-runs this on changes
      // (setPixelRatio re-applies the current buffer size internally).
      const dpiZoom = useAppliedDpiScale();
      // Clamp the DPR×zoom PRODUCT (not the DPR alone): multiplying after
      // the clamp let a 2× DPI zoom re-ask the GPU for up to 36× the CSS
      // pixels. Same formula as the replay map's useThreeScene.
      rnd.setPixelRatio(Math.min(window.devicePixelRatio * dpiZoom.value, 2));
      stopDpiWatch = watch(dpiZoom, (zoom) => {
        rnd.setPixelRatio(Math.min(window.devicePixelRatio * zoom, 2));
      });
      rnd.setSize(w, h);
      el.appendChild(rnd.domElement);
      // Armor-mode picking: click to toggle a thickness class, hover to hint.
      rnd.domElement.addEventListener("pointerdown", onCanvasPointerDown);
      rnd.domElement.addEventListener("pointerup", onCanvasPointerUp);
      rnd.domElement.addEventListener("pointermove", onCanvasPointerMove);

      // Lights — mostly for the wireframe overlay (the holo shader is unlit).
      sc.add(new THREE.AmbientLight(0x335577, 0.8));
      const key = new THREE.DirectionalLight(0x66bbff, 0.7);
      key.position.set(120, 200, 120);
      sc.add(key);

      // A faint ground grid at the ship's keel (placed after model loads).
      const grid = buildStageGrid();
      grid.position.y = -25; // default below ship; fixed after model loads
      sc.add(grid);
      gridRef = grid;

      // Waterline draft label — an HTML overlay over the canvas (created
      // here so it dies with the scene; text set by updateWaterlineLabelText).
      const wlLabel = document.createElement("div");
      wlLabel.className = "ship-stage__wl-label";
      wlLabel.style.display = "none";
      el.appendChild(wlLabel);
      waterlineLabel = wlLabel;
      updateWaterlineLabelText();

      const ctrl = new OrbitControls(cam, rnd.domElement);
      ctrl.enableDamping = true;
      ctrl.dampingFactor = 0.08;
      ctrl.rotateSpeed = 0.8;
      ctrl.zoomSpeed = 0.9;
      ctrl.minDistance = 80;
      ctrl.maxDistance = 800;
      ctrl.maxPolarAngle = Math.PI * 0.85; // don't go under the grid floor
      // The user's last choice survives scene rebuilds (2D↔3D, hide/show).
      ctrl.autoRotate = autoRotate.value;
      ctrl.autoRotateSpeed = 0.5;
      // Grabbing the view stops the turntable — and the toolbar button follows,
      // because the ref is the single source of truth for the button's state.
      ctrl.addEventListener("start", () => {
        autoRotate.value = false;
        ctrl.autoRotate = false;
      });

      scene.value = sc;
      camera.value = cam;
      renderer.value = rnd;
      controls.value = ctrl;

      const clock = new THREE.Clock();
      const tick = () => {
        const dt = clock.getDelta();
        for (const u of _allHoloUniforms) tickHoloUniforms(u, dt);
        ctrl.update();
        rnd.render(sc, cam);
        updateWaterlineLabel();
        rafId = requestAnimationFrame(tick);
      };
      tick();

      resizeObs = new ResizeObserver(() => {
        const cw = el.clientWidth;
        const ch = el.clientHeight;
        if (cw === 0 || ch === 0) return;
        cam.aspect = cw / ch;
        cam.updateProjectionMatrix();
        rnd.setSize(cw, ch);
      });
      resizeObs.observe(el);
    }

    // Wire the model-pack cache root locally before model URLs can resolve.
    // The production dist prunes bundled GLBs, and the shell's startup
    // wiring is gated behind the updater's delayed probe — an early-opened
    // stage would otherwise commit the no-model placeholder for a pack
    // that is sitting on disk. Falls through silently when the pack is
    // genuinely absent (setViewMode offers the download flow then).
    async function ensurePackWired(): Promise<void> {
      if (isModelPackReady()) return;
      try {
        const root = await api.resCacheRoot();
        if (root) await initModelPack(async () => root);
      } catch {
        // Older shell without the command / IPC unavailable.
      }
    }

    /** Generation token for loadModel: same-hull re-entry (A→B→A fast ship
     *  switch) has identical shipId AND scene, so the identity guards below
     *  can't see it — a bumped token is the only stale-commit detector. */
    let hullLoadGen = 0;

    async function loadModel() {
      const ship = props.ship;
      if (!ship) return;
      // Staleness guard for the awaits below — a ship switch (or a scene
      // teardown) while the GLB flies must not commit the OLD hull into the
      // NEW scene. Same treatment as loadPlaneModel.
      const gen = ++hullLoadGen;
      const shipAtStart = ship.shipId;
      const sceneAtStart = scene.value;
      await ensurePackWired();
      busyStart();
      errorMsg.value = null;
      missingModelError.value = null;
      try {
        // Ordered candidate chain: ship_models index → baseName → display
        // name → offline-DB English name → CLR-stripped base. The substitute
        // hull is appended UNCONDITIONALLY (not only when the own chain came
        // up empty) so a 404 anywhere in the own chain — an optimistic stem
        // the model pack doesn't carry — still lands on a same-tier hull
        // instead of the error overlay.
        const urls = [...shipModelUrlCandidates(ship.shipId, ship.name)];
        const encyclopedia = useEncyclopediaStore();
        const spec: ShipModelSpec = {
          shipId: ship.shipId,
          tier: ship.tier,
          nation: ship.nation,
          type: ship.type,
        };
        const pool: ShipModelSpec[] = encyclopedia.ships.map((s) => ({
          shipId: s.shipId,
          tier: s.tier,
          nation: s.nation,
          type: s.type,
        }));
        const substitute = resolveFallbackModel(spec, pool);
        if (substitute && !urls.includes(substitute)) urls.push(substitute);
        if (urls.length === 0) {
          hasModel.value = false;
          errorMsg.value = t("ships.detail.noModel");
          // No new hull to anchor to — don't leave the previous ship's
          // waterline plane/gauge floating over the error overlay.
          clearWaterline();
          return;
        }
        hasModel.value = true;
        const model = await loadGlbModel(urls);
        // Superseded while fetching (ship switch / scene teardown): drop it
        // instead of stacking the old hull into the fresh scene.
        const sc = scene.value;
        if (!sc || sc !== sceneAtStart || props.ship?.shipId !== shipAtStart || gen !== hullLoadGen) {
          disposeGroupDeep(model);
          return;
        }
        prepareHoloModel(model);
        modelGroup.value = model;

        sc.add(model);
        // Normalize: uniform-scale to a 200-unit box, XZ-centred on the hull
        // axis. Y is NOT centred — the baked GLB's origin plane is the game's
        // waterline, so anchoring native Y=0 at world Y=0 keeps the hull at
        // one fixed height no matter how tall a ship's masts are, and the
        // armor overlay (locked onto the same frame below) no longer makes
        // the ship jump when the mode toggles.
        const box = new THREE.Box3().setFromObject(model);
        const size = box.getSize(new THREE.Vector3());
        const maxDim = Math.max(size.x, size.y, size.z, 1);
        const scale = 200 / maxDim;
        model.scale.setScalar(scale);
        const center = box.getCenter(new THREE.Vector3());
        model.position.set(-center.x * scale, 0, -center.z * scale);
        // Re-measure the normalized box for focus-zone placement.
        const normBox = new THREE.Box3().setFromObject(model);
        hullBox.value = normBox;
        normScale.value = scale;
        normLenZ.value = Math.max(size.z, 1);
        hullMinY.value = normBox.min.y;
        if (modelSelection.value === "hull") {
          modelBox.value = normBox;
          // Park the reference grid on the keel baseline.
          if (gridRef) gridRef.position.y = normBox.min.y;
          rebuildWaterline();
          focusZone("default");
        } else {
          // An airframe was picked while the hull was still loading — restage
          // (hides the hull and stages the cached airframe, or keeps the hull
          // on stage behind the spinner until the airframe load lands).
          applyStagedModel();
        }
      } catch (e) {
        clearWaterline();
        // Slim phone build with no downloaded pack: every GLB candidate
        // 404s and the raw fetch error would read as breakage. Point at the
        // one download path that exists there (Settings ▸ resources — the
        // toggle's auto-download above is deliberately desktop-only).
        if (isMobileApp() && !isModelPackReady()) {
          hasModel.value = false;
          errorMsg.value = t("ships.model3d.phoneHint");
          return;
        }
        errorMsg.value = (e as Error).message || String(e);
        // A chain where every candidate file PROVED absent (404 / SPA-
        // fallback HTML) is a missing model, not a broken load: name the
        // situation and seat the resources-page jump instead of dumping
        // the percent-encoded fetch chain (2026-11 user direction). The
        // raw sentence stays in errorMsg as the copy payload's context.
        const chain = asModelChainError(e);
        if (chain && chain.misses.length > 0 && chain.misses.every((m) => m.missing)) {
          missingModelError.value = chain.misses.map((m) => m.file);
          toast.error(t("ships.detail.modelMissingTitle"));
        } else {
          missingModelError.value = null;
          toast.error(`3D model failed: ${errorMsg.value}`);
        }
      } finally {
        busyEnd();
      }
    }

    // ── Carrier airframe viewer (baked plane GLBs) ────────────────────────
    /** The staged model's box is tracked in modelBox (focus zones and the
     *  waterline group read it); hullBox keeps the hull's own frame so
     *  staging back is instant. */
    function applyStagedModel(): void {
      const sc = scene.value;
      if (!sc) return;
      const key = modelSelection.value;
      const hull = modelGroup.value;
      // Airframes have no armor shell: force the holo look and void any
      // in-flight armor GLB sync for the hull.
      if (key !== "hull" && showArmor.value) {
        showArmor.value = false;
        disposeArmorScene();
      }
      const target = key === "hull" ? null : planeCache.get(key);
      // The hull stays on stage (behind the loading spinner) until the
      // airframe is actually ready, so the view never goes blank mid-swap.
      if (hull) hull.visible = target == null;
      for (const [stem, entry] of planeCache) entry.group.visible = stem === key;
      if (key === "hull") {
        modelBox.value = hullBox.value;
        if (gridRef && hullBox.value) gridRef.position.y = hullBox.value.min.y;
        rebuildWaterline();
        // The stage is live again even with an airframe still loading in the
        // background — drop the spinner now; the later busyEnd stays balanced.
        loading.value = false;
        focusZone("default");
      } else if (target) {
        modelBox.value = target.box;
        if (gridRef) gridRef.position.y = target.box.min.y;
        // The waterline plane is a hull concept — never slice an airframe.
        clearWaterline();
        loading.value = false;
        focusZone("default");
      }
    }

    async function loadPlaneModel(stem: string): Promise<void> {
      if (planeCache.has(stem)) return;
      const inFlight = planeLoads.get(stem);
      if (inFlight) return inFlight;
      const shipAtStart = props.ship?.shipId;
      const sceneAtStart = scene.value;
      const load = (async () => {
        const url = resolvePlaneModelUrl(stem);
        if (!url) throw new Error(`no baked plane model for ${stem}`);
        const model = await loadGlbModel(url);
        // Superseded while fetching (scene teardown / 2D flip / ship switch —
        // the new scene is a DIFFERENT object, so identity, not truthiness):
        // drop it instead of leaking it into the fresh scene.
        const sc = scene.value;
        if (!sc || sc !== sceneAtStart || props.ship?.shipId !== shipAtStart) {
          disposeGroupDeep(model);
          return;
        }
        prepareHoloModel(model);
        // Airframes carry no waterline: unlike the hull, the whole bbox
        // centers on the origin, scaled to the same 200-unit stage.
        const raw = new THREE.Box3().setFromObject(model);
        const size = raw.getSize(new THREE.Vector3());
        const scale = 200 / Math.max(size.x, size.y, size.z, 1);
        model.scale.setScalar(scale);
        const center = raw.getCenter(new THREE.Vector3());
        model.position.set(-center.x * scale, -center.y * scale, -center.z * scale);
        const box = new THREE.Box3().setFromObject(model);
        model.visible = false;
        sc.add(model);
        planeCache.set(stem, { group: model, box });
        // Single staging point: hides the hull, force-offs the armor, clears
        // the waterline, retargets modelBox/grid and flies the camera.
        if (modelSelection.value === stem) {
          // A staged airframe is usable even when the hull failed to load —
          // drop that error overlay.
          errorMsg.value = null;
          applyStagedModel();
        }
      })()
        .finally(() => {
          // Only retire OUR entry — a newer concurrent load for the same stem
          // must keep its slot.
          if (planeLoads.get(stem) === load) planeLoads.delete(stem);
        });
      planeLoads.set(stem, load);
      return load;
    }

    function setModelSelection(key: string): void {
      modelPickOpen.value = false;
      if (modelSelection.value === key) return;
      modelSelection.value = key;
      if (key === "hull" || planeCache.has(key)) {
        applyStagedModel();
        return;
      }
      // Not staged yet: the hull stays on stage (target == null) and the
      // spinner takes over until the GLB lands.
      busyStart();
      loadPlaneModel(key)
        .catch((e) => {
          toast.error(`3D model failed: ${(e as Error).message || String(e)}`);
          // Fall back to the hull so the stage is never left blank.
          if (modelSelection.value === key) {
            modelSelection.value = "hull";
            applyStagedModel();
          }
        })
        .finally(() => {
          busyEnd();
        });
    }

    /** Staged picker value's readout — the trigger pill's label plus the
     *  airframe's version tag (the hull carries none, and an airframe only
     *  carries one when its picker section offers both versions). */
    const currentModel = computed<{
      label: string;
      config: PlaneConfigRank | null;
      showConfig: boolean;
    }>(() => {
      const key = modelSelection.value;
      if (key === "hull") {
        return { label: t("ships.detail.stage.hull"), config: null, showConfig: false };
      }
      const staged = props.planeModels.find((p) => p.index === key);
      if (!staged) return { label: key, config: null, showConfig: false };
      const group = groupPlaneModelOptions(props.planeModels).find((g) =>
        g.options.some((option) => option.index === key),
      );
      return {
        label: staged.label,
        config: staged.config,
        showConfig: group != null && showsVersionTag(group, staged),
      };
    });

    function disposeScene() {
      cancelAnimationFrame(rafId);
      focusTween = null;
      stopDpiWatch?.();
      stopDpiWatch = null;
      resizeObs?.disconnect();
      resizeObs = null;
      detachCanvasListeners();
      disposeArmorScene();
      hiddenArmorKeys.value = new Set();
      soloBucket.value = null;
      const c = controls.value;
      const r = renderer.value;
      const sc = scene.value;
      c?.dispose();
      if (sc) {
        sc.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.geometry) m.geometry.dispose();
          const mat = m.material as THREE.Material | THREE.Material[];
          // The module-level depth-anchor material outlives this scene (same
          // skip as disposeGroupDeep) — disposing it would just force a
          // shader recompile on the next session's first frame.
          if (Array.isArray(mat)) mat.forEach((x) => { if (x !== ShipStageDepthMaterial) x.dispose(); });
          else if (mat && mat !== ShipStageDepthMaterial) mat.dispose();
        });
      }
      if (r) {
        r.dispose();
        r.domElement.remove();
      }
      scene.value = camera.value = renderer.value = controls.value = null;
      modelGroup.value = null;
      modelBox.value = null;
      hullBox.value = null;
      uniforms.value = null;
      // Every holo material died with the scene — stop ticking dead uniforms.
      _allHoloUniforms.length = 0;
      armorGroup.value = null;
      showArmor.value = false;
      // The scene traverse above already disposed the waterline group's
      // geometries/materials; just drop the refs and the label element.
      waterlineGroup.value = null;
      waterlineGaugeMat = null;
      waterlineLabel?.remove();
      waterlineLabel = null;
      // Staged airframes die with the scene too (same traverse); sessions
      // restart on the hull, matching showArmor's reset.
      planeCache.clear();
      planeLoads.clear();
      modelSelection.value = "hull";
      modelPickOpen.value = false;
      disposeArmorScene();
    }

    onMounted(() => {
      // 3D is the default; init immediately. (2D needs no scene.) A hidden
      // stage skips the scene entirely — it initializes on re-show.
      if (!props.hidden && viewMode.value === "3d") {
        initScene();
        void loadModel();
      }
      // One shared stageTheme subscription for the component's lifetime —
      // a mid-session theme flip re-dresses the live scene in place
      // (bg + fog + grid + waterline + holo fill) instead of waiting for
      // the next model load.
      stopStageTheme = watchStageThemeMode(applyStageTheme);
    });

    // Re-show initialization frame handle — cancelled on unmount/re-hide so a
    // late callback can't init a scene (or start a model download) against a
    // dead or re-hidden stage.
    let showRafId = 0;

    onBeforeUnmount(() => {
      cancelAnimationFrame(showRafId);
      stopStageTheme?.();
      stopStageTheme = null;
      disposeScene();
    });

    // Reload the model when the ship changes.
    watch(
      () => props.ship?.shipId,
      () => {
        // Hidden thickness classes are per-ship — a new hull starts clean.
        restoreArmorParts();
        // Staged airframes are per-hull too: drop the cache (in-flight loads
        // self-discard via the shipId check) and restage the body.
        for (const { group } of planeCache.values()) {
          if (scene.value) scene.value.remove(group);
          disposeGroupDeep(group);
        }
        planeCache.clear();
        planeLoads.clear();
        modelSelection.value = "hull";
        modelPickOpen.value = false;
        if (viewMode.value === "3d" && !props.hidden) {
          // Remove the old model, then load the new one. disposeArmorScene
          // also voids any in-flight armor GLB sync for the OLD ship — it
          // must not commit against the NEW ship's normalization frame.
          if (modelGroup.value && scene.value) {
            const oldHull = modelGroup.value;
            scene.value.remove(oldHull);
            modelGroup.value = null;
            disposeGroupDeep(oldHull);
          }
          disposeArmorScene();
          void loadModel();
        }
      },
    );

    // Collapse/expand: hiding tears the WebGL scene down (no hidden RAF loop,
    // no GPU cost); re-showing re-creates it. The 2D portrait needs nothing —
    // it lives in the template.
    watch(
      () => props.hidden,
      (hidden) => {
        cancelAnimationFrame(showRafId);
        if (hidden) {
          disposeScene();
        } else if (viewMode.value === "3d") {
          showRafId = requestAnimationFrame(() => {
            if (props.hidden || viewMode.value !== "3d") return;
            initScene();
            void loadModel();
          });
        }
      },
    );


    function focusZone(zone: FocusZone): void {
      const cam = camera.value;
      const ctrl = controls.value;
      const box = modelBox.value;
      if (!cam || !ctrl || !box) return;
      // Weapon-bar zones target hull regions via hull-bbox heuristics —
      // meaningless against a staged airframe, so only the default framing
      // (model swaps) applies there.
      if (zone !== "default" && modelSelection.value !== "hull") return;
      // Park the turntable for the flight. The ref (the toolbar's state) is
      // left alone here: the default hero reveal resumes it after the tween,
      // a region focus clears it below.
      ctrl.autoRotate = false;
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      const len = size.x; // ship length (after normalize, ≈ up to 200)
      const half = len / 2;
      // Camera distance — closer than the default hero shot so weapon
      // details are visible. Scales with ship size.
      const dist = Math.max(size.x * 0.5, 120);
      const target = new THREE.Vector3(center.x, center.y, center.z);
      let camPos: THREE.Vector3;
      // View from starboard side, elevated ~35°, so turrets/guns on the
      // deck read clearly against the holographic hull.
      const el = 0.55; // ~32° elevation
      const az = 0.4;  // ~23° toward starboard
      switch (zone) {
        case "bow":
          // Focus on the forward third — main turrets live here.
          target.set(center.x + half * 0.55, center.y + size.y * 0.18, center.z);
          camPos = new THREE.Vector3(
            target.x + dist * 0.35,
            target.y + dist * el,
            target.z + dist * az,
          );
          break;
        case "stern":
          // Rear third — aft turrets, engine exhaust.
          target.set(center.x - half * 0.55, center.y + size.y * 0.18, center.z);
          camPos = new THREE.Vector3(
            target.x - dist * 0.35,
            target.y + dist * el,
            target.z + dist * az,
          );
          break;
        case "midship":
          // Center — secondaries, torpedo tubes, superstructure.
          target.set(center.x, center.y + size.y * 0.2, center.z);
          camPos = new THREE.Vector3(
            center.x,
            center.y + dist * el,
            center.z + dist * (az + 0.25),
          );
          break;
        case "deck":
          // Top-down-ish — AA mounts, rangefinders across the whole deck.
          target.set(center.x, center.y + size.y * 0.3, center.z);
          camPos = new THREE.Vector3(center.x, center.y + dist * 1.1, center.z + dist * 0.08);
          break;
        case "waterline":
          // Low-angle side view — torpedo belt, hull details.
          target.set(center.x - half * 0.3, center.y - size.y * 0.2, center.z);
          camPos = new THREE.Vector3(
            target.x - dist * 0.4,
            target.y + dist * 0.15,
            target.z + dist * 0.7,
          );
          break;
        default:
          // Starboard-bow "2 o'clock" vantage: ~60° azimuth from the bow
          // (the +X axis), elevated ~50° above the waterline so the deck
          // and superstructure both read. A high hero angle for the initial
          // holographic reveal. Spherical coords, X = bow, Z = starboard.
          {
            const az = Math.PI / 3; // 60° azimuth toward starboard (2 o'clock)
            const el = Math.PI * 0.28; // ~50° elevation (high vantage)
            const R = dist * 1.15;
            camPos = new THREE.Vector3(
              center.x + R * Math.cos(el) * Math.cos(az),
              center.y + R * Math.sin(el),
              center.z + R * Math.cos(el) * Math.sin(az),
            );
          }
      }
      tweenCamera(cam, ctrl, camPos, target, 700);
      // The `default` framing is the initial hero reveal — resume gentle
      // auto-rotation once the camera settles so the ship slowly turns. The
      // "start" listener on OrbitControls (set up in initScene) stops it as
      // soon as the user grabs the view; the toolbar's play/pause button puts
      // it back. Explicit weapon-focus zones stay parked.
      if (zone === "default") {
        const ctrlLocal = ctrl;
        window.setTimeout(() => {
          // Stay parked if the turntable was paused meanwhile (a drag or the
          // toolbar button) — the ref records that intent.
          if (autoRotate.value) ctrlLocal.autoRotate = true;
        }, 750);
      } else {
        // Region focus: parked for good, and the toolbar says so.
        setAutoRotate(false);
      }
    }

    function tweenCamera(
      cam: THREE.PerspectiveCamera,
      ctrl: OrbitControls,
      toPos: THREE.Vector3,
      toTarget: THREE.Vector3,
      ms: number,
    ) {
      const fromPos = cam.position.clone();
      const fromTarget = ctrl.target.clone();
      const start = performance.now();
      // Cancel any in-flight tween.
      focusTween = null;
      const step = (now: number) => {
        if (focusTween === null) return; // cancelled
        const k = Math.min(1, (now - start) / ms);
        const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2; // easeInOutQuad
        cam.position.lerpVectors(fromPos, toPos, e);
        ctrl.target.lerpVectors(fromTarget, toTarget, e);
        ctrl.update();
        if (k < 1) {
          focusTween = () => requestAnimationFrame(step);
          requestAnimationFrame(step);
        } else {
          focusTween = null;
        }
      };
      focusTween = () => requestAnimationFrame(step);
      requestAnimationFrame(step);
    }

    // Surface focusZone to the parent via the component's exposed object.
    if (inst) {
      (inst.exposed as { focusZone?: (zone: FocusZone) => void }) = { focusZone };
    }

    // ── View mode switch ──────────────────────────────────────────────────
    async function setViewMode(mode: "2d" | "3d") {
      if (mode === viewMode.value) return;
      if (mode === "3d" && updater.portable) {
        // The portable edition ships no 3D — explain instead of switching.
        // (The 3D tab is disabled as well; this guards any other caller.)
        toast.show(t("common.portable3dBlocked"));
        return;
      }
      if (mode === "3d") {
        // Hidden stage: just record the mode — the scene (and any on-demand
        // model-pack download) initializes when the stage is re-shown.
        if (props.hidden) {
          viewMode.value = "3d";
          return;
        }
        // An on-disk pack wires silently via the same local probe loadModel
        // uses; only a genuinely missing pack falls through to the on-demand
        // download (lite installs — the installer's done pane offers the same
        // download up front). The phone build never reaches the download:
        // its pack ships in the APK and loads same-origin without wiring a
        // cache root (Settings → resources is the only mobile download path).
        if (!isModelPackReady() && !isMobileApp()) await ensurePackWired();
        if (!isModelPackReady() && !isMobileApp()) {
          if (modelPackDownloading.value) return;
          modelPackDownloading.value = true;
          try {
            // User explicitly asked for 3D on a missing pack: show progress
            // card feedback right away (`deferCard: false`), and keep a user
            // cancel neutral instead of popping a failure toast.
            const root = await cacheStore.ensure({ deferCard: false });
            await initModelPack(async () => root);
            if (!isModelPackReady()) {
              toast.error(t("ships.model3d.failed"));
              modelPackDownloading.value = false;
              return;
            }
            toast.success(t("ships.model3d.ready"));
          } catch (e) {
            if (!isResPackCancelledError(e)) {
              toast.error(t("ships.model3d.failed"));
            }
            modelPackDownloading.value = false;
            return;
          }
          modelPackDownloading.value = false;
        }
        viewMode.value = "3d";
        // Wait for the container to render, then init. Routed through
        // showRafId (cancelled by the hidden-watch) and guarded against
        // re-entry so a double toggle can't create two GL contexts.
        showRafId = requestAnimationFrame(() => {
          if (props.hidden || viewMode.value !== "3d" || renderer.value) return;
          initScene();
          void loadModel();
        });
      } else {
        // 2D has no scene: tear the WebGL side down (disposeScene also resets
        // showArmor, so the next 3D session starts on the hologram).
        disposeScene();
        viewMode.value = "2d";
      }
    }

    // A late-flipping portable probe (updater.init resolving after this
    // stage mounted) must still kill a running 3D scene — force the 2D
    // portrait the moment the flag lands.
    watch(
      () => updater.portable,
      (portable) => {
        if (portable && viewMode.value === "3d") {
          disposeScene();
          viewMode.value = "2d";
        }
      },
    );

    return () => {
      const ship = props.ship;
      return (
        <div class={["ship-stage", props.hidden ? "ship-stage--hidden" : ""]}>
          {props.hidden ? null : (
            <div
              class={["ship-stage__canvas", viewMode.value === "2d" ? "ship-stage__canvas--2d" : ""]}
              ref={containerRef}
            >
              {viewMode.value === "2d" && img2d.src.value && img2d.status.value !== "error" ? (
                <img
                  class={["ship-stage__2d-img", "image-asset__img", img2d.status.value === "loaded" ? "is-loaded" : ""].join(" ")}
                  key={img2d.key.value}
                  src={img2d.src.value}
                  alt={ship?.name ?? ""}
                  onLoad={img2d.onLoad}
                  onError={img2d.onError}
                />
              ) : viewMode.value === "2d" ? (
                <div class="ship-stage__noimg">{t("ships.detail.noImage")}</div>
              ) : null}
              {loading.value ? (
                <div class="ship-stage__overlay">
                  <HkSpinner center size="md" />
                </div>
              ) : null}
              {errorMsg.value ? (
                /* The overlay IS the scroll host (hikari HkScrollContainer):
                   its viewport is the old definite-height flex pane, so the
                   card keeps its `fill` seating (the raw-details frame
                   compresses to FIT the 320px stage, and its own hikari
                   overlay bar takes over below the floor), while the pane's
                   pathological-geometry escape now carries hikari's overlay
                   bar instead of a hidden native one. See ShipStage.scss
                   (`&--error`). */
                <HkScrollContainer class="ship-stage__overlay ship-stage__overlay--error">
                  <ErrorCard
                    fill
                    error={errorMsg.value}
                    title={missingModelError.value ? t("ships.detail.modelMissingTitle") : ""}
                    description={missingModelError.value ? t("ships.detail.modelMissingDesc") : ""}
                    detail={
                      missingModelError.value
                        ? { problem: "missing-model", files: missingModelError.value }
                        : undefined
                    }
                    actionLabel={
                      missingModelError.value || (isMobileApp() && !isModelPackReady())
                        ? t("ships.detail.gameparamsResourcesAction")
                        : ""
                    }
                    onAction={
                      missingModelError.value || (isMobileApp() && !isModelPackReady())
                        ? () => void router.push("/resources")
                        : undefined
                    }
                  />
                </HkScrollContainer>
              ) : null}
              {viewMode.value === "3d" && showArmor.value && armorReady.value ? (
                <>
                  {/* Armor thickness color axis — one evenly divided segment
                      per game color bucket. Clicking a swatch isolates that
                      thickness class ("只看"); the ruler numbers below sit at
                      the seams between classes. */}
                  <div class="ship-stage__armor-axis">
                    <span class="ship-stage__armor-axis-title">
                      {t("ships.detail.armor.legend")}
                      <span class="ship-stage__armor-axis-hint"> · {t("ships.detail.armor.pickHint")}</span>
                    </span>
                    <div class="ship-stage__armor-axis-band" role="group" aria-label={t("ships.detail.armor.legend")}>
                      {ARMOR_LEGEND.map((s, i) => {
                        const hint = `${s.range} · ${t("ships.detail.armor.solo")}`;
                        return (
                          <button
                            type="button"
                            key={s.label}
                            class={["ship-stage__armor-swatch", soloBucket.value === i ? "is-solo" : ""].join(" ")}
                            style={{ background: s.css }}
                            data-hint={hint}
                            aria-label={hint}
                            aria-pressed={soloBucket.value === i}
                            onClick={() => toggleArmorSolo(i)}
                          />
                        );
                      })}
                    </div>
                    {/* Ruler-style: one number at each swatch boundary — a
                        color spans the gap between its neighbours' numbers. */}
                    <div class="ship-stage__armor-axis-ticks">
                      {ARMOR_SCALE.slice(0, -1).map(([bp], i) => (
                        <span
                          key={bp}
                          data-hint={String(bp)}
                          style={{ left: `${(((i + 1) / ARMOR_SCALE.length) * 100).toFixed(2)}%` }}
                        >
                          {bp}
                        </span>
                      ))}
                    </div>
                  </div>
                  {/* Hidden classes (chips, click to restore one) + the soloed
                      class, above a restore-all button, bottom right. */}
                  {hiddenArmorChips.value.length > 0 || soloChip.value ? (
                    <div class="ship-stage__armor-hidden">
                      <div class="ship-stage__armor-hidden-chips">
                        {soloChip.value ? (
                          <button
                            type="button"
                            class="ship-stage__armor-chip is-solo"
                            data-hint={soloChip.value.label}
                            onClick={() => toggleArmorSolo(soloBucket.value ?? 0)}
                          >
                            <span class="ship-stage__armor-chip-swatch" style={{ background: soloChip.value.css }} />
                            <span>{soloChip.value.label}</span>
                            <X size={11} strokeWidth={2.4} />
                          </button>
                        ) : null}
                        {hiddenArmorChips.value.map((c) => (
                          <button
                            type="button"
                            key={c.key}
                            class="ship-stage__armor-chip"
                            data-hint={c.label}
                            onClick={() => toggleArmorPart(c.key)}
                          >
                            <span class="ship-stage__armor-chip-swatch" style={{ background: c.css }} />
                            <span>{c.label}</span>
                            <X size={11} strokeWidth={2.4} />
                          </button>
                        ))}
                      </div>
                      <button type="button" class="ship-stage__armor-restore" onClick={restoreArmorParts}>
                        <RotateCcw size={12} strokeWidth={2.2} />
                        <span>{t("ships.detail.armor.restore")}</span>
                        <span class="ship-stage__armor-restore-count">{armorHiddenCount.value}</span>
                      </button>
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          )}

          <div class="ship-stage__controls">
            {/* While collapsed, everything but the visibility switch hides:
                with a dedicated show/hide button the 3D/2D group would just
                be noise on the slim bar. */}
            {!props.hidden ? (
              <>
                {viewMode.value === "3d" ? (
                  <span class="ship-stage__hint">
                    {t(isMobile.value ? "ships.detail.stage.hint3dTouch" : "ships.detail.stage.hint3d")}
                  </span>
                ) : null}
                {viewMode.value === "3d" ? (
                  <div class="ship-stage__rotate" role="group">
                    <button
                      type="button"
                      class={["ship-stage__rotate-btn", autoRotate.value ? "is-active" : ""].join(" ")}
                      data-hint={autoRotate.value ? t("ships.detail.stage.rotateOn") : t("ships.detail.stage.rotateOff")}
                      aria-label={t("ships.detail.stage.rotate")}
                      aria-pressed={autoRotate.value}
                      onClick={() => setAutoRotate(!autoRotate.value)}
                    >
                      {autoRotate.value ? <Pause size={13} strokeWidth={2.2} /> : <Play size={13} strokeWidth={2.2} />}
                    </button>
                  </div>
                ) : null}
                {viewMode.value === "3d" && modelSelection.value === "hull" ? (
                  <div class="ship-stage__armor-modes" role="group" aria-label={t("ships.detail.armor.toggle")}>
                    <button
                      type="button"
                      class={["ship-stage__armor-mode", !showArmor.value ? "is-active" : ""].join(" ")}
                      onClick={() => setArmor(false)}
                    >
                      {t("ships.detail.stage.holo")}
                    </button>
                    <button
                      type="button"
                      class={["ship-stage__armor-mode", showArmor.value ? "is-active" : ""].join(" ")}
                      onClick={() => setArmor(true)}
                    >
                      {t("ships.detail.armor.short")}
                    </button>
                  </div>
                ) : null}
                {viewMode.value === "3d" && props.planeModels.length > 0 ? (
                  <>
                    <button
                      ref={modelPickRef}
                      type="button"
                      class={["ship-stage__model-pick-btn", modelSelection.value !== "hull" ? "is-active" : ""].join(" ")}
                      data-hint={t("ships.detail.stage.modelPicker")}
                      aria-label={t("ships.detail.stage.modelPicker")}
                      aria-expanded={modelPickOpen.value}
                      aria-haspopup="listbox"
                      onClick={() => { modelPickOpen.value = !modelPickOpen.value; }}
                      onKeydown={(e: KeyboardEvent) => {
                        // Listbox trigger contract: ArrowDown opens and
                        // lands on the selected/first row; Escape closes.
                        if (e.key === "ArrowDown" && !modelPickOpen.value) {
                          e.preventDefault();
                          modelPickOpen.value = true;
                          void nextTick(() => {
                            const panel = document.querySelector(
                              ".ship-stage__model-pick-item[aria-selected='true']",
                            ) ?? document.querySelector(".ship-stage__model-pick-item");
                            (panel as HTMLElement | null)?.focus();
                          });
                        } else if (e.key === "Escape" && modelPickOpen.value) {
                          e.preventDefault();
                          e.stopPropagation();
                          modelPickOpen.value = false;
                        }
                      }}
                    >
                      <Plane size={12} strokeWidth={2.2} />
                      <span class="ship-stage__model-pick-label">{currentModel.value.label}</span>
                      {currentModel.value.showConfig && currentModel.value.config ? (
                        <span
                          class={["ship-stage__model-pick-tag", "is-" + currentModel.value.config].join(" ")}
                        >
                          {t(`ships.plane.cfg.${currentModel.value.config}`)}
                        </span>
                      ) : null}
                      <ChevronDown size={11} strokeWidth={2.2} />
                    </button>
                    {/* The dropdown surface is hikari's HkSelectPanel (the
                        custom-trigger panel behind HkSelect): it owns the
                        anchored placement (viewport flip, root-zoom local
                        space), the outside-click close, Escape and the phone
                        bottom sheet, and teleports to the overlay root so the
                        stage's rounded overflow can no longer clip the menu.
                        Its single scroll surface keeps the 250px cap
                        (maxHeight); the airframes stay grouped under their
                        combat roles. */}
                    <HkSelectPanel
                      open={modelPickOpen.value}
                      onUpdate:open={(v: boolean) => { modelPickOpen.value = v; }}
                      anchorRef={modelPickRef.value}
                      title={t("ships.detail.stage.modelPicker")}
                      placement="bottom-end"
                      matchAnchorWidth={false}
                      maxHeight="250px"
                      onKeydown={(e: KeyboardEvent) => {
                        // The panel forwards keydown to its owner (the
                        // contract HkSelect itself uses): arrow keys walk
                        // the enabled option rows — the listbox pattern's
                        // roving focus (ReportPlayerPicker's same loop).
                        if (
                          e.key !== "ArrowDown" &&
                          e.key !== "ArrowUp" &&
                          e.key !== "Home" &&
                          e.key !== "End"
                        ) {
                          return;
                        }
                        const rows = [
                          ...document.querySelectorAll<HTMLButtonElement>(
                            ".ship-stage__model-pick-item:not(:disabled)",
                          ),
                        ];
                        if (rows.length === 0) return;
                        e.preventDefault();
                        const current = rows.indexOf(
                          document.activeElement as HTMLButtonElement,
                        );
                        const next =
                          e.key === "Home"
                            ? 0
                            : e.key === "End"
                              ? rows.length - 1
                              : current === -1
                                ? e.key === "ArrowDown"
                                  ? 0
                                  : rows.length - 1
                                : (current + (e.key === "ArrowDown" ? 1 : -1) + rows.length) %
                                  rows.length;
                        rows[next].focus();
                      }}
                    >
                      <div class="ship-stage__model-pick-menu">
                        <PlaneModelMenu
                          options={props.planeModels}
                          selected={modelSelection.value}
                          onSelect={setModelSelection}
                        />
                      </div>
                    </HkSelectPanel>
                  </>
                ) : null}
                {viewMode.value === "3d" && modelSelection.value === "hull" ? (
                  <div class="ship-stage__wl" role="group">
                    <button
                      type="button"
                      class={["ship-stage__wl-btn", showWaterline.value ? "is-active" : ""].join(" ")}
                      data-hint={t("ships.detail.stage.waterline")}
                      aria-label={t("ships.detail.stage.waterline")}
                      aria-pressed={showWaterline.value}
                      onClick={toggleWaterline}
                    >
                      {t("ships.detail.stage.waterline")}
                    </button>
                  </div>
                ) : null}
                <HkTabs
                  variant="segmented"
                  modelValue={viewMode.value}
                  onUpdate:modelValue={(v: string) => setViewMode(v as "2d" | "3d")}
                  tabs={[
                    { key: "3d", label: "3D", disabled: updater.portable },
                    { key: "2d", label: "2D" },
                  ]}
                />
              </>
            ) : null}
            {/* Stage visibility switch — stays available even while hidden so
                the hologram can be brought back from the collapsed bar. */}
            <div class="ship-stage__vis" role="group">
              <button
                type="button"
                class={["ship-stage__vis-btn", props.hidden ? "" : "is-active"].join(" ")}
                onClick={() => emit("update:hidden", !props.hidden)}
                aria-pressed={!props.hidden}
              >
                {props.hidden ? t("ships.detail.stage.show") : t("ships.detail.stage.hide")}
              </button>
            </div>
          </div>
        </div>
      );
    };
  },
});
