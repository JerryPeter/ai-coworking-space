// Token Monitor (t_4c63386c): Hermes token/cost usage from every profile's state.db + local CLI engine usage.
// Data: GET /api/usage/summary?days=30 (api/sources/usage.py) and GET /api/usage/cli?days=30
// (api/sources/cli_usage.py: per-engine cards, daily chart by engine, per-model table; t_8e7d1ef2).
// total tokens = input + output; cache read/write tokens are shown as context, never added in.
// Account limits (rev1 t_8e7d1ef2): GET /api/usage/accounts — every provider account's limit windows, account name
// and which engines/agents use it (replaces the old single-Claude panel fed by /api/usage/limits).
// rev3: per-card "updated X min ago" + manual Refresh button (POST /api/usage/accounts/refresh, backend rate limit
// 1x / 5 min per provider); Antigravity is cached 30 min server-side because each fetch runs `agy -p /usage`.
import { Clock, Coins, MessageSquare, RefreshCw, Zap } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { ApiError, apiPost, endpoints, refetch, setData, useApi, type ApiState } from "../api/client";
import type {
  AccountLimits, AccountLimitWindow, AccountStatus, AccountUser, CliUsage, CliUsageEngine, EngineStatus, UsageAccounts,
  UsageBucket,
} from "../api/types";
import { EngineGlyph, engineBadge } from "../components/agents/AgentCard";
import { EmptyState, ErrorPanel, Skeleton } from "../components/ui/States";
import { StatusBadge } from "../components/ui/StatusBadge";
import { fmtDate, hasKey, t, type TKey } from "../i18n";
import { usePageSubtitle } from "../lib/subtitle";
import { absolute, useNow } from "../lib/time";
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

/** Cost cell. `estimate` = API-equivalent estimate of a subscription plan (not billed per token): never the
 *  red "expensive" highlight, which is meant for real per-token spend. */
