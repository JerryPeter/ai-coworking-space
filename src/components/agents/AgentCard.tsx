// Agent card (spec 5.2), Claude tool card variant, and the compact team-strip card (6.1).
import { ChevronRight, Clock, Moon } from "lucide-react";
import { endpoints, useApi } from "../../api/client";
import type { CliEngine, EngineStatus, OpenClawAgent, Tool } from "../../api/types";
import { engineDetail, officeBadge, toolBadge } from "../../lib/derive";
import { navigate, setParams, useRoute } from "../../lib/router";
import type { TeamMember } from "../../lib/team";
import { CLAUDE, CLAUDE_ID } from "../../theme/agents";
import { PixelAvatar } from "../ui/PixelAvatar";
import { RelTime } from "../ui/States";
import { StatusBadge, StatusText, type BadgeStatus } from "../ui/StatusBadge";
import { t, type TKey } from "../../i18n";

const openAgent = (id: string) => setParams({ agent: id, tab: null });

function activate(e: React.KeyboardEvent, fn: () => void) {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fn(); }
}

function Stat({ v, l, title }: { v: number | string | null | undefined; l: string; title?: string }) {
  const na = v == null;
  return (
    <div className="agent-stat" title={title}>
      <div className={`v${na ? " na" : ""}`}>{na ? t("views.na") : v}</div>
      <div className="l">{l}</div>
    </div>
  );
}

export function AgentCard({ m, now }: { m: TeamMember; now: number }) {
  const { params } = useRoute();
  const skills = useApi(endpoints.skills(m.id), 300_000);
  const state = m.office?.state;
  const hasSessions = (m.sessionTotal ?? 0) > 0;
  const selected = params.get("agent") === m.id;
  return (
    <div role="button" tabIndex={0} className={`agent-card${selected ? " selected" : ""}`}
      style={{ ["--agent-c" as string]: `var(${m.ident.cssVar})` }}
      onClick={() => openAgent(m.id)} onKeyDown={(e) => activate(e, () => openAgent(m.id))}
      aria-label={t("views.card.agentAria", { name: m.ident.displayName, state: state ?? t("views.status.unknownLower") })}>
      <div className="agent-head">
        <PixelAvatar id={m.id} size={56} offline={state === "offline"} />
        <div className="agent-namebox">
          <div className="agent-name truncate" title={m.ident.displayName}>{m.ident.displayName}</div>
          <div className="sm secondary">{m.ident.role}</div>
          <div className="mono-12 muted">{m.id}</div>
        </div>
        <StatusBadge status={officeBadge(state)} title={m.office?.state_reason} />
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        {m.model ? <span className="meta-chip" title={t("views.card.modelTitle")}>{m.model}</span> : <span className="meta-chip muted">{t("views.card.modelNa")}</span>}
        <span className="xs muted">{m.model ? t("views.card.latestSession") : t("views.card.noSessions")}</span>
      </div>
      <div className="agent-stats">
        <Stat v={m.sessionTotal} l={t("views.sessions")} />
        <Stat v={m.today ? `${m.today.n}${m.today.exact ? "" : "+"}` : null} l={t("views.today")} />
        <Stat v={skills.data?.count ?? (skills.loading ? "…" : null)} l={t("views.skills")} />
      </div>
      <div className="agent-foot">
        {hasSessions || m.lastActive ? (
          <><Clock size={14} /> <span>{t("views.card.lastActive")} <RelTime t={m.lastActive} now={now} /></span></>
        ) : (
          <><Moon size={14} /> <span className="muted">{t("views.noSessionsYet")}</span></>
        )}
        <ChevronRight size={16} className="chev" />
      </div>
    </div>
  );
}

