// Dashboard (spec 6.1): alerts → team strip → stat tiles → recent activity + cron jobs.
import {
  ChevronDown, ChevronUp, Globe, MessageSquare, SquareKanban, Timer, TriangleExclamationPoint,
} from "lucide-react";
import { useMemo, useState } from "react";
import { endpoints, refetch, useApi } from "../api/client";
import type { CronJob } from "../api/types";
import { MiniCard, MiniEngineCard, MiniToolCard } from "../components/agents/AgentCard";
import { CronRows } from "../components/CronList";
import { TimelineItem } from "../components/Timeline";
import { EmptyState, ErrorPanel, RelTime, Skeleton } from "../components/ui/States";
import { cronHealth, hourlySessions, sessionsToday } from "../lib/derive";
import { buildEvents } from "../lib/events";
import { href, setParams } from "../lib/router";
import { useTeam } from "../lib/team";
import { clock, useNow } from "../lib/time";
import { color, identity } from "../theme/agents";
import { t, type TKey } from "../i18n";

const ALERTS_KEY = "mc.alerts.collapsed";
type TeamFilter = "all" | "hermes" | "openclaw" | "cli";
// Product names stay literal; only "all" is a translatable word (translated at render).
const TEAM_FILTERS: { key: TeamFilter; label: string | null; labelKey?: TKey }[] = [
  { key: "all", label: null, labelKey: "views.dashboard.filterAll" },
  { key: "hermes", label: "Hermes" },
  { key: "openclaw", label: "OpenClaw" },
  { key: "cli", label: null, labelKey: "views.dashboard.filterCli" },
];
const FEED_ITEMS = 5;

