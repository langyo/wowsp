/**
 * GLB model loading utilities for the holographic 3D scene.
 *
 * Ship and map models are pre-converted GLB files. Availability is discovered
 * two ways: the build-time glob over `src/res/models/{ships,maps,planes,
 * props}/*.glb` (the tracked publicDir copies — the GLBs themselves are
 * gitignored, so fresh checkouts glob EMPTY), and the runtime model pack the
 * Tauri shell downloads from GitHub Releases (`res-latest`) into
 * `%LOCALAPPDATA%/WoWSP/models/` on first launch. When the pack cache is
 * wired, URLs are constructed OPTIMISTICALLY for any stem — a build without
 * bundled GLBs must still serve models from the runtime cache. A ship never
 * resolves to a single optimistic URL: it expands into an ORDERED CANDIDATE
 * CHAIN of stems (`ship_models.json` index → baseName → display name →
 * offline-DB English name → CLR-suffix-stripped base), and `loadGlbModel`
 * walks the chain until one candidate fetches AND parses; only when every
 * candidate fails does the caller's per-ship fallback take over (substitute
 * hull → placeholder), exactly like any other load failure.
 *
 * MOBILE (phone app build): the pack ships inside the APK's assets, and the
 * webui build keeps the GLBs (WOWSP_MOBILE_BUNDLE=1 skips prune-baked-glb).
 * Startup wires the pack cache through `wireModelPackFromShell()`, which
 * every surface calls (AppShell at boot, the replay view at mount). It is
 * UNCONDITIONAL inside the Tauri shell — `tauri dev` included — so the
 * loader always holds the shell's `res_cache_root` before a scene asks for
 * a URL (production's ensure/download pass only FILLS a missing pack; it is
 * not what wires the loader). A plain browser tab stays unwired and every
 * URL below resolves SAME-ORIGIN (`/models/...`) straight out of the
 * read-only APK assets / Vite tree — the exact fallback the unwired state
 * already produces. `fetchModelResource`'s GLB-magic validation keeps the
 * WebView's SPA-fallback answers from poisoning loads there too.
 *
 * ## Skin → base model dedup
 * `src/data/ship_models.json` maps each shipId to a `baseName`.
 */

import shipModelNames from "../../data/ship_models.json";
import shipNamesDbRaw from "../../data/ship_names.json";
import shipDescriptionsDbRaw from "../../data/ship_descriptions.json";
import silhouetteBoxesRaw from "../../res/models/silhouette_boxes.json";
import planeForwardRaw from "../../res/models/plane_forward.json";
import nationNamesDbRaw from "../../data/nation_names.json";
import { ref } from "vue";
import { runtimeShipEntry } from "@/utils/runtimeShipDb";
import { isNative } from "@/utils/platform";
import { resPackApi } from "@/api/modules/respack";
import { wireInsightsPack } from "./insightsLoader";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

// ── Model-pack cache (populated by initModelPack) ───────────────────────
let _modelCacheRoot: string | null = null;
let _convertFileSrc: ((path: string) => string) | null = null;

/** Call once at startup to wire up the downloaded model pack.  Safe to call
 *  multiple times — only the first invocation actually fetches. */
export async function initModelPack(fetch: () => Promise<string>): Promise<void> {
  if (_modelCacheRoot) return;
  // Lazy-load convertFileSrc. The npm module resolves in plain browsers
  // too, but the call itself needs the Tauri internals — unwired here (null)
  // every URL below falls back to the same-origin /models/... paths, which
  // is exactly what `?mobileApp=1` browser emulation wants.
  try {
    const mod = await import("@tauri-apps/api/core");
    _convertFileSrc = isNative() ? mod.convertFileSrc : null;
  } catch {
    _convertFileSrc = null;
  }
  try {
    _modelCacheRoot = await fetch();
    // The insights rail (insightsLoader.ts) rides the same pack — hand it
    // the wiring so its loaders can read <cacheRoot>/insights/*, falling
    // back to the bundled docs while unwired.
    wireInsightsPack(_convertFileSrc, _modelCacheRoot);
    // The pack predates the WebP migration until proven otherwise — learn
    // its minimap extension before the first board renders (prod only:
    // dev serves the repo tree through the publicDir paths).
    if (!import.meta.env.DEV) probeMinimapPackEra();
    if (import.meta.env.DEV) console.log("[modelLoader] using cache:", _modelCacheRoot);
  } catch {
    console.warn("[modelLoader] model pack unavailable, falling back to publicDir");
  }
}

/** Whether the model-pack cache is wired up (initModelPack succeeded). */
export function isModelPackReady(): boolean {
  return _modelCacheRoot != null;
}

/** Wire the loader to the shell's model-pack cache. This is the ONE startup
 *  entry point every surface uses — AppShell at boot, the replay view at
 *  mount — and it is unconditional inside the Tauri shell (`tauri dev`
 *  included), so a surface can never ask for a model, or run the resource
 *  diagnostic, against a loader that still reports `cacheRoot = null`
 *  (unwired). Production's ensure/download pass is only the path that FILLS
 *  a missing pack; it is not what wires the loader.
 *
 *  Idempotent (initModelPack's guard, plus one shared in-flight promise so
 *  the boot-time and replay-view calls cannot double-probe the pack) and a
 *  no-op in a plain browser tab, where `/models/...` is the only source. */
let _wiring: Promise<void> | null = null;

export function wireModelPackFromShell(): Promise<void> {
  if (_modelCacheRoot || !isNative()) return Promise.resolve();
  if (_wiring) return _wiring;
  _wiring = (async () => {
    try {
      const root = await resPackApi.resCacheRoot();
      if (root) await initModelPack(async () => root);
    } catch {
      // Older shell / IPC hiccup — the same-origin /models/... paths serve.
    } finally {
      // Release the slot: a later surface retries when the first pass
      // found no pack yet (the ensure/download pass may have filled it).
      _wiring = null;
    }
  })();
  return _wiring;
}

// ── Resource-health probes (see features/holographic/resourceHealth.ts) ──
/** Live model-pack wiring — the SAME root + convertFileSrc the URL
 *  builders below use. The in-app resource-health diagnostic must construct
 *  its probe URLs exactly like the loader does, or it would diagnose a
 *  different environment than the one the scene actually fetches from. */
export interface ModelPackWiring {
  cacheRoot: string | null;
  convertFileSrc: ((path: string) => string) | null;
}

export function modelPackWiring(): ModelPackWiring {
  return { cacheRoot: _modelCacheRoot, convertFileSrc: _convertFileSrc };
}

/** Build the loader-form asset URL for a pack-relative file
 *  (".res-version.json", "models/ships/X.glb", …). `wiring` defaults to
 *  the live loader wiring; a caller may pass the RPC-reported root instead
 *  when the loader has not wired yet. Null when the asset protocol or the
 *  root is unavailable. */
export function packFileUrl(
  relPath: string,
  wiring?: ModelPackWiring,
): string | null {
  const root = wiring ? wiring.cacheRoot : _modelCacheRoot;
  const convert = wiring ? wiring.convertFileSrc : _convertFileSrc;
  const rel = relPath.replace(/^[\\/]+/, "");
  if (!root || !convert || !rel) return null;
  return convert(`${root}/${rel}`);
}

