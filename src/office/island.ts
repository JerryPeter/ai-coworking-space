// Floating island scenery for the Town Hall site: sky dome, grass top, faceted cliff with a crystal tip,
// two satellite islets. Static geometry is merged so the island costs only a few draw calls.
// Coordinates are world metres (same frame as townhall.ts wx/wz). +z = south (road side).
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { SKY, SKY_FOG } from "./palettes";

export type IslandStyle = 1 | 2 | 3;
export type IslandWeather = "clear" | "rain" | "snow";
export interface IslandTheme { night: boolean; style: IslandStyle; weather: IslandWeather }
export interface IslandOpts {
  scene: THREE.Scene;
  /** Grass material from townhall's mat() cache, so the top follows the style 2/3 colour remap. */
  grassMat: THREE.Material;
}
export interface Island {
  /** Goes into the site group (hidden with scope = "building"). */
  group: THREE.Group;
  /** Goes into the scene (always visible). */
  sky: THREE.Mesh;
  /** Top outline (x, z) of the main island, for placing edge props. */
  outline: THREE.Vector2[];
  update(dt: number, t: number): void;
  setTheme(th: IslandTheme): void;
}

/** Island centre in XZ: rings shrink towards this point. */
const CX = 0, CZ = -22;

/** Base outline (x, z), 14 points; every site prop stays >= 4 m inside it. Jittered outwards only. */
const BASE: [number, number][] = [
  [-20, 45], [-52, 40], [-56, 18], [-57, -14], [-54, -44], [-46, -72], [-22, -88],
  [8, -89], [36, -82], [53, -60], [57, -28], [56, 6], [55, 38], [24, 45],
];

function seeded(s: number) {
  return () => { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; };
}

function makeOutline(): THREE.Vector2[] {
  const r = seeded(4242);
  return BASE.map(([x, z]) => {
    const k = 1 + r() * 0.06;
    const px = THREE.MathUtils.clamp(CX + (x - CX) * k, -58, 58);
    const pz = THREE.MathUtils.clamp(CZ + (z - CZ) * k, -90, 46);
    return new THREE.Vector2(px, pz);
  });
}

/** Outline doubled with edge midpoints (28 points) so lower rings get more facets; ring 0 still matches the grass. */
function densify(o: THREE.Vector2[]): THREE.Vector2[] {
  const out: THREE.Vector2[] = [];
  o.forEach((p, i) => { const q = o[(i + 1) % o.length]; out.push(p.clone(), p.clone().add(q).multiplyScalar(0.5)); });
  return out;
}

const COL = {
  lip: new THREE.Color("#6fae3e"), soil: new THREE.Color("#6b4a32"), rock: new THREE.Color("#8d8577"),
  rockD: new THREE.Color("#6e6a63"), crystal: new THREE.Color("#3a6fb5"), tip: new THREE.Color("#1d3f73"),
};

/** Non-indexed faceted cliff below an outline. Rings: [y, scale, jitter]; bands coloured per ring pair. */
function cliffGeometry(outline: THREE.Vector2[], seed: number, scale = 1, depth = 1): THREE.BufferGeometry {
  const r = seeded(seed);
  const pts = densify(outline);
  const rings: [number, number, number][] = [[0, 1.005, 0], [-1.2, 0.99, 0.008], [-6, 0.9, 0.07], [-16, 0.72, 0.1], [-27, 0.45, 0.08]];
  const bandCol = [COL.lip, COL.soil, COL.rock, COL.rockD];
  const ringPts = rings.map(([y, s, j]) => pts.map((p) => {
    const jj = j ? (0.4 + r() * 0.6) * j * (r() < 0.5 ? -1 : 1) : 0;
    const k = Math.min(s * (1 + jj), 0.985 + (y === 0 ? 0.02 : 0));
    return new THREE.Vector3(CX + (p.x - CX) * k, y * depth, CZ + (p.y - CZ) * k);
  }));
  const tip = new THREE.Vector3(CX + (r() - 0.5) * 6, -38 * depth, CZ + (r() - 0.5) * 6);
  const pos: number[] = [], col: number[] = [];
  const tri = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, ca: THREE.Color, cb: THREE.Color, cc: THREE.Color) => {
    pos.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    col.push(ca.r, ca.g, ca.b, cb.r, cb.g, cb.b, cc.r, cc.g, cc.b);
  };
  const n = pts.length;
  // Outline winds clockwise seen from above (+y); faces a-b-c below keep normals pointing outwards.
  for (let k = 0; k < rings.length - 1; k++) {
    const A = ringPts[k], B = ringPts[k + 1], c = bandCol[k];
    for (let i = 0; i < n; i++) {
      const i2 = (i + 1) % n;
      tri(A[i], A[i2], B[i], c, c, c); tri(A[i2], B[i2], B[i], c, c, c);
    }
  }
  const L = ringPts[rings.length - 1];
  for (let i = 0; i < n; i++) tri(L[i], L[(i + 1) % n], tip, COL.crystal, COL.crystal, COL.tip);
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
  if (scale !== 1) g.translate(-CX, 0, -CZ).scale(scale, scale, scale);
  g.computeVertexNormals();
  return g;
}

function topGeometry(outline: THREE.Vector2[]): THREE.BufferGeometry {
  // Shape lives in XY; rotating -90deg about X maps shape y -> world -z, so feed -z in.
  const g = new THREE.ShapeGeometry(new THREE.Shape(outline.map((p) => new THREE.Vector2(p.x, -p.y))));
  g.rotateX(-Math.PI / 2);
  return g;
}

const SKY_VS = `varying vec3 vP; void main() { vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const SKY_FS = `uniform vec3 top; uniform vec3 horizon; uniform vec3 bottom; varying vec3 vP;
void main() { float h = normalize(vP).y;
  vec3 c = h > 0.0 ? mix(horizon, top, pow(h, 0.55)) : mix(horizon, bottom, pow(-h, 0.6));
  gl_FragColor = vec4(c, 1.0); }`;

export function createIsland(opts: IslandOpts): Island {
  const { scene, grassMat } = opts;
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

  // --- cliff: main island + two satellites merged into one mesh ---
  const SAT: [number, number, number, number, number][] = [[95, 6, -55, 0.15, 0.6], [-92, -10, -105, 0.15, 2.3]]; // x y z scale rotY
  const cliffParts = [cliffGeometry(outline, 911)];
  const satTops: THREE.BufferGeometry[] = [];
  SAT.forEach(([x, y, z, s, ry], i) => {
    const c = cliffGeometry(outline, 1300 + i * 77, s).rotateY(ry).translate(x, y, z);
    const t = topGeometry(outline).translate(-CX, 0, -CZ).scale(s, s, s).rotateY(ry).translate(x, y - 0.01, z);
    cliffParts.push(c); satTops.push(t);
  });
  const cliffMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  const cliff = new THREE.Mesh(mergeGeometries(cliffParts), cliffMat); cliff.name = "islandCliff"; group.add(cliff);
  const satTop = new THREE.Mesh(mergeGeometries(satTops), grassMat); satTop.name = "islandSatTops"; satTop.receiveShadow = true; group.add(satTop);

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
  }

  return {
    group, sky, outline,
    update(_dt: number, _t: number) { /* animated parts added later */ },
    setTheme,
  };
}
