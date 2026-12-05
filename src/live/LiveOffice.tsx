// Public read-only 3D office (/live). Data comes ONLY from GET /api/public/office (no Authorization header,
// allowlisted fields: name/role/colour/desk/status). The scene runs in publicMode, so the detail panel never
// shows task, reason or activity times. Selecting an agent never changes the URL.
import { ChevronDown, ChevronUp, House, Minus, Moon, Plus, RotateCw, Sun, Tag } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { CLAUDE_AGENT_ID, ENGINE_PREFIX, OPENCODE_AGENT_ID, OfficeScene3D, STATUS, webglAvailable, type AgentStatus, type OpenCodeState, type Preset } from "../office/OfficeScene3D";
import { MODE_KEY, readMode, readTod, store, TOD_KEY, type TimeOfDay } from "../office/palettes";
import { LIVE_MOTION_KEY, orbitSpeed, readMotion, writeMotion, type MotionPrefs } from "../office/motionPrefs";
import { CelebrateFields, OrbitFields } from "../office/MotionFields";
import CelebrateToast from "../office/CelebrateToast";
import { playPop } from "../office/popSound";
import { LOCALES, setServerLocale, setUserLocale, t, useLocale, type TKey } from "../i18n";
import { HowItWorksPanel, HowItWorksTrigger, useCompact, useHowItWorks } from "./HowItWorks";

const ENDPOINT = "/api/public/office";
const POLL_MS = 5_000;
const LABELS_KEY = "mc.live.labels";

type PublicStatus = "working" | "idle" | "offline";
interface PublicAgent {
  id: string;
  kind: "hermes" | "openclaw";
  displayName: string;
  shortName: string;
  role: string;
  color: string;
  desk: number | null;
  seat: string | null;
  figure: string | null;
  status: PublicStatus;
}
interface PublicOffice {
  locale: string;
  agents: PublicAgent[];
  tools: { claude: PublicStatus; opencode: "working" | "standby" | "offline" };
  /** CLI engines (opaque ids); builtin ones are already covered by `tools`. Absent on older APIs. */
  engines?: PublicEngine[];
  /** public_office.owner_name for the "How it works" panel; null when unset. Absent on older APIs. */
  owner_name?: string | null;
  generated_at: string;
}
interface PublicEngine {
  id: string;
  name: string;
  builtin: null | "claude" | "opencode";
  status: PublicStatus;
  color: string;
  glyph: string;
  shape: string;
}
const extraEngines = (d: PublicOffice | null) => (d?.engines ?? []).filter((e) => e.builtin === null);

const FLOORS: { p: Preset; label: TKey; title: TKey }[] = [
  { p: 1, label: "office.floor.f1", title: "office.floor.f1Title" },
  { p: 2, label: "office.floor.f2", title: "office.floor.f2Title" },
  { p: 3, label: "office.floor.f3", title: "office.floor.f3Title" },
  { p: 4, label: "office.floor.roof", title: "office.floor.roofTitle" },
  { p: "all", label: "office.floor.all", title: "office.floor.allTitle" },
  { p: "x", label: "office.floor.split", title: "office.floor.splitTitle" },
];

const agentStatus = (s: string): AgentStatus => (s === "working" ? "working" : s === "idle" ? "idle" : "offline");
const OPC: readonly OpenCodeState[] = ["working", "standby", "offline"];
const opcState = (s: string): OpenCodeState => ((OPC as readonly string[]).includes(s) ? (s as OpenCodeState) : "unknown");
const isMobile = () => window.matchMedia?.("(max-width: 599px)").matches ?? false;

type Load = { data: PublicOffice | null; disabled: boolean; error: boolean; okAt: number | null };

function popPlace(anchor: HTMLElement): CSSProperties {
  const r = anchor.getBoundingClientRect();
  return window.innerWidth <= 600 ? { top: r.bottom + 8, left: 12, right: 12 } : { top: r.bottom + 8, right: Math.max(8, window.innerWidth - r.right) };
}

/** Non-modal settings popover anchored below its trigger. Rendered outside the toolbar (which scrolls/clips),
 *  so it is `position: fixed` with coordinates taken from the trigger; <=600 px it spans the width (12 px margins). */
