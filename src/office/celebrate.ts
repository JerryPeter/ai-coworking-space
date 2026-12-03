// Task-finished celebration effects for the 3D Office (dashboard + /live).
// - CelebrationFX: confetti bursts above the finishing agents + confetti rain over the building (one InstancedMesh,
//   fixed pool), fireworks above the roof (one Points), sparkles circling the finishers' heads (one Points).
//   Everything is lazily built on the first start(), parented to the scene ROOT (visible with hidden/split floors),
//   hidden (0 draw calls) while idle, and animated from frame dt only. No allocation per celebration.
// - CheerOverlay: additive "cheer" pose (hop / hands up / clap / wave) for agent and NAC rigs. The caller restores
//   the previous frame's overlay BEFORE its normal animation update and applies the new one after it, so the normal
//   animation state (walk cycles, sports clocks, decays) never sees or accumulates the overlay.
// Design values: briefs/2026-12-03_orbit_celebrate_spec.md (Bulma) with CTO scale corrections (home camera is
// ~175 m away: rain confetti and fireworks are sized to stay readable there).
import * as THREE from "three";

export const CELEBRATION_S = 4.5;
const PALETTE = ["#ff5c5c", "#ffc84c", "#4cc2ff", "#6ce39b", "#c78cff", "#ffffff"];
/** Building footprint (world m, townhall wx/wz of px 445..1808 x 303..1720) and roof top. */
const BLD = { x0: -11.1, x1: 16.2, z0: -14.1, z1: 14.2, roof: 13.2 };
const G_CONF = -3.5, G_SPARK = -2.2;

export interface CelebrateOpts { reduce: boolean; mobile: boolean }

