// Floating island scenery for the Town Hall site: sky dome, contoured grass top (hills on the free land, ponds and
// streams feeding two notched waterfalls), a varied rocky lip, a faceted cliff whose underside is a cluster of rock
// cones with crystal tips, jutting boulders, two satellite islets, floating rocks, big trees, road-end portals,
// a sea of cloud puffs below and bird flocks above. Static geometry is merged / instanced so the island
// costs only a handful of draw calls.
// Coordinates are world metres (same frame as townhall.ts wx/wz). +z = south (road side).
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { SKY, SKY_FOG } from "./palettes";

export type IslandStyle = 1 | 2 | 3;
export type IslandWeather = "clear" | "rain" | "snow";
export interface IslandTheme { night: boolean; style: IslandStyle; weather: IslandWeather }
/** Road ends (world metres): portals stand at x0 and x1, centred on z, opening `w` metres wide. */
export interface IslandRoad { x0: number; x1: number; z: number; w: number }
export interface IslandOpts {
  scene: THREE.Scene;
  /** Grass material from townhall's mat() cache, so the top follows the style 2/3 colour remap. */
  grassMat: THREE.Material;
  road: IslandRoad;
}
export interface Island {
  /** Goes into the site group (hidden with scope = "building"). */
  group: THREE.Group;
  /** Goes into the scene (always visible). */
  sky: THREE.Mesh;
  /** Cloud sea below the island + far cloud bank; goes into the scene, toggled with the other clouds. */
  lowClouds: THREE.Object3D;
  /** Top outline (x, z) of the main island, for placing edge props. */
  outline: THREE.Vector2[];
  /** Shared cloud material (white by day, #4a5570 at night); not part of the style remap. */
  cloudMat: THREE.MeshLambertMaterial;
  update(dt: number, t: number): void;
  setTheme(th: IslandTheme): void;
  /** Show/hide every island cloud: the cloud sea + far bank (lowClouds) and the waterfall mist puffs. */
  setClouds(on: boolean): void;
  /** Show/hide the trees outside the office site: big trees (instanced) and the edge-tree ring. */
  setTrees(on: boolean): void;
}

/** Island centre in XZ: rings shrink towards this point. */
const CX = 0, CZ = -22;
const D2R = Math.PI / 180;
/** Depth of the crystal tip below the grass (depth : width ~ 1 : 1.1). */
const TIP_Y = -110;

/** Base outline (x, z), 14 points; every site prop stays >= 4 m inside it. */
const BASE: [number, number][] = [
  [-20, 45], [-52, 40], [-56, 18], [-57, -14], [-54, -44], [-46, -72], [-22, -88],
  [8, -89], [36, -82], [53, -60], [57, -28], [56, 6], [55, 38], [24, 45],
];

function seeded(s: number) {
  return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
}

/** Deterministic hash of a position in [-1, 1]: identical corners of a non-indexed mesh move together. */
function hash3(x: number, y: number, z: number, k: number): number {
  const h = Math.sin(Math.round(x * 100) * 12.9898 + Math.round(y * 100) * 78.233 + Math.round(z * 100) * 37.719 + k * 4.581) * 43758.5453;
  return (h - Math.floor(h)) * 2 - 1;
}

/**
 * Jagged outline: each base edge gets two extra points pushed in (notches up to ~5.5 m) or out.
 * Road ends and the south strip only bulge outwards, so the road, portals and sidewalk keep their margin.
 */
function makeOutline(): THREE.Vector2[] {
  const r = seeded(4242), c = new THREE.Vector2(CX, CZ), out: THREE.Vector2[] = [];
  BASE.forEach(([x, z], i) => {
    const [x2, z2] = BASE[(i + 1) % BASE.length];
    for (const t of [0, 0.34, 0.67]) {
      const p = new THREE.Vector2(x + (x2 - x) * (t + (t ? (r() - 0.5) * 0.12 : 0)), z + (z2 - z) * t);
      const keep = (p.y > 10 && Math.abs(p.x) > 30) || p.y > 38;
      const d = t === 0 ? r() * 2.5 : keep ? r() * 1.5 : (r() - 0.6) * 9.5;
      p.addScaledVector(p.clone().sub(c).normalize(), d);
      out.push(new THREE.Vector2(THREE.MathUtils.clamp(p.x, -61, 61), THREE.MathUtils.clamp(p.y, -94, 47)));
    }
  });
  return out;
}

/** Outline doubled with edge midpoints so lower rings get more facets; ring 0 still matches the grass. */
function densify(o: THREE.Vector2[]): THREE.Vector2[] {
  const out: THREE.Vector2[] = [];
  o.forEach((p, i) => { const q = o[(i + 1) % o.length]; out.push(p.clone(), p.clone().add(q).multiplyScalar(0.5)); });
  return out;
}

function inPoly(o: THREE.Vector2[], x: number, z: number): boolean {
  let ins = false;
  for (let i = 0, j = o.length - 1; i < o.length; j = i++) {
    const a = o[i], b = o[j];
    if ((a.y > z) !== (b.y > z) && x < ((b.x - a.x) * (z - a.y)) / (b.y - a.y) + a.x) ins = !ins;
  }
  return ins;
}

/* ---------- top terrain: hills on the free land, flat over the site, carved ponds + streams ---------- */
type Rect = [number, number, number, number]; // x0, x1, z0, z1
/** Must stay exactly at y = 0: office / sports / parking core, and hedge + sidewalk + road + the strip south of it. */
const FLAT: Rect[] = [[-18, 18, -77, 20.5], [-62, 62, 18, 50]];
/** Hand-placed hills [x, z, height, radius]: 3 west, 3 east (offset, not mirrored), 2 on the north tip. */
const HILLS: [number, number, number, number][] = [
  [-45, -60, 6, 13], [-34, -38, 4, 9], [-47, 6, 5, 11],
  [44, -68, 5.5, 12], [33, -22, 4, 9], [46, 2, 5, 11],
  [-24, -86, 7, 12], [22, -86, 8, 13],
];
/** Water: pond in a valley -> stream (via points) -> notch cut into the edge where the line axis = c crosses it; falls `drop` m. */
interface WaterDef { pond: [number, number]; r: number; via: [number, number][]; axis: "x" | "z"; c: number; side: 1 | -1; w: number; tier: boolean; drop: number }
const WATER: WaterDef[] = [
  { pond: [-41, -14], r: 4.5, via: [[-46, -17], [-50, -15.5]], axis: "z", c: -18, side: -1, w: 3.6, tier: true, drop: 50 },
  { pond: [45, -41], r: 4, via: [[48.5, -43.5]], axis: "z", c: -44, side: 1, w: 3, tier: false, drop: 42 },
];
/** Lip height at a waterfall notch (the stream drops into it). */
const NOTCH_Y = -1.8;

const sstep = THREE.MathUtils.smoothstep;
function vnoise(x: number, z: number): number {
  const xi = Math.floor(x), zi = Math.floor(z), u = sstep(x - xi, 0, 1), v = sstep(z - zi, 0, 1);
  const h = (a: number, b: number) => { const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return (s - Math.floor(s)) * 2 - 1; };
  const l = THREE.MathUtils.lerp;
  return l(l(h(xi, zi), h(xi + 1, zi), u), l(h(xi, zi + 1), h(xi + 1, zi + 1), u), v);
}
function rectDist(x: number, z: number, [x0, x1, z0, z1]: Rect): number {
  return Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(z0 - z, 0, z - z1));
}
/** 0 on (and 1 m around) the site, 1 from 7 m away. */
function siteMask(x: number, z: number): number {
  return sstep(Math.min(...FLAT.map((r) => rectDist(x, z, r))), 1, 7);
}
/** Hills + two octaves of soft noise, never below 0, faded to 0 towards the site. */
function hillH(x: number, z: number): number {
  let h = 0;
  for (const [hx, hz, hh, hr] of HILLS) { const d = Math.hypot(x - hx, z - hz) / hr; if (d < 1) h += hh * (1 - d * d) ** 2; }
  h += 1.1 * vnoise(x / 25 + 3.1, z / 25 + 7.7) + 0.35 * vnoise(x / 8, z / 8);
  return Math.max(0, h) * siteMask(x, z);
}
/** Distance from p to a polyline. */
function lineDist(line: THREE.Vector2[], x: number, z: number): number {
  let best = Infinity; const p = new THREE.Vector2(x, z), t = new THREE.Vector2();
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i], ab = t.copy(line[i + 1]).sub(a), k = THREE.MathUtils.clamp(p.clone().sub(a).dot(ab) / ab.lengthSq(), 0, 1);
    best = Math.min(best, p.distanceTo(a.clone().addScaledVector(ab, k)));
  }
  return best;
}
interface Water extends WaterDef { apex: THREE.Vector2; out: THREE.Vector2; line: THREE.Vector2[] }
/** Hill height with the pond basins and stream channels carved in (channel drops into the notch over the last 7 m). */
function innerH(x: number, z: number, waters: Water[]): number {
  let h = hillH(x, z);
  for (const w of waters) {
    h = THREE.MathUtils.lerp(-0.6, h, sstep(Math.hypot(x - w.pond[0], z - w.pond[1]), w.r, w.r + 2.5));
    const bed = -0.3 + (NOTCH_Y + 0.3) * (1 - sstep(Math.hypot(x - w.apex.x, z - w.apex.y), 0, 7));
    h = THREE.MathUtils.lerp(bed, h, sstep(lineDist(w.line, x, z), 2.6, 4.5));
  }
  return h;
}
/** Top surface height: inner terrain blended to the lip height of the nearest edge point over the outer 6 m. */
function makeTopH(pts: THREE.Vector2[], lip: number[], waters: Water[]) {
  return (x: number, z: number): number => {
    let best = Infinity, lh = 0; const p = new THREE.Vector2(x, z), t = new THREE.Vector2();
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], i2 = (i + 1) % pts.length, ab = t.copy(pts[i2]).sub(a);
      const k = THREE.MathUtils.clamp(p.clone().sub(a).dot(ab) / ab.lengthSq(), 0, 1), d = p.distanceTo(a.clone().addScaledVector(ab, k));
      if (d < best) { best = d; lh = lip[i] + (lip[i2] - lip[i]) * k; }
    }
    return THREE.MathUtils.lerp(lh, innerH(x, z, waters), sstep(best, 0, 6));
  };
}