export default function Dashboard() {
  const team = useTeam();
  const summary = useApi(endpoints.summary, 30_000);
  const runs = useApi(endpoints.cronRuns, 30_000);
  const engines = useApi(endpoints.engines, 15_000);
  const now = useNow(10_000);
  const [filter, setFilter] = useState<TeamFilter>("all");
  const showHermes = filter === "all" || filter === "hermes";
  const showOpenclaw = filter === "all" || filter === "openclaw";
  const showCli = filter === "all" || filter === "cli";
  const engineList = engines.data?.engines ?? [];
  const claudeVersion = engineList.find((e) => e.builtin === "claude")?.version ?? null;
  const jobs = team.jobs.data?.jobs;
  const health = cronHealth(jobs);

  const events = useMemo(
    () => buildEvents(team.sessions.data?.sessions, runs.data?.runs, jobs),
    [team.sessions.data, runs.data, jobs],
  );

  return (
    <div className="stack">
      <Alerts failing={health?.failing ?? []} gatewayDown={!!team.agents.data && team.agents.data.agents.every((a) => a.status === "stopped")} now={now} />

      {/* Team status strip */}
      <section className="section" aria-label={t("views.dashboard.teamStatus")}>
        <div className="eyebrow">{t("views.dashboard.teamStatus")}</div>
        {team.error && !team.members.length ? (
          <ErrorPanel what={t("views.what.teamStatus")} error={team.error} onRetry={() => { void refetch(endpoints.agents); void refetch(endpoints.office); }} />
        ) : (
          <>
            <div className="team-filter-bar" role="group" aria-label={t("views.dashboard.filterTeam")}>
              {TEAM_FILTERS.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  className={`team-filter-btn${filter === f.key ? " active" : ""}`}
                  aria-pressed={filter === f.key}
                  onClick={() => setFilter(f.key)}
                >
                  {f.labelKey ? t(f.labelKey) : f.label}
                </button>
              ))}
            </div>
            <div className="team-strip">
              {showHermes && (team.loading && !team.members.length
                ? [0, 1, 2, 3].map((i) => <Skeleton key={i} h={64} r={12} style={{ flex: "1 1 180px", minWidth: 160, maxWidth: 200 }} />)
                : team.members.map((m) => <MiniCard key={m.id} m={m} now={now} />))}
              {showOpenclaw && team.openclawMembers.length > 0 && (
                <>
                  {filter === "all" && <div className="team-divider"><span className="eyebrow">{t("views.openclawTeam")}</span></div>}
                  {team.openclawMembers.map((m) => <MiniCard key={m.id} m={m} now={now} />)}
                </>
              )}
              {filter === "openclaw" && team.openclawMembers.length === 0 && (
                <div className="team-strip-empty">{t("views.dashboard.noOpenclawAgents")}</div>
              )}
              {showCli && (
                <>
                  <div className="team-divider"><span className="eyebrow">{t("views.dashboard.cliEngines")}</span></div>
                  <MiniToolCard tool={team.tool} version={claudeVersion} engine={engineList.find((e) => e.builtin === "claude")} />
                  {engineList.filter((e) => e.builtin !== "claude").map((e) => <MiniEngineCard key={e.id} e={e} />)}
                </>
              )}
            </div>
          </>
        )}
      </section>

      {/* Stat tiles */}
      <section className="tiles" aria-label={t("views.dashboard.keyNumbers")}>
        <SessionsTile team={team} summary24h={summary.data?.activity.sessions_24h} />
        <CronTile health={health} loading={team.jobs.loading} error={team.jobs.error?.message} />
        <GatewayTile team={team} />
        <TasksTile summary={summary} />
      </section>

      <section className="dash-cols">
        <div className="card" style={{ display: "flex", flexDirection: "column" }}>
          <div className="card-head">
            <span className="card-title">{t("views.dashboard.recentActivity")}</span>
            <span className="xs muted">{t("views.dashboard.latestN", { n: FEED_ITEMS })}</span>
            <a href={href("activity")} className="sm" style={{ marginLeft: "auto" }}>{t("views.dashboard.viewAll")}</a>
          </div>
          <div className="card-body" style={{ maxHeight: 560, overflowY: "auto" }}>
            {team.sessions.loading ? <Skeleton h={200} /> : team.sessions.error ? (
              <ErrorPanel what={t("views.what.activity")} error={team.sessions.error} onRetry={() => refetch(endpoints.sessions)} />
            ) : events.length === 0 ? (
              <EmptyState title={t("views.noActivity")} />
            ) : (
              <div className="timeline">{events.slice(0, FEED_ITEMS).map((e) => <TimelineItem key={e.key} ev={e} now={now} />)}</div>
            )}
          </div>
        </div>
        <div className="card" style={{ overflow: "hidden", alignSelf: "start" }}>
          <div className="card-head">
            <span className="card-title">{t("views.cronJobs")}</span>
            {jobs && <span className="count-pill">{jobs.length}</span>}
            <a href={href("calendar")} className="sm" style={{ marginLeft: "auto" }}>{t("views.dashboard.calendarLink")}</a>
          </div>
          {team.jobs.loading ? <div className="card-body"><Skeleton h={96} /></div> : team.jobs.error ? (
            <div className="card-body"><ErrorPanel what={t("views.what.cronJobs")} error={team.jobs.error} onRetry={() => refetch(endpoints.cronJobs)} /></div>
          ) : <CronRows jobs={jobs ?? []} runs={runs.data?.runs} now={now} />}
        </div>
      </section>
    </div>
  );
}

