// App shell (spec 4.4 + 5.1): fixed sidebar, sticky top bar, scrolling content.
import {
  Activity, Box, Brain, CalendarDays, Languages, LayoutDashboard, LogOut, Mail, Moon, Network, PanelLeftClose, PanelLeftOpen,
  RefreshCw, SquareKanban, Sun, TriangleExclamationPoint, Users, Workflow, Zap,
} from "lucide-react";
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { checkHealth, endpoints, refetchAll, setToken, useApi, useConnection } from "../../api/client";
import { getLocale, getServerLocale, LOCALE_NAMES, setUserLocale, t, type Locale, type TKey } from "../../i18n";
import { cronHealth } from "../../lib/derive";
import { href, navigate, useRoute, type ViewId } from "../../lib/router";
import { clock, relative, useNow } from "../../lib/time";
import { useTheme } from "../../theme/ThemeProvider";
import { StatusBadge } from "../ui/StatusBadge";

interface NavDef { id: ViewId; labelKey: TKey; titleKey: TKey; Icon: ComponentType<{ size?: number; className?: string }>; key: string }
export const NAV: NavDef[] = [
  { id: "dashboard", labelKey: "common.nav.dashboard", titleKey: "common.nav.dashboard", Icon: LayoutDashboard, key: "d" },
  { id: "agents", labelKey: "common.nav.agents", titleKey: "common.nav.agents", Icon: Users, key: "a" },
  { id: "tasks", labelKey: "common.nav.tasks", titleKey: "common.nav.tasks", Icon: SquareKanban, key: "t" },
  { id: "calendar", labelKey: "common.nav.calendar", titleKey: "common.nav.calendar", Icon: CalendarDays, key: "c" },
  { id: "activity", labelKey: "common.nav.activity", titleKey: "common.nav.activity", Icon: Activity, key: "v" },
  { id: "memory", labelKey: "common.nav.memory", titleKey: "common.nav.memoryTitle", Icon: Brain, key: "m" },
  { id: "workflow", labelKey: "common.nav.workflow", titleKey: "common.nav.workflowTitle", Icon: Workflow, key: "w" },
  { id: "graphify", labelKey: "common.nav.graphify", titleKey: "common.nav.graphifyTitle", Icon: Network, key: "G" },
  { id: "token-monitor", labelKey: "common.nav.tokenMonitor", titleKey: "common.nav.tokenMonitor", Icon: Zap, key: "k" },
  { id: "outbox", labelKey: "common.nav.outbox", titleKey: "common.nav.outboxTitle", Icon: Mail, key: "x" },
  { id: "office", labelKey: "common.nav.office", titleKey: "common.nav.office", Icon: Box, key: "o" },
];

const POLL_MS = 30_000;

/** Switch the UI language for this browser. Choosing the server's locale drops the override again. */
function switchLocale(next: Locale) {
  setUserLocale(next === getServerLocale() ? null : next);
}
const SIDEBAR_KEY = "mc.sidebar.collapsed";

function useViewportWidth() {
  const [w, setW] = useState(window.innerWidth);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return w;
}