/**
 * Cuts a U-shaped notch (2.6 m deep, w + 0.8 m wide at the back) into the outline where the line axis = c meets the edge.
 * The back of the notch is the waterfall lip; `out` is the outward edge normal there.
 */
function cutNotch(o: THREE.Vector2[], axis: "x" | "z", c: number, side: 1 | -1, w: number) {
  const e = edgeAt(o, axis, c, side), centre = new THREE.Vector2(CX, CZ);
  let j = 0, best = Infinity;
  o.forEach((p, i) => { const d = lineDist([p, o[(i + 1) % o.length]], e.x, e.y); if (d < best) { best = d; j = i; } });
  const t = o[(j + 1) % o.length].clone().sub(o[j]).normalize(), out = new THREE.Vector2(t.y, -t.x);
  if (out.dot(e.clone().sub(centre)) < 0) out.negate();
  const half = w / 2 + 0.4, depth = 2.6;
  const cut = [
    e.clone().addScaledVector(t, -(half + 1.6)), e.clone().addScaledVector(t, -half).addScaledVector(out, -depth),
    e.clone().addScaledVector(t, half).addScaledVector(out, -depth), e.clone().addScaledVector(t, half + 1.6),
  ];
  const keep = (v: THREE.Vector2) => v.distanceTo(e) > half + 2.4;
  return { o: [...o.slice(0, j + 1).filter(keep), ...cut, ...o.slice(j + 1).filter(keep)], apex: e.clone().addScaledVector(out, -depth), out };
}

/**
 * Lip height + grass/soil thickness per cliff-top point: follows the hills (0.75x), random dips and rises, a few
 * crags (+2..4 m) on the free sides, nearly level south of the road, dropping to NOTCH_Y at the waterfall notches.
 */
function lipProfile(pts: THREE.Vector2[], apexes: THREE.Vector2[], seed: number) {
  const r = seeded(seed), lip: number[] = [], thick: number[] = [];
  for (const p of pts) {
    const m = siteMask(p.x, p.y), a = r(), b = r(), c = r();
    let h = 0.75 * hillH(p.x, p.y) + m * (a - 0.45) * 3.4;
    if (m > 0.8 && b < 0.3) h += 2.5 + c * 2.5;
    // Road side: level at the portals; elsewhere gentle dips / rises and a few low crags (the strip is 12 m deep, the road stays flat).
    if (p.y > 18) h = Math.abs(p.x) > 40 ? 0 : (a - 0.5) * 2.2 + (b < 0.25 ? 1.4 + c * 1.6 : 0);
    for (const ap of apexes) h = THREE.MathUtils.lerp(NOTCH_Y, h, sstep(p.distanceTo(ap), 2.4, 7));
    lip.push(h); thick.push(1.1 + r() * 1.6 + (h > 2 ? 0.8 : 0));
  }
  return { lip, thick };
}

const COL = {
  lip: new THREE.Color("#6fae3e"), soil: new THREE.Color("#6b4a32"), rockL: new THREE.Color("#9a8f80"), rock: new THREE.Color("#8d8577"),
  rockD: new THREE.Color("#5f5a52"), boulderD: new THREE.Color("#6e6a63"), moss: new THREE.Color("#6b7a4a"),
  crystal: new THREE.Color("#3a6fb5"), tip: new THREE.Color("#1d3f73"),
};

/** Collects non-indexed triangles with per-vertex colours. */
class TriSoup {
  pos: number[] = []; col: number[] = [];
  tri(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, ca: THREE.Color, cb = ca, cc = ca) {
    this.pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    this.col.push(ca.r, ca.g, ca.b, cb.r, cb.g, cb.b, cc.r, cc.g, cc.b);
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute("color", new THREE.Float32BufferAttribute(this.col, 3));
    g.computeVertexNormals(); return g;
  }
}

// Cliff rings [y, scale, radial jitter, vertical jitter]: soil lip, layered rock bands, then a long taper to the tip.
const RINGS: [number, number, number, number][] = [
  [0, 1.005, 0, 0], [-1.6, 0.99, 0.012, 0], [-7, 0.95, 0.05, 1.2], [-15, 0.87, 0.08, 2.5], [-26, 0.75, 0.1, 3.5],
  [-40, 0.6, 0.12, 4.5], [-56, 0.44, 0.14, 5], [-73, 0.28, 0.16, 5], [-90, 0.14, 0.2, 4],
];
/** Band colour between ring k and k+1. */
const BAND = [COL.lip, COL.soil, COL.rockL, COL.rock, COL.rock, COL.rockD, COL.rockD, COL.crystal];
/**
 * Main island body: same upper bands, but it closes off higher (blunt underside at y -62) so the cone cluster
 * (CONES, incl. the main -110 m cone) reads as many separate points instead of one long taper.
 */
const BODY_RINGS: [number, number, number, number][] = [
  [0, 1.005, 0, 0], [-1.6, 0.99, 0.012, 0], [-7, 0.95, 0.05, 1.2], [-15, 0.87, 0.08, 2.5], [-26, 0.75, 0.1, 3.5],
  [-38, 0.56, 0.12, 4], [-48, 0.38, 0.14, 4], [-56, 0.2, 0.16, 3],
];
const BODY_TIP_Y = -62;

interface CliffData { geo: THREE.BufferGeometry; rings: THREE.Vector3[][] }
/** Optional per-point top profile for the main island: lip height, grass/soil thickness, points near a waterfall (no outward jitter). */
interface CliffTop { lip: number[]; thick: number[]; calm: boolean[] }

/** Non-indexed faceted cliff below an outline; every triangle gets a slightly different shade (low-poly look). */
function cliffGeometry(outline: THREE.Vector2[], seed: number, scale = 1, top?: CliffTop): CliffData {
  const r = seeded(seed), pts = densify(outline), n = pts.length;
  const rings = (top ? BODY_RINGS : RINGS).map(([y, s, j, vj], k) => pts.map((p, i) => {
    let jj = j ? (0.35 + r() * 0.65) * j * (r() < 0.5 ? -1 : 1) : 0;
    let dy = (r() - 0.5) * 2 * vj;
    if (top?.calm[i]) { jj = -Math.abs(jj) * 0.4; dy *= 0.3; } // waterfall groove: neighbours pulled in, so the water stays in front
    const kk = Math.min(s * (1 + jj), y === 0 ? 1.005 : 0.995);
    const yy = top && k === 0 ? top.lip[i] : top && k === 1 ? top.lip[i] - top.thick[i] : Math.min(y + dy, top && k === 2 ? top.lip[i] - top.thick[i] - 2 : Infinity);
    return new THREE.Vector3(CX + (p.x - CX) * kk, yy, CZ + (p.y - CZ) * kk);
  }));
  const tip = new THREE.Vector3(CX + (r() - 0.5) * 6, top ? BODY_TIP_Y : TIP_Y, CZ + (r() - 0.5) * 6);
  const soup = new TriSoup(), c1 = new THREE.Color(), c2 = new THREE.Color();
  const shade = (c: THREE.Color, out: THREE.Color) => out.copy(c).multiplyScalar(0.86 + r() * 0.24);
  // Raised lip (crags): the soil band under it turns partly to light rock.
  const band = (k: number, i: number) => (k === 1 && top && top.lip[i] > 1.8 && r() < 0.6 ? COL.rockL : BAND[k]);
  const lowC = top ? COL.rockD : COL.crystal, tipC = top ? COL.rockD : COL.tip; // main body: blunt rock underside, crystals on the cones
  // Outline winds clockwise seen from above (+y); faces a-b-c below keep normals pointing outwards.
  for (let k = 0; k < rings.length - 1; k++) {
    const A = rings[k], B = rings[k + 1], last = k === rings.length - 2;
    for (let i = 0; i < n; i++) {
      const i2 = (i + 1) % n;
      if (last) { shade(COL.rockD, c1); soup.tri(A[i], A[i2], B[i], c1, c1, lowC); soup.tri(A[i2], B[i2], B[i], c1, lowC, lowC); continue; }
      soup.tri(A[i], A[i2], B[i], shade(band(k, i), c1)); soup.tri(A[i2], B[i2], B[i], shade(band(k, i2), c2));
    }
  }
  const L = rings[rings.length - 1];
  for (let i = 0; i < n; i++) soup.tri(L[i], L[(i + 1) % n], tip, lowC, lowC, tipC);
  const geo = soup.geometry();
  if (scale !== 1) geo.translate(-CX, 0, -CZ).scale(scale, scale, scale);
  return { geo, rings };
}

