// Light bulb floating above an agent while its status is "working".
// All geometry, glass/fitting materials and textures are shared; per agent there is one group,
// two meshes and one sprite (halo, start burst and end puff all reuse it by swapping `map`).
// Timing comes only from frame dt so slowed/throttled rAF never breaks the tweens.
import * as THREE from "three";

type Mode = "off" | "in" | "on" | "out" | "load";

const GLASS_Y = 1.82, FIT_Y = 1.695;
const HALO = { day: { op: 0.45, size: 0.55, tint: 0xffe6b0 }, night: { op: 0.6, size: 0.62, tint: 0xffffff } };
const BURST_SIZE = 1.2, BOB_W = (2 * Math.PI) / 2.2, PULSE_W = (2 * Math.PI) / 1.8;

let shared: {
  glassGeo: THREE.SphereGeometry; fitGeo: THREE.CylinderGeometry;
  litMat: THREE.MeshLambertMaterial; dimMat: THREE.MeshLambertMaterial; fitMat: THREE.MeshLambertMaterial;
  haloTex: THREE.CanvasTexture; burstTex: THREE.CanvasTexture;
} | null = null;
let night = false;

function canvasTex(size: number, draw: (g: CanvasRenderingContext2D, h: number) => void): THREE.CanvasTexture {
  const c = document.createElement("canvas"); c.width = c.height = size;
  draw(c.getContext("2d")!, size / 2);
  return new THREE.CanvasTexture(c);
}

function getShared() {
  if (shared) return shared;
  const haloTex = canvasTex(64, (g, h) => {
    const gr = g.createRadialGradient(h, h, 0, h, h, h);
    gr.addColorStop(0, "rgba(255,226,140,1)"); gr.addColorStop(0.22, "rgba(255,200,80,0.7)");
    gr.addColorStop(0.55, "rgba(255,179,0,0.22)"); gr.addColorStop(1, "rgba(255,179,0,0)");
    g.fillStyle = gr; g.fillRect(0, 0, 2 * h, 2 * h);
  });
  const burstTex = canvasTex(128, (g, h) => {
    const core = g.createRadialGradient(h, h, 0, h, h, h * 0.35);
    core.addColorStop(0, "rgba(255,240,190,0.9)"); core.addColorStop(1, "rgba(255,214,107,0)");
    g.fillStyle = core; g.fillRect(0, 0, 2 * h, 2 * h);
    g.translate(h, h); g.lineCap = "round"; g.lineWidth = h * 0.13;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2, ray = g.createLinearGradient(0, 0, Math.cos(a) * h, Math.sin(a) * h);
      ray.addColorStop(0.3, "rgba(255,224,120,1)"); ray.addColorStop(1, "rgba(255,214,107,0)");
      g.strokeStyle = ray; g.beginPath();
      g.moveTo(Math.cos(a) * h * 0.4, Math.sin(a) * h * 0.4); g.lineTo(Math.cos(a) * h * 0.92, Math.sin(a) * h * 0.92); g.stroke();
    }
  });
  shared = {
    glassGeo: new THREE.SphereGeometry(0.085, 8, 6), fitGeo: new THREE.CylinderGeometry(0.042, 0.048, 0.07, 8),
    litMat: new THREE.MeshLambertMaterial(), dimMat: new THREE.MeshLambertMaterial({ color: 0x8a8270, emissive: 0x000000 }),
    fitMat: new THREE.MeshLambertMaterial({ color: 0x8f969c }), haloTex, burstTex,
  };
  setBulbNight(night);
  return shared;
}

/** Day/night look of the lit glass and the halo base values; shared by every bulb. */
export function setBulbNight(on: boolean) {
  night = on;
  if (!shared) return;
  const m = shared.litMat;
  m.color.set(on ? 0xfff6dd : 0xfff1c2); m.emissive.set(on ? 0xffc94d : 0xffb300); m.emissiveIntensity = on ? 1.05 : 0.75;
}

