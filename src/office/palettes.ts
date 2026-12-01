// Office day/night preference (persisted). Pure data, no Three.js import.
export type TimeOfDay = "day" | "night";

export const TOD_KEY = "mc.office.timeOfDay";
export function readTod(): TimeOfDay {
  try { return localStorage.getItem(TOD_KEY) === "night" ? "night" : "day"; } catch { return "day"; }
}
export function store(key: string, v: string) {
  try { localStorage.setItem(key, v); } catch { /* private mode / quota: ignore */ }
}

// Floor selector (floor 1/2/3, roof, all, split floors), persisted.
export type FloorPref = 1 | 2 | 3 | 4 | "all" | "x";
export const MODE_KEY = "mc.office.floorMode";
export function readMode(): FloorPref {
  try {
    const v = localStorage.getItem(MODE_KEY);
    if (v === "all" || v === "x") return v;
    const n = Number(v);
    return n === 1 || n === 2 || n === 3 || n === 4 ? n : "all";
  } catch { return "all"; }
}

// Town Hall visual settings (style + the roster panel's "Options" tab), persisted as one JSON blob.
export interface VisualPrefs {
  style: 1 | 2 | 3;
  weather: "clear" | "rain" | "snow";
  scope: "all" | "building";
  clouds: boolean;
  /** Island trees outside the office site. */
  trees: boolean;
  low: boolean;
  wood: boolean;
  vendors: boolean;
  labels: boolean;
}
export const VISUAL_KEY = "mc.office.visual";
export const VISUAL_DEFAULTS: VisualPrefs = { style: 1, weather: "clear", scope: "all", clouds: true, trees: true, low: false, wood: false, vendors: true, labels: true };
export function readVisual(): VisualPrefs {
  try {
    const v = JSON.parse(localStorage.getItem(VISUAL_KEY) || "{}") as Partial<VisualPrefs>;
    const out = { ...VISUAL_DEFAULTS, ...v };
    if (![1, 2, 3].includes(out.style)) out.style = 1;
    if (!["clear", "rain", "snow"].includes(out.weather)) out.weather = "clear";
    if (out.scope !== "building") out.scope = "all";
    return out;
  } catch { return { ...VISUAL_DEFAULTS }; }
}

// Floating island sky: [top, horizon, bottom] per style and day/night. Fog colour = horizon.
export type SkyTriple = readonly [string, string, string];
export const SKY: Record<1 | 2 | 3, { day: SkyTriple; night: SkyTriple }> = {
  1: { day: ["#1e5fb4", "#4f9fe0", "#7fc0ec"], night: ["#060a1a", "#0f1828", "#1c2b45"] },
  2: { day: ["#b9d3f2", "#eef3fa", "#f5f9ff"], night: ["#060a1a", "#0f1828", "#1c2b45"] },
  3: { day: ["#1d1f22", "#2b2d30", "#232527"], night: ["#0d0e10", "#18191b", "#232527"] },
};
/** Fog [near, far] for the island view (camera may orbit out to 230 m). */
export const SKY_FOG: Record<"day" | "night" | "style3", readonly [number, number]> = { day: [140, 420], night: [120, 380], style3: [110, 340] };