/** Low-poly rock: dodecahedron / icosahedron, squashed and hash-displaced, per-face shade between two colours. */
function rockGeometry(rad: number, r: () => number, ca: THREE.Color, cb: THREE.Color, mossTop = false): THREE.BufferGeometry {
  const g: THREE.BufferGeometry = r() < 0.5 ? new THREE.DodecahedronGeometry(rad, 0) : new THREE.IcosahedronGeometry(rad, 0); // polyhedra are already non-indexed
  g.deleteAttribute("uv"); g.deleteAttribute("normal");
  const p = g.attributes.position, k = r() * 100;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    p.setXYZ(i, x + hash3(x, y, z, k) * rad * 0.22, y + hash3(y, z, x, k) * rad * 0.22, z + hash3(z, x, y, k) * rad * 0.22);
  }
  g.scale(1.1 + r() * 0.5, 0.7 + r() * 0.4, 0.9 + r() * 0.4).rotateY(r() * 6.28).rotateX((r() - 0.5) * 0.6);
  const col = new Float32Array(p.count * 3), c = new THREE.Color();
  for (let f = 0; f < p.count; f += 3) {
    const top = (p.getY(f) + p.getY(f + 1) + p.getY(f + 2)) / 3 > rad * 0.35;
    c.copy(mossTop && top && r() < 0.6 ? COL.moss : r() < 0.55 ? ca : cb).multiplyScalar(0.88 + r() * 0.2);
    for (let v = 0; v < 3; v++) col.set([c.r, c.g, c.b], (f + v) * 3);
  }
  g.setAttribute("color", new THREE.BufferAttribute(col, 3));
  g.computeVertexNormals(); return g;
}

/** Downward stone fang: 5-sided cone, rock at the root fading to crystal blue at the point. */
function fangGeometry(rad: number, len: number, r: () => number): THREE.BufferGeometry {
  const g = new THREE.ConeGeometry(rad, len, 5, 2).toNonIndexed(); g.deleteAttribute("uv");
  g.rotateX(Math.PI).rotateY(r() * 6.28);
  const p = g.attributes.position, col = new Float32Array(p.count * 3), c = new THREE.Color(), k = r() * 100;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i), f = 1 - (y + len / 2) / len; // 0 at the root, 1 at the point
    if (f > 0.05 && f < 0.95) p.setXYZ(i, x + hash3(x, y, z, k) * rad * 0.25, y, z + hash3(z, y, x, k) * rad * 0.25);
    c.copy(COL.rockD).lerp(COL.crystal, THREE.MathUtils.smoothstep(f, 0.45, 1));
    col.set([c.r, c.g, c.b], i * 3);
  }
  g.translate(0, -len / 2, 0); // root at y = 0
  g.setAttribute("color", new THREE.BufferAttribute(col, 3)); g.computeVertexNormals(); return g;
}

/**
 * Rock cones under the main body [dx, dz from the island centre, rootY, rootR, length, tilt deg, crystal tip]:
 * the main cone (tip y -110) + 8 secondary cones (tips y -45..-77) tilted outwards. Roots sit inside the body.
 */
const CONES: [number, number, number, number, number, number, boolean][] = [
  [0, 0, -32, 17, 78, 0, true],
  [-22, -6, -30, 12, 48, 10, true], [20, 14, -30, 12, 44, 12, false], [6, -28, -28, 11, 40, 10, true],
  [-28, 20, -24, 9, 32, 16, false], [30, -14, -24, 9, 34, 14, false], [-6, 30, -26, 8, 28, 14, false],
  [-26, -30, -22, 8, 26, 18, false], [24, -36, -24, 7, 22, 18, false],
];

/** Faceted 7-sided cone, point down, hash-jittered; soil/rock at the root, darker rock lower, optional crystal tip. */
function coneGeometry(rad: number, len: number, r: () => number, crystal: boolean): THREE.BufferGeometry {
  const g = new THREE.ConeGeometry(rad, len, 7, 4, true).toNonIndexed(); g.deleteAttribute("uv"); g.deleteAttribute("normal");
  g.rotateX(Math.PI); // apex now at -len/2
  const p = g.attributes.position, k = r() * 100;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i), f = (len / 2 - y) / len; // 0 root, 1 tip
    if (f < 0.98) p.setXYZ(i, x + hash3(x, y, z, k) * rad * 0.2, y + (f > 0.02 ? hash3(y, x, z, k) * len * 0.05 : 0), z + hash3(z, y, x, k) * rad * 0.2);
  }
  g.translate(0, -len / 2, 0);
  const col = new Float32Array(p.count * 3), c = new THREE.Color();
  for (let f = 0; f < p.count; f += 3) {
    const fy = -(p.getY(f) + p.getY(f + 1) + p.getY(f + 2)) / 3 / len;
    c.copy(fy < 0.3 ? (r() < 0.5 ? COL.rock : COL.rockL) : fy < 0.7 ? (r() < 0.5 ? COL.rock : COL.rockD) : COL.rockD);
    if (crystal && fy > 0.72) c.lerp(COL.crystal, sstep(fy, 0.72, 0.9));
    c.multiplyScalar(0.86 + r() * 0.24);
    for (let v = 0; v < 3; v++) col.set([c.r, c.g, c.b], (f + v) * 3);
  }
  g.setAttribute("color", new THREE.BufferAttribute(col, 3)); g.computeVertexNormals(); return g;
}

/** The cone cluster plus 2 small fangs hanging off the lower half of each cone. */
function underCones(seed: number): THREE.BufferGeometry[] {
  const r = seeded(seed), parts: THREE.BufferGeometry[] = [], down = new THREE.Vector3(0, -1, 0);
  for (const [dx, dz, y, rad, len, tilt, crystal] of CONES) {
    const o = new THREE.Vector2(dx, dz).normalize(), t = tilt * D2R;
    const q = new THREE.Quaternion().setFromUnitVectors(down, new THREE.Vector3(o.x * Math.sin(t), -Math.cos(t), o.y * Math.sin(t)));
    parts.push(coneGeometry(rad, len, r, crystal).rotateY(r() * 6.28).applyQuaternion(q).translate(CX + dx, y, CZ + dz));
    for (let i = 0; i < 2; i++) {
      const f = 0.45 + r() * 0.25, a = r() * 6.28, rr = rad * (1 - f) * 0.8;
      const at = new THREE.Vector3(Math.cos(a) * rr, -len * f, Math.sin(a) * rr).applyQuaternion(q);
      parts.push(fangGeometry(1.2 + r() * 1.2, 4 + r() * 5, r).translate(CX + dx + at.x, y + at.y, CZ + dz + at.z));
    }
  }
  return parts;
}

/** Fangs under the lower ledges and boulders jutting out of the upper cliff (merged into the cliff mesh). */
function cliffDetail(rings: THREE.Vector3[][], avoid: THREE.Vector2[], seed: number): THREE.BufferGeometry[] {
  const r = seeded(seed), parts: THREE.BufferGeometry[] = [], n = rings[0].length;
  const radial = (p: THREE.Vector3) => new THREE.Vector3(p.x - CX, 0, p.z - CZ).normalize();
  const clear = (p: THREE.Vector3) => avoid.every((a) => Math.hypot(p.x - a.x, p.z - a.y) > 13);
  // 14 fangs: 60% short (7-12 m), 40% long (16-24 m); rooted just inside rings 4..7, so they hang from the ledges.
  for (let i = 0; i < 14; i++) {
    const k = 4 + Math.floor(r() * 4), p = rings[k][Math.floor(((i + r() * 0.7) / 14) * n) % n];
    const long = i % 5 === 1 || i % 5 === 3, len = long ? 16 + r() * 8 : 7 + r() * 5, rad = (long ? 4 : 2.5) + r() * 2;
    const at = p.clone().addScaledVector(radial(p), -rad * 0.9);
    parts.push(fangGeometry(rad, len, r).translate(at.x, p.y + 1.5, at.z));
  }
  // 12 boulders on rings 2..4 (y -7..-26), half-buried and pushed outwards; never above the grass or in a waterfall.
  for (let i = 0, tries = 0; i < 12 && tries < 60; tries++) {
    const k = 2 + Math.floor(r() * 3), p = rings[k][Math.floor(((i + r() * 0.8) / 12) * n) % n];
    if (!clear(p)) continue;
    const rad = 4 + r() * 4.5, at = p.clone().addScaledVector(radial(p), rad * 0.45);
    at.y = Math.min(p.y, -2.5 - rad * 0.8);
    parts.push(rockGeometry(rad, r, COL.rock, COL.boulderD, true).translate(at.x, at.y, at.z)); i++;
  }
  return parts;
}