function MotionPopover({ anchor, onClose, children }: { anchor: HTMLButtonElement; onClose: (refocus: boolean) => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  // Placed on the first render (not hidden-then-shown) so the initial focus() below lands on a visible input.
  const [pos, setPos] = useState<CSSProperties>(() => popPlace(anchor));
  useEffect(() => {
    const place = () => setPos(popPlace(anchor));
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>("input")?.focus();
    const onDown = (e: PointerEvent) => {
      const n = e.target as Node;
      if (!box.current?.contains(n) && !anchor.contains(n)) onClose(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [anchor, onClose]);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); onClose(true); return; }
    if (e.key !== "Tab" || e.shiftKey) return;
    // Last control: loop back to the trigger instead of escaping into the scene.
    const items = [...(box.current?.querySelectorAll<HTMLElement>("input:not(:disabled)") ?? [])];
    if (items.length && document.activeElement === items[items.length - 1]) { e.preventDefault(); anchor.focus(); }
  };
  return (
    <div ref={box} id="live-motion" className="live-pop" role="dialog" aria-label={t("live.tb.orbit")} style={pos} onKeyDown={onKey}>
      {children}
    </div>
  );
}

/** Poll the public endpoint every 5 s (paused while the tab is hidden). Keeps the last good payload on errors. */
function usePublicOffice(): Load {
  const [st, setSt] = useState<Load>({ data: null, disabled: false, error: false, okAt: null });
  useEffect(() => {
    let alive = true, timer: number | undefined, ctrl: AbortController | null = null;
    const tick = async () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      ctrl?.abort(); ctrl = new AbortController();
      try {
        const r = await fetch(ENDPOINT, { signal: ctrl.signal, credentials: "omit" });
        if (!alive) return;
        if (r.status === 404) { setSt((p) => ({ ...p, disabled: true, error: false })); return; } // feature off: stop polling
        if (!r.ok) throw new Error(String(r.status));
        const data = (await r.json()) as PublicOffice;
        if (!alive) return;
        setServerLocale(data.locale);
        setSt({ data, disabled: false, error: false, okAt: Date.now() });
      } catch (e) {
        if (!alive || (e as Error).name === "AbortError") return;
        setSt((p) => ({ ...p, error: true }));
      }
      if (alive && !document.hidden) timer = window.setTimeout(tick, POLL_MS);
    };
    const onVis = () => { if (!document.hidden) void tick(); else window.clearTimeout(timer); };
    document.addEventListener("visibilitychange", onVis);
    void tick();
    return () => { alive = false; window.clearTimeout(timer); ctrl?.abort(); document.removeEventListener("visibilitychange", onVis); };
  }, []);
  return st;
}