// ── Ship model availability (lowercase → original-casing stem map) ──────
const _shipGlobKeys = Object.keys(
  import.meta.glob("../../res/models/ships/*.glb"),
);
const shipCasedByLower = new Map<string, string>();
for (const path of _shipGlobKeys) {
  const original = path.split("/").pop()!.replace(/\.glb$/i, "");
  shipCasedByLower.set(original.toLowerCase(), original);
}

// ── Map model availability ───────────────────────────────────────────────
const _mapGlobKeys = Object.keys(
  import.meta.glob("../../res/models/maps/*.glb"),
);
const mapCasedByLower = new Map<string, string>();
for (const path of _mapGlobKeys) {
  const original = path.split("/").pop()!.replace(/\.glb$/i, "");
  mapCasedByLower.set(original.toLowerCase(), original);
}

// ── Plane model availability (keyed by GameParams index, e.g. PJAF206) ───
const _planeGlobKeys = Object.keys(
  import.meta.glob("../../res/models/planes/*.glb"),
);
const planeCasedByLower = new Map<string, string>();
for (const path of _planeGlobKeys) {
  const original = path.split("/").pop()!.replace(/\.glb$/i, "");
  planeCasedByLower.set(original.toLowerCase(), original);
}

// ── Shared projectile props (shell, torpedo) ─────────────────────────────
const _propGlobKeys = Object.keys(
  import.meta.glob("../../res/models/props/*.glb"),
);
const propCasedByLower = new Map<string, string>();
for (const path of _propGlobKeys) {
  const original = path.split("/").pop()!.replace(/\.glb$/i, "");
  propCasedByLower.set(original.toLowerCase(), original);
}

/** Build-time glob sizes — the only model-file counts available without a
 *  directory listing (the asset protocol cannot enumerate directories).
 *  Production dists prune every GLB, so these are nonzero only on a dev
 *  tree or the mobile bundle; the resource-health diagnostic reports them
 *  as the bundled fallback figure next to its roster probes. */
export interface BundledModelCounts {
  ships: number;
  maps: number;
  planes: number;
  props: number;
}

export function bundledModelCounts(): BundledModelCounts {
  return {
    ships: shipCasedByLower.size,
    maps: mapCasedByLower.size,
    planes: planeCasedByLower.size,
    props: propCasedByLower.size,
  };
}

// ── ship_models.json mapping ─────────────────────────────────────────────
interface ShipModelEntry {
  index: string;
  name: string;
  baseName: string;
  originShipName: string;
  hullModel: string | null;
}
const shipModelMap = shipModelNames as Record<string, ShipModelEntry>;

// ── URL resolvers ────────────────────────────────────────────────────────
// When the model-pack cache is available, serve via convertFileSrc; otherwise
// fall back to publicDir paths.

function toUrl(
  cacheRoot: string | null,
  kind: "ships" | "maps" | "planes" | "props",
  cased: string,
): string {
  // The Tauri asset protocol also works under `tauri dev` (the vite origin
  // runs inside the tauri webview), and fetchModelResource prefers the pack
  // cache for asset URLs (the dist only carries the 2D subset since the
  // prune-baked-glb step) — so the embedded rung only wins for files the
  // cache lacks, which is exactly the desired precedence.
  if (cacheRoot && _convertFileSrc) {
    return _convertFileSrc(`${cacheRoot}/models/${kind}/${cased}.glb`);
  }
  return `/models/${kind}/${cased}.glb`;
}

/** Cache URL for a stem the build-time glob doesn't know, or null when the
 *  pack cache isn't wired (plain-browser dev) or the asset protocol is
 *  unavailable. The GLBs are gitignored, so builds from a fresh checkout glob
 *  an EMPTY directory even though the runtime model pack (downloaded by the
 *  shell, thousands of ships) sits fully populated — gating URL construction
 *  on the glob alone made every ship render the placeholder hull in such
 *  builds. Trusting the stem moves availability to runtime; a file the pack
 *  lacks simply 404s into the normal per-ship fallback. */
function optimisticCacheUrl(
  kind: "ships" | "maps" | "planes" | "props",
  stem: string,
): string | null {
  if (!_modelCacheRoot || !_convertFileSrc) return null;
  try {
    return toUrl(_modelCacheRoot, kind, stem);
  } catch {
    return null;
  }
}

function shipModelUrl(stem: string): string | null {
  const key = stem.toLowerCase();
  const cased = shipCasedByLower.get(key);
  return cased ? toUrl(_modelCacheRoot, "ships", cased) : optimisticCacheUrl("ships", stem);
}

function mapModelUrl(stem: string): string | null {
  const key = stem.toLowerCase();
  const cased = mapCasedByLower.get(key);
  return cased ? toUrl(_modelCacheRoot, "maps", cased) : optimisticCacheUrl("maps", stem);
}

export function resolveShipModelUrl(
  displayName: string | undefined,
  modelDir: string | undefined,
): string | null {
  if (displayName) {
    const url = shipModelUrl(displayName);
    if (url) return url;
  }
  if (modelDir) {
    const url = shipModelUrl(modelDir);
    if (url) return url;
  }
  return null;
}

/**
 * Ordered model-stem candidates for a ship: the `ship_models.json` index →
 * baseName → the (possibly localized) display name → the offline DB's
 * English name — then, last, the base behind a Lesta "CLR" suffix. Lesta's
 * colour/clone series names ships "<Base Ship> CLR" ("Schlieffen CLR") while
 * the model pack bakes only the base hull, so the suffix-stripped stem
 * closes the chain. Pure data function (no model-pack wiring) so it stays
 * unit-testable; dedupes case-insensitively, preserving first-seen casing.
 */
export function shipModelStemCandidates(
  shipId: number | string | undefined,
  fallbackName?: string,
): string[] {
  const stems: string[] = [];
  const push = (stem: string | null | undefined): void => {
    const s = stem?.trim();
    if (!s) return;
    if (stems.some((x) => x.toLowerCase() === s.toLowerCase())) return;
    stems.push(s);
  };
  if (shipId != null) {
    const entry = shipModelMap[String(shipId)];
    push(entry?.index);
    push(entry?.baseName);
  }
  // Direct name lookup bypasses ship_models.json (handles ships not yet
  // mapped, or custom skins whose GLB filename matches the ship name).
  push(fallbackName);
  // GLB filenames are English stems — a localized display name (the
  // encyclopedia store overlays names per the data-language setting) never
  // matches. Try the offline DB's English name before giving up.
  const english = shipNameFromOfflineDb(shipId, "en-US");
  push(english);
  for (const name of [fallbackName, english]) {
    const trimmed = name?.trim();
    if (trimmed && /\s+clr$/i.test(trimmed)) push(trimmed.replace(/\s+clr$/i, ""));
  }
  return stems;
}

/** Model URL for every stem candidate, in order. Optimistic pack-cache URLs
 *  are included per stem — availability is settled at LOAD time by the
 *  chain-walking `loadGlbModel`, not here. */
export function shipModelUrlCandidates(
  shipId: number | string | undefined,
  fallbackName?: string,
): string[] {
  const urls: string[] = [];
  for (const stem of shipModelStemCandidates(shipId, fallbackName)) {
    const url = shipModelUrl(stem);
    if (url) urls.push(url);
  }
  return urls;
}

/** Armor GLB chain: the `*_armor.glb` sibling of every hull candidate. */
export function shipArmorUrlCandidates(
  shipId: number | string | undefined,
): string[] {
  return shipModelUrlCandidates(shipId).map((url) => url.replace(/\.glb$/, "_armor.glb"));
}

