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
  /** Shared cloud material (white by day, #4a5570 at night); not part of the style remap. */
  cloudMat: THREE.MeshLambertMaterial;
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
  // Rings [y, scale, jitter]: near-vertical upper cliff (visible from the overview camera), then a long taper to the tip.
  // The island is ~116 x 136 m, so the cone has to be deep (tip ~ -88 m) to read as an inverted cone like the references.
  const rings: [number, number, number][] = [[0, 1.005, 0], [-1.2, 0.995, 0.004], [-9, 0.955, 0.03], [-26, 0.8, 0.06], [-48, 0.52, 0.09]];
  const bandCol = [COL.lip, COL.soil, COL.rock, COL.rockD];
  const ringPts = rings.map(([y, s, j]) => pts.map((p) => {
    const jj = j ? (0.4 + r() * 0.6) * j * (r() < 0.5 ? -1 : 1) : 0;
    const k = Math.min(s * (1 + jj), y === 0 ? 1.005 : 0.995);
    return new THREE.Vector3(CX + (p.x - CX) * k, y * depth, CZ + (p.y - CZ) * k);
  }));
  const tip = new THREE.Vector3(CX + (r() - 0.5) * 6, -88 * depth, CZ + (r() - 0.5) * 6);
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

/** Low fence 2 m inside the edge (posts + 2 rails), with 7 m gaps at the waterfalls. */
function fenceGeometry(o: THREE.Vector2[], gaps: THREE.Vector2[]): THREE.BufferGeometry {
  const pts = walk(inset(o, 2), 2.2).filter((q) => gaps.every((g) => q.p.distanceTo(g) > 4.1)); // ~7 m gap along the fence
  const parts: THREE.BufferGeometry[] = [];
  pts.forEach((q, i) => {
    parts.push(painted(new THREE.BoxGeometry(0.14, 0.62, 0.14).translate(q.p.x, 0.31, q.p.y), "#5c4a33"));
    const nx = pts[(i + 1) % pts.length], len = q.p.distanceTo(nx.p);
    if (len > 3) return; // gap (waterfall) or wrap-around
    const mid = q.p.clone().add(nx.p).multiplyScalar(0.5), ang = Math.atan2(-(nx.p.y - q.p.y), nx.p.x - q.p.x);
    for (const y of [0.28, 0.52]) parts.push(painted(new THREE.BoxGeometry(len, 0.07, 0.06).rotateY(ang).translate(mid.x, y, mid.y), "#e9e4d8"));
  });
  return mergeGeometries(parts);
}

/** Low-poly edge trees every ~9 m, kept off the road ends / plugs and the waterfall sources. */
function edgeTreesGeometry(o: THREE.Vector2[], gaps: THREE.Vector2[], seed: number): THREE.BufferGeometry {
  const r = seeded(seed), parts: THREE.BufferGeometry[] = [];
  walk(inset(o, 3.6), 9).forEach((q, i) => {
    const { x, y: z } = q.p;
    if (z > 16 && Math.abs(x) > 34) return; // road corridor + end plugs
    if (gaps.some((g) => q.p.distanceTo(g) < 8)) return;
    const s = r() < 0.5 ? 0.8 : 1.1;
    parts.push(painted(new THREE.CylinderGeometry(0.18 * s, 0.26 * s, 1.6 * s, 6).translate(x, 0.8 * s, z), "#6b4a32"));
    parts.push(painted(new THREE.IcosahedronGeometry(1.5 * s, 0).rotateY(r() * 6).translate(x, 2.5 * s, z), i % 2 ? "#6fae3e" : "#8fcf55"));
  });
  return mergeGeometries(parts);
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
  // Cliff walls get no sun (the sun is high); a small vertex-colour self-lift keeps the rock bands readable
  // instead of near-black. Lowered at night by setTheme.
  const lift = { value: 0.55 };
  cliffMat.onBeforeCompile = (sh) => {
    sh.uniforms.cliffLift = lift;
    sh.fragmentShader = "uniform float cliffLift;\n" + sh.fragmentShader.replace("#include <emissivemap_fragment>", "#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += vColor.rgb * cliffLift;");
  };
  const propMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
  const cliff = new THREE.Mesh(mergeGeometries(cliffParts), cliffMat); cliff.name = "islandCliff"; group.add(cliff);
  const satTop = new THREE.Mesh(mergeGeometries(satTops), grassMat); satTop.name = "islandSatTops"; satTop.receiveShadow = true; group.add(satTop);

  // --- edge fence + edge trees (one merged mesh each, vertex-coloured, one shared material) ---
  const wf = waterfallSpots(outline);
  const fence = new THREE.Mesh(fenceGeometry(outline, wf.map((w) => w.p)), propMat); fence.name = "islandFence"; group.add(fence);
  const trees = new THREE.Mesh(edgeTreesGeometry(outline, wf.map((w) => w.p), 5150), propMat); trees.name = "islandEdgeTrees"; group.add(trees);

  // --- waterfalls (1 mesh, UV-scrolled strip texture) ---
  const waterTex = waterTexture();
  const water = new THREE.Mesh(waterfallGeometry(wf), new THREE.MeshBasicMaterial({ map: waterTex, vertexColors: true, transparent: true, opacity: 0.85, depthWrite: false, side: THREE.DoubleSide }));
  water.name = "islandWaterfalls"; group.add(water);

  // --- stars (night only), parented to the dome so they are not hidden with the site ---
  const stars = new THREE.Points(starGeometry(), new THREE.PointsMaterial({ color: "#ffffff", size: 1.6, sizeAttenuation: false, fog: false, depthWrite: false }));
  stars.name = "skyStars"; stars.visible = false; stars.frustumCulled = false; sky.add(stars);

  // --- cloud material, separate from townhall's mat() cache so style remaps never touch it ---
  const cloudMat = new THREE.MeshLambertMaterial({ color: "#ffffff", flatShading: true });

  // --- birds: 3 x (2 triangle wings), slow orbits above the island, hidden at night ---
  const wingGeo = new THREE.BufferGeometry();
  wingGeo.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, -0.35, 0, 0, 0.3, 1.1, 0, 0.05], 3)); wingGeo.computeVertexNormals();
  const birdMat = new THREE.MeshBasicMaterial({ color: "#f2f2f2", side: THREE.DoubleSide });
  const birds = [0, 1, 2].map((i) => {
    const b = new THREE.Group(); b.name = "bird";
    const wl = new THREE.Mesh(wingGeo, birdMat), wr = new THREE.Mesh(wingGeo, birdMat); wr.scale.x = -1; b.add(wl, wr);
    group.add(b);
    return { b, wl, wr, r: 30 + i * 7.5, y: 18 + i * 4, ph: i * 2.1, sp: 0.09 - i * 0.012 };
  });

  function update(dt: number, t: number) {
    waterTex.offset.y = (waterTex.offset.y + dt * 0.6 / 10) % 1;
    for (const k of birds) {
      if (!k.b.visible) continue;
      const a = k.ph + t * k.sp;
      k.b.position.set(-8 + Math.cos(a) * k.r, k.y + Math.sin(t * 0.7 + k.ph) * 0.8, CZ + Math.sin(a) * k.r);
      k.b.rotation.y = Math.PI - a; // nose (-z) along the counter-clockwise orbit tangent
      const f = Math.sin(t * 7 + k.ph) * 0.55; k.wl.rotation.z = f; k.wr.rotation.z = -f;
    }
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
    birds.forEach((k) => (k.b.visible = !th.night));
  }

  return {
    group, sky, outline, cloudMat,
    update,
    setTheme,
  };
}