export function ToolCard({ tool, loading, now, version, engine }: { tool: Tool | undefined; loading: boolean; now: number; version?: string | null; engine?: CliEngine }) {
  const { params } = useRoute();
  const selected = params.get("agent") === CLAUDE_ID;
  void now;
  return (
    <div role="button" tabIndex={0} className={`agent-card${selected ? " selected" : ""}`}
      style={{ ["--agent-c" as string]: `var(${CLAUDE.cssVar})` }}
      onClick={() => openAgent(CLAUDE_ID)} onKeyDown={(e) => activate(e, () => openAgent(CLAUDE_ID))}
      aria-label={t("views.card.toolAria")}>
      <div className="agent-head">
        <PixelAvatar id={CLAUDE_ID} size={56} offline={tool?.state === "idle"} />
        <div className="agent-namebox">
          <div className="agent-name">Claude Code CLI <span className="tool-tag">{t(engine ? "views.engineTag" : "views.toolTag")}</span></div>
          <div className="sm secondary">{CLAUDE.role}</div>
          <div className="mono-12 muted">claude -p</div>
        </div>
        {engine ? <StatusBadge status={engineBadge(engine.status).status} title={engineTitle(engine)} />
          : tool ? <StatusBadge status={toolBadge(tool.state)} title={tool.detail ?? undefined} /> : loading ? null : <StatusBadge status="unknown" />}
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        {version
          ? <span className="meta-chip" title={t("views.engine.version")}>v{version}</span>
          : <span className="meta-chip muted" title={t("views.card.versionTitle")}>{t("views.card.versionNa")}</span>}
        <span className="xs muted">{t("views.card.authNa")}</span>
      </div>
      <div className="agent-stats">
        <Stat v={tool ? tool.process_count : null} l={t("views.livePs")} />
        <Stat v={tool && tool.pids.length ? tool.pids.slice(0, 2).join(", ") + (tool.pids.length > 2 ? "…" : "") : tool ? "—" : null} l={t("views.pids")} />
        <Stat v={null} l={t("views.invokedBy")} title={t("views.card.invokedByTitle")} />
      </div>
      <div className="agent-foot">
        {/* With the engines feed: the same localized scan detail as every other engine card. */}
        <span className="truncate" title={(engine ? engineDetail(engine) : tool?.detail) || undefined}>{(engine ? engineDetail(engine) : tool?.detail) || t("views.card.noRuns")}</span>
        <ChevronRight size={16} className="chev" />
      </div>
    </div>
  );
}

// OpenClaw team card (plan 2.3): reduced field set, read-only, not clickable (no drawer yet).
// Hermes-only fields are shown as an explicit "Not Available".
const GW_BADGE = { running: "online", stopped: "offline", unknown: "unknown" } as const;

export function OpenClawCard({ a, now }: { a: OpenClawAgent; now: number }) {
  return (
    <div className="agent-card" style={{ ["--agent-c" as string]: "var(--border-strong)", cursor: "default" }}
      aria-label={t("views.card.ocAria", { name: a.display_name, status: a.gateway_status })}>
      <div className="agent-head">
        <div aria-hidden="true" style={{ width: 56, height: 56, borderRadius: 10, display: "grid", placeItems: "center",
          fontSize: 30, background: "var(--bg-inset)" }}>{a.emoji ?? "?"}</div>
        <div className="agent-namebox">
          <div className="agent-name truncate" title={a.display_name}>{a.display_name} <span className="tool-tag">OPENCLAW</span></div>
          <div className="sm secondary">{a.theme ?? t("views.na")}</div>
          <div className="mono-12 muted">{a.name}</div>
        </div>
        <StatusBadge status={GW_BADGE[a.gateway_status] ?? "unknown"} label={t("views.card.gatewayStatus", { status: a.gateway_status })}
          title={t("views.card.sharedGatewayTitle")} />
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        {a.model ? <span className="meta-chip" title={t("views.card.configuredModel")}>{a.model}</span> : <span className="meta-chip muted">{t("views.card.modelNa")}</span>}
        <span className="xs muted">{a.model_inherited ? t("views.card.modelDefault") : t("views.card.modelConfigured")}</span>
        {a.is_running
          ? <StatusBadge status="running" label={t("views.status.running")} />
          : <StatusBadge status="not_running" title={t("views.card.notRunningTitle")} />}
      </div>
      <div className="agent-stats">
        <Stat v={a.session_count} l={t("views.sessions")} />
        <Stat v={null} l={t("views.skills")} title={t("views.card.noSkillCount")} />
        <Stat v={null} l={t("views.memory")} title={t("views.card.notReadOc")} />
      </div>
      <div className="agent-stats">
        <Stat v={null} l={t("views.cronJobs")} title={t("views.card.notReadOcPhase1")} />
        <Stat v={null} l={t("views.card.sessionLeases")} title={t("views.card.noSessionLease")} />
        <Stat v={a.can_delegate_to.length ? a.can_delegate_to.length : "—"} l={t("views.card.delegatesTo")} title={a.can_delegate_to.join(", ") || t("views.card.none")} />
      </div>
      <div className="agent-foot">
        <Clock size={14} /> <span>{t("views.card.lastRun")} <RelTime t={a.last_run_at} now={now} fallback={t("views.card.never")} /></span>
      </div>
    </div>
  );
}