function Cost({ v, estimate }: { v: number; estimate?: boolean }) {
  const hot = !estimate && v >= EXPENSIVE_USD;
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

function barFillClass(usedPercent: number): string {
  if (usedPercent >= DANGER_PCT) return "limit-bar-fill limit-bar-danger";
  if (usedPercent >= WARN_PCT) return "limit-bar-fill limit-bar-warn";
  return "limit-bar-fill";
}

// ---- Account limits (rev1 t_8e7d1ef2): GET /api/usage/accounts — one card per provider account (replaces the
// old single Claude limits panel). Bar = USED percent (green < 70, yellow 70–89, red ≥ 90, same classes as before);
// the text under it says what is LEFT. A 5-hour window is "5-hour session", never "daily".
const ACCT_GRID = { gridTemplateColumns: "repeat(auto-fill, minmax(min(380px, 100%), 1fr))" };
const PROFILE_CHIPS = 3; // profile chips shown per role before "+N"
// English category names = the labels providers commonly send ("Weekly", "Monthly", "Rolling window").
const EN_CATEGORY: Record<AccountLimitWindow["category"], string> = {
  session_5h: "5-hour session", rolling: "Rolling window", daily: "Daily", weekly: "Weekly", monthly: "Monthly",
  credits: "Credits", other: "Limit",
};
const STATUS_COLOR: Record<AccountStatus, string> = {
  ok: "var(--outcome-success)", warning: "var(--outcome-running)", exhausted: "var(--outcome-failed)",
  unavailable: "var(--text-muted)", unknown: "var(--text-muted)",
};

function fmtDur(ms: number): string {
  const totalMin = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return t("insights.accounts.durDaysHours", { days, hours });
  if (hours > 0) return t("insights.accounts.durHoursMins", { hours, mins });
  return t("insights.accounts.durMins", { mins });
}

/** "reset dalam 2j 15m · Rab, 3 Des 02.10 WIB" (browser timezone, short zone name). */
function resetText(iso: string | null, nowMs: number): string {
  if (!iso) return t("insights.accounts.noReset");
  const d = new Date(iso);
  const ms = d.getTime() - nowMs;
  if (!Number.isFinite(ms)) return t("insights.accounts.noReset");
  if (ms <= 0) return t("insights.accounts.resetSoon");
  const date = fmtDate(d, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
  return t("insights.accounts.resetIn", { in: fmtDur(ms), date });
}

// Engine status + "time ago" in this page's own dictionary: the shared common.status.* / common.time.* strings
// stay English on the id locale, so the Token Monitor cards translate them here (rev2 t_8e7d1ef2).
const ENGINE_STATUS_KEY: Record<EngineStatus, TKey> = {
  working: "insights.cli.status.working", idle: "insights.cli.status.idle",
  offline: "insights.cli.status.offline", unknown: "insights.cli.status.unknown",
};
const engineStatusLabel = (s: EngineStatus) => t(ENGINE_STATUS_KEY[s] ?? "insights.cli.status.unknown");

/** "12h ago" / "12 jam lalu" (minutes < 1 h, hours < 1 day, then days). */
function agoText(iso: string, nowMs: number): string {
  const ms = nowMs - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "—";
  const s = Math.max(0, ms / 1000);
  if (s < 60) return t("insights.cli.ago.justNow");
  if (s < 3600) return t("insights.cli.ago.mins", { n: Math.round(s / 60) });
  if (s < 86400) return t("insights.cli.ago.hours", { n: Math.floor(s / 3600) });
  return t("insights.cli.ago.days", { n: Math.floor(s / 86400) });
}

function AgoTime({ iso }: { iso: string }) {
  const now = useNow(60_000);
  return <time className="tabular" dateTime={iso} title={absolute(iso)}>{agoText(iso, now)}</time>;
}

/** Scroll to another card on this page (hash routing owns location.hash, so no href anchors). */
function jumpTo(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.add("acct-flash");
  window.setTimeout(() => el.classList.remove("acct-flash"), 1600);
}

function AccountBadge({ status }: { status: AccountStatus }) {
  const c = STATUS_COLOR[status];
  const solid = status === "exhausted";
  return (
    <span className="badge" style={{ color: solid ? "#fff" : c, background: solid ? c : `color-mix(in srgb, ${c} 14%, transparent)`, fontWeight: solid ? 700 : 500 }}>
      {!solid && <span className="badge-dot" />}
      {solid ? t("insights.accounts.exhaustedBadge") : t(`insights.accounts.status.${status}` as TKey)}
    </span>
  );
}

function LimitWindowRow({ w, nowMs }: { w: AccountLimitWindow; nowMs: number }) {
  const used = w.used_percent ?? 0;
  const title = t(`insights.accounts.cat.${w.category}` as TKey);
  // The provider's own label is shown next to the category unless it says the same thing.
  const sameLabel = [title, EN_CATEGORY[w.category]].some((x) => x.toLowerCase() === w.label.toLowerCase());
  const full = used >= 100;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
      <div className="row" style={{ justifyContent: "space-between", gap: 8, minWidth: 0 }}>
        <span style={{ fontWeight: 600, minWidth: 0 }} className="truncate" title={w.label}>
          {title}{!sameLabel && <span className="xs muted" style={{ fontWeight: 400 }}> · {w.label}</span>}
        </span>
        {full ? <AccountBadge status="exhausted" /> : <span className="tabular xs muted" style={{ flexShrink: 0 }}>{t("insights.tokens.usedPct", { pct: used })}</span>}
      </div>
      <div className="limit-bar" role="progressbar" aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} aria-label={`${title} (${w.label})`}>
        <div className={barFillClass(used)} style={{ width: `${Math.min(100, Math.max(0, used))}%` }} />
      </div>
      <div className="xs muted">
        <span className="tabular" style={{ fontWeight: 600, color: full ? "var(--outcome-failed)" : "var(--text-secondary)" }}>
          {t("insights.accounts.remaining", { pct: w.remaining_percent ?? "—" })}
        </span>
        {" · "}{resetText(w.resets_at, nowMs)}
      </div>
      {w.detail && (w.category === "daily" || w.category === "credits" || w.category === "other") && (
        <div className="xs muted truncate" title={w.detail}>{w.detail}</div>
      )}
    </div>
  );
}

