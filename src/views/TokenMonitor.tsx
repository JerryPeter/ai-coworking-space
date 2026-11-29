// Token Monitor (t_4c63386c): Hermes token/cost usage from every profile's state.db + OpenCode status.
// Data: GET /api/usage/summary?days=30 (api/sources/usage.py) and GET /api/agents/tools (OpenCode state).
// total tokens = input + output; cache read/write tokens are shown as context, never added in.
// Limit panel (t_dfd5eafd): GET /api/usage/limits — account-level rate-limit windows (NOT token
// totals) from `hermes usage --json`. (t_25361e25: OpenCode limit card removed — no readable data.)
import { Coins, MessageSquare, Zap } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { endpoints, refetch, useApi } from "../api/client";
import type { ToolState, UsageBucket, UsageLimitWindow } from "../api/types";
import { EmptyState, ErrorPanel, Skeleton } from "../components/ui/States";
import { StatusBadge, type BadgeStatus } from "../components/ui/StatusBadge";
import { hasKey, t } from "../i18n";
import { usePageSubtitle } from "../lib/subtitle";
import { color, identity } from "../theme/agents";

const EXPENSIVE_USD = 10; // a row/day at or above this is highlighted as expensive
const MOBILE_PX = 780;
const WARN_PCT = 70; // used% at/above this turns the limit bar yellow
const DANGER_PCT = 90; // used% at/above this turns the limit bar red

const nf = new Intl.NumberFormat("en-US");
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return nf.format(n);
}
const fmtUsd = (v: number) => `$${v.toFixed(2)}`;

/** Server-sent stable code (e.g. usage/limits `unavailable_code`) -> translated text when the dictionary
 *  knows it, else the server's raw (English) text. */
function codeText(code: string | null | undefined, fallback: string | null | undefined): string | undefined {
  const key = code ? `insights.code.${code}` : "";
  if (code && hasKey(key)) return t(key);
  return fallback ?? undefined;
}

function Cost({ v }: { v: number }) {
  const hot = v >= EXPENSIVE_USD;
  return (
    <span
      className="tabular"
      title={hot ? `≥ $${EXPENSIVE_USD}` : undefined}
      style={hot ? { color: "var(--outcome-failed)", background: "var(--outcome-failed-subtle)", borderRadius: 4, padding: "0 4px", fontWeight: 600 } : undefined}
    >
      {fmtUsd(v)}
    </span>
  );
}