/** Small loose rocks drifting around the base of the island (own mesh so it can bob). */
function floatingRocksGeometry(seed: number): THREE.BufferGeometry {
  const r = seeded(seed), parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 11; i++) {
    const a = (i / 11) * Math.PI * 2 + r() * 0.4, d = 58 + r() * 26, rad = 1.4 + r() * 2.6;
    const x = CX + Math.cos(a) * d, y = -14 - r() * 48, z = CZ + Math.sin(a) * d * 1.15;
    parts.push(rockGeometry(rad, r, COL.rock, COL.rockD, r() < 0.5).translate(x, y, z));
    if (r() < 0.5) parts.push(fangGeometry(rad * 0.6, rad * 2.2, r).translate(x, y - rad * 0.3, z)); // little crystal drip
  }
  return mergeGeometries(parts);
}

function topGeometry(outline: THREE.Vector2[]): THREE.BufferGeometry {
  // Shape lives in XY; rotating -90deg about X maps shape y -> world -z, so feed -z in.
  const g = new THREE.ShapeGeometry(new THREE.Shape(outline.map((p) => new THREE.Vector2(p.x, -p.y))));
  g.rotateX(-Math.PI / 2);
  return g;
}

/** Edge point where the line z = c (axis "z") or x = c (axis "x") crosses the outline; side picks min (-1) or max (+1). */
function edgeAt(o: THREE.Vector2[], axis: "x" | "z", c: number, side: 1 | -1): THREE.Vector2 {
  let best: THREE.Vector2 | null = null;
  o.forEach((p, i) => {
    const q = o[(i + 1) % o.length];
    const a = axis === "z" ? p.y : p.x, b = axis === "z" ? q.y : q.x;
    if ((a - c) * (b - c) > 0 || a === b) return;
    const hit = p.clone().lerp(q, (c - a) / (b - a));
    const v = axis === "z" ? hit.x : hit.y;
    if (!best || side * v > side * (axis === "z" ? best.x : best.y)) best = hit;
  });
  return best ?? new THREE.Vector2(CX, CZ);
}

/**
 * Top terrain: concentric rings of the cliff-top points (each edge split once more), outer ring = lip, inner rings
 * sampled from topH. Non-indexed with a per-face colour TINT (multiplied with the shared grass colour, so style 2/3
 * remaps still apply): exact grass on the flat site, darker greens up the hills. Soil on slopes steeper than ~35 deg
 * is a separate per-vertex weight (aSoil), mixed towards a per-style soil colour in the shader.
 */
const TRINGS = [1, 0.985, 0.965, 0.94, 0.91, 0.88, 0.85, 0.81, 0.77, 0.73, 0.69, 0.65, 0.6, 0.55, 0.5, 0.45, 0.4, 0.34, 0.27, 0.2, 0.12, 0.05];
function terrainGeometry(pts: THREE.Vector2[], lip: number[], topH: (x: number, z: number) => number, grass: THREE.Color, seed: number): THREE.BufferGeometry {
  const r = seeded(seed), fine = densify(pts), n = fine.length;
  const lipF = fine.map((_, i) => (i % 2 ? (lip[(i - 1) / 2] + lip[((i + 1) / 2) % pts.length]) / 2 : lip[i / 2]));
  const grid = TRINGS.map((s, k) => fine.map((p, i) => {
    const x = CX + (p.x - CX) * s, z = CZ + (p.y - CZ) * s;
    return new THREE.Vector3(x, k === 0 ? lipF[i] : topH(x, z), z);
  }));
  const centre = new THREE.Vector3(CX, 0, CZ);
  // Tints = target / grass (linear), so the flat site keeps exactly the old grass colour.
  const tint = (hex: string) => { const c = new THREE.Color(hex); return new THREE.Color(c.r / grass.r, c.g / grass.g, c.b / grass.b); };
  const T = { mid: tint("#6fcb4d"), high: tint("#4a9030"), wet: tint("#5b8a3a") };
  const one = new THREE.Color(1, 1, 1), soup = new TriSoup(), soil: number[] = [];
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), nn = new THREE.Vector3(), c = new THREE.Color();
  const face = (a: THREE.Vector3, b: THREE.Vector3, d: THREE.Vector3) => {
    nn.crossVectors(e1.subVectors(b, a), e2.subVectors(d, a)).normalize();
    if (nn.y < 0) { [b, d] = [d, b]; nn.negate(); }
    const h = (a.y + b.y + d.y) / 3, flat = a.y === 0 && b.y === 0 && d.y === 0;
    let s = 0;
    if (flat) c.copy(one);
    else {
      c.copy(one).lerp(T.mid, sstep(h, 0.2, 2)).lerp(T.high, sstep(h, 2, 7));
      if (h < -0.2) c.lerp(T.wet, 0.7);
      const slope = Math.acos(Math.min(1, nn.y)) / D2R;
      if (Math.min(a.y, b.y, d.y) > -0.05) s = sstep(slope, 30, 42); // carved banks stay green
      c.multiplyScalar(0.94 + r() * 0.1);
    }
    soup.tri(a, b, d, c); soil.push(s, s, s);
  };
  for (let k = 0; k < grid.length; k++) {
    const A = grid[k], B = grid[k + 1];
    for (let i = 0; i < n; i++) {
      const i2 = (i + 1) % n;
      if (!B) { face(A[i], A[i2], centre); continue; }
      face(A[i], A[i2], B[i]); face(A[i2], B[i2], B[i]);
    }
  }
  const g = soup.geometry(); g.setAttribute("aSoil", new THREE.Float32BufferAttribute(soil, 1)); return g;
}

/** Stream path in XZ: pond centre -> via points -> just inside the notch -> notch back (apex). */
function streamLine(w: WaterDef, apex: THREE.Vector2, out: THREE.Vector2): THREE.Vector2[] {
  return [new THREE.Vector2(...w.pond), ...w.via.map((v) => new THREE.Vector2(...v)), apex.clone().addScaledVector(out, -2.2), apex.clone()];
}

/** Outline moved inwards by ~d metres (towards the island centre). */
function inset(o: THREE.Vector2[], d: number): THREE.Vector2[] {
  const c = new THREE.Vector2(CX, CZ);
  return o.map((p) => p.clone().add(c.clone().sub(p).normalize().multiplyScalar(d)));
}

/** Points every `step` metres along a closed polygon, with the travel direction (for rails). */
function walk(o: THREE.Vector2[], step: number): { p: THREE.Vector2; dir: THREE.Vector2 }[] {
  const out: { p: THREE.Vector2; dir: THREE.Vector2 }[] = []; let carry = 0;
  o.forEach((a, i) => {
    const b = o[(i + 1) % o.length], len = a.distanceTo(b), dir = b.clone().sub(a).normalize();
    for (let s = carry; s < len; s += step) out.push({ p: a.clone().addScaledVector(dir, s), dir });
    carry = (step - ((len - carry) % step)) % step;
  });
  return out;
}

/** Non-indexed, uv-less copy with a flat vertex colour, so mixed primitives merge into one mesh. */
function painted(g: THREE.BufferGeometry, hex: string): THREE.BufferGeometry {
  const n = g.index ? g.toNonIndexed() : g; n.deleteAttribute("uv");
  const c = new THREE.Color(hex), cnt = n.attributes.position.count, arr = new Float32Array(cnt * 3);
  for (let i = 0; i < cnt; i++) arr.set([c.r, c.g, c.b], i * 3);
  n.setAttribute("color", new THREE.BufferAttribute(arr, 3)); return n;
}

type Gap = { p: THREE.Vector2; r: number };
type Ground = (x: number, z: number) => number;
type Wet = (x: number, z: number, m: number) => boolean;

/**
 * Low fence 2 m inside the edge (posts + 2 rails) following the ground, only where the edge is near level: open at the
 * crags and dips, the waterfall notches and the road portals.
 */
function fenceGeometry(o: THREE.Vector2[], gaps: Gap[], ground: Ground): THREE.BufferGeometry {
  const pts = walk(inset(o, 2), 2.2).filter((q) => gaps.every((g) => q.p.distanceTo(g.p) > g.r))
    .map((q) => ({ ...q, y: ground(q.p.x, q.p.y) })).filter((q) => q.y > -0.6 && q.y < 1.3);
  const parts: THREE.BufferGeometry[] = [];
  pts.forEach((q, i) => {
    parts.push(painted(new THREE.BoxGeometry(0.14, 0.9, 0.14).translate(q.p.x, q.y + 0.17, q.p.y), "#5c4a33")); // 0.28 m in the ground
    const nx = pts[(i + 1) % pts.length], len = q.p.distanceTo(nx.p), dy = nx.y - q.y;
    if (len > 3 || Math.abs(dy) > 0.8) return; // gap (waterfall / portal / crag) or wrap-around
    const mid = q.p.clone().add(nx.p).multiplyScalar(0.5), ang = Math.atan2(-(nx.p.y - q.p.y), nx.p.x - q.p.x);
    for (const y of [0.28, 0.52]) {
      parts.push(painted(new THREE.BoxGeometry(Math.hypot(len, dy), 0.07, 0.06).rotateZ(Math.atan2(dy, len)).rotateY(ang).translate(mid.x, (q.y + nx.y) / 2 + y, mid.y), "#e9e4d8"));
    }
  });
  return mergeGeometries(parts);
}