/** Simple deterministic PRNG (mulberry32): identical runs for screenshots, no Math.random in tests. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function dotTexture(star: boolean): THREE.CanvasTexture {
  const c = document.createElement("canvas"); c.width = c.height = 64;
  const g = c.getContext("2d")!, h = 32;
  if (star) {
    g.translate(h, h); g.fillStyle = "#ffffff"; g.beginPath();
    for (let i = 0; i < 10; i++) { const r = i % 2 ? 11 : 30, a = (i / 10) * Math.PI * 2 - Math.PI / 2; g.lineTo(Math.cos(a) * r, Math.sin(a) * r); }
    g.closePath(); g.fill();
  } else {
    const gr = g.createRadialGradient(h, h, 0, h, h, h);
    gr.addColorStop(0, "rgba(255,255,255,1)"); gr.addColorStop(0.35, "rgba(255,255,255,0.85)"); gr.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  }
  return new THREE.CanvasTexture(c);
}

const MAX_WINNERS = 8, STARS_PER = 6, BURSTS = 3, SPARKS_PER = 48;

export class CelebrationFX {
  readonly root = new THREE.Group();
  private opts: CelebrateOpts;
  private built = false;
  private time = -1; // < 0 = idle
  private rand = rng(7);
  // confetti
  private conf?: THREE.InstancedMesh;
  private nConf = 0;
  private cp = new Float32Array(0); private cv = new Float32Array(0); private cr = new Float32Array(0); private cs = new Float32Array(0);
  /** per piece: [delay, life, size, flutter phase] */
  private cm = new Float32Array(0);
  // fireworks
  private fw?: THREE.Points; private fwGeo?: THREE.BufferGeometry; private fwBase = new Float32Array(0);
  private fwP = new Float32Array(0); private fwV = new Float32Array(0); private fwT0 = new Float32Array(BURSTS);
  // sparkles
  private st?: THREE.Points; private stGeo?: THREE.BufferGeometry; private stMat?: THREE.PointsMaterial;
  private winners: THREE.Vector3[] = [];
  private winPool = Array.from({ length: MAX_WINNERS }, () => new THREE.Vector3());
  /** Fireworks base colours (restart writes them; frames scale them by the burst fade). */
  private fwCol = new Float32Array(BURSTS * SPARKS_PER * 3);
  private c1 = new THREE.Color(); private c2 = new THREE.Color();
  private tex: THREE.Texture[] = [];
  private m4 = new THREE.Matrix4(); private q = new THREE.Quaternion(); private e = new THREE.Euler(); private v = new THREE.Vector3(); private sc = new THREE.Vector3();

  constructor(opts: CelebrateOpts) {
    this.opts = opts;
    this.root.name = "celebration"; this.root.visible = false;
  }

  get active(): boolean { return this.time >= 0; }

  private build() {
    this.built = true;
    const { reduce, mobile } = this.opts;
    const color = new THREE.Color();
    // Confetti (full motion only): unlit double-sided cards, per-instance colour, fade = shrink (no transparency sort).
    this.nConf = reduce ? 0 : mobile ? 120 : 300;
    if (this.nConf) {
      const n = this.nConf;
      this.conf = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1.4), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), n);
      this.conf.frustumCulled = false; this.conf.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      for (let i = 0; i < n; i++) this.conf.setColorAt(i, color.set(PALETTE[i % PALETTE.length]));
      this.cp = new Float32Array(n * 3); this.cv = new Float32Array(n * 3); this.cr = new Float32Array(n * 3); this.cs = new Float32Array(n * 3); this.cm = new Float32Array(n * 4);
      this.root.add(this.conf);
    }
    // Fireworks (full motion only).
    if (!reduce) {
      const n = BURSTS * SPARKS_PER;
      this.fwP = new Float32Array(n * 3); this.fwV = new Float32Array(n * 3); this.fwBase = new Float32Array(n * 3);
      const col = new Float32Array(n * 3);
      this.fwGeo = new THREE.BufferGeometry();
      this.fwGeo.setAttribute("position", new THREE.BufferAttribute(this.fwP, 3).setUsage(THREE.DynamicDrawUsage));
      this.fwGeo.setAttribute("color", new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage));
      const t = dotTexture(false); this.tex.push(t);
      this.fw = new THREE.Points(this.fwGeo, new THREE.PointsMaterial({ size: mobile ? 1.8 : 1.4, map: t, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false }));
      this.fw.frustumCulled = false; this.root.add(this.fw);
    }
    // Sparkles around the finishers' heads (also the reduced-motion signal).
    {
      const n = MAX_WINNERS * STARS_PER;
      this.stGeo = new THREE.BufferGeometry();
      this.stGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
      const col = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) { color.set(i % 2 ? "#fff3b0" : "#ffd23f"); color.toArray(col, i * 3); }
      this.stGeo.setAttribute("color", new THREE.BufferAttribute(col, 3));
      const t = dotTexture(true); this.tex.push(t);
      this.stMat = new THREE.PointsMaterial({ size: 0.4, map: t, vertexColors: true, transparent: true, depthWrite: false, alphaTest: 0.05, fog: false });
      this.st = new THREE.Points(this.stGeo, this.stMat); this.st.frustumCulled = false; this.root.add(this.st);
    }
  }

  /** Start (or restart) a celebration. `winners` = world positions of the finishing agents' feet. */
  start(winners: THREE.Vector3[]) {
    if (!this.built) this.build();
    this.winners.length = 0;
    for (let i = 0; i < Math.min(winners.length, MAX_WINNERS); i++) this.winners.push(this.winPool[i].copy(winners[i]));
    this.time = 0; this.root.visible = true;
    const R = this.rand;
    // confetti: ~1/3 bursts from the finishers (or the building centre if none), the rest rains over the building
    const n = this.nConf, burstN = this.winners.length ? Math.floor(n / 3) : 0;
    for (let i = 0; i < n; i++) {
      const o = i * 3, m = i * 4;
      if (i < burstN) {
        const w = this.winners[i % this.winners.length];
        this.cp[o] = w.x + (R() - 0.5) * 0.6; this.cp[o + 1] = w.y + 2.5; this.cp[o + 2] = w.z + (R() - 0.5) * 0.6;
        const a = R() * Math.PI * 2, up = 0.45 + R() * 0.55, sp = 2.5 + R() * 2.5, hz = Math.sqrt(1 - up * up);
        this.cv[o] = Math.cos(a) * hz * sp; this.cv[o + 1] = up * sp + 1.5; this.cv[o + 2] = Math.sin(a) * hz * sp;
        this.cm[m] = 0; this.cm[m + 1] = 2.6 + R() * 1.2; this.cm[m + 2] = 0.44 * (0.7 + R() * 0.6); // rev1: 2x (0.22 -> 0.44), camera-readable burst pieces
      } else {
        const mx = 6, mz = 6;
        this.cp[o] = BLD.x0 - mx + R() * (BLD.x1 - BLD.x0 + 2 * mx);
        this.cp[o + 1] = BLD.roof + 3 + R() * 9;
        this.cp[o + 2] = BLD.z0 - mz + R() * (BLD.z1 - BLD.z0 + 2 * mz);
        this.cv[o] = (R() - 0.5) * 1.2; this.cv[o + 1] = -0.5 - R() * 1.5; this.cv[o + 2] = (R() - 0.5) * 1.2;
        this.cm[m] = R() * 1.6; this.cm[m + 1] = 2.6 + R() * 0.8; this.cm[m + 2] = 1.0 * (0.7 + R() * 0.6); // rev1: 2x (0.5 -> 1.0), rain readable over the roof
      }
      this.cm[m + 3] = R() * Math.PI * 2;
      this.cr[o] = R() * 6; this.cr[o + 1] = R() * 6; this.cr[o + 2] = R() * 6;
      this.cs[o] = (R() - 0.5) * 12; this.cs[o + 1] = (R() - 0.5) * 12; this.cs[o + 2] = (R() - 0.5) * 12;
    }
    // fireworks: 3 bursts above the roof, staggered
    if (this.fw) {
      for (let b = 0; b < BURSTS; b++) {
        this.fwT0[b] = 0.35 + b * 0.5;
        const cx = (BLD.x0 + BLD.x1) / 2 + (R() - 0.5) * 18, cy = BLD.roof + 8 + R() * 6, cz = (BLD.z0 + BLD.z1) / 2 + (R() - 0.5) * 16;
        const c1 = this.c1.set(PALETTE[(b * 2) % 5]), c2 = this.c2.set(PALETTE[(b * 2 + 1) % 5]);
        for (let k = 0; k < SPARKS_PER; k++) {
          const o = (b * SPARKS_PER + k) * 3;
          this.fwBase[o] = cx; this.fwBase[o + 1] = cy; this.fwBase[o + 2] = cz;
          // even sphere directions (Fibonacci), speed 6-9 m/s
          const y = 1 - (2 * (k + 0.5)) / SPARKS_PER, r = Math.sqrt(1 - y * y), phi = k * 2.39996 + b, sp = 6 + R() * 3;
          this.fwV[o] = Math.cos(phi) * r * sp; this.fwV[o + 1] = y * sp; this.fwV[o + 2] = Math.sin(phi) * r * sp;
          (k % 3 ? c1 : c2).toArray(this.fwCol, o);
        }
      }
    }
  }

  /** Advance by frame dt (s). `camK` (>= 1) enlarges the sparkles when the camera is far away. */
  update(dt: number, camK = 1) {
    if (this.time < 0) return;
    this.time += dt;
    const t = this.time;
    if (t >= CELEBRATION_S) { this.stop(); return; }
    if (this.conf) this.stepConfetti(dt, t);
    if (this.fw) this.stepFireworks(t);
    this.stepSparkles(t, camK);
  }

  private stepConfetti(dt: number, t: number) {
    const mesh = this.conf!, drag = Math.pow(0.35, dt);
    for (let i = 0; i < this.nConf; i++) {
      const o = i * 3, m = i * 4, age = t - this.cm[m];
      let s = 0;
      if (age > 0 && age < this.cm[m + 1]) {
        this.cv[o] *= drag; this.cv[o + 2] *= drag;
        this.cv[o + 1] = Math.max(this.cv[o + 1] + G_CONF * dt, -2.6); // paper: low terminal velocity
        const flutter = Math.sin(t * 5 + this.cm[m + 3]) * 0.6;
        this.cp[o] += (this.cv[o] + flutter) * dt; this.cp[o + 1] += this.cv[o + 1] * dt; this.cp[o + 2] += this.cv[o + 2] * dt;
        if (this.cp[o + 1] < 0.05) this.cp[o + 1] = 0.05;
        for (let k = 0; k < 3; k++) this.cr[o + k] += this.cs[o + k] * dt;
        const left = this.cm[m + 1] - age;
        s = this.cm[m + 2] * Math.min(1, left / 0.5, age / 0.12);
      }
      this.e.set(this.cr[o], this.cr[o + 1], this.cr[o + 2]); this.q.setFromEuler(this.e);
      this.v.set(this.cp[o], this.cp[o + 1], this.cp[o + 2]); this.sc.setScalar(Math.max(s, 1e-4));
      mesh.setMatrixAt(i, this.m4.compose(this.v, this.q, this.sc));
    }
    mesh.instanceMatrix.needsUpdate = true;
  }

  private stepFireworks(t: number) {
    const col = this.fwGeo!.attributes.color, base = this.fwBase;
    const LIFE = 1.4;
    for (let b = 0; b < BURSTS; b++) {
      const age = t - this.fwT0[b];
      // closed-form ballistic with drag: x = v * (1 - e^-kt)/k, plus gravity
      const k = 1.6, f = age > 0 ? (1 - Math.exp(-k * age)) / k : 0, fall = age > 0 ? 0.5 * G_SPARK * age * age : 0;
      const fade = age <= 0 || age >= LIFE ? 0 : age < 0.9 ? 1 : 1 - (age - 0.9) / (LIFE - 0.9);
      for (let s = 0; s < SPARKS_PER; s++) {
        const o = (b * SPARKS_PER + s) * 3;
        this.fwP[o] = base[o] + this.fwV[o] * f; this.fwP[o + 1] = base[o + 1] + this.fwV[o + 1] * f + fall; this.fwP[o + 2] = base[o + 2] + this.fwV[o + 2] * f;
        if (fade <= 0) this.fwP[o + 1] = -1e4; // parked far below the island (invisible)
      }
      // additive blending: fading = darkening the colours of this burst
      const arr = col.array as Float32Array, c0 = b * SPARKS_PER * 3;
      for (let s = 0; s < SPARKS_PER * 3; s++) arr[c0 + s] = this.fwCol[c0 + s] * fade;
    }
    this.fwGeo!.attributes.position.needsUpdate = true; col.needsUpdate = true;
  }

  private stepSparkles(t: number, camK: number) {
    const pos = this.stGeo!.attributes.position, arr = pos.array as Float32Array;
    const n = MAX_WINNERS * STARS_PER, fade = t < 0.2 ? t / 0.2 : t > 3 ? Math.max(0, 1 - (t - 3) / 0.5) : 1;
    for (let i = 0; i < n; i++) {
      const w = this.winners[Math.floor(i / STARS_PER)], o = i * 3;
      if (!w || fade <= 0) { arr[o + 1] = -1e4; continue; }
      const a = t * 2.4 + ((i % STARS_PER) / STARS_PER) * Math.PI * 2, r = 0.55 * Math.min(camK, 2.5);
      arr[o] = w.x + Math.cos(a) * r; arr[o + 1] = w.y + 2.35 + Math.sin(t * 4 + i) * 0.12; arr[o + 2] = w.z + Math.sin(a) * r;
    }
    pos.needsUpdate = true;
    this.stMat!.size = 0.4 * camK * fade;
  }

  stop() { this.time = -1; this.root.visible = false; }

  dispose() {
    this.stop();
    if (this.conf) { this.conf.geometry.dispose(); (this.conf.material as THREE.Material).dispose(); this.conf.dispose(); }
    if (this.fw) { this.fwGeo!.dispose(); (this.fw.material as THREE.Material).dispose(); }
    if (this.st) { this.stGeo!.dispose(); this.stMat!.dispose(); }
    this.tex.forEach((x) => x.dispose());
    this.root.removeFromParent();
  }
}

