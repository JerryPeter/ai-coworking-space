// 3D Office: the "Town Hall AI Agent" 3-floor building (port of the Town Hall HTML reference), lazy-loaded
// so only this view pays for Three.js. REAL data only, no simulation:
// - /api/office/state every 5 s → Hermes agents + Claude Code CLI
// - /api/openclaw/agents every 15 s → OpenClaw team (chief / researcher / writer / reviewer)
// - /api/agents/tools every 5 s → OpenCode engine state (working / standby / offline)
// - /api/engines every 15 s → config-driven CLI engines (non-builtin) as coloured orbs
// The scene owns its own roster + detail panel (right side); clicking a Hermes agent or Claude CLI
// also opens the AgentDrawer via ?agent=<id>. OpenClaw agents have no drawer yet.
import { House, Minus, Moon, Plus, RotateCw, Sun, Tag } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { endpoints, useApi } from "../api/client";
import type { CliEngine, EngineStatus, OfficeAgent, OfficeState, OpenClawAgent, ToolState } from "../api/types";
import { ErrorPanel } from "../components/ui/States";
import { StatusBadge } from "../components/ui/StatusBadge";
import { engineDetail, officeBadge, toolBadge } from "../lib/derive";
import { setParams, useRoute } from "../lib/router";
import { relative, useNow } from "../lib/time";
import { CLAUDE_AGENT_ID, ENGINE_PREFIX, OPENCODE_AGENT_ID, OfficeScene3D, STATUS, webglAvailable, type AgentStatus, type OpenCodeState, type Preset } from "../office/OfficeScene3D";
import { MODE_KEY, readMode, readTod, readVisual, store, TOD_KEY, VISUAL_KEY, type TimeOfDay, type VisualPrefs } from "../office/palettes";
import { identity, rosterIndex } from "../theme/agents";
import { t, type TKey } from "../i18n";
import { MOTION_KEY, orbitSpeed, readMotion, writeMotion, type MotionPrefs } from "../office/motionPrefs";
import { CelebrateFields, OrbitFields } from "../office/MotionFields";
import CelebrateToast from "../office/CelebrateToast";
import { playPop } from "../office/popSound";

// Dictionary keys (translated at render time, never at module load).
const FLOORS: { p: Preset; label: TKey; title: TKey }[] = [
  { p: 1, label: "office.floor.f1", title: "office.floor.f1Title" },
  { p: 2, label: "office.floor.f2", title: "office.floor.f2Title" },
  { p: 3, label: "office.floor.f3", title: "office.floor.f3Title" },
  { p: 4, label: "office.floor.roof", title: "office.floor.roofTitle" },
  { p: "all", label: "office.floor.all", title: "office.floor.allTitle" },
  { p: "x", label: "office.floor.split", title: "office.floor.splitTitle" },
];
const STYLES = [{ v: 1 }, { v: 2 }, { v: 3 }] as const;

// OpenClaw team: the Agents view cards have no per-agent colour, so these are picked from the
// reference's SHIRTS palette, chosen to stay distinct from the Hermes + Claude colours.
const OPENCLAW_ORDER = ["chief", "researcher", "writer", "reviewer"];
const OPENCLAW_COLOR: Record<string, string> = { chief: "#e2a91a", researcher: "#22a3b3", writer: "#2f9e6f", reviewer: "#6b7785" };
const OPENCLAW_ROLE: Record<string, string> = { chief: "chief", researcher: "researcher", writer: "writer", reviewer: "reviewer" };
const OPENCLAW_FALLBACK = ["#e4572e", "#3d7fd9", "#8a5cd0", "#d9488f"];
const OPENCLAW_RECENT_MS = 30 * 60_000; // last run within 30 min → "break", else idle
const ocId = (name: string) => `openclaw:${name}`;