export default function LiveOffice() {
  const locale = useLocale();
  const { data, disabled, error, okAt } = usePublicOffice();
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<OfficeScene3D | null>(null);
  const [ready, setReady] = useState(false);
  const [gl] = useState(webglAvailable);
  const [sceneError, setSceneError] = useState<string | null>(null);
  const [preset, setPresetState] = useState<Preset>(readMode);
  const [tod, setTod] = useState<TimeOfDay>(readTod);
  const [labels, setLabels] = useState(() => { try { return localStorage.getItem(LABELS_KEY) !== "0"; } catch { return true; } });
  const [tbOpen, setTbOpen] = useState(() => !isMobile());
  // Orbit + celebration prefs for /live (own key; reduced motion with nothing saved -> orbit off by default).
  const [motion, setMotionState] = useState<MotionPrefs>(() => readMotion(LIVE_MOTION_KEY));
  const setMotion = (next: MotionPrefs) => { setMotionState(next); writeMotion(LIVE_MOTION_KEY, next); };
  const [popOpen, setPopOpen] = useState(false);
  const [toast, setToast] = useState<{ names: string[]; seq: number }>({ names: [], seq: 0 });
  const popBtn = useRef<HTMLButtonElement>(null);
  const closePop = useCallback((refocus: boolean) => { setPopOpen(false); if (refocus) popBtn.current?.focus(); }, []);
  const howto = useHowItWorks();
  const compact = useCompact();
  const ui = useRef({ preset, tod, labels, motion });
  ui.current = { preset, tod, labels, motion };
  const sceneOk = gl && !sceneError && !disabled;

  useEffect(() => { document.title = t("live.title"); }, [locale]);

  // Mount the scene; remount on locale change so in-scene labels follow the language.
  useEffect(() => {
    if (!host.current || !sceneOk) return;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    let s: OfficeScene3D;
    try {
      s = new OfficeScene3D(host.current, {
        publicMode: true,
        onFirstFrame: () => setReady(true),
        // Names are the public displayName from the feed; the toast never shows task titles or ids.
        onCelebrate: (names) => {
          setToast((p) => ({ names, seq: p.seq + 1 }));
          if (ui.current.motion.sound) playPop();
        },
        onPresetChange: (p) => { setPresetState(p); store(MODE_KEY, String(p)); },
        reducedMotion,
      });
    } catch (e) {
      setSceneError((e as Error).message);
      return;
    }
    scene.current = s;
    s.setLabels(ui.current.labels);
    s.setTimeOfDay(ui.current.tod, { instant: true });
    if (ui.current.preset !== "all") s.preset(ui.current.preset, { instant: true });
    s.setOrbitSpeed(orbitSpeed(ui.current.motion)); s.setAutoRotate(ui.current.motion.orbit);
    s.setCelebrations(ui.current.motion.celebrate);
    return () => { s.dispose(); scene.current = null; setReady(false); };
  }, [sceneOk, locale]);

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

  // The trigger lives in the toolbar: collapsing the toolbar closes the popover.
  useEffect(() => { if (!tbOpen) setPopOpen(false); }, [tbOpen]);

  // Push the public payload into the scene (re-runs on `ready`, so a fresh scene gets it at once).
  useEffect(() => {
    const s = scene.current;
    if (!s || !data) return;
    const ids: string[] = [];
    for (const a of data.agents) {
      // The scene groups/badges OpenClaw agents by the "openclaw:" id prefix (same convention as the dashboard).
      const sid = a.kind === "openclaw" ? `openclaw:${a.id}` : a.id;
      s.setAgentState(sid, agentStatus(a.status), a.displayName, null, {
        role: a.role || null, color: a.color, desk: a.desk ?? undefined, seat: a.seat ?? undefined, figure: a.figure ?? undefined,
      });
      ids.push(sid);
    }
    const c = data.tools?.claude;
    s.setRobotState(c === "working" || c === "idle" ? c : "unknown", "");
    const opcBuiltin = data.engines?.find((e) => e.builtin === "opencode");
    const opcTool = data.tools?.opencode ?? "";
    // installed but no process: idle in the engines feed -> standby orb (same meaning as on the dashboard)
    s.setOpenCodeState(opcState(opcTool === "offline" && opcBuiltin?.status === "idle" ? "standby" : opcTool), "");
    ids.push(CLAUDE_AGENT_ID, OPENCODE_AGENT_ID);
    for (const e of extraEngines(data)) {
      const sid = `${ENGINE_PREFIX}${e.id}`;
      s.setEngineState(sid, e.status === "working" || e.status === "idle" ? e.status : "offline", e.name, "", { color: e.color, glyph: e.glyph, shape: e.shape, version: null }); // the public feed carries no version
      ids.push(sid);
    }
    s.retainAgents(ids);
  }, [data, ready]);

  const setPreset = useCallback((p: Preset) => { setPresetState(p); store(MODE_KEY, String(p)); scene.current?.preset(p); }, []);
  const chooseTod = (next: TimeOfDay) => { if (next === tod) return; setTod(next); store(TOD_KEY, next); scene.current?.setTimeOfDay(next); };
  const toggleLabels = () => {
    const next = !labels; setLabels(next); scene.current?.setLabels(next);
    try { localStorage.setItem(LABELS_KEY, next ? "1" : "0"); } catch { /* storage unavailable */ }
  };

  if (disabled) {
    return (
      <main className="live-disabled">
        <div>
          <p className="empty-title">{t("live.disabled")}</p>
          <p className="empty-body">{t("live.disabledBody")}</p>
        </div>
      </main>
    );
  }

  const staleTitle = error
    ? (okAt ? t("live.stale", { time: new Date(okAt).toLocaleTimeString() }) : t("live.staleNoData"))
    : t("live.badgeTitle");
  const corner = (
    <div className="live-corner">
      <span className={`ov live-badge${error ? " stale" : ""}`} title={staleTitle} role="status">
        <span className={`badge-dot${error ? "" : " pulse"}`} aria-hidden="true" />
        <span className="live-badge-text">{t("live.badge")}</span>
        {error && <span className="sr-only">{staleTitle}</span>}
      </span>
      <div className="ov live-locale segmented" role="group" aria-label={t("live.locale")}>
        {LOCALES.map((l) => (
          <button key={l} type="button" aria-pressed={locale === l} onClick={() => setUserLocale(l)}>{l.toUpperCase()}</button>
        ))}
      </div>
      {sceneOk && compact && <HowItWorksTrigger open={howto.open} compact onToggle={howto.toggle} btnRef={howto.btnRef} />}
    </div>
  );

  if (!sceneOk) {
    return (
      <main className="live-fallback webgl-fallback">
        {corner}
        <h1 className="empty-title">{t("live.fallback.title")}</h1>
        <div className="card" style={{ overflow: "hidden" }}>
          <table className="simple">
            <thead><tr><th>{t("live.fallback.colName")}</th><th>{t("live.fallback.colStatus")}</th></tr></thead>
            <tbody>
              {(data?.agents ?? []).map((a) => {
                const st = STATUS[agentStatus(a.status)];
                return <tr key={a.id}><td>{a.displayName}</td><td style={{ color: st.color, fontWeight: 600 }}>{t(st.labelKey)}</td></tr>;
              })}
              {extraEngines(data).map((e) => {
                const st = STATUS[agentStatus(e.status)];
                return <tr key={e.id}><td>{e.name}</td><td style={{ color: st.color, fontWeight: 600 }}>{t(st.labelKey)}</td></tr>;
              })}
            </tbody>
          </table>
          {!data && <p className="sm muted" style={{ padding: 16 }}>{error ? t("live.staleNoData") : t("live.fallback.empty")}</p>}
        </div>
      </main>
    );
  }

  return (
    <main className="office live-page" data-style="1">
      <div className="office-frame">
        <div ref={host} className={`office-canvas${ready ? " ready" : ""}`} />
        <CelebrateToast names={toast.names} seq={toast.seq} />
        {!ready && (
          <div className="live-loading" role="status">
            <span className="live-spinner spin" aria-hidden="true" />
            <span>{t("live.loading")}</span>
          </div>
        )}
        <button type="button" className="ov live-tb-toggle" aria-expanded={tbOpen} aria-controls="live-toolbar"
          aria-label={t(tbOpen ? "live.toolbar.hide" : "live.toolbar.show")} title={t(tbOpen ? "live.toolbar.hide" : "live.toolbar.show")}
          onClick={() => setTbOpen(!tbOpen)}>{tbOpen ? <ChevronUp size={18} /> : <ChevronDown size={18} />}</button>
        <div id="live-toolbar" className={`ov ov-tl th-bar${tbOpen ? "" : " collapsed"}`} role="toolbar" aria-label={t("office.tb.aria")}>
          <div className="segmented" role="radiogroup" aria-label={t("office.tb.todAria")}>
            <button className="icon tod-day" role="radio" aria-checked={tod === "day"} aria-pressed={tod === "day"} aria-label={t("office.tb.day")} title={t("office.tb.dayTitle")}
              onClick={() => chooseTod("day")}><Sun size={16} /></button>
            <button className="icon tod-night" role="radio" aria-checked={tod === "night"} aria-pressed={tod === "night"} aria-label={t("office.tb.night")} title={t("office.tb.nightTitle")}
              onClick={() => chooseTod("night")}><Moon size={16} /></button>
          </div>
          <span className="ov-sep" aria-hidden="true" />
          <div className="segmented" role="group" aria-label={t("office.tb.floorsAria")}>
            {FLOORS.map(({ p, label, title }) => (
              <button key={String(p)} aria-pressed={preset === p} title={t(title)} onClick={() => setPreset(p)}>{t(label)}</button>
            ))}
          </div>
          <span className="ov-sep" aria-hidden="true" />
          <div className="segmented">
            <button className="icon" aria-pressed={labels} aria-label={t("office.tb.labels")} title={t("office.tb.labelsTitle")} onClick={toggleLabels}><Tag size={16} /></button>
            <button className="icon" aria-label={t("office.tb.reset")} title={t("office.tb.resetTitle")} onClick={() => scene.current?.resetCamera()}><House size={16} /></button>
            <button ref={popBtn} type="button" aria-label={t("live.tb.orbit")} title={t("live.tb.orbit")}
              aria-haspopup="dialog" aria-expanded={popOpen} aria-controls={popOpen ? "live-motion" : undefined}
              className={`icon${motion.orbit ? " is-on" : ""}`}
              onClick={() => setPopOpen(!popOpen)}><RotateCw size={16} /></button>
          </div>
        </div>
        {popOpen && popBtn.current && (
          <MotionPopover anchor={popBtn.current} onClose={closePop}>
            <OrbitFields prefs={motion} onChange={setMotion} name="live-orbit" />
            <hr className="live-pop-sep" />
            <CelebrateFields prefs={motion} onChange={setMotion} labels={{ celebrate: "live.popover.celebrate", sound: "live.popover.sound" }} />
          </MotionPopover>
        )}
        {corner}
        {!compact && <HowItWorksTrigger open={howto.open} compact={false} onToggle={howto.toggle} btnRef={howto.btnRef} />}
        {howto.open && <HowItWorksPanel compact={compact} owner={data?.owner_name} onClose={howto.close} anchor={howto.btnRef} />}
        <div className="th-zoom">
          <button className="ov" aria-label={t("office.tb.zoomIn")} title={t("office.tb.zoomIn")} onClick={() => scene.current?.zoom(0.75)}><Plus size={18} /></button>
          <button className="ov" aria-label={t("office.tb.zoomOut")} title={t("office.tb.zoomOut")} onClick={() => scene.current?.zoom(1.33)}><Minus size={18} /></button>
        </div>
      </div>
    </main>
  );
}