// ---------------------------------------------------------------------------------------------- cheer poses
export interface Rig { body: THREE.Object3D; armL: THREE.Object3D; armR: THREE.Object3D }
export type CheerKind = "winner" | "hop" | "clap" | "wave";
const CHEERS: CheerKind[] = ["hop", "clap", "wave"];
/** Stable per-individual reaction + delay (0.2..0.8 s) from an index/seed. */
export function cheerFor(seed: number, seated = false): { kind: CheerKind; delay: number } {
  const h = Math.abs(Math.sin(seed * 12.9898 + 4.1) * 43758.5453) % 1;
  const kind = seated ? (h < 0.5 ? "clap" : "wave") : CHEERS[Math.floor(h * 3) % 3];
  return { kind, delay: 0.2 + ((h * 7.31) % 1) * 0.6 };
}

const smooth = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
/** Hop height for `count` hops of `dur` s each with `gap` s between, starting at 0. */
function hops(s: number, h: number, dur: number, gap: number, count: number): number {
  if (s < 0) return 0;
  const k = Math.floor(s / (dur + gap)); if (k >= count) return 0;
  const p = (s - k * (dur + gap)) / dur; return p >= 1 ? 0 : 4 * p * (1 - p) * h;
}

/**
 * Overlay that remembers what it changed. Per frame: restore() BEFORE the normal animation update, then apply()
 * for every rig that cheers. restore() also ends a finished celebration cleanly (rig back to its own animation).
 */