/** /api/office/state → scene status. working (kanban or session) → desk, reviewing → meeting room. */
function officeStatus(s: OfficeState): AgentStatus {
  switch (s) {
    case "working": return "working";
    case "reviewing": return "meeting";
    case "idle": return "idle";
    case "offline": return "offline";
    default: return "error"; // unknown
  }
}
function openclawStatus(a: OpenClawAgent, now: number): AgentStatus {
  if (a.is_running) return "working";
  const ts = a.last_run_at ? Date.parse(a.last_run_at) : NaN;
  return !isNaN(ts) && now - ts < OPENCLAW_RECENT_MS ? "break" : "idle";
}
const ZONE: Record<AgentStatus, TKey> = {
  working: "office.zone.working", meeting: "office.zone.meeting", waiting: "office.zone.waiting",
  idle: "office.zone.idle", break: "office.zone.break",
  offline: "office.zone.offline", error: "office.zone.error",
};
const toolStatus = (s: ToolState | undefined): AgentStatus => (s === "working" ? "working" : s === "idle" ? "idle" : "offline");
/** OpenCode entry of GET /api/agents/tools (state is working|standby|offline; anything else → unknown). */
const OPC_STATES: readonly OpenCodeState[] = ["working", "standby", "offline"];
const OPC_LABEL: Record<OpenCodeState, TKey> = { working: "office.opc.working", standby: "office.opc.standby", offline: "office.opc.offline", unknown: "office.opc.unknown" };
function openCodeTool(tools: { name: string; state: string; detail: string | null }[] | undefined): { state: OpenCodeState; detail: string } {
  const tool = tools?.find((x) => x.name === "OpenCode");
  if (!tool) return { state: "unknown", detail: t(tools ? "office.opc.missing" : "office.opc.loading") };
  const state = (OPC_STATES as readonly string[]).includes(tool.state) ? (tool.state as OpenCodeState) : "unknown";
  return { state, detail: tool.detail ?? "" };
}
const hermesTask = (a: OfficeAgent) => a.current_task?.title || a.last_activity || null;
const known = (v: string) => (v === "Not Available" ? null : v);
const engineId = (id: string) => `${ENGINE_PREFIX}${id}`;
const ENGINE_STATUS: Record<EngineStatus, AgentStatus> = { working: "working", idle: "idle", offline: "offline", unknown: "error" };
/** Config-driven engines only; builtin ones (Claude, OpenCode) keep their legacy orbs. */
const extraEngines = (list: CliEngine[] | undefined) => (list ?? []).filter((e) => e.builtin === null);

