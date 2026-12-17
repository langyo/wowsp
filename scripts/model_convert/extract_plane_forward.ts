/**
 * Bake the aircraft GLB FORWARD-orientation table (res/models/plane_forward.json).
 *
 * A handful of airframes defeat the votes (floatplane floats/struts, strut
 * braced biplanes, prop sheets); they were adjudicated from rendered views
 * and are pinned in MANUAL below so a regeneration cannot flip them.
 *
 * The pack's aircraft art is authored both ways: the baked profile of the
 * shipped models shows ~480 of 872 classifiable airframes with their nose at
 * local −Z and ~390 at +Z (the GLB nodes carry only a uniform scale and
 * translation, no rotation). The game renders them correctly through its own
 * airframe frame, but WoWSP places every plane with one yaw convention, so the
 * −Z half used to fly tail-first.
 *
 * Classifier (no rendering needed): the TAIL end carries the horizontal
 * stabilisers (large top-view area) and the fin (tallest y), the NOSE carries
 * the thin spinner/prop; the wing centre sits closer to the nose. Three
 * independent votes are combined; ambiguous models are left out of the table
 * (the runtime then leaves them untouched).
 *
 * Usage (needs the baked GLBs in the worktree; run from the REPO ROOT —
 * three is resolved through process.cwd()/packages/webui/node_modules;
 * Node >= 22.6 runs the TypeScript directly, see the runner note below):
 *   node scripts/model_convert/extract_plane_forward.ts <planes-dir> <out.json>
 *
 * Ambiguous models (64 of 936: floats/struts fool the votes) are omitted,
 * which the runtime treats as nose +Z (unrotated) — the safe default.
 *
 * Output: { "<INDEX>": 1 | -1 } — 1 = nose at local +Z, −1 = nose at −Z.
 */
// Runner: this file is outside every tsconfig project (three is resolved
// through packages/webui/node_modules at RUNTIME, so there is no module to
// import types from). The structural types below describe exactly the slice
// of the three / GLTFLoader surface the bakery touches — enough to load and
// classify a GLB, and erasable-only so `node --experimental-strip-types`
// (Node >= 22.6) and Node >= 23.6 native execution both run it unchanged.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

type Vec3 = { x: number; y: number; z: number };
type BufAttr = { count: number; getX(i: number): number };
type Geom = { getAttribute(name: string): BufAttr; getIndex(): BufAttr | null };
// three's transformVertex() returns `this`, so the chain keeps its class
// identity; the world matrix is opaque here (the bake only forwards it).
type PlacedVec = { applyMatrix4(matrixWorld: unknown): PlacedVec; clone(): Vec3 };
type VecBuilder = { fromBufferAttribute(attr: BufAttr, i: number): PlacedVec };
type Obj3D = {
  isMesh?: boolean;
  geometry: Geom;
  matrixWorld: unknown;
  traverse(cb: (o: Obj3D) => void): void;
  updateMatrixWorld(force: boolean): void;
};
type Gltf = { scene: Obj3D };
type Loader = {
  setMeshoptDecoder(decoder: unknown): void;
  parse(data: ArrayBuffer, path: string, onLoad: (g: Gltf) => void, onError: (e: unknown) => void): void;
};
type LoaderCtor = new () => Loader;
type Three = { Vector3: new () => VecBuilder };
type Tri = [Vec3, Vec3, Vec3];

const threeRoot = path.join(process.cwd(), 'packages', 'webui', 'node_modules', 'three');
const THREE = (await import(pathToFileURL(path.join(threeRoot, 'build', 'three.module.js')).href)) as Three;
const gltfLoaderMod = (await import(pathToFileURL(path.join(threeRoot, 'examples', 'jsm', 'loaders', 'GLTFLoader.js')).href)) as { GLTFLoader: LoaderCtor };
const meshoptMod = (await import(pathToFileURL(path.join(threeRoot, 'examples', 'jsm', 'libs', 'meshopt_decoder.module.js')).href)) as { MeshoptDecoder: unknown };
const GLTFLoader = gltfLoaderMod.GLTFLoader;
(globalThis as { self?: unknown }).self = globalThis;
const dir = process.argv[2];
const outFile = process.argv[3];
const only: string[] = [];
const files = only.length ? only.map((s) => s + '.glb') : fs.readdirSync(dir).filter((f) => f.endsWith('.glb')).sort();
const loader = new GLTFLoader();
loader.setMeshoptDecoder(meshoptMod.MeshoptDecoder);

async function load(idx: string): Promise<Tri[]> {
  const buf = fs.readFileSync(path.join(dir, idx + '.glb'));
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  const gltf = await new Promise<Gltf>((res, rej) => loader.parse(ab, '', res, rej));
  gltf.scene.updateMatrixWorld(true);
  const tris: Tri[] = [];
  gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
    const g = o.geometry;
    const pos = g.getAttribute('position');
    const idxA = g.getIndex();
    const n = idxA ? idxA.count : pos.count;
    const v = new THREE.Vector3();
    // One reusable Vector3: read the vertex, place it in world space, copy it.
    const get = (i: number): Vec3 => { const k = idxA ? idxA.getX(i) : i; return v.fromBufferAttribute(pos, k).applyMatrix4(o.matrixWorld).clone(); };
    for (let i = 0; i + 2 < n; i += 3) tris.push([get(i), get(i + 1), get(i + 2)]);
  });
  return tris;
}