// OpenClaw has no office state: derive only from real fields (error, shared gateway status).
function openclawMiniStatus(a: OpenClawAgent | undefined): { status: BadgeStatus; label: string; title?: string } {
  if (!a) return { status: "unknown", label: t("views.status.unknown") };
  if (a.error) return { status: "failed", label: t("views.status.error"), title: a.error };
  if (a.gateway_status === "running") return { status: "online", label: t("views.status.online"), title: t("views.card.gwRunningTitle") };
  return { status: "offline", label: t("views.status.offline"), title: t("views.card.gwStatusTitle", { status: a.gateway_status }) };
}

function OpenClawMiniCard({ m, now }: { m: TeamMember; now: number }) {
  const a = m.openclaw;
  const st = openclawMiniStatus(a);
  const glyph = a?.emoji || m.ident.displayName.charAt(0).toUpperCase() || "?";
  return (
    // No AgentDrawer for OpenClaw: clicking goes to the Agents view, which has the OpenClaw section.
    <button type="button" className="mini-card oc" style={{ ["--agent-c" as string]: `var(${m.ident.cssVar})` }}
      onClick={() => navigate("agents")} aria-label={t("views.card.miniOcAria", { name: m.ident.displayName, status: st.label })}>
      <span className="mini-oc-badge badge-openclaw" title={t("views.openclawAgent")}>OC</span>
      <span className="mini-oc-avatar" aria-hidden="true">{glyph}</span>
      <div className="who">
        <span className="name truncate">{m.ident.displayName}</span>
        <StatusText status={st.status} label={st.label} title={st.title} />
      </div>
      <span className="xs muted" style={{ alignSelf: "flex-end", whiteSpace: "nowrap" }}>
        {m.lastActive ? <RelTime t={m.lastActive} now={now} /> : t("views.card.neverRun")}
      </span>
    </button>
  );
}

export function MiniCard({ m, now }: { m: TeamMember; now: number }) {
  if (m.framework === "openclaw" || m.id.startsWith("openclaw:")) return <OpenClawMiniCard m={m} now={now} />;
  const state = m.office?.state;
  return (
    <button type="button" className="mini-card" style={{ ["--agent-c" as string]: `var(${m.ident.cssVar})` }} onClick={() => openAgent(m.id)}>
      <PixelAvatar id={m.id} size={32} offline={state === "offline"} />
      <div className="who">
        <span className="name truncate">{m.ident.displayName}</span>
        <StatusText status={officeBadge(state)} title={m.office?.state_reason} />
      </div>
      <span className="xs muted" style={{ alignSelf: "flex-start", whiteSpace: "nowrap" }}>
        {m.lastActive ? <RelTime t={m.lastActive} now={now} /> : t("views.card.noSessionsCap")}
      </span>
    </button>
  );
}

