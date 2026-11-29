// Agent detail drawer (spec 5.10). Opened anywhere via ?agent=<profile> (Dashboard, Agents,
// Office, Activity). Mounted once in App so every view shares it.
import { Box, Brain } from "lucide-react";
import { endpoints, useApi } from "../../api/client";
import type { Session } from "../../api/types";
import { officeBadge, sessionDescription, sessionStart, toolBadge } from "../../lib/derive";
import { href, setParams, useRoute } from "../../lib/router";
import { useTeam, type TeamMember } from "../../lib/team";
import { absolute, duration, toDate, useNow } from "../../lib/time";
import { CLAUDE_ID, identity } from "../../theme/agents";
import { CronRows } from "../CronList";
import { MemoryBlock, splitEntries } from "../MemoryBlock";
import { Drawer } from "../ui/Drawer";
import { PixelAvatar } from "../ui/PixelAvatar";
import { CopyButton, EmptyState, RelTime, Skeleton } from "../ui/States";
import { StatusBadge } from "../ui/StatusBadge";
import { t, type TKey } from "../../i18n";

// Keys only: translated when the drawer renders (t() at module load would freeze the startup locale).
const TABS: { id: string; labelKey: TKey }[] = [
  { id: "overview", labelKey: "views.drawer.tab.overview" }, { id: "sessions", labelKey: "views.drawer.tab.sessions" }, { id: "cron", labelKey: "views.drawer.tab.cron" },
  { id: "skills", labelKey: "views.drawer.tab.skills" }, { id: "memory", labelKey: "views.drawer.tab.memory" },
];
const UNCATEGORIZED = "uncategorized";

function Cell({ v, l }: { v: React.ReactNode; l: string }) {
  const na = v == null;
  return <div className="stat-cell"><div className={`v${na ? " na" : ""}`}>{na ? t("views.na") : v}</div><div className="l">{l}</div></div>;
}

export function AgentDrawerHost() {
  const { params } = useRoute();
  const id = params.get("agent");
  if (!id) return null;
  return <AgentDrawerInner id={id} tab={params.get("tab") ?? "overview"} />;
}

function AgentDrawerInner({ id, tab }: { id: string; tab: string }) {
  const team = useTeam(id ? 5_000 : 30_000);
  const now = useNow(10_000);
  const close = () => setParams({ agent: null, tab: null });

  if (id === CLAUDE_ID) {
    const tool = team.tool;
    return (
      <Drawer open onClose={close} title="Claude Code CLI" subtitle={t("views.drawer.codingTool")}
        avatar={<PixelAvatar id={CLAUDE_ID} size={32} />}>
        <div className="section">
          <div className="row">
            {tool ? <StatusBadge status={toolBadge(tool.state)} /> : <StatusBadge status="unknown" />}
            <span className="tool-tag">{t("views.toolTag")}</span>
          </div>
          <dl className="kv">
            <dt>{t("views.drawer.stateApi")}</dt><dd className="mono-12">{tool?.state ?? t("views.na")}</dd>
            <dt>{t("views.livePs")}</dt><dd className="tabular">{tool?.process_count ?? t("views.na")}</dd>
            <dt>{t("views.pids")}</dt><dd className="mono-12">{tool?.pids.length ? tool.pids.join(", ") : "—"}</dd>
            <dt>{t("views.drawer.detail")}</dt><dd>{tool?.detail ?? t("views.na")}</dd>
            <dt>{t("views.drawer.version")}</dt><dd className="muted">{t("views.na")}</dd>
            <dt>{t("views.drawer.auth")}</dt><dd className="muted">{t("views.na")}</dd>
            <dt>{t("views.invokedBy")}</dt><dd className="muted">{t("views.na")}</dd>
            <dt>{t("views.drawer.source")}</dt><dd className="mono-12 muted">{team.tools.data?.source ?? "—"}</dd>
          </dl>
          <p className="xs muted">{t("views.drawer.toolNoteBefore")} <code className="inline-code">claude -p</code> {t("views.drawer.toolNoteAfter")}</p>
        </div>
        <a className="btn btn-secondary" style={{ alignSelf: "flex-start" }} href={href("office", { focus: CLAUDE_ID })}><Box size={14} /> {t("views.openIn3d")}</a>
      </Drawer>
    );
  }

  const m = team.members.find((x) => x.id === id);
  const ident = identity(id);
  if (!m) {
    return (
      <Drawer open onClose={close} title={ident.displayName} subtitle={id}>
        {team.loading ? <Skeleton h={200} /> : <EmptyState title={t("views.drawer.profileNotFound")} body={t("views.drawer.profileNotListed", { id })} />}
      </Drawer>
    );
  }

  return (
    <Drawer open onClose={close} title={ident.displayName} subtitle={`${ident.role} · ${id}`}
      avatar={<PixelAvatar id={id} size={32} offline={m.office?.state === "offline"} />}
      tabs={TABS.map((x) => ({ id: x.id, label: t(x.labelKey) }))} tab={tab} onTab={(next) => setParams({ tab: next === "overview" ? null : next }, true)}>
      {tab === "overview" && <Overview m={m} now={now} />}
      {tab === "sessions" && <Sessions m={m} />}
      {tab === "cron" && (
        <div className="card" style={{ overflow: "hidden" }}>
          {m.jobs.length ? <CronRows jobs={m.jobs} now={now} />
            : <EmptyState title={t("views.drawer.noCronJobs", { name: ident.displayName })} body={<>{t("views.createOneWith")} <code className="inline-code">hermes -p {id} cron</code>.</>} />}
        </div>
      )}
      {tab === "skills" && <SkillsTab id={id} />}
      {tab === "memory" && <MemoryTab id={id} />}
    </Drawer>
  );
}