export default function Office() {
  const office = useApi(endpoints.office, 5_000);
  const oc = useApi(endpoints.openclaw, 15_000);
  const tools = useApi(endpoints.tools, 5_000);
  const engines = useApi(endpoints.engines, 15_000);
  const opcRaw = openCodeTool(tools.data?.tools);
  // No OpenCode process (tools feed: offline) but the binary is installed (engines feed): show it as standby/idle,
  // the same "installed, not running" meaning every other CLI engine uses.
  const opcEngine = engines.data?.engines.find((e) => e.builtin === "opencode");
  const opc = opcRaw.state === "offline" && opcEngine?.installed ? { state: "standby" as OpenCodeState, detail: engineDetail(opcEngine) } : opcRaw;
  const { params } = useRoute();
  const now = useNow(5_000);
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<OfficeScene3D | null>(null);
  const [ready, setReady] = useState(false);
  const [gl] = useState(webglAvailable);
  const [preset, setPresetState] = useState<Preset>(readMode);
  const [sceneError, setSceneError] = useState<string | null>(null);
  const [tod, setTod] = useState<TimeOfDay>(readTod);
  const [visual, setVisualState] = useState<VisualPrefs>(readVisual);
  // Orbit + celebration prefs (persisted). Reduced motion with nothing saved -> orbit off (MOTION_DEFAULTS).
  const [motion, setMotionState] = useState<MotionPrefs>(() => readMotion(MOTION_KEY));
  const setMotion = (next: MotionPrefs) => { setMotionState(next); writeMotion(MOTION_KEY, next); };
  const [toast, setToast] = useState<{ names: string[]; seq: number }>({ names: [], seq: 0 });
  /** Body of the scene panel's "Options" tab; the display settings are portalled into it. */
  const [optPane, setOptPane] = useState<HTMLElement | null>(null);
  const ui = useRef({ tod, preset, visual, motion });
  ui.current = { tod, preset, visual, motion };
  const setPreset = (p: Preset) => { setPresetState(p); store(MODE_KEY, String(p)); };
  const focusParam = params.get("focus");
  const sceneOk = gl && !sceneError;

  // Mount the scene once; dispose runs on every view navigation.
  useEffect(() => {
    if (!host.current || !sceneOk) return;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    let s: OfficeScene3D;
    try {
      s = new OfficeScene3D(host.current, {
        // OpenClaw agents and CLI engines have no drawer yet; the in-scene detail panel still shows them.
        onSelect: (id) => { if (!id.startsWith("openclaw:") && !id.startsWith(ENGINE_PREFIX)) setParams({ agent: id, tab: null }); },
        onFirstFrame: () => setReady(true),
        onPresetChange: (p) => { setPresetState(p); store(MODE_KEY, String(p)); },
        reducedMotion,
        optionsTab: true,
        onCelebrate: (names) => {
          setToast((p) => ({ names, seq: p.seq + 1 }));
          if (ui.current.motion.sound) playPop();
        },
      });
    } catch (e) {
      setSceneError((e as Error).message);
      return;
    }
    scene.current = s;
    setOptPane(s.optionsPane);
    const v = ui.current.visual;
    s.setStyle(v.style); s.setWeather(v.weather); s.setScope(v.scope); s.setClouds(v.clouds); s.setTrees(v.trees);
    s.setLowWalls(v.low); s.setWoodFloor(v.wood); s.setVendors(v.vendors); s.setLabels(v.labels);
    s.setTimeOfDay(ui.current.tod, { instant: true });
    if (ui.current.preset !== "all") s.preset(ui.current.preset, { instant: true });
    s.setOrbitSpeed(orbitSpeed(ui.current.motion)); s.setAutoRotate(ui.current.motion.orbit);
    s.setCelebrations(ui.current.motion.celebrate);
    return () => { setOptPane(null); s.dispose(); scene.current = null; setReady(false); };
  }, [sceneOk]);

  /** Update one visual setting: React state, localStorage and the live scene. */
  const setVisual = <K extends keyof VisualPrefs>(k: K, val: VisualPrefs[K]) => {
    const next = { ...ui.current.visual, [k]: val };
    setVisualState(next); store(VISUAL_KEY, JSON.stringify(next));
    const s = scene.current; if (!s) return;
    if (k === "style") s.setStyle(next.style); else if (k === "weather") s.setWeather(next.weather); else if (k === "scope") s.setScope(next.scope);
    else if (k === "clouds") s.setClouds(next.clouds); else if (k === "trees") s.setTrees(next.trees); else if (k === "low") s.setLowWalls(next.low); else if (k === "wood") s.setWoodFloor(next.wood);
    else if (k === "vendors") s.setVendors(next.vendors); else if (k === "labels") s.setLabels(next.labels);
  };

  // Toolbar button and Options tab share `motion`; push every change into the live scene.
  useEffect(() => {
    const s = scene.current; if (!s) return;
    s.setOrbitSpeed(orbitSpeed(motion)); s.setAutoRotate(motion.orbit);
    s.setCelebrations(motion.celebrate);
  }, [motion, ready]);

  // Dev-only test hook: ?celebrate=test celebrates the first two person agents 2 s after the scene is ready.
  // Guarded by import.meta.env.DEV so the whole block is dropped from production builds.
  useEffect(() => {
    if (import.meta.env.DEV) {
      if (!ready || !/[?&]celebrate=test(&|$)/.test(window.location.search + window.location.hash)) return;
      const id = window.setTimeout(() => { const s = scene.current; if (s) s.celebrate(s.humanoidIds().slice(0, 2)); }, 2000);
      return () => window.clearTimeout(id);
    }
  }, [ready]);

  const chooseTod = (next: TimeOfDay) => {
    if (next === tod) return;
    setTod(next);
    store(TOD_KEY, next);
    scene.current?.setTimeOfDay(next);
  };

  // Push real API state into the scene (re-runs on `ready`, so a fresh scene gets it at once).
  const data = office.data;
  const ocData = oc.data;
  const engData = engines.data;
  useEffect(() => {
    const s = scene.current;
    if (!s) return;
    const ids: string[] = [];
    if (data) {
      [...data.agents].sort((a, b) => rosterIndex(a.name) - rosterIndex(b.name)).forEach((a) => {
        const ident = identity(a.name);
        s.setAgentState(a.name, officeStatus(a.state), a.display_name || ident.displayName, hermesTask(a), {
          role: known(ident.role), color: ident.hex, desk: ident.desk, seat: ident.seat, figure: ident.figure,
          lastActive: a.last_activity_at, reason: a.state_reason,
        });
        ids.push(a.name);
      });
      const claudeState = data.claude_tool?.state === "working" || data.claude_tool?.state === "idle"
        ? data.claude_tool.state : "unknown";
      s.setRobotState(claudeState, data.claude_tool?.detail ?? "");
      ids.push(CLAUDE_AGENT_ID);
      s.setOpenCodeState(opc.state, opc.detail);
      ids.push(OPENCODE_AGENT_ID);
    } else ids.push(...s.agentIds().filter((id) => !id.startsWith("openclaw:") && !id.startsWith(ENGINE_PREFIX)));
    if (engData) {
      extraEngines(engData.engines).forEach((e) => {
        s.setEngineState(engineId(e.id), e.status, e.name, engineDetail(e), { color: e.color.dark, glyph: e.glyph, shape: e.shape, version: e.version });
        ids.push(engineId(e.id));
      });
    } else ids.push(...s.agentIds().filter((id) => id.startsWith(ENGINE_PREFIX))); // keep orbs until engines load
    if (ocData) {
      const ocRank = (n: string) => { const i = OPENCLAW_ORDER.indexOf(n); return i < 0 ? 99 : i; };
      [...ocData.agents].sort((a, b) => ocRank(a.name) - ocRank(b.name)).forEach((a, i) => {
        const oi = OPENCLAW_ORDER.indexOf(a.name);
        s.setAgentState(ocId(a.name), openclawStatus(a, now), a.display_name || a.name, null, {
          role: OPENCLAW_ROLE[a.name] ?? "openclaw",
          color: OPENCLAW_COLOR[a.name] ?? OPENCLAW_FALLBACK[i % OPENCLAW_FALLBACK.length],
          desk: oi >= 0 ? 5 + oi : undefined,
          lastActive: a.last_run_at,
          reason: a.error ?? (a.is_running ? t("office.oc.running") : t("office.oc.gateway", { status: a.gateway_status })),
        });
        ids.push(ocId(a.name));
      });
    } else ids.push(...s.agentIds().filter((id) => id.startsWith("openclaw:")));
    s.retainAgents(ids);
  }, [data, ocData, engData, ready, now, opc.state, opc.detail]);

  // ?focus=<id> (from "Open in 3D Office"): fly to the character once the scene is up.
  useEffect(() => {
    if (!ready || !focusParam || !scene.current) return;
    scene.current.focus(focusParam);
    setParams({ focus: null }, true);
  }, [ready, focusParam]);

  const initError = !gl ? t("office.fallback.noWebgl") : sceneError;
  if (initError) {
    const rows = [
      ...[...(data?.agents ?? [])].sort((a, b) => rosterIndex(a.name) - rosterIndex(b.name)).map((a) => ({
        key: a.name, name: a.display_name || identity(a.name).displayName, zone: t(ZONE[officeStatus(a.state)]),
        badge: <StatusBadge status={officeBadge(a.state)} />, reason: a.state_reason,
      })),
      ...(data ? [{
        key: CLAUDE_AGENT_ID, name: "Claude Code CLI", zone: t(ZONE[toolStatus(data.claude_tool?.state)]),
        badge: <StatusBadge status={toolBadge(data.claude_tool?.state)} />, reason: data.claude_tool?.detail ?? "–",
      }, {
        key: OPENCODE_AGENT_ID, name: "OpenCode", zone: t("office.zone.opencode"),
        badge: <span className="xs">{t(OPC_LABEL[opc.state])}</span>, reason: opc.detail || "–",
      }] : []),
      ...extraEngines(engData?.engines).map((e) => ({
        key: engineId(e.id), name: e.name + (e.version ? ` v${e.version}` : ""), zone: t(ZONE[ENGINE_STATUS[e.status]]),
        badge: <span className="xs">{t(STATUS[ENGINE_STATUS[e.status]].labelKey)}</span>, reason: engineDetail(e) || "–",
      })),
      ...(ocData?.agents ?? []).map((a) => {
        const st = openclawStatus(a, now);
        return { key: ocId(a.name), name: `${a.display_name} (OpenClaw)`, zone: t(ZONE[st]), badge: <span className="xs">{t(STATUS[st].labelKey)}</span>, reason: a.error ?? "–" };
      }),
    ];
    return (
      <div className="webgl-fallback stack">
        <ErrorPanel what={t("office.fallback.what")} error={new Error(initError)} />
        <div className="card" style={{ overflow: "hidden" }}>
          <table className="simple">
            <thead><tr><th>{t("office.fallback.colAgent")}</th><th>{t("office.fallback.colZone")}</th><th>{t("office.fallback.colStatus")}</th><th>{t("office.fallback.colReason")}</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}><td>{r.name}</td><td>{r.zone}</td><td>{r.badge}</td><td className="xs secondary">{r.reason}</td></tr>
              ))}
            </tbody>
          </table>
          {!data && <p className="sm muted" style={{ padding: 16 }}>{office.error ? office.error.message : t("office.fallback.loading")}</p>}
        </div>
      </div>
    );
  }

  const errors = [office.error && t("office.err.office", { msg: office.error.message }), oc.error && `OpenClaw: ${oc.error.message}`].filter(Boolean);
  return (
    <div className="office" data-style={visual.style}>
      <div className="office-frame">
        <div ref={host} className={`office-canvas${ready ? " ready" : ""}`} />
        <CelebrateToast names={toast.names} seq={toast.seq} />
        <div className="ov ov-tl th-bar" role="toolbar" aria-label={t("office.tb.aria")}>
          <select className="th-sel" aria-label={t("office.tb.styleAria")} title={t("office.tb.styleTitle")} value={visual.style}
            onChange={(e) => setVisual("style", Number(e.target.value) as VisualPrefs["style"])}>
            {STYLES.map((o) => <option key={o.v} value={o.v}>{t("office.style.n", { n: o.v })}</option>)}
          </select>
          <span className="ov-sep" aria-hidden="true" />
          <div className="segmented" role="radiogroup" aria-label={t("office.tb.todAria")}>
            <button className="icon tod-day" role="radio" aria-checked={tod === "day"} aria-pressed={tod === "day"} aria-label={t("office.tb.day")} title={t("office.tb.dayTitle")}
              onClick={() => chooseTod("day")}><Sun size={16} /></button>
            <button className="icon tod-night" role="radio" aria-checked={tod === "night"} aria-pressed={tod === "night"} aria-label={t("office.tb.night")} title={t("office.tb.nightTitle")}
              onClick={() => chooseTod("night")}><Moon size={16} /></button>
          </div>
          <span className="ov-sep" aria-hidden="true" />
          <div className="segmented" role="group" aria-label={t("office.tb.floorsAria")}>
            {FLOORS.map(({ p, label, title }) => (
              <button key={String(p)} aria-pressed={preset === p} title={t(title)} onClick={() => { setPreset(p); scene.current?.preset(p); }}>{t(label)}</button>
            ))}
          </div>
          <span className="ov-sep" aria-hidden="true" />
          <div className="segmented">
            <button className="icon" aria-pressed={visual.labels} aria-label={t("office.tb.labels")} title={t("office.tb.labelsTitle")}
              onClick={() => setVisual("labels", !visual.labels)}><Tag size={16} /></button>
            <button className="icon" aria-pressed={motion.orbit} aria-label={t("office.tb.rotate")} title={t("office.tb.rotate")}
              onClick={() => setMotion({ ...motion, orbit: !motion.orbit })}><RotateCw size={16} /></button>
            <button className="icon" aria-label={t("office.tb.reset")} title={t("office.tb.resetTitle")}
              onClick={() => scene.current?.resetCamera()}><House size={16} /></button>
          </div>
        </div>
        {optPane && createPortal(
          <div className="opt-list">
            <fieldset className="opt-group">
              <legend className="opt-title">{t("office.opt.display")}</legend>
              <label className="opt-chk"><input type="radio" name="o3d-scope" checked={visual.scope === "all"} onChange={() => setVisual("scope", "all")} /> {t("office.opt.allOrnaments")}</label>
              <label className="opt-chk"><input type="radio" name="o3d-scope" checked={visual.scope === "building"} onChange={() => setVisual("scope", "building")} /> {t("office.opt.buildingOnly")}</label>
            </fieldset>
            <fieldset className="opt-group">
              <legend className="opt-title">{t("office.opt.weather")}</legend>
              {([["clear", "office.opt.clear"], ["rain", "office.opt.rain"], ["snow", "office.opt.snow"]] as const).map(([w, l]) => (
                <label key={w} className="opt-chk"><input type="radio" name="o3d-weather" checked={visual.weather === w} onChange={() => setVisual("weather", w)} /> {t(l)}</label>
              ))}
            </fieldset>
            <fieldset className="opt-group">
              <legend className="opt-title">{t("office.opt.environment")}</legend>
              <label className="opt-chk"><input type="checkbox" checked={visual.clouds} onChange={(e) => setVisual("clouds", e.target.checked)} /> {t("office.opt.clouds")}</label>
              <label className="opt-chk"><input type="checkbox" checked={visual.trees} onChange={(e) => setVisual("trees", e.target.checked)} /> {t("office.opt.trees")}</label>
              <label className="opt-chk"><input type="checkbox" checked={visual.vendors} onChange={(e) => setVisual("vendors", e.target.checked)} /> {t("office.opt.vendors")}</label>
            </fieldset>
            <fieldset className="opt-group">
              <legend className="opt-title">{t("office.opt.building")}</legend>
              <label className="opt-chk"><input type="checkbox" checked={visual.low} onChange={(e) => setVisual("low", e.target.checked)} /> {t("office.opt.lowWalls")}</label>
              <label className="opt-chk"><input type="checkbox" checked={visual.wood} onChange={(e) => setVisual("wood", e.target.checked)} /> {t("office.opt.wood")}</label>
            </fieldset>
            <fieldset className="opt-group">
              <legend className="opt-title">{t("office.opt.orbit")}</legend>
              <OrbitFields prefs={motion} onChange={setMotion} name="o3d-orbit" />
            </fieldset>
            <fieldset className="opt-group">
              <legend className="opt-title">{t("office.opt.celebrateTitle")}</legend>
              <CelebrateFields prefs={motion} onChange={setMotion} labels={{ celebrate: "office.opt.celebrate", sound: "office.opt.celebrateSound" }} />
            </fieldset>
          </div>,
          optPane,
        )}
        <div className="ov ov-bl th-brand">
          <b>AGENT OFFICE</b>
          <span title={t("office.foot.hintTitle")}>{t("office.foot.hint")}</span>
          <span className="tabular th-state">
            {office.updatedAt ? t("office.foot.state", { ago: relative(office.updatedAt, now) }) : t("office.foot.loading")}
          </span>
          {errors.map((e) => <span key={e} className="xs" style={{ color: "var(--outcome-failed)" }}>{e}</span>)}
        </div>
        <div className="th-zoom">
          <button className="ov" aria-label={t("office.tb.zoomIn")} title={t("office.tb.zoomIn")} onClick={() => scene.current?.zoom(0.75)}><Plus size={18} /></button>
          <button className="ov" aria-label={t("office.tb.zoomOut")} title={t("office.tb.zoomOut")} onClick={() => scene.current?.zoom(1.33)}><Minus size={18} /></button>
        </div>
      </div>
    </div>
  );
}