function UserChips({ users }: { users: AccountUser[] }) {
  const tools = users.filter((u) => u.kind !== "profile");
  const prof = (role: AccountUser["role"]) => users.filter((u) => u.kind === "profile" && u.role === role);
  const group = (list: AccountUser[]) => {
    if (!list.length) return null;
    const shown = list.slice(0, PROFILE_CHIPS);
    const rest = list.slice(PROFILE_CHIPS);
    return (
      <>
        {shown.map((u) => (
          <span key={`${u.role}:${u.id}`} className="meta-chip row" style={{ gap: 4, fontFamily: "inherit" }} title={u.id}>
            <span className="dot" style={{ background: color(u.id) }} />{identity(u.id).shortName}
          </span>
        ))}
        {rest.length > 0 && (
          <span className="meta-chip muted" style={{ fontFamily: "inherit" }} title={rest.map((u) => identity(u.id).shortName).join(", ")}>
            {t("insights.accounts.moreProfiles", { n: rest.length })}
          </span>
        )}
      </>
    );
  };
  const fallback = prof("fallback");
  return (
    <div className="row" style={{ flexWrap: "wrap", gap: 6, minWidth: 0 }}>
      <span className="xs muted">{t("insights.accounts.usedBy")}</span>
      {tools.map((u) => (
        <button key={`${u.kind}:${u.id}`} type="button" className="meta-chip acct-chip" onClick={() => jumpTo(`cli-usage-${u.id}`)}
          title={u.role === "fallback" ? `${u.name} (${t("insights.accounts.fallback")})` : u.name}>
          {u.name}
        </button>
      ))}
      {group(prof("primary"))}
      {fallback.length > 0 && <span className="xs muted">{t("insights.accounts.fallback")}:</span>}
      {group(fallback)}
    </div>
  );
}

function AccountName({ a }: { a: AccountLimits }) {
  const n = a.account;
  const meta = [n.org, n.billing, a.plan].filter(Boolean).join(" · ");
  return (
    <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
      {n.name_kind === "email" && n.name ? (
        <div style={{ fontWeight: 500 }} title={n.name}>{n.name}</div>
      ) : n.name_kind === "api_key_env" && n.name ? (
        <div className="mono-12" title={t("insights.accounts.apiKey", { env: n.name })}>{t("insights.accounts.apiKey", { env: n.name })}</div>
      ) : (
        <div className="xs muted" style={{ fontStyle: "italic" }}>{t("insights.accounts.noName")}</div>
      )}
      {meta && <div className="xs muted" title={meta}>{meta}</div>}
    </div>
  );
}

/** "updated X min ago" + manual Refresh of one account card. The button is disabled while the backend would answer
 *  429 (refresh_after_s as of generated_at, or Retry-After of a rejected click); a page reload never refetches. */