function Overview({ m, now }: { m: TeamMember; now: number }) {
  const skills = useApi(endpoints.skills(m.id), 300_000);
  const mem = useApi(endpoints.memory(m.id), 300_000);
  const o = m.office;
  const task = o?.current_task;
  return (
    <>
      <div className="section">
        <div className="row" style={{ flexWrap: "wrap" }}>
          <StatusBadge status={officeBadge(o?.state)} title={o?.state_reason} />
          <span className="sm secondary">{o?.state_reason ?? t("views.drawer.stateNa")}</span>
        </div>
        <dl className="kv">
          <dt>{t("views.drawer.profileNameApi")}</dt><dd>{m.agent?.display_name ?? t("views.na")}</dd>
          <dt>{t("views.drawer.model")}</dt><dd>{m.model ? <><span className="mono-12">{m.model}</span> <span className="xs muted">{t("views.drawer.latestSessionParen")}</span></> : <span className="muted">{t("views.na")}</span>}</dd>
          <dt>{t("views.drawer.provider")}</dt><dd className="muted">{t("views.na")}</dd>
          <dt>{t("views.drawer.currentTask")}</dt><dd>{task ? <>#{String(task.id)} {task.title ?? ""}</> : <span className="muted">{t("views.na")}</span>}</dd>
          <dt>{t("views.drawer.lastActivity")}</dt><dd>{o?.last_activity ? <>{o.last_activity} · </> : null}{o?.last_activity_at || m.lastActive ? <RelTime t={o?.last_activity_at ?? m.lastActive} now={now} /> : <span className="muted">{t("views.na")}</span>}</dd>
          <dt>{t("views.gateway")}</dt><dd>{m.agent ? <>{m.agent.status}{m.agent.gateway_pid ? <span className="mono-12 muted">{t("views.drawer.pid", { pid: m.agent.gateway_pid })}</span> : null}</> : <span className="muted">{t("views.na")}</span>}</dd>
          <dt>{t("views.drawer.liveLeases")}</dt><dd className="tabular">{o?.session_leases.available ? t("views.drawer.leasesOf", { live: o.session_leases.live_count ?? 0, total: o.session_leases.total ?? 0 }) : t("views.na")}</dd>
          <dt>{t("views.drawer.profilePath")}</dt><dd className="row" style={{ gap: 4 }}><span className="mono-12">{m.agent?.home ?? t("views.na")}</span>{m.agent?.home && <CopyButton text={m.agent.home} label={t("views.drawer.copyPath")} />}</dd>
        </dl>
      </div>
      <div className="section">
        <div className="eyebrow">{t("views.drawer.stats")}</div>
        <div className="stat-grid">
          <Cell v={m.sessionTotal} l={t("views.drawer.totalSessions")} />
          <Cell v={m.today ? `${m.today.n}${m.today.exact ? "" : "+"}` : null} l={t("views.sessionsToday")} />
          <Cell v={m.jobs.length} l={t("views.cronJobs")} />
          <Cell v={<span style={{ color: m.failingJobs ? "var(--outcome-failed)" : undefined }}>{m.failingJobs}</span>} l={t("views.drawer.failingCrons")} />
          <Cell v={skills.data?.count} l={t("views.skills")} />
          <Cell v={mem.data ? (mem.data.memory.exists ? `${(mem.data.memory.size_bytes ?? 0).toLocaleString()} B` : t("views.drawer.missing")) : null} l={t("views.drawer.memorySize")} />
        </div>
      </div>
      <div className="row">
        <a className="btn btn-secondary" href={href("office", { focus: m.id })}><Box size={14} /> {t("views.openIn3d")}</a>
        <a className="btn btn-secondary" href={href("memory", { profile: m.id })}><Brain size={14} /> {t("views.drawer.openMemory")}</a>
      </div>
    </>
  );
}

function Sessions({ m }: { m: TeamMember }) {
  if (!m.sessions.length) {
    return (
      <div className="empty">
        <div style={{ position: "relative" }}>
          <PixelAvatar id={m.id} size={64} tile={false} grayscale={0.5} />
          <span className="muted" style={{ position: "absolute", right: -14, top: 6, fontSize: 8 }}>z</span>
          <span className="muted" style={{ position: "absolute", right: -22, top: -4, fontSize: 10 }}>z</span>
          <span className="muted" style={{ position: "absolute", right: -32, top: -16, fontSize: 12 }}>z</span>
        </div>
        <div className="empty-title">{t("views.noSessionsYet")}</div>
        <div className="empty-body">{t("views.drawer.noSessionsBody", { name: m.ident.displayName })} <code className="inline-code">hermes -p {m.id} chat</code>.</div>
      </div>
    );
  }
  return (
    <div>
      <div className="xs muted" style={{ marginBottom: 8 }}>{t("views.drawer.lastNOf", { n: Math.min(20, m.sessions.length), total: m.sessionTotal ?? m.sessions.length })}</div>
      {m.sessions.slice(0, 20).map((s: Session) => {
        const st = sessionStart(s), en = toDate(s.ended_at_iso);
        return (
          <div key={s.id} className="list-row">
            <span className="tabular" style={{ width: 118, flexShrink: 0 }}>{absolute(st)}</span>
            <span className="xs muted tabular" style={{ width: 56, flexShrink: 0 }}>{en && st ? duration(en.getTime() - st.getTime()) : t("views.drawer.open")}</span>
            <span className="truncate" style={{ flex: 1 }} title={sessionDescription(s)}>{sessionDescription(s)}</span>
            <span className="xs muted tabular" title={t("views.drawer.messages")}>{t("views.drawer.msgCount", { n: s.message_count ?? "—" })}</span>
          </div>
        );
      })}
    </div>
  );
}

export function SkillsTab({ id }: { id: string }) {
  const r = useApi(endpoints.skills(id), 300_000);
  if (r.loading) return <Skeleton h={120} />;
  if (r.error) return <p className="sm" style={{ color: "var(--outcome-failed)" }}>{r.error.message}</p>;
  const skills = r.data?.skills ?? [];
  if (!skills.length) return <EmptyState title={t("views.noSkills")} foot={r.data?.source} />;
  const groups = new Map<string, typeof skills>();
  skills.forEach((s) => { const k = s.category ?? UNCATEGORIZED; groups.set(k, [...(groups.get(k) ?? []), s]); });
  return (
    <>
      {[...groups.entries()].map(([cat, list]) => (
        <div key={cat} className="skill-group">
          <div className="eyebrow">{cat === UNCATEGORIZED ? t("views.uncategorized") : cat} · {list.length}</div>
          <div className="chips">{list.map((s) => <span key={s.dir} className="chip" title={s.description ?? undefined}>{s.name}</span>)}</div>
        </div>
      ))}
    </>
  );
}

function MemoryTab({ id }: { id: string }) {
  const r = useApi(endpoints.memory(id), 300_000);
  if (r.loading) return <Skeleton h={160} />;
  const mem = r.data?.memory;
  return (
    <>
      {!mem?.exists ? (
        <EmptyState title={t("views.noMemoryFor", { name: identity(id).displayName })} body={<>{t("views.expectedAt")} <code className="inline-code">{mem?.source}</code>.</>} />
      ) : mem.content == null ? (
        <p className="sm" style={{ color: "var(--outcome-failed)" }}>{mem.error ?? t("views.drawer.contentNotReturned")}</p>
      ) : (
        <>
          {mem.identical_to_default && <StatusBadge status="reviewing" label={t("views.clonedFromDefault")} />}
          <MemoryBlock path={mem.source} content={mem.content} entries maxEntries={3} sizeBytes={mem.size_bytes} />
          <span className="xs muted">{t("views.drawer.showingEntries", { n: Math.min(3, splitEntries(mem.content).length), total: splitEntries(mem.content).length })}</span>
        </>
      )}
      <a className="btn btn-secondary" style={{ alignSelf: "flex-start" }} href={href("memory", { profile: id })}><Brain size={14} /> {t("views.drawer.openMemoryView")}</a>
    </>
  );
}

