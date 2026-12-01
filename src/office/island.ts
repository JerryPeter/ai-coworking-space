// Floating island scenery for the Town Hall site: sky dome, grass top, jagged faceted cliff with stalactites,
// jutting boulders and a crystal tip, two satellite islets, floating rocks, big trees, road-end portals,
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
  /** Cloud puffs below the island; goes into the scene, toggled with the other clouds. */
  lowClouds: THREE.Object3D;
  /** Top outline (x, z) of the main island, for placing edge props. */
  outline: THREE.Vector2[];
  /** Shared cloud material (white by day, #4a5570 at night); not part of the style remap. */
  cloudMat: THREE.MeshLambertMaterial;
  update(dt: number, t: number): void;
  setTheme(th: IslandTheme): void;
}

/** Island centre in XZ: rings shrink towards this point. */
const CX = 0, CZ = -22;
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

interface CliffData { geo: THREE.BufferGeometry; rings: THREE.Vector3[][] }

/** Non-indexed faceted cliff below an outline; every triangle gets a slightly different shade (low-poly look). */
function cliffGeometry(outline: THREE.Vector2[], seed: number, scale = 1): CliffData {
  const r = seeded(seed), pts = densify(outline), n = pts.length;
  const rings = RINGS.map(([y, s, j, vj]) => pts.map((p) => {
    const jj = j ? (0.35 + r() * 0.65) * j * (r() < 0.5 ? -1 : 1) : 0;
    const k = Math.min(s * (1 + jj), y === 0 ? 1.005 : 0.995);
    return new THREE.Vector3(CX + (p.x - CX) * k, y + (r() - 0.5) * 2 * vj, CZ + (p.y - CZ) * k);
  }));
  const tip = new THREE.Vector3(CX + (r() - 0.5) * 6, TIP_Y, CZ + (r() - 0.5) * 6);
  const soup = new TriSoup(), c1 = new THREE.Color(), c2 = new THREE.Color();
  const shade = (c: THREE.Color, out: THREE.Color) => out.copy(c).multiplyScalar(0.86 + r() * 0.24);
  // Outline winds clockwise seen from above (+y); faces a-b-c below keep normals pointing outwards.
  for (let k = 0; k < rings.length - 1; k++) {
    const A = rings[k], B = rings[k + 1], last = k === rings.length - 2;
    for (let i = 0; i < n; i++) {
      const i2 = (i + 1) % n;
      if (last) { shade(COL.rockD, c1); soup.tri(A[i], A[i2], B[i], c1, c1, COL.crystal); soup.tri(A[i2], B[i2], B[i], c1, COL.crystal, COL.crystal); continue; }
      soup.tri(A[i], A[i2], B[i], shade(BAND[k], c1)); soup.tri(A[i2], B[i2], B[i], shade(BAND[k], c2));
    }
  }
  const L = rings[rings.length - 1];
  for (let i = 0; i < n; i++) soup.tri(L[i], L[(i + 1) % n], tip, COL.crystal, COL.crystal, COL.tip);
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

/** Waterfall sources on the actual edge: west (z = -20) and south (x = -22). Outward unit normal in n. */
export function waterfallSpots(o: THREE.Vector2[]) {
  return [
    { p: edgeAt(o, "z", -20, -1), n: new THREE.Vector2(-1, 0), w: 4, h: 48 },
    { p: edgeAt(o, "x", -22, 1), n: new THREE.Vector2(0, 1), w: 3.5, h: 42 },
  ];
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

/** Low fence 2 m inside the edge (posts + 2 rails), open at the waterfalls and the road portals. */
function fenceGeometry(o: THREE.Vector2[], gaps: Gap[]): THREE.BufferGeometry {
  const pts = walk(inset(o, 2), 2.2).filter((q) => gaps.every((g) => q.p.distanceTo(g.p) > g.r));
  const parts: THREE.BufferGeometry[] = [];
  pts.forEach((q, i) => {
    parts.push(painted(new THREE.BoxGeometry(0.14, 0.62, 0.14).translate(q.p.x, 0.31, q.p.y), "#5c4a33"));
    const nx = pts[(i + 1) % pts.length], len = q.p.distanceTo(nx.p);
    if (len > 3) return; // gap (waterfall / portal) or wrap-around
    const mid = q.p.clone().add(nx.p).multiplyScalar(0.5), ang = Math.atan2(-(nx.p.y - q.p.y), nx.p.x - q.p.x);
    for (const y of [0.28, 0.52]) parts.push(painted(new THREE.BoxGeometry(len, 0.07, 0.06).rotateY(ang).translate(mid.x, y, mid.y), "#e9e4d8"));
  });
  return mergeGeometries(parts);
}

/** Low-poly edge trees every ~9 m, kept off the road ends / portals and the waterfall sources. */
function edgeTreesGeometry(o: THREE.Vector2[], gaps: THREE.Vector2[], seed: number): THREE.BufferGeometry {
  const r = seeded(seed), parts: THREE.BufferGeometry[] = [];
  walk(inset(o, 3.6), 9).forEach((q, i) => {
    const { x, y: z } = q.p;
    if (z > 16 && Math.abs(x) > 34) return; // road corridor + portals
    if (gaps.some((g) => q.p.distanceTo(g) < 8)) return;
    const s = r() < 0.5 ? 0.8 : 1.1;
    parts.push(painted(new THREE.CylinderGeometry(0.18 * s, 0.26 * s, 1.6 * s, 6).translate(x, 0.8 * s, z), "#6b4a32"));
    parts.push(painted(new THREE.IcosahedronGeometry(1.5 * s, 0).rotateY(r() * 6).translate(x, 2.5 * s, z), i % 2 ? "#6fae3e" : "#8fcf55"));
  });
  return mergeGeometries(parts);
}

/** Big-tree spots: clusters in the empty west / east / north grass, clear of the site core, road band and waterfalls. */
function bigTreeSpots(o: THREE.Vector2[], falls: THREE.Vector2[], seed: number) {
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
      if (falls.some((f) => Math.hypot(x - f.x, z - f.y) < 10)) continue;      // waterfall sources + streams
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

/** Both falls + their short source streams on the grass, one geometry (top #d8f3ff -> bottom #8fd3ee). */
function waterfallGeometry(spots: ReturnType<typeof waterfallSpots>): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const shade = (g: THREE.BufferGeometry, y0: number, y1: number) => {
    // RGBA: colour fades top -> bottom and alpha fades out over the lower 45% (falls dissolve into mist, no hard cut).
    const p = g.attributes.position, arr = new Float32Array(p.count * 4), a = new THREE.Color("#d8f3ff"), b = new THREE.Color("#8fd3ee"), c = new THREE.Color();
    for (let i = 0; i < p.count; i++) {
      const k = THREE.MathUtils.clamp((y0 - p.getY(i)) / (y0 - y1), 0, 1); c.copy(a).lerp(b, k);
      arr.set([c.r, c.g, c.b, THREE.MathUtils.clamp((1 - k) / 0.45, 0, 1)], i * 4);
    }
    g.setAttribute("color", new THREE.BufferAttribute(arr, 4)); return g;
  };
  for (const s of spots) {
    const ang = Math.atan2(s.n.x, s.n.y), out = s.p.clone().addScaledVector(s.n, 0.3);
    parts.push(shade(new THREE.PlaneGeometry(s.w, s.h, 1, 6).translate(0, -s.h / 2 + 0.05, 0).rotateY(ang).translate(out.x, 0, out.y), 0, -s.h));
    const src = s.p.clone().addScaledVector(s.n, -1.4); // 3 m stream on the grass running to the edge
    parts.push(shade(new THREE.PlaneGeometry(s.w * 0.7, 3.2).rotateX(-Math.PI / 2).rotateY(ang).translate(src.x, 0.05, src.y), 0.1, -10));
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

/** 9 separate cloud puffs (34-46 m) below the island; one merged geometry. */
function cloudSeaGeometry(seed: number): THREE.BufferGeometry {
  const r = seeded(seed), parts: THREE.BufferGeometry[] = [];
  // [x, y, z, width]: two wrapped round the crystal tip, the rest in a loose ring lower than the cliff boulders, so the
  // island reads as floating above a cloud layer from the overview and the low side view (camera stays above y -6).
  const puffs: [number, number, number, number][] = [
    [-10, -96, -30, 46], [22, -86, -6, 34], [-88, -58, 34, 42], [92, -66, 4, 46], [-84, -72, -84, 40],
    [70, -54, -118, 40], [4, -70, 96, 44], [-30, -62, -136, 38], [100, -78, 70, 36],
  ];
  for (const [x, y, z, w] of puffs) {
    const cnt = 15 + Math.floor(r() * 9);
    for (let i = 0; i < cnt; i++) {
      const a = r() * Math.PI * 2, d = Math.sqrt(r()) * w * 0.42, rad = w * (0.1 + r() * 0.1) * (1 - (d / (w * 0.42)) * 0.45);
      const g = new THREE.IcosahedronGeometry(rad, 0); g.deleteAttribute("uv");
      parts.push(g.scale(1.25, 0.6, 1).rotateY(r() * 6).translate(x + Math.cos(a) * d, y + rad * 0.25 + r() * w * 0.08, z + Math.sin(a) * d * 0.7));
    }
  }
  const g = mergeGeometries(parts); g.computeVertexNormals(); return g;
}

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
  const outline = makeOutline();

  // --- sky dome (scene-level, radius 500; camera far must exceed 500 + max orbit distance) ---
  const skyU = { top: { value: new THREE.Color() }, horizon: { value: new THREE.Color() }, bottom: { value: new THREE.Color() } };
  const sky = new THREE.Mesh(new THREE.SphereGeometry(500, 32, 16),
    new THREE.ShaderMaterial({ uniforms: skyU, vertexShader: SKY_VS, fragmentShader: SKY_FS, side: THREE.BackSide, depthWrite: false, fog: false }));
  sky.name = "skyDome"; sky.renderOrder = -10; sky.frustumCulled = false;

  // --- grass top (replaces the old 220x220 ground plane) ---
  const top = new THREE.Mesh(topGeometry(outline), grassMat);
  top.position.y = -0.01; top.receiveShadow = true; group.add(top);

  const wf = waterfallSpots(outline), falls = wf.map((w) => w.p);

  // --- cliff: main island (rings + fangs + jutting boulders) + two satellites, merged into one mesh ---
  const main = cliffGeometry(outline, 911);
  const SAT: [number, number, number, number, number][] = [[95, 6, -55, 0.15, 0.6], [-92, -10, -105, 0.15, 2.3]]; // x y z scale rotY
  const cliffParts = [main.geo, ...cliffDetail(main.rings, falls, 2027)];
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
  const gaps: Gap[] = [...falls.map((p) => ({ p, r: 4.1 })), ...[-1, 1].map((s) => ({ p: edgeAt(outline, "z", road.z, s as 1 | -1), r: 9 }))];
  const fence = new THREE.Mesh(fenceGeometry(outline, gaps), propMat); fence.name = "islandFence"; group.add(fence);
  const trees = new THREE.Mesh(edgeTreesGeometry(outline, falls, 5150), propMat); trees.name = "islandEdgeTrees"; group.add(trees);

  // --- big trees: 2 InstancedMeshes (trunks; crowns = 2-3 stacked cones, ~20% one round crown), 3 greens ---
  const spots = bigTreeSpots(outline, falls, 6161);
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
    dummy.position.set(s.x, 0, s.z); dummy.rotation.set(0, s.ry, 0); dummy.scale.setScalar(s.s); dummy.updateMatrix();
    im.setMatrixAt(i, dummy.matrix); if (colour) im.setColorAt(i, GREENS[s.c]);
  };
  spots.forEach((s, i) => place(trunkIM, i, s, false));
  pines.forEach((s, i) => place(pineIM, i, s, true));
  rounds.forEach((s, i) => place(roundIM, i, s, true));
  for (const im of [trunkIM, pineIM, roundIM]) { im.castShadow = true; im.instanceMatrix.needsUpdate = true; im.computeBoundingSphere(); group.add(im); }

  // --- waterfalls (1 mesh, UV-scrolled strip texture) ---
  const waterTex = waterTexture();
  const water = new THREE.Mesh(waterfallGeometry(wf), new THREE.MeshBasicMaterial({ map: waterTex, vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide }));
  water.name = "islandWaterfalls"; group.add(water);

  // --- stars (night only), parented to the dome so they are not hidden with the site ---
  const stars = new THREE.Points(starGeometry(), new THREE.PointsMaterial({ color: "#ffffff", size: 1.6, sizeAttenuation: false, fog: false, depthWrite: false }));
  stars.name = "skyStars"; stars.visible = false; stars.frustumCulled = false; sky.add(stars);

  // --- cloud material, separate from townhall's mat() cache so style remaps never touch it ---
  const cloudMat = new THREE.MeshLambertMaterial({ color: "#ffffff", flatShading: true });
  // Sea of big puffs below the island: one mesh on a pivot at the island centre, slow drift + bob.
  const lowClouds = new THREE.Group(); lowClouds.name = "islandLowClouds"; lowClouds.position.set(CX, 0, CZ);
  const sea = new THREE.Mesh(cloudSeaGeometry(9090).translate(-CX, 0, -CZ), cloudMat); sea.name = "islandCloudSea"; lowClouds.add(sea);

  // --- birds: 3 flocks x 5-7, one InstancedMesh of wings (2 instances per bird), hidden at night ---
  const wingGeo = new THREE.BufferGeometry();
  wingGeo.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, -0.35, 0, 0, 0.3, 1.1, 0, 0.05, 0, 0, -0.35, 0.45, 0.06, -0.1, 0, 0, 0.3], 3));
  wingGeo.setAttribute("color", new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 0.79, 0.79, 0.76, 1, 1, 1, 0.9, 0.9, 0.88, 1, 1, 1], 3));
  const birdMat = new THREE.MeshBasicMaterial({ color: "#f5f5f0", vertexColors: true, side: THREE.DoubleSide });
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
    portalU.uTime.value = t;
    rocks.position.y = Math.sin(t * 0.35) * 0.9;
    lowClouds.rotation.y = t * 0.004; sea.position.y = Math.sin(t * 0.15) * 1.5;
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
    (water.material as THREE.MeshBasicMaterial).color.set(th.night ? "#4d6680" : "#ffffff"); // unlit material: dim by hand at night
    cloudMat.color.set(th.night ? "#4a5570" : "#ffffff");
    crownMat.color.set(th.style === 3 ? "#9aa39a" : "#ffffff"); trunkMat.color.set(th.style === 3 ? "#4a3a30" : "#5c4030");
    portalU.uGlow.value = th.night ? 1.25 : 1; portalU.uAlpha.value = th.night ? 0.75 : 0.55;
    birds.visible = !th.night;
  }

  return {
    group, sky, lowClouds, outline, cloudMat,
    update,
    setTheme,
  };
}