type Verdict = {
  sign: number;
  votes: number[];
  areaMin: number;
  areaMax: number;
  yMin: number;
  yMax: number;
  wingFrac: number;
};

function classify(idx: string, tris: Tri[]): Verdict {
  const zs = tris.flat().map((v) => v.z);
  const zmin = Math.min(...zs), zmax = Math.max(...zs), span = Math.max(1e-6, zmax - zmin);
  const band = span * 0.14;
  let areaMin = 0, areaMax = 0, yMin = -Infinity, yMax = -Infinity;
  let wsum = 0, wz = 0;
  for (const [a, b, c] of tris) {
    const cz = (a.z + b.z + c.z) / 3;
    // top-view triangle area (x-z)
    const area = Math.abs((b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z)) / 2;
    if (cz - zmin <= band) areaMin += area;
    if (zmax - cz <= band) areaMax += area;
    for (const p of [a, b, c]) {
      if (p.z - zmin <= band) yMin = Math.max(yMin, p.y);
      if (zmax - p.z <= band) yMax = Math.max(yMax, p.y);
      const w = Math.abs(p.x);
      wsum += w; wz += w * p.z;
    }
  }
  const wingFrac = wsum > 0 ? (wz / wsum - zmin) / span : 0.5;
  const votes: number[] = [];
  if (Math.abs(areaMax - areaMin) / Math.max(1e-6, Math.max(areaMin, areaMax)) > 0.15) votes.push(areaMin > areaMax ? 1 : -1);
  if (Math.abs(yMax - yMin) / Math.max(1e-6, Math.max(yMax, yMin)) > 0.06) votes.push(yMin > yMax ? 1 : -1);
  if (Math.abs(wingFrac - 0.5) > 0.08) votes.push(wingFrac < 0.5 ? -1 : 1);
  const plus = votes.filter((v) => v === 1).length;
  const minus = votes.filter((v) => v === -1).length;
  const sign = plus > minus ? 1 : minus > plus ? -1 : 0;
  return { sign, votes, areaMin: +areaMin.toFixed(4), areaMax: +areaMax.toFixed(4), yMin: +yMin.toFixed(3), yMax: +yMax.toFixed(3), wingFrac: +wingFrac.toFixed(2) };
}

// Manually adjudicated models (rendered side/top views): 1 = nose at local
// +Z, −1 = nose at local −Z. Keep sorted; the generator prefers this map.
const MANUAL: Record<string, number> = {
  PAAD104: 1,
  PAAD548: 1,
  PBAF002: -1,
  PBAF006: -1,
  PBAF008: -1,
  PBAF104: 1,
  PBAF404: 1,
  PFAF503: -1,
  PGAB111: 1,
  PGAB508: 1,
  PGAB902: 1,
  PGAB918: 1,
  PGAB951: 1,
  PGAB990: 1,
  PGAD111: 1,
  PGAD508: 1,
  PGAD902: 1,
  PGAD918: 1,
  PGAD951: 1,
  PGAD953: 1,
  PGAD990: 1,
  PGAL111: 1,
  PGAL950: 1,
  PGAL951: 1,
  PGAL952: 1,
  PGAL953: 1,
  PHAF004: -1,
  PHAF005: -1,
  PJAB001: 1,
  PJAB008: 1,
  PJAB010: 1,
  PJAB012: 1,
  PJAB110: 1,
  PJAB206: 1,
  PJAB616: 1,
  PJAB626: 1,
  PJAB920: 1,
  PJAF003: -1,
  PJAF108: 1,
  PJAF206: 1,
  PJAF406: 1,
  PJAF508: 1,
  PJAF600: 1,
  PJAF601: 1,
  PJAF602: 1,
  PJAF606: 1,
  PJAF616: 1,
  PJAF718: 1,
  PJAF808: 1,
  PRAD010: 1,
  PRAD909: 1,
  PRAD910: 1,
  PRAD912: 1,
  PRAD913: 1,
  PRAF901: 1,
  PUAF002: 1,
  PXAB902: 1,
  PXAB903: 1,
  PXAD902: 1,
  PXAF902: 1,
  PZAD301: -1,
  PZAD302: -1,
  PZAD303: -1,
  PZAD304: -1,
};

const table: Record<string, number> = {};
const stats = { plusZ: 0, minusZ: 0, ambiguous: 0 };
const ambiguous: string[] = [];
for (const f of files) {
  const idx = f.slice(0, -4);
  let tris: Tri[];
  try { tris = await load(idx); } catch { stats.ambiguous++; ambiguous.push(idx + ':load'); continue; }
  const c = classify(idx, tris);
  const sign = MANUAL[idx] ?? c.sign;
  if (sign === 0) { stats.ambiguous++; ambiguous.push(idx); continue; }
  table[idx] = sign;
  if (sign === 1) stats.plusZ++; else stats.minusZ++;
}
const sorted: Record<string, number> = {};
for (const k of Object.keys(table).sort()) sorted[k] = table[k];
fs.writeFileSync(outFile, JSON.stringify(sorted) + '\n');
console.log('models', files.length, 'table', Object.keys(sorted).length, JSON.stringify(stats));
console.log('ambiguous', ambiguous.length, ambiguous.slice(0, 12).join(' '));