function Alerts({ failing, gatewayDown, now }: { failing: CronJob[]; gatewayDown: boolean; now: number }) {
  const [collapsed, setCollapsed] = useState(() => sessionStorage.getItem(ALERTS_KEY) === "1");
  const [showAll, setShowAll] = useState(false);
  const count = failing.length + (gatewayDown ? 1 : 0);
  if (!count) return null; // zero space when there are no problems
  const toggle = () => { const v = !collapsed; setCollapsed(v); sessionStorage.setItem(ALERTS_KEY, v ? "1" : "0"); };

  if (collapsed) {
    return (
      <div className="alert-row" role="status">
        <TriangleExclamationPoint size={20} />
        <div className="alert-main alert-summary semibold">{t(count > 1 ? "views.dashboard.alertsOther" : "views.dashboard.alertsOne", { n: count })}</div>
        <button className="btn btn-secondary" onClick={toggle}><ChevronDown size={14} /> {t("views.dashboard.expand")}</button>
      </div>
    );
  }
  const visible = showAll ? failing : failing.slice(0, gatewayDown ? 2 : 3);
  return (
    <section className="alerts" aria-label={t("views.dashboard.activeAlerts")} role="alert">
      {gatewayDown && (
        <div className="alert-row">
          <TriangleExclamationPoint size={20} />
          <div className="alert-main">
            <div className="alert-title">{t("views.dashboard.gatewayUnreachable")}</div>
            <div className="alert-detail">{t("views.dashboard.gatewayUnreachableDetail")}</div>
          </div>
        </div>
      )}
      {visible.map((j) => {
        const id = identity(j.profile);
        const streak = j.failure_streak ?? 0;
        const key = `${j.profile}:${j.id}`;
        return (
          <div key={key} className="alert-row">
            <TriangleExclamationPoint size={20} />
            <div className="alert-main">
              <div className="alert-title truncate">{t("views.dashboard.cronFailing", { name: j.name })}</div>
              <div className="alert-detail">
                <span className="dot" style={{ background: color(j.profile) }} />
                <span>{id.displayName}</span>
                {streak > 0 && <span>{t(streak > 1 ? "views.dashboard.streakOther" : "views.dashboard.streakOne", { n: streak })}</span>}
                {j.last_run_at && <span>{t("views.dashboard.lastAttempt", { time: clock(j.last_run_at) })} (<RelTime t={j.last_run_at} now={now} />)</span>}
                {j.next_run_at && <span>{t("views.dashboard.next", { time: clock(j.next_run_at) })}</span>}
              </div>
              {j.last_error && <div className="mono-12 secondary clamp-2" style={{ marginTop: 4 }} title={j.last_error}>{j.last_error}</div>}
            </div>
            <div className="alert-actions">
              <a className="btn btn-secondary" href={href("calendar", { agents: j.profile })}>{t("views.dashboard.viewInCalendar")}</a>
              <button className="btn btn-secondary" onClick={() => setParams({ job: key })}>{t("views.dashboard.viewRunLog")}</button>
            </div>
          </div>
        );
      })}
      <div className="row" style={{ justifyContent: "flex-end" }}>
        {failing.length > visible.length && <button className="btn btn-text" onClick={() => setShowAll(true)}>{t("views.dashboard.showMore", { n: failing.length - visible.length })}</button>}
        <button className="btn btn-text" onClick={toggle}><ChevronUp size={14} /> {t("views.dashboard.collapse")}</button>
      </div>
    </section>
  );
}

function Sparkline({ values }: { values: number[] }) {
  const w = 240, h = 32, max = Math.max(1, ...values);
  const pts = values.map((v, i) => [(i / (values.length - 1)) * w, h - 4 - (v / max) * (h - 8)] as const);
  const d = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  return (
    <svg className="tile-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <path d={`${d} L${w},${h} L0,${h} Z`} fill="var(--accent-secondary)" opacity={0.1} />
      <path d={d} fill="none" stroke="var(--accent-secondary)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      <circle cx={last[0]} cy={last[1]} r={2} fill="var(--accent-secondary)" />
      {values.map((v, i) => (
        <rect key={i} x={(i / values.length) * w} y={0} width={w / values.length} height={h} fill="transparent">
          <title>{t(v === 1 ? "views.dashboard.sparkSessionsOne" : "views.dashboard.sparkSessionsOther", { when: 23 - i === 0 ? t("views.dashboard.sparkThisHour") : t("views.dashboard.sparkHoursAgo", { n: 23 - i }), n: v })}</title>
        </rect>
      ))}
    </svg>
  );
}

function Num({ v }: { v: number | string }) {
  return <span key={String(v)} className="value-in">{v}</span>;
}

function SessionsTile({ team, summary24h }: { team: ReturnType<typeof useTeam>; summary24h: number | null | undefined }) {
  const today = sessionsToday(team.sessions.data);
  const hourly = hourlySessions(team.sessions.data);
  return (
    <a className="card tile" href={href("activity", { type: "session" })} style={{ paddingBottom: 40 }}>
      <div className="tile-label-row">{t("views.sessionsToday")} <MessageSquare size={16} /></div>
      {team.sessions.loading ? <Skeleton w={64} h={28} /> : today == null ? (
        <div className="tile-num muted" title={team.sessions.error?.message}>—</div>
      ) : (
        <div className="tile-num"><Num v={`${today.n}${today.exact ? "" : "+"}`} /></div>
      )}
      <div className="tile-ctx">{summary24h != null ? t("views.dashboard.last24h", { n: summary24h }) : team.sessions.error ? t("views.sourceUnavailable") : " "}</div>
      {hourly && <Sparkline values={hourly} />}
    </a>
  );
}

