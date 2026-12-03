// Auto-orbit + task-celebration preferences (persisted). Pure data, no imports, so plain node can test it
// (tests/test_motion_prefs.mjs). Dashboard and /live keep separate keys.

export interface MotionPrefs {
  /** Camera auto orbit around the building. */
  orbit: boolean;
  /** Orbit speed level 1 (slowest) .. 5. */
  speed: 1 | 2 | 3 | 4 | 5;
  /** 1 = the building turns clockwise seen from above (camera goes counter-clockwise), -1 = the other way. */
  dir: 1 | -1;
  /** Celebrate when an agent finishes a task. */
  celebrate: boolean;
  /** Short synthesized "pop" with the celebration. */
  sound: boolean;
}

export const MOTION_KEY = "mc.office.motion";
export const LIVE_MOTION_KEY = "mc.live.motion";
export const MOTION_DEFAULTS: MotionPrefs = { orbit: false, speed: 3, dir: 1, celebrate: true, sound: false };

/** OrbitControls.autoRotateSpeed per level (2.0 = one turn per 30 s). Final values: UI/UX spec + CTO render check. */
export const ORBIT_SPEEDS: readonly number[] = [0.35, 0.6, 1.0, 1.6, 2.4];

/** Signed autoRotateSpeed (OrbitControls: positive moves the camera clockwise seen from above, so the building
 *  appears to turn counter-clockwise; dir 1 therefore maps to a negative speed). */
export function orbitSpeed(p: Pick<MotionPrefs, "speed" | "dir">): number {
  return ORBIT_SPEEDS[p.speed - 1] * -p.dir;
}

/** Defensive parse: anything broken or missing falls back to the defaults, field by field. */
export function parseMotion(raw: string | null | undefined): MotionPrefs {
  let v: Record<string, unknown> = {};
  try { const j = JSON.parse(raw || "{}"); if (j && typeof j === "object" && !Array.isArray(j)) v = j as Record<string, unknown>; } catch { /* corrupt: defaults */ }
  const bool = (k: keyof MotionPrefs) => (typeof v[k] === "boolean" ? (v[k] as boolean) : (MOTION_DEFAULTS[k] as boolean));
  const sp = v.speed;
  return {
    orbit: bool("orbit"),
    speed: sp === 1 || sp === 2 || sp === 3 || sp === 4 || sp === 5 ? sp : MOTION_DEFAULTS.speed,
    dir: v.dir === -1 ? -1 : 1,
    celebrate: bool("celebrate"),
    sound: bool("sound"),
  };
}

/** Read prefs from storage. With reduced motion and no saved choice, orbit defaults to off (it already is). */
export function readMotion(key: string, storage: Pick<Storage, "getItem"> | null = safeStorage()): MotionPrefs {
  try { return parseMotion(storage?.getItem(key)); } catch { return { ...MOTION_DEFAULTS }; }
}

export function writeMotion(key: string, p: MotionPrefs, storage: Pick<Storage, "setItem"> | null = safeStorage()): void {
  try { storage?.setItem(key, JSON.stringify(p)); } catch { /* private mode / quota */ }
}

function safeStorage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}