/** Low-poly edge trees every ~9 m on the ground, kept off the road ends / portals, the notches and the streams. */
function edgeTreesGeometry(o: THREE.Vector2[], wet: Wet, seed: number, ground: Ground): THREE.BufferGeometry {
  const r = seeded(seed), parts: THREE.BufferGeometry[] = [];
  walk(inset(o, 3.6), 9).forEach((q, i) => {
    const { x, y: z } = q.p;
    if (z > 16 && Math.abs(x) > 34) return; // road corridor + portals
    if (wet(x, z, 5)) return;
    const s = r() < 0.5 ? 0.8 : 1.1, y = ground(x, z) - 0.15;
    parts.push(painted(new THREE.CylinderGeometry(0.18 * s, 0.26 * s, 1.6 * s, 6).translate(x, y + 0.8 * s, z), "#6b4a32"));
    parts.push(painted(new THREE.IcosahedronGeometry(1.5 * s, 0).rotateY(r() * 6).translate(x, y + 2.5 * s, z), i % 2 ? "#6fae3e" : "#8fcf55"));
  });
  return mergeGeometries(parts);
}

/** Big-tree spots: clusters in the empty west / east / north grass, clear of the site core, road band and the water. */
function bigTreeSpots(o: THREE.Vector2[], wet: Wet, seed: number) {
  const r = seeded(seed), inner = inset(o, 7), out: { x: number; z: number; s: number; ry: number; c: number; pine: boolean }[] = [];
  // [cx, cz, count, spread]
  const clusters: [number, number, number, number][] = [
    [-40, -58, 7, 10], [-36, -30, 5, 8], [-42, -2, 6, 9], [-30, -78, 3, 6],
    [40, -58, 7, 10], [38, -30, 5, 8], [42, 0, 6, 9], [30, -78, 3, 6], [2, -86, 3, 7],
  ];
  for (const [cx, cz, cnt, spread] of clusters) {
    for (let i = 0, tries = 0; i < cnt && tries < cnt * 12; tries++) {
      const a = r() * Math.PI * 2, d = Math.sqrt(r()) * spread, x = cx + Math.cos(a) * d, z = cz + Math.sin(a) * d;
      if (!inPoly(inner, x, z) || z > 15) continue;                          // edge margin, road + sidewalk band
      if (x > -21 && x < 22 && z > -80) continue;                              // office, sports, track, parking, NAC paths
      if (wet(x, z, 4)) continue;                                              // ponds, streams, notches
      if (out.some((t) => Math.hypot(x - t.x, z - t.z) < 4.6)) continue;       // 4-6 m spacing
      out.push({ x, z, s: 0.8 + r() * 0.55, ry: r() * 6.28, c: Math.floor(r() * 3), pine: r() > 0.2 }); i++;
    }
  }
  return out;
}

/** Waterfall strip texture: thin white/blue vertical streaks (64x256, tiles vertically). */
function waterTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas"); c.width = 64; c.height = 256;
  const x = c.getContext("2d")!; const r = seeded(77);
  x.fillStyle = "#9bd8f0"; x.fillRect(0, 0, 64, 256);
  for (let i = 0; i < 46; i++) { x.fillStyle = r() < 0.6 ? "rgba(255,255,255,.75)" : "rgba(120,190,230,.7)"; x.fillRect(r() * 64, r() * 256, 1 + r() * 3, 20 + r() * 70); }
  const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(1, 3); return t;
}

