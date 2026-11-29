// Single source of truth for agent identity. React reads cssVar; Three.js reads hex.
// The roster is CONFIG, not code: GET /api/team serves $MISSION_CONTROL_V2_AGENTS_CONFIG, config/agents.local.json
// (git-ignored, per installation) or the committed generic config/agents.example.json (see api/sources/team.py).
// The example is also bundled here, so the UI has a sane roster before (or without) the API answer.
// Live status/data always come from the other API endpoints. Profiles missing from the roster get an automatic
// fallback identity (name = profile name, color from the fallback palette, generic avatar).
import exampleConfig from "../../config/agents.example.json";

export type AgentKind = "agent" | "tool";

export interface AgentIdentity {
  id: string;            // profile id ("default", ...) or "claude_cli"
  displayName: string;
  shortName: string;
  role: string;
  cssVar: string;        // e.g. "--agent-p-default" (injected at runtime, see applyTeamConfig)
  hex: string;           // dark hex (also used by the 3D scene)
  hexLight: string;
  kind: AgentKind;
  /** Fixed 3D-office desk (0..12). Claude CLI = 4, OpenClaw = 5..8 and OpenCode = 10 are reserved;
   *  agents without a desk take the first free one. */
  desk?: number;
  /** Personal floor-2 seat while working ("coo" | "cto"), see OfficeScene3D SEATS. */
  seat?: string;
  /** Special 3D figure ("cat"), see OfficeScene3D buildAgent. */
  figure?: string;
}

// ---------- config shape (GET /api/team; same shape as config/agents.example.json) ----------
export interface TeamColor { dark: string; light: string }
export interface PixelMap { rows: string[]; palette: Record<string, string>; overrides?: Record<string, string> }
export interface TeamAgentConfig {
  id: string; displayName?: string; shortName?: string; role?: string;
  color?: TeamColor | null; avatar?: PixelMap | null;
  office?: { desk?: number; seat?: string; figure?: string };
}
/** Workflow node: agent = profile id or "claude_cli"; null = the requesting user. */
export interface FlowNode { agent: string | null; desc: string }
export interface Flow { key: string; label: string; title: string; stages: FlowNode[][] }
export interface WorkflowConfig { flows: Flow[]; delegation: { headers: string[] | null; rows: string[][] } }
export interface TeamConfig {
  agents: TeamAgentConfig[];
  fallbackPalette?: TeamColor[];
  workflow?: { flows?: Flow[]; delegation?: { headers?: string[] | null; rows?: string[][] } } | null;
  /** Server-assigned colors for existing profiles not in `agents` (collision-avoiding; GET /api/team only). */
  fallbacks?: Record<string, TeamColor>;
}
export interface TeamResponse extends TeamConfig {
  source: string; file: string; warnings: string[];
  /** UI language configured on the server: "en" (default) | "id". */
  locale?: string;
}

export const CLAUDE_ID = "claude_cli";

export const CLAUDE: AgentIdentity = {
  id: CLAUDE_ID, displayName: "Claude Code CLI", shortName: "Claude CLI", role: "Coding tool",
  cssVar: "--agent-claude", hex: "#F97316", hexLight: "#EA580C", kind: "tool",
};

/** Configured Hermes agents, roster order. Mutated in place by applyTeamConfig() (importers keep the reference). */
export const AGENTS: AgentIdentity[] = [];
/** AGENTS + Claude CLI. Mutated in place by applyTeamConfig(). */
export const ROSTER: AgentIdentity[] = [];
/** 8x8 pixel avatar maps keyed by id, row 0 = top. Mutated in place by applyTeamConfig(). */
export const PIXEL_MAPS: Record<string, PixelMap> = {};

const CLAUDE_MAP: PixelMap = {
  rows: ["...A....", "...A....", "DDDDDDDD", "DFFFFFFD", "DFOFFOFD", "DFFFFFFD", "DFFOOFFD", "DDDDDDDD"],
  palette: { A: "#9CA3AF", D: "#2B2F3A", F: "#111827", O: "#FDBA74" },
  overrides: { "0,3": "#F97316" }, // row 0 antenna pixel is orange
};
// Generic avatar for agents without one: neutral face, hair in the agent's own color.
const SKIN = "#D4A373", EYE = "#1F2937", MOUTH = "#9C6644";
const genericMap = (hair: string): PixelMap => ({
  rows: ["..HHHH..", ".HHHHHH.", "HHHHHHHH", "HSSSSSSH", "SSESSESS", "SSSSSSSS", "SSSMMSSS", ".SSSSSS."],
  palette: { S: SKIN, E: EYE, M: MOUTH, H: hair },
});

const HEX = /^#[0-9A-Fa-f]{6}$/;
const DEFAULT_PALETTE: TeamColor[] = [{ dark: "#94A3B8", light: "#475569" }];
let palette: TeamColor[] = DEFAULT_PALETTE;
let assigned: Record<string, TeamColor> = {};
let workflow: WorkflowConfig = { flows: [], delegation: { headers: null, rows: [] } };
const fallbacks = new Map<string, AgentIdentity>();
const cssVars = new Map<string, TeamColor>(); // cssVar -> colors, rendered into one <style>

/** FNV-1a 32-bit over UTF-16 code units; api/sources/team.py fallback_index() uses the same function. */
export function fallbackIndex(id: string, n: number): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return n ? (h >>> 0) % n : 0;
}