export function AppShell({ children, subtitle }: { children: ReactNode; subtitle?: ReactNode }) {
  const { view } = useRoute();
  const { theme, toggle } = useTheme();
  const width = useViewportWidth();
  const narrow = width < 1280;
  const [userCollapsed, setUserCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem(SIDEBAR_KEY) === "1"; } catch { return false; }
  });
  const [narrowExpanded, setNarrowExpanded] = useState(false);
  const collapsed = narrow ? !narrowExpanded : userCollapsed;

  const toggleSidebar = () => {
    if (narrow) setNarrowExpanded((v) => !v);
    else setUserCollapsed((v) => {
      try { localStorage.setItem(SIDEBAR_KEY, v ? "0" : "1"); } catch { /* ignore */ }
      return !v;
    });
  };
  const toggleRef = useRef(toggleSidebar);
  toggleRef.current = toggleSidebar;

  // Keyboard: "[" toggles the sidebar; "g" then d/a/t/c/v/m/w/k/x/o/G navigates (spec 8).
  useEffect(() => {
    let gAt = 0;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || t.closest("input, textarea, select, [contenteditable]")) return;
      if (e.key === "[") { toggleRef.current(); return; }
      if (e.key === "g") { gAt = Date.now(); return; }
      if (Date.now() - gAt < 1200) {
        const n = NAV.find((x) => x.key === e.key);
        if (n) { navigate(n.id); gAt = 0; }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Health check for the API connection dot (unauthenticated /health).
  useEffect(() => {
    void checkHealth();
    const t = window.setInterval(() => { if (!document.hidden) void checkHealth(); }, POLL_MS);
    return () => window.clearInterval(t);
  }, []);

  const conn = useConnection();
  const now = useNow(5_000);
  const agents = useApi(endpoints.agents, POLL_MS);
  const jobs = useApi(endpoints.cronJobs, POLL_MS);
  const kanban = useApi(endpoints.summary, POLL_MS);
  const failing = cronHealth(jobs.data?.jobs)?.failing.length ?? 0;
  const openTasks = (() => {
    const b = kanban.data?.kanban.by_status;
    if (!b) return null;
    return Object.entries(b).filter(([k]) => k !== "done" && k !== "archived").reduce((a, [, v]) => a + v, 0);
  })();
  // Outbox: drafts waiting for approval (list is always 200; [] when the feature is disabled).
  const outbox = useApi(endpoints.outbox, POLL_MS);
  const pendingDrafts = outbox.data && (outbox.data.status === "ok" || outbox.data.status === "not_configured") ? outbox.data.count : 0;

  // Gateway: online when at least one profile's gateway.lock pid is verified alive.
  const gw = agents.data?.agents;
  const gatewayStatus = !gw ? null : gw.some((a) => a.status === "running") ? "online"
    : gw.every((a) => a.status === "stopped") ? "offline" : "unknown";

  const age = conn.lastSuccess ? now - conn.lastSuccess : null;
  const stale = age != null && age > POLL_MS * 2;
  const down = conn.reachable === false;
  const navDef = NAV.find((n) => n.id === view)!;

  return (
    <div className="shell">
      <aside className={`sidebar${collapsed ? " collapsed" : ""}${narrow ? " overlay" : ""}`} aria-label={t("common.shell.primaryNav")}>
        <div className="sidebar-brand">
          <span className="brand-mark"><Box size={16} /></span>
          <span className="brand-name fade-label">Agent Control Center</span>
          <span className="brand-tag fade-label">v2</span>
        </div>
        <nav className="nav">
          {NAV.map((n) => (
            <NavItem key={n.id} def={n} active={view === n.id} collapsed={collapsed}
              badge={n.id === "dashboard" && failing > 0 ? <span className="nav-badge-dot" title={t(failing > 1 ? "common.shell.failingCronOther" : "common.shell.failingCronOne", { n: failing })} /> : n.id === "tasks" && openTasks ? <span className="nav-count">{openTasks}</span> : n.id === "outbox" && pendingDrafts > 0 ? <span className="nav-count">{pendingDrafts}</span> : null}
              onNavigate={() => { if (narrow) setNarrowExpanded(false); }} />
          ))}
        </nav>
        <div className="sidebar-spacer" />
        <div className="sidebar-footer">
          <div className="api-line" title={t(conn.reachable === false ? "common.shell.apiUnreachable" : conn.reachable ? "common.shell.apiReachable" : "common.shell.apiChecking")}>
            <span className="dot" style={{ background: conn.reachable === false ? "var(--outcome-failed)" : conn.reachable ? "var(--status-online)" : "var(--status-unknown)" }} />
            <span className="fade-label">API :8742</span>
          </div>
          <button className="nav-item" style={{ margin: "2px 0" }} onClick={() => setToken(null)} title={t("common.shell.forgetToken")}>
            <LogOut size={18} className="nav-icon" /><span className="fade-label">{t("common.shell.forgetToken")}</span>
          </button>
          <button className="nav-item" style={{ margin: "2px 0" }} onClick={toggleSidebar} aria-label={t(collapsed ? "common.shell.expandSidebar" : "common.shell.collapseSidebar")} title={t("common.shell.toggleSidebar")}>
            {collapsed ? <PanelLeftOpen size={18} className="nav-icon" /> : <PanelLeftClose size={18} className="nav-icon" />}
            <span className="fade-label">{t("common.shell.collapse")}</span>
          </button>
        </div>
      </aside>

      <div className={`main${collapsed || narrow ? " collapsed" : ""}`}>
        <header className="topbar">
          <h1 className="topbar-title">{t(navDef.titleKey)}{subtitle && <span className="topbar-sub">{subtitle}</span>}</h1>
          <div className="topbar-spacer" />
          {gatewayStatus === "online" && <StatusBadge status="online" label={t("common.shell.gatewayOnline")} title={t("common.shell.gatewayOnlineTip")} />}
          {gatewayStatus === "offline" && <StatusBadge status="offline" label={t("common.shell.gatewayOffline")} />}
          {gatewayStatus === "unknown" && <StatusBadge status="unknown" label={t("common.shell.gatewayUnknown")} />}
          <div className={`freshness${down ? " down" : stale ? " stale" : ""}`}>
            <button className="icon-btn" aria-label={t("common.shell.refreshNow")} title={t("common.shell.refreshNow")} onClick={() => { void checkHealth(); refetchAll(); }}>
              <RefreshCw size={16} className={conn.fetching > 0 ? "spin" : undefined} />
            </button>
            <span className="tabular" title={conn.lastSuccess ? t("common.shell.lastFetch", { time: clock(conn.lastSuccess) }) : undefined}>
              {conn.lastSuccess == null ? t("common.shell.loading") : t(stale || down ? "common.shell.stale" : "common.shell.updated", { rel: relative(conn.lastSuccess, now) })}
            </span>
          </div>
          {(() => {
            const cur = getLocale(), next: Locale = cur === "en" ? "id" : "en";
            const label = t("common.shell.language", { current: LOCALE_NAMES[cur], next: LOCALE_NAMES[next] });
            return (
              <button className="icon-btn" onClick={() => switchLocale(next)} aria-label={label} title={label}
                style={{ width: "auto", padding: "0 8px", display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, fontWeight: 600 }}>
                <Languages size={16} />{cur.toUpperCase()}
              </button>
            );
          })()}
          <button className="icon-btn" onClick={toggle} aria-label={t(theme === "dark" ? "common.shell.switchToLight" : "common.shell.switchToDark")} title={t("common.shell.toggleTheme")}>
            {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </header>
        {down && (
          <div className="outage-banner" role="alert">
            <TriangleExclamationPoint size={16} />
            {t("common.shell.outage")}{conn.lastSuccess ? t("common.shell.outageLast", { time: clock(conn.lastSuccess) }) : ""}
          </div>
        )}
        <main key={view} className={`content${view === "office" ? " flush" : ""}${down ? " dimmed" : ""}`}>
          {children}
        </main>
      </div>
    </div>
  );
}

function NavItem({ def, active, collapsed, badge, onNavigate }: { def: NavDef; active: boolean; collapsed: boolean; badge: ReactNode; onNavigate: () => void }) {
  const [tip, setTip] = useState<number | null>(null);
  const timer = useRef<number | null>(null);
  const ref = useRef<HTMLAnchorElement>(null);
  const show = () => {
    if (!collapsed) return;
    timer.current = window.setTimeout(() => {
      const r = ref.current?.getBoundingClientRect();
      if (r) setTip(r.top + r.height / 2 - 12);
    }, 300);
  };
  const hide = () => { if (timer.current) window.clearTimeout(timer.current); setTip(null); };
  return (
    <a ref={ref} href={href(def.id)} className={`nav-item${active ? " active" : ""}`} aria-current={active ? "page" : undefined}
      aria-label={collapsed ? t(def.labelKey) : undefined} onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide} onClick={onNavigate}>
      <def.Icon size={18} className="nav-icon" />
      <span className="fade-label">{t(def.labelKey)}</span>
      {badge}
      {tip != null && collapsed && <span className="nav-tip" style={{ top: tip }}>{t(def.labelKey)}</span>}
    </a>
  );
}