/** Water ribbon along a 3D path (u across, v along the flow for the scrolling streaks); RGBA colour, alpha per point. */
function ribbon(path: THREE.Vector3[], side: THREE.Vector3[], half: number[], alpha: number[]): THREE.BufferGeometry {
  const pos: number[] = [], uv: number[] = [], col: number[] = [], idx: number[] = [];
  const a = new THREE.Color("#d8f3ff"), b = new THREE.Color("#8fd3ee"), c = new THREE.Color();
  let s = 0;
  path.forEach((p, i) => {
    if (i) s += p.distanceTo(path[i - 1]);
    c.copy(a).lerp(b, THREE.MathUtils.clamp(-p.y / 40, 0, 1));
    for (const k of [-1, 1]) {
      const q = p.clone().addScaledVector(side[i], k * half[i]);
      pos.push(q.x, q.y, q.z); uv.push(k < 0 ? 0 : 1, -s / 48); col.push(c.r, c.g, c.b, alpha[i]);
    }
    if (i) { const o = (i - 1) * 2; idx.push(o, o + 2, o + 1, o + 1, o + 2, o + 3); }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute("color", new THREE.Float32BufferAttribute(col, 4)); g.setIndex(idx); return g;
}

/**
 * Each water is ONE continuous ribbon: stream from the pond along its channel, over the notch lip, then down the cliff
 * groove through the ring points (1.3 m in front of the rock), optionally stepping out over a rock ledge (tier), fading
 * out over the lower 45 %. Returns the geometry, the fall ends (mist) and the ledge positions (rocks).
 */
function waterGeometry(waters: Water[], rings: THREE.Vector3[][], pts: THREE.Vector2[], ground: Ground) {
  const parts: THREE.BufferGeometry[] = [], ends: THREE.Vector3[] = [], ledges: THREE.Vector3[] = [];
  for (const w of waters) {
    const path: THREE.Vector3[] = [], L = w.line;
    for (let i = 0; i < L.length - 1; i++) {
      const n = Math.max(1, Math.ceil(L[i].distanceTo(L[i + 1]) / 1.2));
      for (let j = 0; j < n; j++) { const p = L[i].clone().lerp(L[i + 1], j / n); path.push(new THREE.Vector3(p.x, ground(p.x, p.y) + 0.12, p.y)); }
    }
    path.push(new THREE.Vector3(w.apex.x, NOTCH_Y + 0.12, w.apex.y));
    const nS = path.length, o3 = new THREE.Vector3(w.out.x, 0, w.out.y), tan = new THREE.Vector3(-w.out.y, 0, w.out.x);
    let iN = 0; pts.forEach((p, i) => { if (p.distanceTo(w.apex) < pts[iN].distanceTo(w.apex)) iN = i; });
    const fall = [new THREE.Vector3(w.apex.x, NOTCH_Y - 0.5, w.apex.y).addScaledVector(o3, 0.9)];
    // Hugs the notch groove over the soil band (ring 1), then drops straight down (gravity), clear of the receding rock.
    fall.push(rings[1][iN].clone().addScaledVector(o3, 1.3));
    const free = fall[fall.length - 1].clone(), bottom = -w.drop;
    for (let y = free.y - 5; y > bottom; y -= 6) {
      if (w.tier && Math.abs(y + 14) < 3) { // lands on a jutting rock shelf, runs out over it, drops again further out
        fall.push(free.clone().setY(-13)); ledges.push(free.clone().addScaledVector(o3, 0.6).setY(-15.8), rings[3][iN].clone().lerp(free, 0.55).setY(-16.5));
        free.addScaledVector(o3, 3.2); fall.push(free.clone().setY(-13.6)); continue;
      }
      fall.push(free.clone().setY(y));
    }
    fall.push(free.clone().setY(bottom));
    const side: THREE.Vector3[] = [], half: number[] = [], alpha: number[] = [];
    path.forEach((_, i) => {
      const a = path[Math.max(0, i - 1)], b = path[Math.min(nS - 1, i + 1)];
      side.push(new THREE.Vector3(-(b.z - a.z), 0, b.x - a.x).normalize());
      half.push(THREE.MathUtils.lerp(w.w * 0.32, w.w / 2, sstep(i, nS - 4, nS - 1))); alpha.push(Math.min(1, i / 2));
    });
    const y0 = fall[0].y, y1 = fall[fall.length - 1].y;
    fall.forEach((p) => {
      const f = (y0 - p.y) / (y0 - y1);
      path.push(p); side.push(tan); half.push((w.w / 2) * (1 + 0.3 * f)); alpha.push(THREE.MathUtils.clamp((1 - f) / 0.45, 0, 1));
    });
    parts.push(ribbon(path, side, half, alpha)); ends.push(fall[fall.length - 1].clone());
  }
  return { geo: mergeGeometries(parts), ends, ledges };
}

/** Low mist puffs where each fall fades out (cloud material). */
function mistGeometry(ends: THREE.Vector3[], seed: number): THREE.BufferGeometry {
  const r = seeded(seed), parts: THREE.BufferGeometry[] = [];
  for (const e of ends) for (let i = 0; i < 7; i++) {
    const rad = 1.8 + r() * 1.8, a = r() * 6.28, d = r() * 3.5;
    const g = new THREE.IcosahedronGeometry(rad, 0); g.deleteAttribute("uv");
    parts.push(g.scale(1.3, 0.75, 1.3).rotateY(r() * 6).translate(e.x + Math.cos(a) * d, e.y + 3 - r() * 4, e.z + Math.sin(a) * d));
  }
  const g = mergeGeometries(parts); g.computeVertexNormals(); return g;
}

/** Ponds: one low-poly disc each, slightly below the grass (the carved basin rim forms the shore). */
function pondGeometry(waters: Water[], seed: number): THREE.BufferGeometry {
  const r = seeded(seed);
  return mergeGeometries(waters.map((w) => {
    const g = new THREE.CircleGeometry(w.r + 0.5, 11); g.deleteAttribute("uv");
    const p = g.attributes.position;
    for (let i = 1; i < p.count; i++) { const k = 0.85 + r() * 0.25; p.setXY(i, p.getX(i) * k, p.getY(i) * k); }
    return g.rotateX(-Math.PI / 2).translate(w.pond[0], -0.15, w.pond[1]);
  }));
}

/** Rocks on the surface: crags on raised lip points, two on each north hilltop, a few round each pond. */
function topRocksGeometry(pts: THREE.Vector2[], lip: number[], waters: Water[], ground: Ground, seed: number): THREE.BufferGeometry {
  const r = seeded(seed), parts: THREE.BufferGeometry[] = [], c = new THREE.Vector2(CX, CZ);
  const add = (x: number, z: number, rad: number, sink = 0.3) => parts.push(rockGeometry(rad, r, COL.rockL, COL.rock, true).translate(x, ground(x, z) - sink * rad, z));
  let crags = 0;
  pts.forEach((p, i) => {
    if (lip[i] < 2.2 || crags >= 12 || (i % 2 && lip[i] < 3.5)) return;
    const q = p.clone().add(c.clone().sub(p).normalize().multiplyScalar(1.3));
    add(q.x, q.y, 1.3 + r() * 1.3, 0.35); crags++;
  });
  for (const [hx, hz] of [[-24, -86], [22, -86]]) for (let i = 0; i < 2; i++) add(hx + (r() - 0.5) * 6, hz + (r() - 0.5) * 4, 1.0 + r() * 0.7);
  for (const w of waters) for (let i = 0; i < 5; i++) {
    const a = r() * 6.28; add(w.pond[0] + Math.cos(a) * (w.r + 0.9), w.pond[1] + Math.sin(a) * (w.r + 0.9), 0.5 + r() * 0.5, 0.2);
  }
  return mergeGeometries(parts);
}

/** ~400 stars on the upper half of the dome. */
function starGeometry(): THREE.BufferGeometry {
  const r = seeded(31337), pos: number[] = [];
  for (let i = 0; i < 400; i++) {
    const th = r() * Math.PI * 2, y = 0.08 + r() * 0.92, k = Math.sqrt(1 - y * y);
    pos.push(Math.cos(th) * k * 480, y * 480, Math.sin(th) * k * 480);
  }
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); return g;
}

/** [x, y, z, width] per cloud; width sets the puff count and size. */
type CloudDef = [number, number, number, number];

/** Merged low-poly clouds: each one a wide flattened base of puffs with bigger domes stacked on its middle, so big
 *  clouds read as heaped cumulus rather than one scaled-up puff. `flat` squashes the puffs vertically. */
function cloudGeometry(defs: CloudDef[], seed: number, flat: number): THREE.BufferGeometry {
  const r = seeded(seed), parts: THREE.BufferGeometry[] = [];
  for (const [x, y, z, w] of defs) {
    const n = Math.round(THREE.MathUtils.clamp(w * 0.45, 8, 64));
    for (let i = 0; i < n; i++) {
      const top = i >= n * 0.62, R = w * (top ? 0.24 : 0.46), a = r() * Math.PI * 2, d = Math.sqrt(r()) * R;
      const rad = w * (top ? 0.11 + r() * 0.07 : 0.07 + r() * 0.06) * (1 - (d / R) * 0.4);
      const g = new THREE.IcosahedronGeometry(rad, rad > 12 ? 1 : 0); g.deleteAttribute("uv");
      const lift = top ? w * (0.05 + r() * 0.09) : r() * w * 0.03;
      parts.push(g.scale(1.2, flat, 1).rotateY(r() * 6).translate(x + Math.cos(a) * d, y + lift, z + Math.sin(a) * d * 0.65));
    }
  }
  const g = mergeGeometries(parts); g.computeVertexNormals(); return g;
}

/** Cloud sea below the island (rotates with the low-cloud pivot; always below y -38, so it never sits between the
 *  camera and the site). Mixed sizes: 4 big banks (115-150 m, the central one swallows the crystal tip), 4 medium,
 *  9 small. */
const SEA_CLOUDS: CloudDef[] = [
  [0, -128, -22, 150], [-125, -102, 55, 120], [128, -110, -62, 130], [-35, -96, -175, 115],
  [92, -66, 42, 55], [-96, -62, -58, 50], [28, -74, 108, 48], [64, -58, -132, 52],
  [-62, -48, 82, 18], [72, -42, 92, 16], [-112, -40, -8, 22], [110, -50, 12, 20], [-22, -55, 140, 15],
  [-72, -52, -128, 20], [122, -60, -118, 18], [42, -45, -152, 14], [-140, -70, 120, 24],
];

/** Far cloud bank north / east / west of the island (behind it from the overview camera, which looks north-east):
 *  4 big heaped cumulus (70-95 m) on the horizon and 4 medium ones nearer; the small ones are townhall's 18 clouds. */
const BANK_CLOUDS: CloudDef[] = [
  [-150, 2, -235, 85], [40, 8, -275, 95], [195, 0, -160, 80], [-240, -4, -80, 70],
  [-85, 22, -150, 36], [112, 26, -195, 32], [150, 16, -62, 30], [-160, 30, -150, 28],
];

/** Road-end gateway: two hexagonal stone pillars + a semicircular arch of stone blocks with bronze trim and a crystal keystone. */
function gateGeometry(halfW: number, straight: number): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [], R = halfW + 0.75;
  for (const s of [-1, 1]) {
    parts.push(painted(new THREE.CylinderGeometry(0.85, 1.05, straight + 0.4, 6).translate(s * R, (straight + 0.4) / 2, 0), "#7d7466"));
    parts.push(painted(new THREE.CylinderGeometry(1.35, 1.45, 0.6, 6).translate(s * R, 0.3, 0), "#6a6256"));
  }
  const N = 9;
  for (let i = 0; i < N; i++) {
    const a = Math.PI * ((i + 0.5) / N), seg = (Math.PI * R) / N + 0.25;
    const block = new THREE.BoxGeometry(seg, 1.35, 1.7).rotateZ(a - Math.PI / 2).translate(Math.cos(a) * R, straight + Math.sin(a) * R, 0);
    parts.push(painted(block, i % 2 ? "#7d7466" : "#8a8172"));
    const trim = new THREE.BoxGeometry(seg, 0.16, 1.8).translate(0, -0.72, 0).rotateZ(a - Math.PI / 2).translate(Math.cos(a) * R, straight + Math.sin(a) * R, 0);
    parts.push(painted(trim, "#b8860b"));
  }
  parts.push(painted(new THREE.OctahedronGeometry(1.0, 0).scale(0.8, 1.4, 0.8).translate(0, straight + R + 1.4, 0), "#4fd8e8"));
  return mergeGeometries(parts);
}

/** Portal surface in gate-local XY (opening: rectangle up to `straight`, semicircle above); aLocal keeps those coords. */
function portalSurface(halfW: number, straight: number): THREE.BufferGeometry {
  const s = new THREE.Shape();
  s.moveTo(-halfW, 0); s.lineTo(halfW, 0); s.lineTo(halfW, straight); s.absarc(0, straight, halfW, 0, Math.PI, false); s.lineTo(-halfW, 0);
  const g = new THREE.ShapeGeometry(s, 16); g.deleteAttribute("uv"); g.deleteAttribute("normal");
  const p = g.attributes.position, loc = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) loc.set([p.getX(i), p.getY(i)], i * 2);
  g.setAttribute("aLocal", new THREE.BufferAttribute(loc, 2)); return g;
}