export function resolveShipModelByShipId(
  shipId: number | string | undefined,
  fallbackName?: string,
): string | null {
  return shipModelUrlCandidates(shipId, fallbackName)[0] ?? null;
}

/** Ship display name from the baked model DB (ship_models.json). `baseName`
 *  is the English ship name for most entries; entries whose base is just the
 *  WG index code (e.g. "PRSC709", "PASA026640") yield null. Last-resort
 *  ship-name fallback when the encyclopedia lacks the ship (event/premium
 *  ships, offline mock). */
export function shipNameFromModelDb(shipId: number | string | undefined): string | null {
  if (shipId == null) return null;
  const entry = shipModelMap[String(shipId)];
  const base = entry?.baseName?.trim();
  if (!base || base === entry?.index || /^P[A-Z]{3}\d{3,6}$/.test(base)) return null;
  return base;
}

/** Cased model filename stem for a ship (the key used by silhouettes.json).
 *  Tries the WG index then the baseName, matching the GLB filename on disk. */
export function shipModelStem(
  shipId: number | string | undefined,
  fallbackName?: string,
): string | null {
  if (shipId != null) {
    const entry = shipModelMap[String(shipId)];
    for (const cand of [entry?.index, entry?.baseName]) {
      if (!cand) continue;
      const cased = shipCasedByLower.get(cand.toLowerCase());
      if (cased) return cased;
    }
  }
  if (fallbackName) {
    const cased = shipCasedByLower.get(fallbackName.toLowerCase());
    if (cased) return cased;
  }
  return null;
}

// Silhouette art is baked as WebP (lossless — exact plaque edges); the
// mixed glob keeps packs/caches still holding .png rendering while the
// channel migrates.
const _silhouetteGlobKeys = Object.keys(
  import.meta.glob("../../res/models/silhouettes/*.{png,webp}"),
);
const silhouetteExtByIndex = new Map<string, string>();
for (const path of _silhouetteGlobKeys) {
  const name = path.split("/").pop()!;
  const dot = name.lastIndexOf(".");
  silhouetteExtByIndex.set(name.slice(0, dot), name.slice(dot));
}

// Aircraft GLB forward orientation: +1 = the model's nose is at local +Z
// (the convention ships use), −1 = the art was baked nose-first along −Z.
// The game's own aircraft assets were authored BOTH ways (baked profile
// check: 482 of the 872 classifiable models face −Z), so a single global
// rotation can never be right — the plane pool counter-rotates the −Z
// half here. Unknown/ambiguous indices (64) stay untouched.
// Generated by scripts/model_convert/extract_plane_forward.ts.
const planeForwardByIndex: Record<string, number> = planeForwardRaw;

/** The generator always writes `[top, bottom]` pairs; the JSON module types
 *  them as loose `number[]`, so every entry is checked once at module load
 *  instead of asserted. */
function silhouetteTable(raw: Record<string, number[]>): Record<string, [number, number]> {
  const table: Record<string, [number, number]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value.length !== 2) throw new Error(`silhouette_boxes.json: ${key} is not a [top, bottom] pair`);
    table[key] = [value[0], value[1]];
  }
  return table;
}

/** Local +Z nose sign for a plane model index (1 = +Z, −1 = −Z, 0 =
 *  unknown/ambiguous). */
export function planeForwardSign(index: string | undefined): 1 | -1 | 0 {
  if (!index) return 0;
  const sign = planeForwardByIndex[index];
  return sign === 1 ? 1 : sign === -1 ? -1 : 0;
}

/** URL of the game's own hull silhouette bitmap for a ship
 *  (gui/ships_silhouettes/<INDEX>.<webp|png>, shipped under
 *  res/models/silhouettes). This is the exact in-game HP plaque art — no
 *  outline extraction. */
export function shipSilhouetteUrl(shipId: number | string | undefined): string | null {
  if (shipId == null) return null;
  const entry = shipModelMap[String(shipId)];
  const index = entry?.index;
  if (!index) return null;
  return "/models/silhouettes/" + index + (silhouetteExtByIndex.get(index) ?? ".webp");
}

// Per-ship VERTICAL crop of the silhouette art: the alpha bounding band
// [top, bottom] inside the 404×155 bitmap canvas. The pack's art carries
// large transparent bands above/below the hull (median content height 86 of
// 155 px, some carriers only 60), and drawing the whole canvas made the
// plaque roughly twice as tall as the ship it shows. The card crops to this
// band at the art's native ratio instead of squashing it (user report: keep
// 1:1, but lower the card). Generated from the pack by
// scripts/model_convert/extract_silhouette_boxes.py — regenerate it whenever
// the silhouette art changes.
const silhouetteBoxByIndex = silhouetteTable(silhouetteBoxesRaw);

/** Alpha bounding band [top, bottom] of a ship's silhouette bitmap within
 *  the 404×155 canvas, or null for an unknown ship / unpacked art. */
export function shipSilhouetteBox(
  shipId: number | string | undefined,
): { top: number; bottom: number } | null {
  if (shipId == null) return null;
  const index = shipModelMap[String(shipId)]?.index;
  const box = index ? silhouetteBoxByIndex[index] : undefined;
  if (!box) return null;
  return { top: box[0], bottom: box[1] };
}

// ── Offline ship-name DB (GameParams + game gettext catalogs) ───────────
// `ship_names.json` covers EVERY ship (incl. event/clone ships the WG
// encyclopedia misses) with localized names per WG language code, produced
// by `scripts/model_convert/extract_ship_names.py`.

interface ShipNameEntry {
  index: string;
  tier?: number | null;
  type?: string | null;
  nation?: string | null;
  /** Max hull HP across upgrade modules (GameParams), when available. */
  hp?: number | null;
  names: Record<string, string>;
}
const shipNameMap =
  (shipNamesDbRaw as Record<string, ShipNameEntry>) ?? {};

/** Full offline DB entry for a shipId, if present. The baked DB is consulted
 *  first; ships it predates (new releases / collaboration clones) fall
 *  through to the runtime GameParams registrations
 *  (`utils/runtimeShipDb`, fed by features/replay/runtimeShipIdentity),
 *  wrapped into this file's `ShipNameEntry` shape so callers need no second
 *  code path. Runtime entries carry no bake-grade fields (hp, the WG
 *  language catalog) — those stay null/empty and the consumers already
 *  tolerate that. */
export function shipOfflineEntry(
  shipId: number | string | undefined,
): ShipNameEntry | null {
  if (shipId == null) return null;
  const baked = shipNameMap[String(shipId)];
  if (baked) return baked;
  const rt = runtimeShipEntry(shipId);
  if (!rt) return null;
  return {
    index: rt.index ?? "",
    tier: rt.tier ?? null,
    type: rt.type ?? null,
    nation: rt.nation ?? null,
    hp: null,
    names: rt.names ?? {},
  };
}

/** Localized ship name from the complete offline DB. `lang` is the WG
 *  language code ("zh-cn", "zh-sg", "en", ...); falls back to English. */