export class CheerOverlay {
  private saved = new Map<Rig, [number, number, number, number, number]>();
  restore() {
    for (const [r, v] of this.saved) { r.body.position.y = v[0]; r.armL.rotation.x = v[1]; r.armL.rotation.z = v[2]; r.armR.rotation.x = v[3]; r.armR.rotation.z = v[4]; }
    this.saved.clear();
  }
  /** `s` = seconds since the celebration started. Winners hop 2x 0.5 m with both hands up; others react smaller. */
  apply(r: Rig, kind: CheerKind, s: number, delay = 0, seated = false) {
    const u = s - delay;
    if (u <= 0 || u > CELEBRATION_S - 0.5) return;
    this.saved.set(r, [r.body.position.y, r.armL.rotation.x, r.armL.rotation.z, r.armR.rotation.x, r.armR.rotation.z]);
    const env = Math.min(smooth(u / 0.2), smooth((CELEBRATION_S - 0.5 - delay - u) / 0.3)); // ease in/out of the pose
    const mixX = (o: THREE.Object3D, target: number) => { o.rotation.x += (target - o.rotation.x) * env; };
    const mixZ = (o: THREE.Object3D, target: number) => { o.rotation.z += (target - o.rotation.z) * env; };
    if (kind === "winner") {
      if (!seated) r.body.position.y += hops(u, 0.5, 0.5, 0.15, 2);
      const up = u < 1.5 ? 1 : Math.max(0, 1 - (u - 1.5) / 0.3);
      mixX(r.armL, -2.9 * up); mixX(r.armR, -2.9 * up);
      mixZ(r.armL, -0.25 * up); mixZ(r.armR, 0.25 * up);
    } else if (kind === "hop") {
      if (!seated) r.body.position.y += hops(u, 0.18, 0.35, 0.25, 2);
      mixX(r.armL, -2.6); mixX(r.armR, -2.6);
    } else if (kind === "clap") {
      const c = 0.32 + Math.abs(Math.sin(u * 9)) * 0.25 * (u < 1.8 ? 1 : 0);
      mixX(r.armL, -1.35); mixX(r.armR, -1.35); mixZ(r.armL, c); mixZ(r.armR, -c);
    } else {
      mixX(r.armR, -2.7); mixZ(r.armR, Math.sin(u * 7) * 0.4 * (u < 2 ? 1 : 0.3));
    }
  }
}