const SKY_VS = `varying vec3 vP; void main() { vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const SKY_FS = `uniform vec3 top; uniform vec3 horizon; uniform vec3 bottom; varying vec3 vP;
void main() { float h = normalize(vP).y;
  vec3 c = h > 0.0 ? mix(horizon, top, pow(h, 0.55)) : mix(horizon, bottom, pow(-h, 0.6));
  gl_FragColor = vec4(c, 1.0); }`;

const PORTAL_VS = `attribute vec2 aLocal; varying vec2 vL; void main() { vL = aLocal; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
// Slow swirl, cyan -> violet radial gradient, brighter rim; uGlow/uAlpha raised at night.
const PORTAL_FS = `uniform float uTime; uniform float uGlow; uniform float uAlpha; uniform vec3 cA; uniform vec3 cB;
uniform float uHalfW; uniform float uStraight; varying vec2 vL;
void main() {
  vec2 d = (vL - vec2(0.0, uStraight)) / uHalfW;
  float r = length(d), a = atan(d.y, d.x);
  float sw = 0.5 + 0.5 * sin(a * 3.0 + r * 7.0 - uTime * 0.9);
  float edge = vL.y < uStraight ? min(uHalfW - abs(vL.x), vL.y + 2.0) : uHalfW - length(vL - vec2(0.0, uStraight));
  float rim = smoothstep(1.4, 0.0, edge);
  vec3 col = mix(cA, cB, clamp(r * 0.8 + sw * 0.35, 0.0, 1.0));
  col += vec3(0.85, 0.95, 1.0) * smoothstep(0.55, 0.0, r) * (0.25 + 0.15 * sw) + cA * rim * 0.7;
  gl_FragColor = vec4(col * uGlow, clamp(uAlpha * (0.75 + 0.25 * sw) + rim * 0.3, 0.0, 1.0));
}`;

export function createIsland(opts: IslandOpts): Island {
  const { scene, grassMat, road } = opts;
  const group = new THREE.Group(); group.name = "island";
  // Outline with a U-notch cut for each waterfall, then the lip profile, the water lines and the ground function.
  let outline = makeOutline();
  const waters: Water[] = WATER.map((w) => {
    const cut = cutNotch(outline, w.axis, w.c, w.side, w.w); outline = cut.o;
    return { ...w, apex: cut.apex, out: cut.out, line: streamLine(w, cut.apex, cut.out) };
  });
  const pts = densify(outline), apexes = waters.map((w) => w.apex);
  const { lip, thick } = lipProfile(pts, apexes, 3131);
  const ground = makeTopH(pts, lip, waters);
  const wet: Wet = (x, z, m) => waters.some((w) => lineDist(w.line, x, z) < m || Math.hypot(x - w.pond[0], z - w.pond[1]) < w.r + m);

  // --- sky dome (scene-level, radius 500; camera far must exceed 500 + max orbit distance) ---
  const skyU = { top: { value: new THREE.Color() }, horizon: { value: new THREE.Color() }, bottom: { value: new THREE.Color() } };
  const sky = new THREE.Mesh(new THREE.SphereGeometry(500, 32, 16),
    new THREE.ShaderMaterial({ uniforms: skyU, vertexShader: SKY_VS, fragmentShader: SKY_FS, side: THREE.BackSide, depthWrite: false, fog: false }));
  sky.name = "skyDome"; sky.renderOrder = -10; sky.frustumCulled = false;

  // --- top terrain (replaces the flat grass top): vertex tints x the shared grass colour, synced every frame ---
  const grassCol = (grassMat as THREE.MeshLambertMaterial).color;
  const baseGrass = new THREE.Color(grassMat.userData.c1 ? "#" + grassMat.userData.c1 : grassCol);
  const terrainMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true, color: grassCol });
  const soilU = { value: new THREE.Color("#6b4a2e") };
  terrainMat.onBeforeCompile = (sh) => {
    sh.uniforms.soilCol = soilU;
    sh.vertexShader = "attribute float aSoil;\nvarying float vSoil;\n" + sh.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n\tvSoil = aSoil;");
    sh.fragmentShader = "uniform vec3 soilCol;\nvarying float vSoil;\n" + sh.fragmentShader.replace("#include <color_fragment>", "#include <color_fragment>\n\tdiffuseColor.rgb = mix(diffuseColor.rgb, soilCol, vSoil);");
  };
  const top = new THREE.Mesh(terrainGeometry(pts, lip, ground, baseGrass, 4545), terrainMat);
  top.name = "islandTerrain"; top.position.y = -0.01; top.receiveShadow = true; top.castShadow = true; group.add(top);

  // --- cliff: main island (rings + fangs + jutting boulders + cone cluster) + two satellites, merged into one mesh ---
  const main = cliffGeometry(outline, 911, 1, { lip, thick, calm: pts.map((p) => apexes.some((a) => p.distanceTo(a) < 6.5)) });
  const wg = waterGeometry(waters, main.rings, pts, ground);
  const SAT: [number, number, number, number, number][] = [[95, 6, -55, 0.15, 0.6], [-92, -10, -105, 0.15, 2.3]]; // x y z scale rotY
  const lr = seeded(6262);
  const cliffParts = [main.geo, ...cliffDetail(main.rings, apexes, 2027), ...underCones(7373),
    ...wg.ledges.map((l, i) => rockGeometry(i % 2 ? 3.6 : 2.8, lr, COL.rock, COL.boulderD, true).translate(l.x, l.y, l.z))];
  const satTops: THREE.BufferGeometry[] = [];
  SAT.forEach(([x, y, z, s, ry], i) => {
    cliffParts.push(cliffGeometry(outline, 1300 + i * 77, s).geo.rotateY(ry).translate(x, y, z));
    satTops.push(topGeometry(outline).translate(-CX, 0, -CZ).scale(s, s, s).rotateY(ry).translate(x, y - 0.01, z));
  });
  const cliffMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  // Cliff walls get no sun (the sun is high); a small vertex-colour self-lift keeps the rock bands readable
  // instead of near-black. Lowered at night by setTheme. Shared by the floating rocks.
  const lift = { value: 0.55 };
  cliffMat.onBeforeCompile = (sh) => {
    sh.uniforms.cliffLift = lift;
    sh.fragmentShader = "uniform float cliffLift;\n" + sh.fragmentShader.replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += vColor.rgb * cliffLift;");
  };
  const propMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  const cliff = new THREE.Mesh(mergeGeometries(cliffParts), cliffMat); cliff.name = "islandCliff"; group.add(cliff);
  const satTop = new THREE.Mesh(mergeGeometries(satTops), grassMat); satTop.name = "islandSatTops"; satTop.receiveShadow = true; group.add(satTop);
  const rocks = new THREE.Mesh(floatingRocksGeometry(808), cliffMat); rocks.name = "islandFloatingRocks"; group.add(rocks);

  // --- road-end portals: gateway frames (1 mesh) + swirling portal surfaces (1 mesh) ---
  const halfW = road.w / 2, straight = 8 - halfW; // opening road.w wide, arch top 8 m above the road
  const ends = [{ x: road.x0, ry: Math.PI / 2 }, { x: road.x1, ry: -Math.PI / 2 }];
  const gates = new THREE.Mesh(mergeGeometries(ends.map((e) => gateGeometry(halfW, straight).rotateY(e.ry).translate(e.x, 0, road.z))), propMat);
  gates.name = "islandPortalGates"; gates.castShadow = true; group.add(gates);
  const portalU = {
    uTime: { value: 0 }, uGlow: { value: 1 }, uAlpha: { value: 0.55 }, uHalfW: { value: halfW }, uStraight: { value: straight },
    cA: { value: new THREE.Color("#4fd8e8") }, cB: { value: new THREE.Color("#7a4fe8") },
  };
  const portal = new THREE.Mesh(mergeGeometries(ends.map((e) => portalSurface(halfW, straight).rotateY(e.ry).translate(e.x, 0.02, road.z))),
    new THREE.ShaderMaterial({ uniforms: portalU, vertexShader: PORTAL_VS, fragmentShader: PORTAL_FS, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false }));
  portal.name = "islandPortals"; portal.renderOrder = 2; group.add(portal);

  // --- edge fence + edge trees (one merged mesh each, vertex-coloured, one shared material) ---
  const gaps: Gap[] = [...apexes.map((p) => ({ p, r: 6.5 })), ...[-1, 1].map((s) => ({ p: edgeAt(outline, "z", road.z, s as 1 | -1), r: 9 }))];
  const fence = new THREE.Mesh(fenceGeometry(outline, gaps, ground), propMat); fence.name = "islandFence"; group.add(fence);
  const trees = new THREE.Mesh(edgeTreesGeometry(outline, wet, 5150, ground), propMat); trees.name = "islandEdgeTrees"; group.add(trees);
  // Rocks on crags, hilltops and pond rims (same vertex-colour material as the props).
  const topRocks = new THREE.Mesh(topRocksGeometry(pts, lip, waters, ground, 7171), propMat); topRocks.name = "islandTopRocks"; topRocks.castShadow = true; group.add(topRocks);

  // --- big trees: 2 InstancedMeshes (trunks; crowns = 2-3 stacked cones, ~20% one round crown), 3 greens ---
  const spots = bigTreeSpots(outline, wet, 6161);
  const pines = spots.filter((s) => s.pine), rounds = spots.filter((s) => !s.pine);
  const trunkGeo = new THREE.CylinderGeometry(0.32, 0.5, 3, 6).translate(0, 1.5, 0);
  const pineGeo = mergeGeometries([[3.4, 3.4, 2.4], [2.7, 3.0, 4.4], [1.9, 2.6, 6.2]].map(([rad, h, y]) => new THREE.ConeGeometry(rad, h, 7).translate(0, y + h / 2, 0)));
  const roundGeo = new THREE.IcosahedronGeometry(3.1, 0).scale(1, 1.1, 1).translate(0, 5.2, 0);
  const GREENS = ["#5a9c3a", "#3f7a2e", "#2f5f22"].map((h) => new THREE.Color(h));
  const trunkMat = new THREE.MeshLambertMaterial({ color: "#5c4030", flatShading: true });
  const crownMat = new THREE.MeshLambertMaterial({ color: "#ffffff", flatShading: true });
  const trunkIM = new THREE.InstancedMesh(trunkGeo, trunkMat, spots.length); trunkIM.name = "islandBigTrunks";
  const pineIM = new THREE.InstancedMesh(pineGeo, crownMat, Math.max(1, pines.length)); pineIM.name = "islandBigPines"; pineIM.count = pines.length;
  const roundIM = new THREE.InstancedMesh(roundGeo, crownMat, Math.max(1, rounds.length)); roundIM.name = "islandBigRounds"; roundIM.count = rounds.length;
  const dummy = new THREE.Object3D();
  const place = (im: THREE.InstancedMesh, i: number, s: (typeof spots)[number], colour: boolean) => {
    dummy.position.set(s.x, ground(s.x, s.z) - 0.4, s.z); dummy.rotation.set(0, s.ry, 0); dummy.scale.setScalar(s.s); dummy.updateMatrix();
    im.setMatrixAt(i, dummy.matrix); if (colour) im.setColorAt(i, GREENS[s.c]);
  };
  spots.forEach((s, i) => place(trunkIM, i, s, false));
  pines.forEach((s, i) => place(pineIM, i, s, true));
  rounds.forEach((s, i) => place(roundIM, i, s, true));
  for (const im of [trunkIM, pineIM, roundIM]) { im.castShadow = true; im.instanceMatrix.needsUpdate = true; im.computeBoundingSphere(); group.add(im); }

  // --- water: pond -> stream -> notch -> fall as one UV-scrolled mesh; ponds (1 mesh); mist at the fall ends ---
  const waterTex = waterTexture();
  const water = new THREE.Mesh(wg.geo, new THREE.MeshBasicMaterial({ map: waterTex, vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide }));
  water.name = "islandWaterfalls"; water.renderOrder = 1; group.add(water);
  const pond = new THREE.Mesh(pondGeometry(waters, 8282), new THREE.MeshLambertMaterial({ color: "#58aede", flatShading: true }));
  pond.name = "islandPonds"; pond.receiveShadow = true; group.add(pond);

  // --- stars (night only), parented to the dome so they are not hidden with the site ---
  const stars = new THREE.Points(starGeometry(), new THREE.PointsMaterial({ color: "#ffffff", size: 1.6, sizeAttenuation: false, fog: false, depthWrite: false }));
  stars.name = "skyStars"; stars.visible = false; stars.frustumCulled = false; sky.add(stars);

  // --- cloud material, separate from townhall's mat() cache so style remaps never touch it ---
  const cloudMat = new THREE.MeshLambertMaterial({ color: "#ffffff", flatShading: true });
  // The cloud sea and the far bank sit 200-400 m from the overview camera, at or past the fog's far end, so they use
  // an unfogged twin of cloudMat (same colours) or the big clouds would wash out into the sky.
  const farCloudMat = new THREE.MeshLambertMaterial({ color: "#ffffff", flatShading: true, fog: false });
  // Cloud sea below the island: one mesh on a pivot at the island centre, slow drift + bob.
  const lowClouds = new THREE.Group(); lowClouds.name = "islandLowClouds"; lowClouds.position.set(CX, 0, CZ);
  const sea = new THREE.Mesh(cloudGeometry(SEA_CLOUDS, 9090, 0.6).translate(-CX, 0, -CZ), farCloudMat); sea.name = "islandCloudSea"; lowClouds.add(sea);
  // Far bank: child of the pivot so it is toggled with the other clouds; it cancels the pivot's spin and only sways a
  // few degrees, so it never swings round in front of the camera.
  const bank = new THREE.Mesh(cloudGeometry(BANK_CLOUDS, 7171, 0.75).translate(-CX, 0, -CZ), farCloudMat); bank.name = "islandCloudBank"; lowClouds.add(bank);
  const mist = new THREE.Mesh(mistGeometry(wg.ends, 4343), cloudMat); mist.name = "islandFallMist"; group.add(mist);

  // --- birds: 3 flocks x 5-7, one InstancedMesh of wings (2 instances per bird), hidden at night ---
  const wingGeo = new THREE.BufferGeometry();
  wingGeo.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, -0.35, 0, 0, 0.3, 1.1, 0, 0.05, 0, 0, -0.35, 0.45, 0.06, -0.1, 0, 0, 0.3], 3));
  wingGeo.setAttribute("color", new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 0.35, 0.35, 0.35, 1, 1, 1, 0.8, 0.8, 0.8, 1, 1, 1], 3));
  // Dark silhouettes (near-black, wing tips darker) so the flocks read against the blue day sky.
  const birdMat = new THREE.MeshBasicMaterial({ color: "#2a2a28", vertexColors: true, side: THREE.DoubleSide });
  const FLOCKS = [
    { n: 7, r: 46, y: 30, sp: 0.07, ph: 0 }, { n: 6, r: 60, y: 37, sp: -0.055, ph: 2.2 }, { n: 5, r: 34, y: 22, sp: 0.085, ph: 4.1 },
  ];
  const birdN = FLOCKS.reduce((s, f) => s + f.n, 0);
  const birds = new THREE.InstancedMesh(wingGeo, birdMat, birdN * 2); birds.name = "islandBirds"; birds.frustumCulled = false; group.add(birds);
  const br = seeded(515);
  const birdOff = FLOCKS.flatMap((f) => Array.from({ length: f.n }, (_, k) => {
    const rank = Math.ceil(k / 2), side = k % 2 ? 1 : -1; // loose V: leader first, then alternating wings
    return { back: rank * 3.2 + br() * 1.2, lat: side * rank * 2.6 + (br() - 0.5) * 1.2, up: (br() - 0.5) * 1.6, s: (k === 0 ? 2.3 : 1.6 + br() * 0.6), ph: br() * 6 };
  }));
  const fwd = new THREE.Vector3(), lat = new THREE.Vector3();

  function updateBirds(t: number) {
    let b = 0;
    for (const f of FLOCKS) {
      const a = f.ph + t * f.sp, cx = -8 + Math.cos(a) * f.r, cz = CZ + Math.sin(a) * f.r;
      const dx = -Math.sin(a) * Math.sign(f.sp), dz = Math.cos(a) * Math.sign(f.sp), heading = Math.atan2(-dx, -dz);
      fwd.set(dx, 0, dz); lat.set(-dz, 0, dx);
      for (let k = 0; k < f.n; k++, b++) {
        const o = birdOff[b], flap = Math.sin(t * 6.5 + o.ph) * 0.6;
        dummy.position.set(cx, f.y + o.up + Math.sin(t * 0.7 + o.ph) * 0.6, cz).addScaledVector(fwd, -o.back).addScaledVector(lat, o.lat);
        for (const w of [1, -1]) {
          dummy.rotation.set(0, heading, w * flap, "YZX"); dummy.scale.set(w * o.s, o.s, o.s); dummy.updateMatrix();
          birds.setMatrixAt(b * 2 + (w > 0 ? 0 : 1), dummy.matrix);
        }
      }
    }
    birds.instanceMatrix.needsUpdate = true;
  }
  updateBirds(0);

  function update(dt: number, t: number) {
    waterTex.offset.y = (waterTex.offset.y + dt * 0.6 / 10) % 1;
    terrainMat.color.copy(grassCol); // follow the style 2/3 grass remap
    portalU.uTime.value = t;
    rocks.position.y = Math.sin(t * 0.35) * 0.9;
    lowClouds.rotation.y = t * 0.004; sea.position.y = Math.sin(t * 0.15) * 1.5;
    bank.rotation.y = -lowClouds.rotation.y + Math.sin(t * 0.01) * 0.1; bank.position.y = Math.sin(t * 0.11 + 1) * 1.2;
    if (birds.visible) updateBirds(t);
  }

  const tmp = new THREE.Color();
  function setTheme(th: IslandTheme) {
    const pal = SKY[th.style][th.night ? "night" : "day"];
    const cols = [skyU.top.value, skyU.horizon.value, skyU.bottom.value];
    cols.forEach((c, i) => {
      c.set(pal[i]);
      if (th.weather === "rain") c.lerp(tmp.set(th.night ? "#151a20" : "#8e99a6"), 0.55);
      if (th.weather === "snow") c.lerp(tmp.set(th.night ? "#2a3240" : "#dfe6ee"), 0.5);
    });
    const hz = skyU.horizon.value;
    if (scene.background instanceof THREE.Color) scene.background.copy(hz);
    const [near, far] = SKY_FOG[th.style === 3 ? "style3" : th.night ? "night" : "day"];
    if (scene.fog instanceof THREE.Fog) { scene.fog.color.copy(hz); scene.fog.near = near; scene.fog.far = far; }
    stars.visible = th.night && th.weather === "clear";
    lift.value = th.night ? 0.12 : th.style === 3 ? 0.35 : 0.55;
    soilU.value.set(th.style === 2 ? "#b9ad9a" : th.style === 3 ? "#4a4038" : "#6b4a2e"); // hill soil follows the style
    (water.material as THREE.MeshBasicMaterial).color.set(th.night ? "#4d6680" : "#ffffff"); // unlit material: dim by hand at night
    cloudMat.color.set(th.night ? "#4a5570" : "#ffffff"); farCloudMat.color.copy(cloudMat.color);
    crownMat.color.set(th.style === 3 ? "#9aa39a" : "#ffffff"); trunkMat.color.set(th.style === 3 ? "#4a3a30" : "#5c4030");
    portalU.uGlow.value = th.night ? 1.25 : 1; portalU.uAlpha.value = th.night ? 0.75 : 0.55;
    birds.visible = !th.night;
  }

  return {
    group, sky, lowClouds, outline, cloudMat,
    update,
    setTheme,
    setClouds(on: boolean) { lowClouds.visible = on; mist.visible = on; },
    setTrees(on: boolean) { for (const o of [trees, trunkIM, pineIM, roundIM]) o.visible = on; },
  };
}