export function shipNameFromOfflineDb(
  shipId: number | string | undefined,
  lang?: string,
): string | null {
  const entry = shipOfflineEntry(shipId);
  if (!entry) return null;
  if (lang && entry.names[lang]) return entry.names[lang];
  // Cross-language fallback: en-US (the GLB-stem spelling and the only
  // language every entry carries — the Lesta merge writes ru-RU + en-US,
  // with zh/ja only where curated), then a bare "en", then any value. The
  // first-value rung used to hand back ru-RU for every un-curated Lesta
  // ship in a zh-CN UI — English is the lesser wrong.
  const values = Object.values(entry.names);
  return entry.names["en-US"] ?? entry.names["en"] ?? (values.length > 0 ? values[0] : null);
}

// ── Offline ship-description DB (zh zoo/formal split) ───────────────────
// `ship_descriptions.json` is produced by
// `scripts/model_convert/extract_ship_descriptions.py` from the game gettext
// catalogs. The WG encyclopedia API serves the same harmonized CN
// simplified-Chinese description (IJN ships as animals, Yamato = 鲸) on every
// realm; the 国服 zoo text and the 亚服 formal 简/繁 texts live ONLY in the
// client catalogs, so the Chinese trio is baked here for the overlay.

interface ShipDescriptionEntry {
  descriptions: Record<string, string>;
}
const shipDescriptionMap =
  (shipDescriptionsDbRaw as Record<string, ShipDescriptionEntry>) ?? {};

/** Localized ship description from the offline DB, EXACT language only —
 *  unlike shipNameFromOfflineDb there is no cross-language fallback: when the
 *  entry (or its translation for `lang`) is missing, null is returned and the
 *  caller keeps the WG API description, which is already language-appropriate
 *  (only the zh-CN/zh-SG/zh-TW realm split needs this overlay at all). */
export function shipDescriptionFromOfflineDb(
  shipId: number | string | undefined,
  lang?: string,
): string | null {
  if (shipId == null) return null;
  const entry = shipDescriptionMap[String(shipId)];
  const text = lang ? entry?.descriptions[lang] : undefined;
  return text ?? null;
}

/** Localized nation label from the baked game-file DB (nation_names.json,
 *  produced by scripts/model_convert/extract_nation_names.py). The WG API
 *  only returns nation codes; the display names follow the selected data
 *  language — including the 国服-only X-系 harmonized names (R系/M系/...)
 *  which no WG locale file carries. `nation` accepts both WG API codes
 *  ("uk", "ussr") and GameParams codes ("united_kingdom", "russia"); the DB
 *  bakes both spellings. Falls back en-US → null. */
export function nationNameFromDb(
  nation: string | undefined | null,
  lang?: string,
): string | null {
  if (!nation) return null;
  const key = nation.toLowerCase();
  const db = nationNamesDbRaw as Record<string, Record<string, string>>;
  for (const code of lang ? [lang, "en-US"] : ["en-US"]) {
    const label = db[code]?.[key];
    if (label) return label;
  }
  return null;
}