export function disposeBulbShared() {
  if (!shared) return;
  const s = shared; shared = null;
  [s.glassGeo, s.fitGeo, s.litMat, s.dimMat, s.fitMat, s.haloTex, s.burstTex].forEach((x) => x.dispose());
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const outCubic = (k: number) => 1 - Math.pow(1 - k, 3);
const outQuad = (k: number) => 1 - (1 - k) * (1 - k);
const inQuad = (k: number) => k * k;
const outBack = (k: number, s = 1.70158) => 1 + (s + 1) * Math.pow(k - 1, 3) + s * Math.pow(k - 1, 2);

export class Bulb {
  readonly root = new THREE.Group();
  readonly sprite: THREE.Sprite;
  private lamp = new THREE.Group();
  private glass: THREE.Mesh;
  private sm: THREE.SpriteMaterial;
  private mode: Mode = "off"; private on = false; private t = 0; private clock = 0;
  // Values at the moment of the last transition, so interrupts continue instead of snapping.
  private s = 0; private ho = 0; private hs = 0; private s0 = 0; private o0 = 0; private hs0 = 0;
  private smooth = false; private blink = false; private dur = 0.3;

  constructor(private phase: number, private reduce: boolean) {
    const sh = getShared();
    this.glass = new THREE.Mesh(sh.glassGeo, sh.dimMat); this.glass.scale.set(1, 1.2, 1); this.glass.position.y = GLASS_Y - FIT_Y;
    const fit = new THREE.Mesh(sh.fitGeo, sh.fitMat);
    for (const m of [this.glass, fit]) { m.castShadow = false; m.receiveShadow = false; this.lamp.add(m); }
    this.lamp.position.y = FIT_Y;
    this.sm = new THREE.SpriteMaterial({ map: sh.haloTex, transparent: true, depthWrite: false, depthTest: true, fog: false, opacity: 0 });
    this.sprite = new THREE.Sprite(this.sm); this.sprite.position.y = GLASS_Y;
    this.root.add(this.lamp, this.sprite); this.root.visible = false;
  }

  /** Idempotent: repeated calls with the same value (status polling) never restart the animation. */
  setOn(on: boolean, opts: { initial?: boolean; delay?: number } = {}) {
    if (on === this.on) return;
    this.on = on; this.s0 = this.s; this.o0 = this.ho; this.hs0 = this.hs; this.root.visible = true;
    if (on) {
      this.smooth = this.mode !== "off" && this.s0 > 0;
      this.mode = opts.initial && !this.reduce ? "load" : "in"; this.t = this.mode === "load" ? -(opts.delay ?? 0) : 0;
      this.dur = Math.max(0.05, (1 - this.s0) * 0.35);
    } else if (this.mode === "off" || (this.mode === "load" && this.t < 0)) {
      this.hide();
    } else {
      this.blink = this.mode === "on" && !this.reduce; this.mode = "out";
      this.t = this.blink ? 0 : 0.14; this.dur = Math.max(0.05, Math.min(0.3, 0.3 * this.s0));
    }
  }

  /** camK: halo-only size compensation for far cameras (computed once per frame). */
  update(dt: number, camK: number, visible: boolean) {
    if (this.mode === "off") return;
    if (!visible) { if (this.mode === "out") this.hide(); return; }
    this.t += dt; this.clock += dt;
    const sh = getShared(), base = night ? HALO.night : HALO.day, t = this.t;
    let s = 1, y = 0, map = sh.haloTex, op = base.op, hs = 1, rot = 0, lit = true, burst = false;
    if (this.reduce) {
      const k = clamp01(t / 0.25);
      if (this.mode === "out") { lit = false; op = lerp(this.o0, 0, k); if (k >= 1) return this.hide(); }
      else { lit = t >= 0.12; op = lerp(this.o0, base.op, k); if (this.mode === "in" && k >= 1 && lit) this.mode = "on"; }
    } else if (this.mode === "in" && this.smooth) {
      const k = clamp01(t / this.dur);
      s = lerp(this.s0, 1, outBack(k)); op = lerp(this.o0, base.op, k); hs = lerp(this.hs0, 1, k);
      if (k >= 1) this.mode = "on";
    } else if (this.mode === "in") {
      // easeOutBack with s = 2.6 peaks at exactly 1.2 (~0.26 s) and settles at 1 by 0.5 s
      s = outBack(clamp01(t / 0.5), 2.6);
      lit = !(t < 0.12 || (t >= 0.18 && t < 0.25) || (t >= 0.32 && t < 0.4));
      if (t < 0.4) {
        const k = clamp01((t - 0.05) / 0.35); burst = true; map = sh.burstTex;
        op = t < 0.05 ? 0 : lerp(1, 0, k * k); hs = lerp(0.3, 1.5, k); rot = 25 * (Math.PI / 180) * k;
      } else { const k = outCubic(clamp01((t - 0.4) / 0.2)); hs = k; op = base.op * k; }
      if (t >= 0.6) this.mode = "on";
    } else if (this.mode === "load") {
      if (t < 0) { this.lamp.visible = this.sprite.visible = false; return; }
      this.lamp.visible = this.sprite.visible = true;
      s = t < 0.2 ? lerp(0, 1.05, outQuad(t / 0.2)) : lerp(1.05, 1, outQuad(clamp01((t - 0.2) / 0.1)));
      const k = outQuad(clamp01(t / 0.3)); hs = k; op = base.op * k;
      if (t >= 0.3) this.mode = "on";
    } else if (this.mode === "out") {
      lit = this.blink && t < 0.14 && Math.floor(t / 0.035) % 2 === 0;
      const k = clamp01((t - 0.14) / this.dur), e = inQuad(k), p = clamp01((t - 0.14) / 0.2);
      s = lerp(this.s0, 0.2, e); y = 0.12 * e; hs = lerp(this.hs0, this.hs0 * 2, p); op = lerp(this.blink ? 0.4 : this.o0, 0, p);
      if (t < 0.14) { s = this.s0; hs = this.hs0; op = this.o0; }
      if (k >= 1) return this.hide();
    }
    if (this.mode === "on" && !this.reduce) {
      y = Math.sin(this.clock * BOB_W + this.phase) * 0.035; op = base.op + Math.sin(this.clock * PULSE_W + this.phase) * 0.08;
    }
    this.s = s; this.ho = op; this.hs = hs;
    this.lamp.scale.setScalar(Math.max(1e-3, s)); this.root.position.y = y;
    this.glass.material = lit ? sh.litMat : sh.dimMat;
    if (this.sm.map !== map) this.sm.map = map;
    // Far cameras: the halo grows (camK, up to 4.5x) and gets more opaque so it still reads as a light.
    const far = clamp01((camK - 1) / 3.5);
    this.sm.opacity = clamp01(op * (1 + 1.5 * far)); this.sm.rotation = rot; this.sm.color.setHex(burst ? 0xffffff : base.tint);
    this.sprite.scale.setScalar(Math.max(1e-3, hs * (burst ? BURST_SIZE : base.size) * camK));
  }

  private hide() {
    this.mode = "off"; this.root.visible = false; this.s = this.ho = this.hs = 0;
    this.lamp.visible = this.sprite.visible = true; this.root.position.y = 0; this.sm.map = getShared().haloTex;
  }

  /** Per-agent resources only; shared geometry/materials/textures go via disposeBulbShared(). */
  dispose() { this.sm.dispose(); }
}