function CronTile({ health, loading, error }: { health: ReturnType<typeof cronHealth>; loading: boolean; error?: string }) {
  const failing = health?.failing ?? [];
  const alert = failing.length > 0;
  const who = [...new Set(failing.map((j) => identity(j.profile).shortName))].join(", ");
  return (
    <a className={`card tile${alert ? " alert" : ""}`} href={href("calendar")}>
      <div className="tile-label-row">{t("views.dashboard.cronHealth")} <Timer size={16} /></div>
      {loading ? <Skeleton w={64} h={28} /> : !health ? (
        <><div className="tile-num muted">—</div><div className="tile-ctx" title={error}>{t("views.sourceUnavailable")}</div></>
      ) : (
        <>
          <div className="tile-num"><Num v={health.healthy} /><span className="unit">{t("views.dashboard.healthyOf", { total: health.total })}</span></div>
          {alert ? (
            <div className="tile-ctx alert"><TriangleExclamationPoint size={12} /> {t("views.dashboard.failingWho", { n: failing.length, who })}</div>
          ) : (
            <div className="tile-ctx">{health.total ? t("views.dashboard.allJobsOk") : t("views.dashboard.noCronJobs")}</div>
          )}
        </>
      )}
    </a>
  );
}

function GatewayTile({ team }: { team: ReturnType<typeof useTeam> }) {
  const list = team.agents.data?.agents;
  const running = list?.filter((a) => a.status === "running") ?? [];
  const status = !list ? null : running.length ? "online" : list.every((a) => a.status === "stopped") ? "offline" : "unknown";
  const pids = [...new Set(running.map((a) => a.gateway_pid).filter(Boolean))];
  return (
    <div className="card tile">
      <div className="tile-label-row">{t("views.gateway")} <Globe size={16} /></div>
      {team.agents.loading ? <Skeleton w={96} h={28} /> : !status ? (
        <><div className="tile-num muted">—</div><div className="tile-ctx" title={team.agents.error?.message}>{t("views.sourceUnavailable")}</div></>
      ) : (
        <>
          <div className="tile-word" style={{ color: status === "online" ? "var(--status-online)" : status === "offline" ? "var(--status-offline)" : "var(--status-unknown)" }}>
            {status === "online" ? t("views.status.online") : status === "offline" ? t("views.status.offline") : t("views.status.unknown")}
          </div>
          <div className="tile-ctx">{t("views.dashboard.profilesVerified", { running: running.length, total: list!.length })}{pids.length ? t("views.dashboard.pidSuffix", { pids: pids.join(", ") }) : ""}</div>
          <div className="tile-ctx muted" title={t("views.dashboard.uptimeTitle")}>{t("views.dashboard.uptimeNa")}</div>
        </>
      )}
    </div>
  );
}

function TasksTile({ summary }: { summary: ReturnType<typeof useApi<typeof endpoints.summary>> }) {
  const k = summary.data?.kanban;
  const open = k?.by_status ? Object.entries(k.by_status).filter(([s]) => s !== "done" && s !== "archived").reduce((a, [, n]) => a + n, 0) : null;
  const blocked = k?.by_status?.blocked ?? 0;
  return (
    <a className="card tile" href={href("tasks")}>
      <div className="tile-label-row">{t("views.dashboard.openTasks")} <SquareKanban size={16} /></div>
      {summary.loading ? <Skeleton w={64} h={28} /> : !k?.available || open == null ? (
        <><div className="tile-num muted">—</div><div className="tile-ctx" title={k?.error ?? summary.error?.message}>{t("views.sourceUnavailable")}</div></>
      ) : (
        <>
          <div className="tile-num"><Num v={open} /></div>
          <div className="tile-ctx">{k.total === 0 ? t("views.dashboard.noTasksDb") : t("views.dashboard.blocked", { n: blocked })}</div>
        </>
      )}
    </a>
  );
}