function AccountFreshness({ a, generatedAt, nowMs }: { a: AccountLimits; generatedAt: string; nowMs: number }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [blockedUntil, setBlockedUntil] = useState(0);
  const gen = new Date(generatedAt).getTime();
  const serverUntil = a.refresh_after_s != null && Number.isFinite(gen) ? gen + a.refresh_after_s * 1000 : 0;
  // rev4: nowMs ticks every 30 s and is captured before the first response, so on load it can be older than
  // generated_at -> a phantom wait kept the button disabled for up to 30 s. Never judge with a stale clock.
  const waitS = Math.max(0, (Math.max(serverUntil, blockedUntil) - Math.max(nowMs, Date.now())) / 1000);
  const ttlMin = Math.round(a.cache_ttl_s / 60);
  const onClick = async () => {
    setBusy(true);
    setFailed(false);
    try {
      setData(endpoints.usageAccounts, await apiPost<UsageAccounts>(endpoints.usageAccountRefresh(a.provider)));
    } catch (e) {
      const ra = e instanceof ApiError ? (e.body as { retry_after_s?: unknown } | undefined)?.retry_after_s : undefined;
      if (typeof ra === "number" && ra > 0) setBlockedUntil(Date.now() + ra * 1000);
      else setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap", borderTop: "1px solid var(--border-subtle)", paddingTop: 8 }}>
      <span className="xs muted" title={a.checked_at ? t("insights.accounts.checkedTitle", { at: absolute(a.checked_at), mins: ttlMin }) : undefined}>
        {a.checked_at ? t("insights.accounts.checked", { ago: agoText(a.checked_at, nowMs) }) : t("insights.accounts.checkedNever")}
        {failed && <> · <span style={{ color: "var(--outcome-failed)" }}>{t("insights.accounts.refreshFailed")}</span></>}
      </span>
      {a.refresh_after_s != null && (
        <button type="button" className="btn btn-text" style={{ padding: "2px 6px", fontSize: 12, gap: 4 }}
          disabled={busy || waitS > 0} onClick={() => void onClick()}
          aria-label={t("insights.accounts.refreshAria", { label: a.label })}
          title={waitS > 0 ? t("insights.accounts.refreshWait", { mins: Math.max(1, Math.ceil(waitS / 60)) }) : undefined}>
          <RefreshCw size={12} aria-hidden="true" />{busy ? t("insights.accounts.refreshing") : t("insights.accounts.refresh")}
        </button>
      )}
    </div>
  );
}

function AccountCard({ a, nowMs, generatedAt }: { a: AccountLimits; nowMs: number; generatedAt: string }) {
  const cr = a.credits;
  return (
    <div className="card acct-card" id={`account-${a.provider}`} aria-label={a.label} style={{ minWidth: 0 }}>
      <div className="card-head" style={{ alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: "1 1 160px" }}>
          <span className="card-title" style={{ overflowWrap: "anywhere" }} title={a.provider}>{a.label}</span>
          <AccountName a={a} />
        </div>
        <AccountBadge status={a.status} />
      </div>
      <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {a.used_by.length > 0 ? <UserChips users={a.used_by} /> : <div className="xs muted">{t("insights.accounts.notUsed")}</div>}
        {!a.available ? (
          <div className="xs muted">{codeText(a.unavailable_code, a.unavailable_reason) ?? t("insights.tokens.limitsUnavailable")}</div>
        ) : (
          <>
            {a.windows.map((w) => <LimitWindowRow key={`${w.category}:${w.label}`} w={w} nowMs={nowMs} />)}
            {!a.has_daily && <div className="xs muted" style={{ fontStyle: "italic" }}>{t("insights.accounts.noDaily")}</div>}
            {cr && (cr.balance_usd != null || cr.usage_usd != null) && (
              <div className="xs" style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 2 }}>
                {cr.balance_usd != null && <span style={{ fontWeight: 600 }}>{t("insights.accounts.creditBalance", { usd: fmtUsd(cr.balance_usd) })}</span>}
                {cr.usage_usd != null && <span className="muted">{t("insights.accounts.creditUsage", { usd: fmtUsd(cr.usage_usd) })}</span>}
              </div>
            )}
          </>
        )}
        {/* rev4: no usage source at all (refresh_after_s null, e.g. Command Code) = nothing is ever fetched, so no
            "never fetched" line and no Refresh button; the badge + reason already say "limit not available". */}
        {a.refresh_after_s != null && <AccountFreshness a={a} generatedAt={generatedAt} nowMs={nowMs} />}
      </div>
    </div>
  );
}

type AccountsState = ApiState<UsageAccounts>;

function AccountLimitsSection({ acc }: { acc: AccountsState }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  const d = acc.data;
  // Stale-while-revalidate: the server answered with an old (or, on its very first build, empty) snapshot while it
  // rebuilds in the background -> look again shortly. Served from the server cache, never forces a provider fetch.
  const refreshing = !!d?.refreshing;
  useEffect(() => {
    if (!refreshing) return;
    const id = window.setTimeout(() => void refetch(endpoints.usageAccounts), 15_000);
    return () => window.clearTimeout(id);
  }, [refreshing, d?.generated_at]);
  const body = (() => {
    if (acc.error && !d) return <ErrorPanel what={t("insights.accounts.errorWhat")} error={acc.error} onRetry={() => refetch(endpoints.usageAccounts)} />;
    if (!d || (d.refreshing && !d.accounts.length)) return <div className="agent-grid" style={ACCT_GRID}>{[0, 1, 2].map((i) => <Skeleton key={i} h={220} />)}</div>;
    if (!d.accounts.length) return <EmptyState title={t("insights.accounts.none")} />;
    return <div className="agent-grid acct-grid" style={ACCT_GRID}>{d.accounts.map((a) => <AccountCard key={a.provider} a={a} nowMs={nowMs} generatedAt={d.generated_at} />)}</div>;
  })();
  return (
    <section className="section" aria-label={t("insights.accounts.title")} id="account-limits">
      <div className="eyebrow">{t("insights.accounts.title")}</div>
      {body}
      {d?.refreshing && <div className="xs muted" role="status">{t("insights.accounts.updating")}</div>}
      {d && <div className="xs muted">{t("insights.accounts.footnote", { s: d.cache_ttl_s })}</div>}
    </section>
  );
}