export function resolveMapModelUrl(spaceId: string | undefined): string | null {
  if (!spaceId) return null;
  const clean = spaceId.replace(/^spaces\//, "").toLowerCase();
  return mapModelUrl(clean);
}

/** Plane model GLB by GameParams index (e.g. "PJAF206"), if baked. */
export function resolvePlaneModelUrl(index: string | undefined): string | null {
  if (!index) return null;
  const cased = planeCasedByLower.get(index.toLowerCase());
  return cased ? toUrl(_modelCacheRoot, "planes", cased) : optimisticCacheUrl("planes", index);
}

/** Shared projectile prop GLB ("shell" | "torpedo"), if baked. */
export function resolvePropModelUrl(name: "shell" | "torpedo"): string | null {
  const cased = propCasedByLower.get(name);
  return cased ? toUrl(_modelCacheRoot, "props", cased) : optimisticCacheUrl("props", name);
}

// ── Minimap base art (game minimap composite) + world bounds ────────────
// `minimaps/<spaceId>.webp` is the water+land composite the game itself
// draws on the in-battle minimap; `minimaps.json` carries each map's world
// bounds (space.settings chunks x100 — the same coordinate frame as replay
// entity positions and the baked terrain GLBs). Both are produced by
// `scripts/model_convert/extract_minimaps.py`. The glob tolerates .png
// siblings (pack trees predating the WebP migration).

export interface MapBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

const _minimapGlobKeys = Object.keys(
  import.meta.glob("../../res/models/maps/minimaps/*.{png,webp}"),
);
const minimapCasedByLower = new Map<string, string>();
const minimapExtByCased = new Map<string, string>();
for (const path of _minimapGlobKeys) {
  const name = path.split("/").pop()!;
  const dot = name.lastIndexOf(".");
  const original = name.slice(0, dot);
  minimapCasedByLower.set(original.toLowerCase(), original);
  minimapExtByCased.set(original, name.slice(dot));
}

// ── Minimap pack era (pre-WebP resource packs) ──────────────────────────
// The WebP migration (#1178) converted every repo-shipped minimap, so the
// compile-time glob above now only knows .webp extensions — but the prod
// URL below points into the DOWNLOADED resource pack, and a pack fetched
// before the migration still holds an all-.png tree on disk. A .webp URL
// into a .png pack 404s every 2D map image (user report 2026-10-19: all
// map art went blank). One producer run generates the whole subtree, so
// ONE representative probe decides the family's extension — and the flag
// only ever flips on a CONFIRMED .png hit (a probe 200, or the cross-era
// <img>/Image retry actually loading). A blind flip on any load error
// poisoned the whole session off one transient miss (user report
// 2026-10-21: a resource-pack delta rewriting the cache files while the
// replay view loaded its art flipped the family to .png, and every later
// map's webp art 404'd until the app restarted).
const minimapPackPng = ref(false);

let _pngEraProbe: Promise<void> | null = null;

/** Fetch-probe whether the wired pack carries .png minimaps for one
 *  representative stem, flipping the family when it does. Shared by the
 *  wiring-time probe and the load-error backstop; concurrent callers ride
 *  the same in-flight fetch. */
function probeMinimapPngEra(): Promise<void> {
  if (!_pngEraProbe) {
    const run = async (): Promise<void> => {
      if (!_modelCacheRoot || !_convertFileSrc) return;
      const stem = minimapExtByCased.keys().next().value;
      if (!stem) return;
      const url = _convertFileSrc(`${_modelCacheRoot}/models/maps/minimaps/${stem}.png`);
      try {
        if ((await fetch(url)).ok) minimapPackPng.value = true;
      } catch {
        // Unreadable cache — the per-file retries remain as the backstop.
      }
    };
    _pngEraProbe = run().finally(() => {
      _pngEraProbe = null;
    });
  }
  return _pngEraProbe;
}

/** Probe the pack's actual minimap extension once it is wired: if any
 * known stem exists as .png in the cache, the family is pre-WebP. Called
 * by initModelPack (and by tests); fire-and-forget by design. */
export function probeMinimapPackEra(): void {
  void probeMinimapPngEra();
}

/** Backstop for reactive minimap <img> tags (their onError lands here):
 * re-probe instead of flipping blindly, so a transient miss (pack
 * mid-update) cannot 404 every later map's art for the whole session. */
export function noteMapMinimapLoadError(): void {
  void probeMinimapPngEra();
}

/** URL of the game's own minimap art for a space id, if extracted. */
export function resolveMapMinimapUrl(spaceId: string | undefined): string | null {
  return resolveMapMinimapUrlForExt(spaceId, null);
}

/** Same URL with an explicit extension override — `null` keeps the
 *  era-derived default (the pack era decides first; the repo glob's
 *  extension — .webp today — is the default). */
function resolveMapMinimapUrlForExt(
  spaceId: string | undefined,
  extOverride: string | null,
): string | null {
  if (!spaceId) return null;
  const clean = spaceId.replace(/^spaces\//, "").toLowerCase();
  const cased = minimapCasedByLower.get(clean);
  if (!cased) return null;
  const ext = extOverride ?? minimapEraExt(spaceId) ?? ".webp";
  const withExt = `${cased}${ext}`;
  if (!import.meta.env.DEV && _modelCacheRoot && _convertFileSrc) {
    return _convertFileSrc(`${_modelCacheRoot}/models/maps/minimaps/${withExt}`);
  }
  return `/models/maps/minimaps/${withExt}`;
}

/** The era-derived extension for a known space id — null when the repo
 *  glob doesn't know the space. The cross-era retry's starting point. */
function minimapEraExt(spaceId: string | undefined): string | null {
  if (!spaceId) return null;
  const clean = spaceId.replace(/^spaces\//, "").toLowerCase();
  const cased = minimapCasedByLower.get(clean);
  if (!cased) return null;
  return minimapPackPng.value ? ".png" : (minimapExtByCased.get(cased) ?? ".webp");
}

/** Load one minimap's art for canvas pipelines (drawImage feeders), with
 * the pack-era fallback built in: a failed first attempt retries the
 * OTHER extension once, and only a .png retry that actually loads locks
 * the family; resolves null when both attempts fail (callers keep their
 * designed dark-sea paint) without flipping anything. */
export function loadMapMinimapImage(
  spaceId: string | undefined | null,
): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    // Derive the era-chosen FIRST extension up front so the retry always
    // aims at the other one — even when the family is already png-locked.
    const firstExt = minimapEraExt(spaceId ?? undefined);
    if (!firstExt) return resolve(null); // unknown space — no art either era
    // Per extension BOTH layers in order: the pack cache when wired, then
    // the bundled same-origin asset. A pack that lags the repo's minimap
    // set (or a map the pack dropped) must not blank a card the binary
    // actually embeds — the bundled copy is the designed last resort.
    const urlsFor = (ext: string): string[] => {
      const urls: string[] = [];
      const packUrl = resolveMapMinimapUrlForExt(spaceId ?? undefined, ext);
      if (packUrl) urls.push(packUrl);
      const clean = (spaceId ?? "").replace(/^spaces\//, "").toLowerCase();
      const cased = minimapCasedByLower.get(clean);
      if (cased) {
        const bundled = `/models/maps/minimaps/${cased}${ext}`;
        if (!urls.includes(bundled)) urls.push(bundled);
      }
      return urls;
    };
    const attempt = (ext: string, retried: boolean): void => {
      const urls = urlsFor(ext);
      if (urls.length === 0) return resolve(null);
      // Whether this extension's chain opens with the PACK layer: when it
      // does, a bundled .png hit must NOT flip the era lock (the pack may
      // legitimately hold .webp while a bundled .png sibling exists).
      const opensWithPack = !urls[0]!.startsWith("/models/maps/minimaps/");
      let i = 0;
      const tryNext = (): void => {
        const url = urls[i++];
        if (url == null) {
          if (!retried) {
            // Retry the other extension WITHOUT flipping the family first —
            // a transient miss (the pack mid-update) must resolve null for
            // THIS map only, not 404 every later map's art too.
            return attempt(ext === ".png" ? ".webp" : ".png", true);
          }
          return resolve(null);
        }
        // Whether THIS candidate is the pack layer (the bundled fallback
        // must never flip the era lock — the repo ships .webp today).
        const isPackUrl = !url.startsWith("/models/maps/minimaps/");
        const img = new Image();
        img.onload = () => {
          // The cross-era retry hit a .png: lock the family so later
          // loads skip the doomed .webp miss — EXCEPT when the pack is
          // wired and the hit was its BUNDLED sibling (a bundled .png must
          // not claim the pack era; the pack may hold .webp). Every other
          // .png hit (dev, unwired deployments, the pack itself) locks.
          if (retried && ext === ".png" && (!opensWithPack || isPackUrl)) minimapPackPng.value = true;
          resolve(img);
        };
        img.onerror = tryNext;
        // Canvas-clean load: in the packaged app the pack URL lives on a
        // DIFFERENT origin (http://asset.localhost vs the webview's
        // http://tauri.localhost), so a plain load cross-origin-taints every
        // canvas the art lands on — the replay clip's GIF/WebP encoders
        // (getImageData) and every share-shot toBlob then die with "The canvas
        // has been tainted by cross-origin data" (2026-11-29 GIF-export
        // report). The asset protocol answers every asset response with
        // Access-Control-Allow-Origin: <window origin>, so the request
        // succeeds and the decoded image stays origin-clean; the attribute
        // is a no-op for the same-origin dev / embedded-copy URLs.
        // It MUST precede src — the load's CORS mode is fixed when it starts.
        img.crossOrigin = "anonymous";
        img.src = url;
      };
      tryNext();
    };
    attempt(firstExt, false);
  });
}

let _mapBoundsPromise: Promise<Map<string, MapBounds>> | null = null;

/** URL of the minimap world-bounds index, built EXACTLY like
 *  loadMapBounds (dev reads the repo's publicDir copy even when a pack is
 *  wired). The resource-health probe reads the same URL the board reads. */
export function resolveMapBoundsUrl(): string {
  return !import.meta.env.DEV && _modelCacheRoot && _convertFileSrc
    ? _convertFileSrc(`${_modelCacheRoot}/models/maps/minimaps.json`)
    : "/models/maps/minimaps.json";
}

/** Lazy-load `minimaps.json` (space id → world bounds). BOTH layers are
 *  tried in order — the pack cache when wired, then the bundled same-origin
 *  copy — and a missing file or parse failure at every layer yields an
 *  empty map: callers fall back to data bounds. */
export function loadMapBounds(): Promise<Map<string, MapBounds>> {
  if (!_mapBoundsPromise) {
    const urls = [resolveMapBoundsUrl()];
    const bundled = "/models/maps/minimaps.json";
    if (!urls.includes(bundled)) urls.push(bundled);
    _mapBoundsPromise = (async () => {
      for (const url of urls) {
        try {
          const r = await fetchModelResource(url);
          if (r.ok) {
            return new Map(Object.entries((await r.json()) as Record<string, MapBounds>));
          }
        } catch {
          // try the next source
        }
      }
      return new Map<string, MapBounds>();
    })();
  }
  return _mapBoundsPromise;
}

let _silhouettesPromise: Promise<Record<string, { path: string }>> | null = null;

/** Lazy-load the hull silhouettes (keyed by the GLB filename). In production
 *  these come from the downloaded model pack, not the bundled publicDir. */
export function loadSilhouettes(): Promise<Record<string, { path: string }>> {
  if (!_silhouettesPromise) {
    const url =
      !import.meta.env.DEV && _modelCacheRoot && _convertFileSrc
        ? _convertFileSrc(_modelCacheRoot + "/models/silhouettes.json")
        : "/models/silhouettes.json";
    _silhouettesPromise = fetchModelResource(url)
      .then((r) => (r.ok ? r.json() : {}))
      .then((j) => j as Record<string, { path: string }>)
      .catch(() => ({} as Record<string, { path: string }>));
  }
  return _silhouettesPromise;
}

// ── Fallback resolution (tier / nation / type) ──────────────────────────

export interface ShipModelSpec {
  shipId: number;
  tier?: number | null;
  nation?: string | null;
  type?: string | null;
}

function resolveExact(spec: ShipModelSpec): string | null {
  if (spec.shipId == null) return null;
  const entry = shipModelMap[String(spec.shipId)];
  if (entry?.baseName) {
    const url = shipModelUrl(entry.baseName);
    if (url) return url;
  }
  return null;
}

export function resolveFallbackModel(
  spec: ShipModelSpec,
  ships: ShipModelSpec[],
): string | null {
  const tier = spec.tier;
  const type = spec.type?.toLowerCase();

  // Pool = encyclopedia ships + the offline DB (covers event/clone ships the
  // encyclopedia misses). A model URL only exists for shipIds that ship_models
  // knows, so candidates that resolveExact can't find are simply skipped.
  const pool: ShipModelSpec[] = [...ships];
  const seen = new Set<number>();
  for (const s of ships) seen.add(s.shipId);
  for (const [sidStr, e] of Object.entries(shipNameMap)) {
    const sid = Number(sidStr);
    if (!Number.isFinite(sid) || seen.has(sid)) continue;
    pool.push({ shipId: sid, tier: e.tier, nation: e.nation, type: e.type });
  }
  const match = (t: number | null | undefined, n: string | null | undefined, ty: string | null | undefined) =>
    pool.filter(
      (s) =>
        (t == null || s.tier === t) &&
        (n == null || s.nation?.toLowerCase() === n) &&
        (ty == null || s.type?.toLowerCase() === ty),
    );
  const firstUrl = (list: ShipModelSpec[]): string | null => {
    for (const s of list) {
      const url = resolveExact(s);
      if (url) return url;
    }
    return null;
  };

  // 1. Same class, nearby tier (±1).
  if (tier != null && type) {
    const nearby = match(tier, null, type);
    const url = firstUrl(
      nearby.sort((a, b) => Math.abs((a.tier ?? 99) - tier) - Math.abs((b.tier ?? 99) - tier)),
    );
    if (url) return url;
  }
  // 2. Same class, any tier.
  if (type) {
    const url = firstUrl(match(null, null, type));
    if (url) return url;
  }
  // 3. USA tier-8 ship of the same class.
  if (type) {
    const url = firstUrl(match(8, "usa", type));
    if (url) return url;
  }
  // 4. Absolute fallback: USA tier-8 cruiser.
  return firstUrl(match(8, "usa", "cruiser"));
}

/**
 * Ordered model-URL candidates for a holographic-map entry: the ship's own
 * chain, then the tier/nation/type substitute hull, then up to four
 * encyclopedia hulls as the last resort. The marker loader walks the chain;
 * only when every candidate fails does the same-role clone pool take over.
 */
export function resolveShipModelCandidatesForEntry(
  ship: ShipModelSpec | null | undefined,
  encyclopedia: ShipModelSpec[],
): string[] {
  const urls: string[] = [];
  const push = (url: string | null): void => {
    if (url && !urls.includes(url)) urls.push(url);
  };
  if (ship) {
    for (const url of shipModelUrlCandidates(ship.shipId)) push(url);
    push(resolveFallbackModel(ship, encyclopedia));
  }
  // Ultimate fallback: any model in the encyclopedia (capped — these are
  // arbitrary hulls and a handful of attempts already beat a bare cone).
  let extra = 0;
  for (const s of encyclopedia) {
    if (extra >= 4) break;
    const url = resolveExact(s);
    if (url) {
      push(url);
      extra++;
    }
  }
  return urls;
}

export function resolveShipModelForEntry(
  ship: ShipModelSpec | null | undefined,
  encyclopedia: ShipModelSpec[],
): string | null {
  return resolveShipModelCandidatesForEntry(ship, encyclopedia)[0] ?? null;
}

// ── GLTF loading ──────────────────────────────────────────────────────────
// Some baked GLBs have NUL-byte (0x00) JSON-chunk padding instead of the
// spec-mandated 0x20 (space).  fetch + fix the buffer before handing it to
// GLTFLoader so all generated models load regardless.

let _loaderPromise: Promise<GLTFLoader> | null = null;
function getLoader(): Promise<GLTFLoader> {
  if (!_loaderPromise) {
    _loaderPromise = (async () => {
      // Pack GLBs are meshopt+quantized by scripts/model_convert/
      // optimize_glbs.py — the decoder only engages when the
      // EXT_meshopt_compression extension is present, so legacy
      // uncompressed packs keep loading unchanged. Same wiring as the
      // shared loader the marketing site's showcases use
      // (@wowsp/holo's glbLoader).
      //
      // The decoder module is imported DYNAMICALLY, only when a GLB is
      // actually about to parse: it instantiates its embedded WASM at
      // module-evaluation time on the main thread, and this file rides
      // into chunks that never load a GLB (the tech-tree view shares
      // ShipsView's chunk) — a static import made every such page pay
      // the WASM init, and under a CSP without 'wasm-unsafe-eval' eat
      // its rejection as an unhandled promise error before any 3D view
      // even opened. Awaiting `ready` surfaces a blocked decoder as
      // this chain's readable error instead of a per-GLB mystery.
      const { MeshoptDecoder } = await import(
        "three/examples/jsm/libs/meshopt_decoder.module.js"
      );
      await MeshoptDecoder.ready;
      const loader = new GLTFLoader();
      loader.setMeshoptDecoder(MeshoptDecoder);
      return loader;
    })();
  }
  return _loaderPromise;
}

/**
 * Fetch a model-pack resource with an automatic fallback to the embedded
 * copy. The pack ships twice: inside the binary (frontendDist, a 2D-only
 * snapshot served from the app origin at `/models/...`) and in the cache
 * directory (served via the asset protocol). The CACHE copy is the primary
 * source — it tracks the published (possibly updated) content-addressed
 * pack, and an older embedded snapshot must never shadow a newer cached
 * file (the pre-0.4 embedded-first order caused exactly that staleness).
 * The embedded copy stays the fallback: for files the cache does not carry
 * and for machines whose system proxy/PAC routes `*.localhost`
 * pseudo-hosts through the proxy (Clash-style PACs only bypass bare
 * `localhost`) — those failures surface as raw "Failed to fetch"
 * TypeErrors; non-ok responses cover an incomplete cache.
 *
 * A miss can never be detected via the status code alone: Tauri's asset
 * resolver answers ANY unknown frontendDist path with the index.html SPA
 * fallback under HTTP 200 (`get_asset`'s `{path}.html` → `{path}/index.html`
 * → `index.html` ladder). The dist hasn't carried the GLBs since the
 * prune-baked-glb build step, so every embedded rung (and every plain
 * `/models/...` URL built while the pack cache is unwired) "succeeds" with
 * the app's own HTML — which then dies inside GLTFLoader as
 * `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`. Each candidate
 * is therefore validated by its payload before it counts as a hit (GLB
 * magic / JSON value start / non-HTML), and anything else — a non-2xx, a
 * poisoned 200, or a transport-level failure — falls through to the next
 * candidate instead of poisoning the caller.
 */
function payloadMatches(url: string, resp: Response, bytes: ArrayBuffer): boolean {
  // Order matters: Tauri's asset protocol labels REAL .glb files text/html
  // (its mime table has no .glb entry and the content sniff can't match one
  // either, so the Html fallback kicks in), so the content-type gate must
  // only arbitrate extensions whose payload we cannot sniff ourselves.
  const path = (decodeURIComponent(url).split(/[?#]/)[0] ?? url).toLowerCase();
  if (path.endsWith(".glb")) {
    if (bytes.byteLength < 4) return false;
    const head = new Uint8Array(bytes, 0, 4);
    // "glTF" — the binary container magic every baked model starts with.
    return head[0] === 0x67 && head[1] === 0x6c && head[2] === 0x54 && head[3] === 0x46;
  }
  if (path.endsWith(".json")) {
    const head = new TextDecoder().decode(bytes.slice(0, 64));
    return /^\s*[[{]/.test(head);
  }
  return !(resp.headers.get("content-type") ?? "").includes("text/html");
}

/** Why one source rung (pack-cache URL or embedded copy) missed — the
 *  structured form the UI needs to tell a MISSING file (the pack simply
 *  doesn't carry it) apart from a broken download path. */
export interface ModelSourceMiss {
  kind: "http" | "spa-fallback" | "transport";
  /** HTTP status for kind "http". */
  status?: number;
  /** Transport error text for kind "transport". */
  detail?: string;
}

/** Human-readable one-liner for a source miss (URL stays out — it rides
 *  in the error prefix and the console.warn instead). */
function describeSourceMiss(m: ModelSourceMiss): string {
  if (m.kind === "http") return `HTTP ${m.status}`;
  if (m.kind === "spa-fallback") return "missing file answered by the index.html SPA fallback";
  return `transport failure (${m.detail ?? "unknown"})`;
}

/** True when the rung PROVED the file isn't there (404 / the SPA-fallback
 *  HTML the asset resolver serves for unknown paths) — as opposed to a
 *  proxy-eaten request or a server-side failure, which prove nothing. */
function sourceMissIsAbsence(m: ModelSourceMiss): boolean {
  return m.kind === "spa-fallback" || (m.kind === "http" && m.status === 404);
}

/** One fetch attempt: a validated hit, or the structured reason it missed
 *  for the caller to log and step past. */
async function fetchCandidate(
  url: string,
): Promise<{ resp: Response; bytes: ArrayBuffer } | ModelSourceMiss> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return { kind: "http", status: resp.status };
    const bytes = await resp.arrayBuffer();
    if (!payloadMatches(url, resp, bytes)) {
      return { kind: "spa-fallback" };
    }
    return { resp, bytes };
  } catch (e) {
    return { kind: "transport", detail: (e as Error)?.message ?? String(e) };
  }
}

/** Every source rung of one model URL missed. Carries the structured
 *  misses so the chain wrapper can report "missing from the pack" vs a
 *  genuine failure; the message keeps the historical sentence shape. */
export class ModelResourceError extends Error {
  readonly name = "ModelResourceError";
  readonly misses: ModelSourceMiss[];

  constructor(url: string, misses: ModelSourceMiss[]) {
    super(`no usable source for ${url} (${misses.map(describeSourceMiss).join("; ")})`);
    this.misses = misses;
  }
}

export async function fetchModelResource(url: string): Promise<Response> {
  const isAsset = url.startsWith("http://asset.localhost/");
  // The asset URL is percent-encoded (backslashes and slashes alike), so
  // the cache-relative tail must be recovered from the DECODED form.
  const embedded = isAsset
    ? "/models/" + (decodeURIComponent(url).split("/models/")[1] ?? "")
    : url;
  const candidates = isAsset ? [url, embedded] : [url];
  const misses: ModelSourceMiss[] = [];
  for (const candidate of candidates) {
    const attempt = await fetchCandidate(candidate);
    if (!("kind" in attempt)) {
      return new Response(attempt.bytes, {
        status: attempt.resp.status,
        headers: attempt.resp.headers,
      });
    }
    misses.push(attempt);
    console.warn(`[modelLoader] ${describeSourceMiss(attempt)} for ${candidate}, trying next source`);
  }
  throw new ModelResourceError(url, misses);
}

function fixGlbPadding(buffer: ArrayBuffer): ArrayBuffer {
  const view = new DataView(buffer);
  if (buffer.byteLength < 20) return buffer;
  const magic = String.fromCharCode(
    view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3),
  );
  if (magic !== "glTF") return buffer;

  // JSON chunk starts at offset 12: 4B length + 4B type
  const jsonLen = view.getUint32(12, true);
  const jsonStart = 20;
  const jsonEnd = jsonStart + jsonLen;

  // Replace trailing NUL bytes in the JSON chunk with spaces (0x20).
  const bytes = new Uint8Array(buffer);
  let fixed = false;
  for (let i = jsonEnd - 1; i >= jsonStart && bytes[i] === 0; i--) {
    bytes[i] = 0x20; // space
    fixed = true;
  }
  if (fixed && import.meta.env.DEV) console.log("[modelLoader] fixed GLB JSON-chunk NUL padding");
  return buffer;
}

/** One chain step: fetch (with the embedded-copy fallback and payload
 *  validation) → NUL-padding fix → GLTFLoader parse. Throws with the
 *  candidate-specific reason so the chain wrapper can aggregate the misses. */
async function loadGlbFromUrl(url: string): Promise<THREE.Group> {
  if (import.meta.env.DEV) console.log("[modelLoader] loading:", url);
  const resp = await fetchModelResource(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${url}`);
  const raw = await resp.arrayBuffer();
  const fixed = fixGlbPadding(raw);
  const blob = new Blob([fixed], { type: "model/gltf-binary" });
  const blobUrl = URL.createObjectURL(blob);
  const loader = await getLoader();
  return new Promise<THREE.Group>((resolve, reject) => {
    loader.load(
      blobUrl,
      (gltf) => {
        URL.revokeObjectURL(blobUrl);
        if (import.meta.env.DEV) console.log("[modelLoader] loaded:", url);
        resolve(gltf.scene);
      },
      undefined,
      (err) => {
        URL.revokeObjectURL(blobUrl);
        console.error("[modelLoader] failed:", url, err);
        reject(err);
      },
    );
  });
}

/** One failed candidate of a GLB URL chain, decoded for humans: the UI's
 *  missing-model state reads `missing` (the pack simply doesn't carry the
 *  file) instead of parsing the percent-encoded fetch sentence. */
export interface ModelCandidateMiss {
  /** Decoded pack-relative file path ("ships/PXSB504.glb"). */
  file: string;
  /** Original candidate URL (percent-encoded asset URL or origin path). */
  url: string;
  /** Every source rung proved the file is NOT in the pack. */
  missing: boolean;
  /** Compact human-readable reason. */
  reason: string;
}

/** Decoded pack-relative file path of a model URL ("ships/PXSB504.glb"),
 *  falling back to the raw URL when the layout doesn't match. Same split
 *  rule as the embedded-copy recovery in fetchModelResource. */
export function modelFileFromUrl(url: string): string {
  try {
    const tail = decodeURIComponent(url).split("/models/")[1];
    if (tail) return tail;
  } catch {
    // Malformed percent-escape — keep the raw URL as the display form.
  }
  return url;
}

/** Structured view of one candidate's failure, for the aggregated error. */
function describeCandidateMiss(url: string, e: unknown): ModelCandidateMiss {
  const file = modelFileFromUrl(url);
  if (e instanceof ModelResourceError) {
    const missing = e.misses.every(sourceMissIsAbsence);
    const reason = missing
      ? "missing from the model pack"
      : e.misses.map(describeSourceMiss).join("; ");
    return { file, url, missing, reason };
  }
  // A parse failure: the file WAS fetched and served — present but broken.
  const msg = (e as Error)?.message ?? String(e);
  return { file, url, missing: false, reason: `GLTF parse failed: ${msg}` };
}

/** The aggregated chain failure — still an Error with the historical
 *  "no usable source" sentence, but listing the DECODED pack-relative file
 *  names instead of whole percent-encoded asset.localhost URLs (the raw
 *  sentence landed verbatim on the ship stage's error card — 2026-11 user
 *  direction), plus the structured per-candidate misses the stage turns
 *  into a friendly missing-model state. */
export class ModelChainError extends Error {
  readonly name = "ModelChainError";
  readonly misses: ModelCandidateMiss[];

  constructor(urls: string[], misses: ModelCandidateMiss[]) {
    super(`no usable source for ${misses.map((m) => m.file).join(", ")} (${misses.map((m) => m.reason).join("; ")})`);
    this.misses = misses;
  }
}

/** Narrow a thrown value to the structured chain failure (null otherwise). */
export function asModelChainError(e: unknown): ModelChainError | null {
  return e instanceof ModelChainError ? e : null;
}

// ── Session ship-model load failures (resource-health check 6) ──────────
/** One ship model chain that failed to load this session, aggregated by
 *  its FIRST candidate file. The in-app resource-health diagnostic reports
 *  these so a silent placeholder scene self-explains instead of looking
 *  like the app simply drew nothing. */
export interface ModelLoadFailure {
  /** Decoded pack-relative file of the first candidate ("ships/X.glb");
   *  empty for a ship that never produced a URL at all. */
  file: string;
  /** Every decoded candidate file the chain tried, in order. */
  chain: string[];
  /** Ship label for a "no model URL" failure (no candidate ever existed). */
  label?: string;
  /** Last aggregated error (missing / transport / parse reasons). */
  reason: string;
  /** Epoch ms of the last failure for this file. */
  at: number;
  /** How many times this file's chain failed this session. */
  count: number;
}

const _shipModelFailures = new Map<string, ModelLoadFailure>();
const _shipModelFailureListeners = new Set<() => void>();

function isShipModelUrl(url: string | string[]): boolean {
  const urls = typeof url === "string" ? [url] : url;
  return urls.some((candidate) => {
    try {
      return decodeURIComponent(candidate).includes("/models/ships/");
    } catch {
      return candidate.includes("/models/ships/");
    }
  });
}

function describeLoadFailure(url: string, e: unknown): string {
  const chain = asModelChainError(e);
  if (chain) return chain.misses.map((miss) => `${miss.file}: ${miss.reason}`).join("; ");
  return describeCandidateMiss(url, e).reason;
}

function notifyShipModelFailureChange(): void {
  for (const listener of [..._shipModelFailureListeners]) {
    try {
      listener();
    } catch {
      // Diagnostics must never break a model load.
    }
  }
}

function recordShipModelFailure(url: string | string[], e: unknown): void {
  if (!isShipModelUrl(url)) return;
  const urls = typeof url === "string" ? [url] : url;
  const first = urls[0];
  if (!first) return;
  const file = modelFileFromUrl(first);
  const prior = _shipModelFailures.get(file);
  _shipModelFailures.set(file, {
    file,
    chain: urls.map(modelFileFromUrl),
    reason: describeLoadFailure(first, e),
    at: Date.now(),
    count: (prior?.count ?? 0) + 1,
  });
  notifyShipModelFailureChange();
}

function clearShipModelFailure(url: string | string[]): void {
  if (!isShipModelUrl(url)) return;
  const first = typeof url === "string" ? url : url[0];
  if (!first) return;
  // Entries are keyed by the FIRST candidate file; deleting the rest of the
  // chain could drop another ship's entry when a substitute hull is shared.
  if (_shipModelFailures.delete(modelFileFromUrl(first))) {
    notifyShipModelFailureChange();
  }
}

/** Record a ship that never produced ANY model URL — the empty-pack case
 *  (no wired cache and no bundled GLB) where actorBuild skips the load
 *  chain entirely. Without this entry the "silent empty scene" would log no
 *  loader failure and the resource-health auto-run would never arm. */
export function noteShipModelUnavailable(label: string, reason?: string): void {
  const key = `label:${label}`;
  const prior = _shipModelFailures.get(key);
  _shipModelFailures.set(key, {
    file: "",
    chain: [],
    label,
    reason:
      reason ??
      "no model URL could be built (no pack cache and no bundled GLB)",
    at: Date.now(),
    count: (prior?.count ?? 0) + 1,
  });
  notifyShipModelFailureChange();
}

/** Every ship model chain that currently has NO usable source this session,
 *  newest first. A later successful load of the same chain clears its entry,
 *  so the list always describes the CURRENT session state. */
export function getShipModelLoadFailures(): readonly ModelLoadFailure[] {
  return [..._shipModelFailures.values()].sort((a, b) => b.at - a.at);
}

/** Drop the session failure list (the resource-health auto-run arms off it;
 *  tests use this to keep suites hermetic). */
export function clearShipModelLoadFailures(): void {
  if (_shipModelFailures.size === 0) return;
  _shipModelFailures.clear();
  notifyShipModelFailureChange();
}

/** Subscribe to failure-list changes (a failure appearing, or a later
 *  success clearing one). Returns the unsubscribe. */
export function subscribeShipModelLoadFailures(listener: () => void): () => void {
  _shipModelFailureListeners.add(listener);
  return () => {
    _shipModelFailureListeners.delete(listener);
  };
}

/**
 * Load a GLB from a single URL, or walk an ordered candidate chain: the
 * first candidate that fetches AND parses into a THREE.Group wins; a fetch
 * miss (404 / SPA-fallback HTML / transport error) or a GLTF parse failure
 * steps to the next candidate. Only when every candidate fails does this
 * throw one aggregated ModelChainError carrying each decoded miss. A
 * single-string input keeps its previous behavior unchanged.
 *
 * Ship-model failures are recorded for the resource-health diagnostic; a
 * later success on the same chain clears its stale entry.
 */
export async function loadGlbModel(url: string | string[]): Promise<THREE.Group> {
  if (typeof url === "string") {
    try {
      const model = await loadGlbFromUrl(url);
      clearShipModelFailure(url);
      return model;
    } catch (e) {
      recordShipModelFailure(url, e);
      throw e;
    }
  }
  if (url.length === 0) {
    throw new Error("no usable source for an empty model URL chain");
  }
  if (url.length === 1) return loadGlbModel(url[0]!);
  const misses: ModelCandidateMiss[] = [];
  for (const candidate of url) {
    try {
      const model = await loadGlbFromUrl(candidate);
      clearShipModelFailure(url);
      return model;
    } catch (e) {
      const miss = describeCandidateMiss(candidate, e);
      misses.push(miss);
      console.warn(`[modelLoader] ${miss.file} failed (${miss.reason}), trying next candidate`);
    }
  }
  const error = new ModelChainError(url, misses);
  recordShipModelFailure(url, error);
  throw error;
}

export function hasShipModels(): boolean {
  return shipCasedByLower.size > 0;
}

export function hasMapModels(): boolean {
  return mapCasedByLower.size > 0;
}