export function MiniToolCard({ tool, version, engine }: { tool: Tool | undefined; version?: string | null; engine?: CliEngine }) {
  // With the engines feed, Claude shows the same status vocabulary as every other CLI engine card.
  const b = engine ? engineBadge(engine.status).status : toolBadge(tool?.state);
  return (
    <button type="button" className="mini-card" style={{ ["--agent-c" as string]: `var(${CLAUDE.cssVar})` }} onClick={() => openAgent(CLAUDE_ID)}>
      <PixelAvatar id={CLAUDE_ID} size={32} offline={tool?.state === "idle"} />
      <div className="who">
        <span className="name truncate">Claude Code CLI</span>
        <StatusText status={b} title={(engine ? engineTitle(engine) : undefined) ?? tool?.detail ?? undefined} />
      </div>
      <span className="xs muted" style={{ alignSelf: "flex-start", whiteSpace: "nowrap" }} title={t("views.engine.version")}>
        {version ? `v${version}` : "—"}
      </span>
    </button>
  );
}

// ---- CLI engines (config cli_engines). Colour/glyph come from the API, never hardcoded per engine.
/** /api/engines status → the same badges (and labels) as every other agent: working / idle / offline / unknown.
 *  "offline" = not installed; that and the scan detail go into the tooltip. */
export function engineBadge(s: EngineStatus): { status: BadgeStatus } {
  if (s === "working" || s === "idle" || s === "offline") return { status: s };
  return { status: "unknown" };
}
const ENGINE_LABEL: Record<EngineStatus, TKey> = {
  working: "office.status.working", idle: "office.status.idle", offline: "office.status.offline", unknown: "views.status.unknown",
};
const engineTitle = (e: CliEngine) => (e.status === "offline" ? t("views.engine.notInstalled") : engineDetail(e) || undefined);
/** Command name only (never the absolute path, which leaks the host layout). */
const commandOf = (e: CliEngine) => e.bin_path?.split("/").pop() || e.id;

export function EngineGlyph({ e, size }: { e: Pick<CliEngine, "glyph">; size: number }) {
  return (
    <span className="engine-avatar" aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * (e.glyph.length > 2 ? 0.3 : 0.4)) }}>{e.glyph}</span>
  );
}

export function MiniEngineCard({ e }: { e: CliEngine }) {
  const b = engineBadge(e.status);
  return (
    // No drawer for engines: clicking goes to the Agents view (CLI engines section).
    <button type="button" className="mini-card" style={{ ["--agent-c" as string]: e.color.dark }}
      onClick={() => navigate("agents")} aria-label={`${e.name}: ${t(ENGINE_LABEL[e.status])}`}>
      <EngineGlyph e={e} size={32} />
      <div className="who">
        <span className="name truncate">{e.name}</span>
        <StatusText status={b.status} title={engineTitle(e)} />
      </div>
      <span className="xs muted" style={{ alignSelf: "flex-start", whiteSpace: "nowrap" }} title={t("views.engine.version")}>
        {e.version ? `v${e.version}` : "—"}
      </span>
    </button>
  );
}

export function EngineCard({ e }: { e: CliEngine }) {
  const b = engineBadge(e.status);
  const label = t(ENGINE_LABEL[e.status]);
  return (
    <div className="agent-card" id={`engine-${e.id}`} style={{ ["--agent-c" as string]: e.color.dark, cursor: "default" }}
      aria-label={`${e.name}: ${label}`}>
      <div className="agent-head">
        <EngineGlyph e={e} size={56} />
        <div className="agent-namebox">
          <div className="agent-name truncate" title={e.name}>{e.name} <span className="tool-tag engine-tag">{t("views.engineTag")}</span></div>
          <div className="mono-12 muted">{commandOf(e)}</div>
        </div>
        <StatusBadge status={b.status} title={engineTitle(e)} />
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        {e.version
          ? <span className="meta-chip" title={t("views.engine.version")}>v{e.version}</span>
          : <span className="meta-chip muted" title={t("views.engine.version")}>—</span>}
      </div>
      <div className="agent-stats">
        <Stat v={e.process_count} l={t("views.livePs")} />
        <Stat v={e.pids.length ? e.pids.slice(0, 2).join(", ") + (e.pids.length > 2 ? "…" : "") : "—"} l={t("views.pids")} />
        <Stat v={label} l={t("views.engine.status")} />
      </div>
      <div className="agent-foot">
        <span className="truncate" title={engineDetail(e) || undefined}>{engineDetail(e) || "—"}</span>
      </div>
    </div>
  );
}