/** Account of an engine card (engine/openclaw entry in some account's used_by). */
function accountOf(accounts: AccountLimits[] | undefined, engineId: string): AccountLimits | undefined {
  return accounts?.find((a) => a.used_by.some((u) => u.kind !== "profile" && u.id === engineId));
}

function AccountChip({ a }: { a: AccountLimits }) {
  const left = a.windows.map((w) => w.remaining_percent).filter((v): v is number => v != null);
  const minLeft = left.length ? Math.min(...left) : null;
  const name = a.account.name_kind === "api_key_env" && a.account.name ? t("insights.accounts.apiKey", { env: a.account.name }) : a.account.name;
  return (
    <button type="button" className="meta-chip acct-chip row" style={{ gap: 4, maxWidth: "100%" }} onClick={() => jumpTo(`account-${a.provider}`)}
      title={t("insights.accounts.chipTitle", { name: name ? `${a.label} — ${name}` : a.label })}>
      <span className="dot" style={{ background: STATUS_COLOR[a.status], flexShrink: 0 }} />
      <span className="truncate">{minLeft == null ? a.label : t("insights.accounts.chipLeft", { label: a.label, pct: minLeft })}</span>
    </button>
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

// ---- CLI agents (t_8e7d1ef2): GET /api/usage/cli. Colour/glyph come from the API (same as Dashboard engines).
const sumIso = (a: string | null) => (a ? Date.parse(a) : 0);
// agent-grid's 340px minimum overflows the narrow mobile content column; clamp it to the column width.
const CLI_GRID = { gridTemplateColumns: "repeat(auto-fill, minmax(min(340px, 100%), 1fr))" };

function UStat({ v, l, title, small }: { v: ReactNode; l: string; title?: string; small?: boolean }) {
  const na = v == null;
  return (
    <div className="agent-stat" title={title} style={{ minWidth: 0 }}>
      <div className={`v${na ? " na" : ""}`} style={small && !na ? { fontSize: "var(--text-sm)", overflowWrap: "anywhere" } : undefined}>{na ? t("insights.tokens.notAvailable") : v}</div>
      <div className="l" title={l} style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{l}</div>
    </div>
  );
}

function CliTiles({ data, loading }: { data?: CliUsage; loading: boolean }) {
  const tot = data?.totals;
  const engines = data?.engines ?? [];
  const costIds = tot?.cost_engines ?? [];
  const costEng = engines.filter((e) => costIds.includes(e.id));
  const noCost = engines.filter((e) => !costIds.includes(e.id));
  const estimates = costEng.filter((e) => e.cost_kind === "estimate" && e.window.cost_usd != null);
  const last = engines.filter((e) => e.last_used_at).sort((a, b) => sumIso(b.last_used_at) - sumIso(a.last_used_at))[0];
  const sk = <Skeleton w={80} h={28} />;
  return (
    <div className="tiles tm-tiles">
      <div className="card tile">
        <div className="tile-label-row">{t("insights.cli.totalTokens", { days: data?.window_days ?? 30 })} <Zap size={16} /></div>
        {loading ? sk : <div className="tile-num" title={tot ? t("insights.tokens.tokenCountTitle", { n: nf.format(tot.total_tokens) }) : undefined}>{tot ? fmtTokens(tot.total_tokens) : "—"}</div>}
        {tot && <div className="tile-ctx">{t("insights.tokens.inOut", { in: fmtTokens(tot.input_tokens), out: fmtTokens(tot.output_tokens) })}</div>}
        {tot && <div className="tile-ctx" title={t("insights.tokens.tileCacheTitle")}>{t("insights.tokens.tileCache", { read: fmtTokens(tot.cache_read_tokens), write: fmtTokens(tot.cache_write_tokens) })}</div>}
      </div>
      <div className="card tile">
        <div className="tile-label-row">{t("insights.cli.sessionsMessages")} <MessageSquare size={16} /></div>
        {loading ? sk : <div className="tile-num">{tot ? nf.format(tot.sessions) : "—"}</div>}
        {tot && <div className="tile-ctx">{t("insights.cli.messagesCtx", { n: nf.format(tot.messages) })}</div>}
      </div>
      <div className="card tile">
        <div className="tile-label-row">{t("insights.cli.costAvailable")} <Coins size={16} /></div>
        {loading ? sk : <div className="tile-num">{tot?.cost_usd != null ? fmtUsd(tot.cost_usd) : "—"}</div>}
        {costEng.length > 0 && (
          <div className="tile-ctx row" style={{ gap: 4, flexWrap: "wrap" }}>
            {costEng.map((e) => <span key={e.id} title={e.name} style={{ ["--agent-c" as string]: e.color.dark }}><EngineGlyph e={e} size={16} /></span>)}
          </div>
        )}
        {estimates.map((e) => (
          <div key={e.id} className="tile-ctx" title={codeText(e.cost_note_code, null)}>
            {t("insights.cli.costEstimatePart", { name: e.name, usd: fmtUsd(e.window.cost_usd ?? 0) })}
          </div>
        ))}
        {tot && noCost.length > 0 && <div className="tile-ctx xs muted">{t("insights.cli.noCostNote", { list: noCost.map((e) => e.name).join(", ") })}</div>}
      </div>
      <div className="card tile">
        <div className="tile-label-row">{t("insights.cli.lastUsedOverall")} <Clock size={16} /></div>
        {loading ? sk : <div className="tile-num" style={{ fontSize: "var(--text-xl)" }}>{last?.last_used_at ? <AgoTime iso={last.last_used_at} /> : "—"}</div>}
        {last && (
          <div className="tile-ctx row" style={{ gap: 6, ["--agent-c" as string]: last.color.dark }}>
            <EngineGlyph e={last} size={16} /><span className="truncate">{last.name}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function EngineUsageCard({ e, version, compact, account }: { e: CliUsageEngine; version?: string | null; compact?: boolean; account?: AccountLimits }) {
  const w = e.window;
  const a = e.account;
  const ver = e.version ?? version ?? null;
  // Plan + org only; the masked email stays in the tooltip, never in the card text. Replaced by the linked
  // account-limits chip once /api/usage/accounts knows this engine's account.
  const acct = a && !account ? [a.plan, a.org].filter(Boolean).join(" · ") || a.billing : null;
  const partial = e.truncated || e.skipped_lines > 0;
  const foot = codeText(e.reason_code, e.reason) ?? e.source ?? "—";
  const est = e.cost_kind === "estimate";
  const cost = w.cost_usd == null ? null : (
    <span className="row" style={{ gap: 4, flexWrap: "wrap" }}>
      <Cost v={w.cost_usd} estimate={est} />
      {est && <span className="xs muted" title={codeText(e.cost_note_code, null)}>{t("insights.cli.estimateApi")}</span>}
    </span>
  );
  return (
    <div className="agent-card engine-usage" id={`cli-usage-${e.id}`} style={{ ["--agent-c" as string]: e.color.dark }} aria-label={e.name}>
      <div className="agent-head">
        <EngineGlyph e={e} size={compact ? 40 : 56} />
        <div className="agent-namebox">
          <div className="agent-name" style={{ whiteSpace: "normal", overflowWrap: "break-word", fontSize: "clamp(14px, 4vw, 18px)" }} title={e.name}>{e.name}</div>
          <div>
            {ver
              ? <span className="tool-tag engine-tag" title={t("views.engine.version")}>v{ver}</span>
              : <span className="meta-chip muted" title={t("views.engine.version")}>—</span>}
          </div>
        </div>
        {e.registry && <StatusBadge status={engineBadge(e.status).status} label={engineStatusLabel(e.status)} />}
      </div>
      <div className="row" style={{ flexWrap: "wrap", minWidth: 0 }}>
        {!e.registry && <span className="meta-chip muted">{t("insights.cli.notRegistered")}</span>}
        {e.model
          ? <span className="meta-chip truncate" style={{ maxWidth: "100%" }} title={e.model}>{e.model}</span>
          : <span className="meta-chip muted">{t("insights.cli.modelNa")}</span>}
        {e.models.length > 0 && <span className="meta-chip muted" title={e.models.join(", ")}>{t("insights.cli.otherModels", { n: e.models.length })}</span>}
        {e.provider && <span className="meta-chip">{e.provider}</span>}
        {acct && <span className="meta-chip truncate" style={{ maxWidth: "100%" }} title={a?.email_masked ?? undefined}>{acct}</span>}
        {account && <AccountChip a={account} />}
      </div>
      <div className="agent-stats">
        {e.tokens_available ? (
          <>
            <UStat v={fmtTokens(w.total_tokens)} l={t("insights.cli.tokens")} title={nf.format(w.total_tokens)} />
            <UStat v={`${nf.format(w.sessions)}/${nf.format(w.messages)}`} l={t("insights.cli.sessionsMsgs")} />
          </>
        ) : e.registry ? (
          <>
            <UStat v={e.activity?.conversations ?? null} l={t("insights.cli.conversations")} />
            <UStat v={e.activity?.steps ?? null} l={t("insights.cli.steps")} />
          </>
        ) : (
          <>
            <UStat v={e.activity?.conversations ?? null} l={t("insights.cli.sessions")} />
            <UStat v={null} l={t("insights.cli.messages")} />
          </>
        )}
        <UStat small v={e.last_used_at ? <AgoTime iso={e.last_used_at} /> : null} l={t("insights.cli.lastUsed")} />
      </div>
      {e.tokens_available && (
        <div className="agent-stats">
          <UStat small v={`${fmtTokens(w.input_tokens)} / ${fmtTokens(w.output_tokens)}`} l={t("insights.cli.inOut")} />
          <UStat small v={`${fmtTokens(w.cache_read_tokens)} / ${fmtTokens(w.cache_write_tokens)}`} l={t("insights.cli.cache")} title={t("insights.tokens.tileCacheTitle")} />
          <UStat small v={cost} l={t("insights.cli.cost")} />
        </div>
      )}
      <div className="agent-foot" style={{ flexDirection: "column", alignItems: "flex-start", gap: 2 }}>
        <span className="truncate" style={{ maxWidth: "100%" }} title={foot}>{foot}</span>
        {partial && <span className="xs" style={{ color: "var(--outcome-failed)" }}>{t("insights.cli.partialData")}</span>}
      </div>
    </div>
  );
}

function CliDailyChart({ data }: { data: CliUsage }) {
  // Segment + legend order = API `engines` order; engines without tokens in the window are left out.
  const order = data.engines.filter((e) => e.tokens_available && e.window.total_tokens > 0);
  const maxTok = Math.max(1, ...data.daily.map((x) => x.total_tokens));
  return (
    <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      {data.daily.slice().reverse().map((x) => (
        <div key={x.date} className="row xs">
          <span className="tabular muted" style={{ width: 44, flexShrink: 0 }}>{x.date.slice(5)}</span>
          <div style={{ flex: 1, minWidth: 0, height: 10, background: "var(--bg-surface-hover)", borderRadius: 4, overflow: "hidden" }}>
            <div style={{ display: "flex", height: "100%", width: `${(x.total_tokens / maxTok) * 100}%` }}>
              {order.filter((e) => (x.by_engine[e.id] ?? 0) > 0).map((e) => (
                <div key={e.id} title={`${e.name}: ${fmtTokens(x.by_engine[e.id])}`}
                  style={{ width: `${(x.by_engine[e.id] / Math.max(1, x.total_tokens)) * 100}%`, background: e.color.dark }} />
              ))}
            </div>
          </div>
          <span className="tabular" style={{ width: 64, textAlign: "right", flexShrink: 0 }}>{fmtTokens(x.total_tokens)}</span>
        </div>
      ))}
      <div className="row xs muted" style={{ flexWrap: "wrap", gap: 12, marginTop: 8 }}>
        {order.map((e) => (
          <span key={e.id} className="row" style={{ gap: 4, ["--agent-c" as string]: e.color.dark }}><EngineGlyph e={e} size={12} />{e.name}</span>
        ))}
      </div>
    </div>
  );
}

function CliModelTable({ data }: { data: CliUsage }) {
  const byId = new Map(data.engines.map((e) => [e.id, e]));
  if (!data.by_model.length) return <EmptyState title={t("insights.cli.noModelRows")} />;
  return (
    <div style={{ overflowX: "auto" }}>
      <table className="simple">
        <thead>
          <tr>
            <th>{t("insights.tokens.colModel")}</th>
            <th>{t("insights.cli.colEngine")}</th>
            <th style={{ textAlign: "right" }}>{t("insights.cli.colMessages")}</th>
            <th style={{ textAlign: "right" }}>{t("insights.tokens.colTokens")}</th>
            <th style={{ textAlign: "right" }}>{t("insights.tokens.colCost")}</th>
          </tr>
        </thead>
        <tbody>
          {data.by_model.map((r) => {
            const e = byId.get(r.engine);
            return (
              <tr key={`${r.engine}:${r.provider}:${r.model}`}>
                <td><span className="mono-12">{r.model ?? "—"}</span></td>
                <td>{e ? <span className="row" style={{ gap: 6, whiteSpace: "nowrap", ["--agent-c" as string]: e.color.dark }}><EngineGlyph e={e} size={16} />{e.name}</span> : r.engine}</td>
                <td className="tabular" style={{ textAlign: "right" }}>{nf.format(r.messages)}</td>
                <td className="tabular" style={{ textAlign: "right" }} title={t("insights.tokens.inOut", { in: nf.format(r.input_tokens), out: nf.format(r.output_tokens) })}>{fmtTokens(r.total_tokens)}</td>
                <td style={{ textAlign: "right" }}>{r.cost_usd == null ? <span className="muted">{t("insights.tokens.notAvailable")}</span> : <Cost v={r.cost_usd} estimate={e?.cost_kind === "estimate"} />}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CliAgentsSection({ mobile, accounts }: { mobile: boolean; accounts?: AccountLimits[] }) {
  const cli = useApi(endpoints.cliUsage, 60_000);
  // /api/usage/cli only reads the engines' version cache (no probe of its own); right after a service start that
  // cache can be cold, so fall back to the existing authenticated /api/engines feed (same one the Dashboard polls).
  const eng = useApi(endpoints.engines, 60_000);
  const verOf = (id: string) => eng.data?.engines.find((x) => x.id === id)?.version ?? null;
  const [tab, setTab] = useState<"daily" | "model">("daily");
  const c = cli.data;
  const days = c?.window_days ?? 30;
  const body = (() => {
    if (cli.error && !c) return <ErrorPanel what={t("insights.cli.errorWhat")} error={cli.error} onRetry={() => refetch(endpoints.cliUsage)} />;
    if (cli.loading || !c) return <div className="agent-grid" style={CLI_GRID}>{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} h={312} />)}</div>;
    if (!c.engines.length) return <EmptyState title={t("insights.cli.noEngines")} />;
    const chart = <div className="card" style={{ minWidth: 0 }}><CliDailyChart data={c} /></div>;
    const table = (
      <div className="card" style={{ overflow: "hidden", minWidth: 0 }}>
        <div className="card-head"><span className="card-title">{t("insights.cli.tabModel")}</span><span className="count-pill">{c.by_model.length}</span></div>
        <div className="card-body"><CliModelTable data={c} /></div>
      </div>
    );
    return (
      <>
        <div className="agent-grid" style={CLI_GRID}>{c.engines.map((e) => <EngineUsageCard key={e.id} e={e} compact={mobile} version={e.registry ? verOf(e.id) : null} account={accountOf(accounts, e.id)} />)}</div>
        <div className="eyebrow">{t("insights.cli.dailyByEngine", { n: days })}</div>
        {mobile ? (
          <>
            <div className="team-filter-bar" role="tablist" aria-label={t("insights.cli.dailyByEngine", { n: days })}>
              {(["daily", "model"] as const).map((k) => (
                <button key={k} type="button" role="tab" aria-selected={tab === k}
                  className={`team-filter-btn${tab === k ? " active" : ""}`} onClick={() => setTab(k)}>
                  {k === "daily" ? t("insights.cli.tabDaily") : t("insights.cli.tabModel")}
                </button>
              ))}
            </div>
            {tab === "daily" ? chart : table}
          </>
        ) : (<>{chart}{table}</>)}
      </>
    );
  })();
  return (
    <section className="section" aria-label={t("insights.cli.sectionAria")} id="cli-agents">
      <div className="eyebrow">{t("insights.cli.eyebrow", { days })}</div>
      <CliTiles data={c} loading={cli.loading && !c} />
      {body}
    </section>
  );
}

export default function TokenMonitor() {
  const usage = useApi(endpoints.usage, 60_000);
  const accounts = useApi(endpoints.usageAccounts, 120_000);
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
      <AccountLimitsSection acc={accounts} />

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

      {/* Part 3: CLI agents (/api/usage/cli) */}
      <CliAgentsSection mobile={mobile} accounts={accounts.data?.accounts} />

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