function cssVarFor(id: string): string {
  const name = `--agent-p-${id.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
  return cssVars.has(name) ? `${name}-${fallbackIndex(id, 1e6)}` : name; // two ids with the same slug
}

function rgba(hex: string, a: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

function renderCss() {
  if (typeof document === "undefined") return;
  let el = document.getElementById("agent-roster-colors") as HTMLStyleElement | null;
  if (!el) { el = document.createElement("style"); el.id = "agent-roster-colors"; document.head.appendChild(el); }
  const dark: string[] = [], light: string[] = [];
  cssVars.forEach((c, v) => {
    dark.push(`${v}: ${c.dark}; ${v}-subtle: ${rgba(c.dark, 0.16)};`);
    light.push(`${v}: ${c.light}; ${v}-subtle: ${rgba(c.light, 0.10)};`);
  });
  // Same specificity as tokens.css (:root / [data-theme="light"]); this sheet comes later, so light mode wins there.
  el.textContent = `:root { ${dark.join(" ")} }\n[data-theme="light"] { ${light.join(" ")} }`;
}

const color6 = (c: TeamColor | null | undefined): TeamColor | null =>
  c && HEX.test(c.dark) && HEX.test(c.light) ? { dark: c.dark.toUpperCase(), light: c.light.toUpperCase() } : null;
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const validMap = (m: PixelMap | null | undefined): m is PixelMap =>
  !!m && Array.isArray(m.rows) && m.rows.length === 8 && m.rows.every((r) => typeof r === "string" && r.length === 8)
  && !!m.palette && typeof m.palette === "object";

/** Replace the roster with `cfg` (API response or the bundled example). Safe to call repeatedly. */
export function applyTeamConfig(cfg: TeamConfig) {
  const pal = (cfg.fallbackPalette ?? []).map(color6).filter((c): c is TeamColor => !!c);
  palette = pal.length ? pal : DEFAULT_PALETTE;
  assigned = {};
  Object.entries(cfg.fallbacks ?? {}).forEach(([id, c]) => { const v = color6(c); if (v) assigned[id] = v; });
  cssVars.clear(); fallbacks.clear();
  AGENTS.length = 0;
  Object.keys(PIXEL_MAPS).forEach((k) => delete PIXEL_MAPS[k]);
  const seen = new Set<string>([CLAUDE_ID]);
  for (const a of cfg.agents ?? []) {
    const id = str(a?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const col = color6(a.color) ?? palette[fallbackIndex(id, palette.length)];
    const cssVar = cssVarFor(id);
    cssVars.set(cssVar, col);
    const displayName = str(a.displayName) ?? id;
    const desk = a.office?.desk;
    AGENTS.push({
      id, displayName, shortName: str(a.shortName) ?? displayName, role: str(a.role) ?? "Not Available",
      cssVar, hex: col.dark, hexLight: col.light, kind: "agent",
      desk: typeof desk === "number" && Number.isInteger(desk) && desk >= 0 && desk <= 12 ? desk : undefined,
      seat: str(a.office?.seat), figure: str(a.office?.figure),
    });
    PIXEL_MAPS[id] = validMap(a.avatar) ? { rows: a.avatar.rows, palette: a.avatar.palette } : genericMap(col.dark);
  }
  PIXEL_MAPS[CLAUDE_ID] = CLAUDE_MAP;
  ROSTER.length = 0;
  ROSTER.push(...AGENTS, CLAUDE);
  const wf = cfg.workflow ?? {};
  workflow = {
    flows: Array.isArray(wf.flows) ? wf.flows : [],
    delegation: {
      headers: wf.delegation?.headers?.length === 2 ? wf.delegation.headers : null,
      rows: Array.isArray(wf.delegation?.rows) ? wf.delegation.rows : [],
    },
  };
  renderCss();
}

applyTeamConfig(exampleConfig as unknown as TeamConfig);

export function getWorkflow(): WorkflowConfig { return workflow; }

function fallback(id: string): AgentIdentity {
  // A profile the roster doesn't know: profile name as name, server-assigned (else hashed) palette color, generic avatar.
  let f = fallbacks.get(id);
  if (!f) {
    const col = assigned[id] ?? palette[fallbackIndex(id, palette.length)];
    const cssVar = cssVarFor(id);
    cssVars.set(cssVar, col);
    renderCss();
    f = { id, displayName: id, shortName: id, role: "Not Available", cssVar, hex: col.dark, hexLight: col.light, kind: "agent" };
    fallbacks.set(id, f);
    PIXEL_MAPS[id] = genericMap(col.dark);
  }
  return f;
}

export function identity(id: string): AgentIdentity {
  return ROSTER.find((a) => a.id === id) ?? fallback(id);
}

/** Roster order index (unknown profiles sort after known ones). */
export function rosterIndex(id: string): number {
  const i = ROSTER.findIndex((a) => a.id === id);
  return i === -1 ? 99 : i;
}

export const color = (id: string) => `var(${identity(id).cssVar})`;
export const subtle = (id: string) => `var(${identity(id).cssVar}-subtle)`;

export function pixelCells(id: string): { x: number; y: number; fill: string }[] {
  identity(id); // registers the generic avatar of an unknown profile
  const map = PIXEL_MAPS[id];
  if (!map) return [];
  const out: { x: number; y: number; fill: string }[] = [];
  map.rows.forEach((row, y) =>
    [...row].forEach((ch, x) => {
      if (ch === ".") return;
      const fill = map.overrides?.[`${y},${x}`] ?? map.palette[ch];
      if (fill) out.push({ x, y, fill });
    }),
  );
  return out;
}