function useIsMobile() {
  const [m, setM] = useState(() => window.innerWidth <= MOBILE_PX);
  useEffect(() => {
    const on = () => setM(window.innerWidth <= MOBILE_PX);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return m;
}

/** "2h 58m left" for short waits, "4d 16h left" once it crosses a day. */
function fmtResetIn(iso: string | null, nowMs: number): string {
  if (!iso) return "—";
  const ms = new Date(iso).getTime() - nowMs;
  if (!Number.isFinite(ms)) return "—";
  if (ms <= 0) return t("insights.tokens.resetSoon");
  const totalMin = Math.round(ms / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return t("insights.tokens.resetDaysHours", { days, hours });
  if (hours > 0) return t("insights.tokens.resetHoursMins", { hours, mins });
  return t("insights.tokens.resetMins", { mins });
}

function barFillClass(usedPercent: number): string {
  if (usedPercent >= DANGER_PCT) return "limit-bar-fill limit-bar-danger";
  if (usedPercent >= WARN_PCT) return "limit-bar-fill limit-bar-warn";
  return "limit-bar-fill";
}

function ClaudeLimitWindow({ w, nowMs }: { w: UsageLimitWindow; nowMs: number }) {
  const used = w.used_percent ?? 0;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span style={{ fontWeight: 600 }}>{w.label}</span>
        <span className="tabular xs muted">{t("insights.tokens.usedPct", { pct: used })}</span>
      </div>
      <div className="limit-bar" role="progressbar" aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} aria-label={w.label}>
        <div className={barFillClass(used)} style={{ width: `${Math.min(100, Math.max(0, used))}%` }} />
      </div>
      <div className="xs muted">
        {t("insights.tokens.remainingReset", { pct: w.remaining_percent, reset: fmtResetIn(w.resets_at, nowMs) })}
      </div>
    </div>
  );
}

function UsageLimitsPanel() {
  const limits = useApi(endpoints.usageLimits, 60_000);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const l = limits.data;
  // `unavailable_code` is additive in the API (not yet in api/types.ts), hence the widened type.
  const claude = l?.claude as (NonNullable<typeof l>["claude"] & { unavailable_code?: string | null }) | undefined;

  return (
    <section className="section" aria-label={t("insights.tokens.limits")}>
      <div className="eyebrow">{t("insights.tokens.limits")}</div>
      <div className="dash-cols" style={{ gridTemplateColumns: "1fr" }}>
        <div className="card">
          <div className="card-head"><span className="card-title">Claude (Anthropic)</span></div>
          <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {limits.loading ? (
              <Skeleton h={80} />
            ) : !claude?.available ? (
              <EmptyState
                title={t("insights.tokens.limitsUnavailable")}
                body={codeText(claude?.unavailable_code, claude?.unavailable_reason) ?? limits.error?.message ?? undefined}
              />
            ) : (
              claude.windows.map((w) => <ClaudeLimitWindow key={w.label} w={w} nowMs={nowMs} />)
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function TokenTile({ label, b, loading }: { label: string; b?: UsageBucket; loading: boolean }) {
  return (
    <div className="card tile">
      <div className="tile-label-row">{label} <Zap size={16} /></div>
      {loading ? <Skeleton w={80} h={28} /> : !b ? <div className="tile-num muted">—</div> : (
        <div className="tile-num" title={t("insights.tokens.tokenCountTitle", { n: nf.format(b.total_tokens) })}>{fmtTokens(b.total_tokens)}</div>
      )}
      {b && (
        <div className="tile-ctx">
          {t("insights.tokens.tileCtx", { in: fmtTokens(b.input_tokens), out: fmtTokens(b.output_tokens), sessions: b.sessions, cost: fmtUsd(b.cost_usd) })}
        </div>
      )}
      {b && (
        <div className="tile-ctx" title={t("insights.tokens.tileCacheTitle")}>
          {t("insights.tokens.tileCache", { read: fmtTokens(b.cache_read_tokens), write: fmtTokens(b.cache_write_tokens) })}
        </div>
      )}
    </div>
  );
}

type Row = UsageBucket & { key: string };

function UsageTable({ rows, head, renderName }: { rows: Row[]; head: string; renderName: (k: string) => ReactNode }) {
  if (!rows.length) return <EmptyState title={t("insights.tokens.noSessions")} />;
  return (
    <div style={{ overflowX: "auto" }}>
      <table className="simple">
        <thead>
          <tr>
            <th>{head}</th>
            <th style={{ textAlign: "right" }}>{t("insights.tokens.colSessions")}</th>
            <th style={{ textAlign: "right" }}>{t("insights.tokens.colTokens")}</th>
            <th style={{ textAlign: "right" }}>{t("insights.tokens.colCost")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td>{renderName(r.key)}</td>
              <td className="tabular" style={{ textAlign: "right" }}>{r.sessions}</td>
              <td className="tabular" style={{ textAlign: "right" }} title={t("insights.tokens.inOut", { in: nf.format(r.input_tokens), out: nf.format(r.output_tokens) })}>{fmtTokens(r.total_tokens)}</td>
              <td style={{ textAlign: "right" }}><Cost v={r.cost_usd} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TOOL_BADGE: Record<ToolState, BadgeStatus> = {
  working: "working", idle: "idle", standby: "idle", offline: "offline", unknown: "unknown",
};

export default function TokenMonitor() {
  const usage = useApi(endpoints.usage, 60_000);
  const tools = useApi(endpoints.tools, 30_000);
  const mobile = useIsMobile();
  const [tab, setTab] = useState<"model" | "agent">("model");
  const d = usage.data;
  usePageSubtitle(d ? t("insights.tokens.subtitle", { days: d.window_days, tz: d.timezone ?? t("insights.tokens.localTz") }) : null);

  if (usage.error && !d) {
    return <ErrorPanel what={t("insights.tokens.errorWhat")} error={usage.error} onRetry={() => refetch(endpoints.usage)} />;
  }

  const tot = d?.totals;
  const windowDays = d?.window_days ?? 30;
  const modelRows: Row[] = (d?.by_model ?? []).map((r) => ({ ...r, key: r.model }));
  const agentRows: Row[] = (d?.by_profile ?? []).map((r) => ({ ...r, key: r.profile }));
  const oc = tools.data?.tools.find((x) => x.name === "OpenCode");
  const days = d?.daily ?? [];
  const maxTok = Math.max(1, ...days.map((x) => x.total_tokens));
  const brokenProfiles = (d?.profiles ?? []).filter((p) => !p.available);

  const byModel = (
    <div className="card" style={{ overflow: "hidden", minWidth: 0, alignSelf: mobile ? undefined : "start" }}>
      <div className="card-head"><span className="card-title">{t("insights.tokens.byModel")}</span><span className="count-pill">{modelRows.length}</span></div>
      <div className="card-body">
        {usage.loading ? <Skeleton h={160} /> : <UsageTable rows={modelRows} head={t("insights.tokens.colModel")} renderName={(k) => <span className="mono-12">{k}</span>} />}
      </div>
    </div>
  );
  const byAgent = (
    <div className="card" style={{ overflow: "hidden", minWidth: 0, alignSelf: mobile ? undefined : "start" }}>
      <div className="card-head"><span className="card-title">{t("insights.tokens.byAgent")}</span><span className="count-pill">{agentRows.length}</span></div>
      <div className="card-body">
        {usage.loading ? <Skeleton h={160} /> : (
          <UsageTable rows={agentRows} head={t("insights.tokens.colAgent")} renderName={(k) => (
            <span className="row"><span className="dot" style={{ background: color(k) }} />{identity(k).shortName}</span>
          )} />
        )}
      </div>
    </div>
  );

  return (
    <div className="stack">
      <UsageLimitsPanel />

      {/* Part 1: Hermes overview */}
      <section className="section" aria-label={t("insights.tokens.overviewAria")}>
        <div className="eyebrow">{t("insights.tokens.overview")}</div>
        <div className="tiles tm-tiles">
          <TokenTile label={t("insights.tokens.tokensToday")} b={tot?.today} loading={usage.loading} />
          <TokenTile label={t("insights.tokens.tokens7d")} b={tot?.last_7_days} loading={usage.loading} />
          <TokenTile label={t("insights.tokens.tokensNd", { days: windowDays })} b={tot?.window} loading={usage.loading} />
          <div className="card tile">
            <div className="tile-label-row">{t("insights.tokens.costEstimate", { days: windowDays })} <Coins size={16} /></div>
            {usage.loading ? <Skeleton w={80} h={28} /> : <div className="tile-num">{tot ? fmtUsd(tot.window.cost_usd) : "—"}</div>}
            {tot && <div className="tile-ctx">{t("insights.tokens.costTodayWeek", { today: fmtUsd(tot.today.cost_usd), week: fmtUsd(tot.last_7_days.cost_usd) })}</div>}
            {tot && <div className="tile-ctx">{t("insights.tokens.costAllTime", { cost: fmtUsd(tot.all_time.cost_usd), sessions: tot.all_time.sessions })}</div>}
          </div>
          <div className="card tile">
            <div className="tile-label-row">{t("insights.tokens.activeSessions")} <MessageSquare size={16} /></div>
            {usage.loading ? <Skeleton w={48} h={28} /> : <div className="tile-num">{d ? d.active_sessions : "—"}<span className="unit">{t("insights.tokens.sessionsUnit")}</span></div>}
            <div className="tile-ctx">{t("insights.tokens.activeSessionsCtx")}</div>
          </div>
        </div>
        {brokenProfiles.length > 0 && (
          <div className="xs" style={{ color: "var(--outcome-failed)" }}>
            {t("insights.tokens.stateDbUnreadable", { list: brokenProfiles.map((p) => `${p.profile} (${p.error})`).join(", ") })}
          </div>
        )}
      </section>

      {/* Part 2: breakdown */}
      <section className="section" aria-label={t("insights.tokens.breakdownAria")}>
        <div className="eyebrow">{t("insights.tokens.breakdown", { days: windowDays })}</div>
        {mobile ? (
          <>
            <div className="team-filter-bar" role="tablist" aria-label={t("insights.tokens.breakdownAria")}>
              {(["model", "agent"] as const).map((k) => (
                <button key={k} type="button" role="tab" aria-selected={tab === k}
                  className={`team-filter-btn${tab === k ? " active" : ""}`} onClick={() => setTab(k)}>
                  {k === "model" ? t("insights.tokens.byModel") : t("insights.tokens.byAgent")}
                </button>
              ))}
            </div>
            {tab === "model" ? byModel : byAgent}
          </>
        ) : (
          <div className="dash-cols" style={{ gridTemplateColumns: "1fr 1fr" }}>{byModel}{byAgent}</div>
        )}
      </section>

      {/* Part 3: OpenCode */}
      <section className="section" aria-label="OpenCode">
        <div className="eyebrow">OpenCode</div>
        <div className="card" style={{ maxWidth: 560 }}>
          <div className="card-head">
            <span className="card-title">OpenCode</span>
            <span style={{ marginLeft: "auto" }}>
              {tools.loading ? <Skeleton w={72} h={20} /> : oc
                ? <StatusBadge status={TOOL_BADGE[oc.state]} label={oc.state === "standby" ? t("insights.tokens.standby") : undefined} title={oc.detail ?? undefined} />
                : <StatusBadge status="unknown" title={tools.error?.message ?? t("insights.tokens.ocNotInTools")} />}
            </span>
          </div>
          <div className="card-body">
            <div className="stat-grid" style={mobile ? { gridTemplateColumns: "1fr" } : undefined}>
              <div className="stat-cell">
                <div className="l">{t("insights.tokens.activeModel")}</div>
                {d?.opencode.available
                  ? <div className="v mono-12" style={{ wordBreak: "break-all" }}>{d.opencode.provider} / {d.opencode.model}</div>
                  : <div className="v na" title={d?.opencode.error ?? undefined}>{t("insights.tokens.notAvailable")}</div>}
              </div>
              <div className="stat-cell">
                <div className="l">{t("insights.tokens.provider")}</div>
                {d?.opencode.provider ? <div className="v mono-12">{d.opencode.provider}</div> : <div className="v na">{t("insights.tokens.notAvailable")}</div>}
              </div>
              <div className="stat-cell">
                <div className="l">{t("insights.tokens.colCost")}</div>
                <div className="v na">{t("insights.tokens.notAvailable")}</div>
              </div>
            </div>
            <div className="xs muted" style={{ marginTop: 8 }}>
              {t("insights.tokens.ocFootnote")}
            </div>
          </div>
        </div>
      </section>

      {/* Part 4: daily trend */}
      <section className="section" aria-label={t("insights.tokens.dailyAria")}>
        <div className="eyebrow">{t("insights.tokens.daily", { n: days.length })}</div>
        <div className="card">
          <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {usage.loading ? <Skeleton h={240} /> : days.slice().reverse().map((x) => (
              <div key={x.date} className="row xs" title={t("insights.tokens.dailyRowTitle", { sessions: x.sessions, in: nf.format(x.input_tokens), out: nf.format(x.output_tokens) })}>
                <span className="tabular muted" style={{ width: 44, flexShrink: 0 }}>{x.date.slice(5)}</span>
                <div style={{ flex: 1, height: 10, background: "var(--bg-surface-hover)", borderRadius: 4, overflow: "hidden" }}>
                  <div style={{ width: `${(x.total_tokens / maxTok) * 100}%`, height: "100%", background: x.cost_usd >= EXPENSIVE_USD ? "var(--outcome-failed)" : "var(--accent-secondary)" }} />
                </div>
                <span className="tabular" style={{ width: 64, textAlign: "right", flexShrink: 0 }}>{fmtTokens(x.total_tokens)}</span>
                <span style={{ width: 64, textAlign: "right", flexShrink: 0 }}><Cost v={x.cost_usd} /></span>
              </div>
            ))}
          </div>
        </div>
        <div className="xs muted">
          {t("insights.tokens.footnote", { usd: EXPENSIVE_USD })}
        </div>
      </section>
    </div>
  );
}
