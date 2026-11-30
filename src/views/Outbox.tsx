// Outbox (API_CONTRACT §12e): email drafts that agents queued for human approval.
// GET /api/outbox is polled; GET /api/outbox/{id} loads a preview on demand. Approve/Reject need a 6-digit
// TOTP code typed into a modal: the code lives only in React state (never storage or URL) and is cleared
// after every attempt and when the modal closes. Mail bodies are rendered as text, never as HTML.
import {
  ChevronDown, ChevronRight, CircleCheck, CircleX, Inbox, Info, Loader, Lock, Mail, MailCheck, Paperclip, Send,
  ShieldCheck, TriangleAlert, X,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, apiPost, endpoints, refetch, useApi } from "../api/client";
import type {
  OutboxAction, OutboxActionResult, OutboxDraft, OutboxDraftSummary, OutboxErrorDetail, OutboxReason,
} from "../api/types";
import { useFocusTrap } from "../components/ui/Drawer";
import { EmptyState, ErrorPanel, InlineText, RelTime, Skeleton } from "../components/ui/States";
import { fmtNumber, hasKey, t, type TKey } from "../i18n";
import { absolute, useNow } from "../lib/time";
import { usePageSubtitle } from "../lib/subtitle";
import { createPortal } from "react-dom";

const POLL_MS = 20_000;

type Tone = "success" | "warning" | "error" | "info";
interface Notice { tone: Tone; title: string; detail?: string; output?: string }

// ---------- helpers ----------
function fmtBytes(n: number | null | undefined): string {
  if (n == null) return t("common.na");
  if (n < 1024) return `${fmtNumber(n)} B`;
  if (n < 1024 * 1024) return `${fmtNumber(n / 1024, { maximumFractionDigits: 1 })} KB`;
  return `${fmtNumber(n / (1024 * 1024), { maximumFractionDigits: 1 })} MB`;
}

function fmtCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const pad = (v: number) => String(v).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function reasonText(r: OutboxReason | string): string {
  const key = `outbox.reason.${r}`;
  return hasKey(key) ? t(key) : t("outbox.reason.unknown", { code: r });
}

const subjectOf = (d: OutboxDraftSummary) => d.subject?.trim() || t("outbox.noSubject");
const toneIcon = (tone: Tone) =>
  tone === "success" ? <CircleCheck size={18} /> : tone === "warning" ? <TriangleAlert size={18} />
    : tone === "error" ? <CircleX size={18} /> : <Info size={18} />;

function resultNotice(r: OutboxActionResult): Notice {
  const extra = r.timed_out ? t("outbox.result.timedOut") : r.exit_code != null && r.result !== "sent" && r.result !== "rejected"
    ? t("outbox.result.exitCode", { n: r.exit_code }) : undefined;
  switch (r.result) {
    case "sent": return { tone: "success", title: t("outbox.result.sent"), output: r.output };
    case "rejected": return { tone: "info", title: t("outbox.result.rejected"), output: r.output };
    case "uncertain": return { tone: "warning", title: t("outbox.result.uncertain"), detail: extra, output: r.output };
    default: return {
      tone: "error", title: t(r.action === "reject" ? "outbox.result.failedReject" : "outbox.result.failed"),
      detail: extra, output: r.output,
    };
  }
}

function refreshList() {
  void refetch(endpoints.outbox);
  // A poll may already be in flight (refetch is then a no-op); check again shortly after.
  window.setTimeout(() => void refetch(endpoints.outbox), 2_000);
}

// ---------- page ----------
export default function Outbox() {
  const list = useApi(endpoints.outbox, POLL_MS);
  const now = useNow(1_000);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [modal, setModal] = useState<{ draft: OutboxDraftSummary; action: OutboxAction } | null>(null);
  const [localLockUntil, setLocalLockUntil] = useState(0);
  const data = list.data;

  // Lock: from the list (retry_after seconds as of the response) and from approve/reject errors.
  const listLockUntil = data?.lock.locked && list.updatedAt ? list.updatedAt + data.lock.retry_after * 1000 : 0;
  const lockUntil = Math.max(listLockUntil, localLockUntil);
  const lockRemaining = lockUntil - now;
  const locked = lockRemaining > 0;

  // When the countdown runs out, ask the server again (it may have lifted or extended the lock).
  const expiredFor = useRef(0);
  useEffect(() => {
    if (lockUntil > 0 && !locked && expiredFor.current !== lockUntil) {
      expiredFor.current = lockUntil;
      setLocalLockUntil(0);
      void refetch(endpoints.outbox);
    }
  }, [lockUntil, locked]);

  const n = data?.status !== "disabled" ? data?.count : undefined;
  usePageSubtitle(n != null ? t(n === 1 ? "outbox.subtitleOne" : "outbox.subtitleOther", { n }) : null);

  if (list.loading && !data) {
    return <div className="ob-page"><Skeleton h={120} r={12} /><Skeleton h={120} r={12} /></div>;
  }
  if (!data) {
    return <ErrorPanel what={t("outbox.what.list")} error={list.error} onRetry={() => refetch(endpoints.outbox)} />;
  }

  const banner = notice && <NoticeBanner notice={notice} onDismiss={() => setNotice(null)} />;

  if (data.status === "disabled") {
    return (
      <div className="ob-page">
        {banner}
        <EmptyState icon={<Mail size={40} />} circle title={t("outbox.disabled.title")}
          body={<InlineText text={t("outbox.disabled.body")} />} />
      </div>
    );
  }

  const canAct = data.can_act && data.status === "ok" && !locked;

  return (
    <div className="ob-page">
      {banner}
      {list.error && <ErrorPanel what={t("outbox.what.list")} error={list.error} onRetry={() => refetch(endpoints.outbox)} />}

      {locked && (
        <div className="ob-notice ob-tone-error" role="alert">
          <Lock size={18} />
          <div className="ob-notice-main">
            <div className="semibold">{t("outbox.locked", { time: fmtCountdown(lockRemaining) })}</div>
          </div>
        </div>
      )}
      {!locked && data.status === "ok" && data.lock.failures > 0 && (
        <div className="ob-notice ob-tone-warning" role="status">
          <TriangleAlert size={18} />
          <div className="ob-notice-main">{t("outbox.failures", { n: data.lock.failures, max: data.lock.max_failures })}</div>
        </div>
      )}

      {data.status === "not_configured" && (
        <div className="ob-notice ob-tone-warning" role="status">
          <TriangleAlert size={18} />
          <div className="ob-notice-main">
            <div className="semibold">{t("outbox.notConfigured.title")}</div>
            <div className="sm secondary">{t("outbox.notConfigured.body")}</div>
            <ul className="ob-reasons">
              {data.reasons.map((r) => <li key={r}><InlineText text={reasonText(r)} /></li>)}
            </ul>
          </div>
        </div>
      )}

      <p className="sm secondary ob-intro">{t("outbox.intro")}</p>

      {data.drafts.length === 0 ? (
        <EmptyState icon={<Inbox size={40} />} circle title={t("outbox.empty.title")} body={t("outbox.empty.body")} />
      ) : (
        <div className="ob-list">
          {data.drafts.map((d) => (
            <DraftCard key={d.id} draft={d} now={now} canAct={canAct}
              onAction={(action) => { setNotice(null); setModal({ draft: d, action }); }} />
          ))}
        </div>
      )}

      {modal && (
        <ConfirmModal
          draft={modal.draft} action={modal.action} lockRemaining={lockRemaining}
          onClose={() => setModal(null)}
          onResult={(r) => { setModal(null); setNotice(resultNotice(r)); refreshList(); }}
          onGone={() => { setModal(null); setNotice({ tone: "info", title: t("outbox.err.notFound") }); refreshList(); }}
          onLock={(sec) => { setLocalLockUntil(Date.now() + Math.max(0, sec) * 1000); void refetch(endpoints.outbox); }}
        />
      )}
    </div>
  );
}

// ---------- notice banner ----------
function NoticeBanner({ notice, onDismiss }: { notice: Notice; onDismiss: () => void }) {
  const urgent = notice.tone === "error" || notice.tone === "warning";
  return (
    <div className={`ob-notice ob-tone-${notice.tone}`} role={urgent ? "alert" : "status"}>
      {toneIcon(notice.tone)}
      <div className="ob-notice-main">
        <div className="semibold">{notice.title}</div>
        {notice.detail && <div className="sm secondary">{notice.detail}</div>}
        {notice.output && notice.output.trim() && (
          <details className="ob-output">
            <summary>{t("outbox.result.output")}</summary>
            <pre>{notice.output}</pre>
          </details>
        )}
      </div>
      <button className="icon-btn" onClick={onDismiss} aria-label={t("outbox.result.dismiss")} title={t("outbox.result.dismiss")}>
        <X size={16} />
      </button>
    </div>
  );
}

// ---------- draft card ----------
function Recipients({ label, list, strong }: { label: string; list: string[]; strong?: boolean }) {
  if (!list.length && !strong) return null;
  return (
    <div className={`ob-rcpt${strong ? " strong" : ""}`}>
      <span className="ob-rcpt-label">{label}</span>
      <span className="ob-rcpt-value">{list.length ? list.join(", ") : <span className="muted">{t("outbox.noRecipients")}</span>}</span>
    </div>
  );
}

function DraftCard({ draft: d, now, canAct, onAction }: {
  draft: OutboxDraftSummary; now: number; canAct: boolean; onAction: (a: OutboxAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const broken = d.error === "unparseable";
  const subject = subjectOf(d);
  const bodyId = `ob-preview-${d.id}`;
  return (
    <article className="card ob-card" aria-label={subject}>
      <div className="ob-card-main">
        {broken ? (
          <div className="ob-subject muted">{t("outbox.unparseable")}</div>
        ) : (
          <>
            <h2 className="ob-subject">{subject}</h2>
            <Recipients label={t("outbox.to")} list={d.to} strong />
            <Recipients label={t("outbox.cc")} list={d.cc} />
            <Recipients label={t("outbox.bcc")} list={d.bcc} />
            {d.from && <div className="ob-from xs secondary"><span className="muted">{t("outbox.from")}</span> {d.from}</div>}
          </>
        )}
        <div className="ob-meta">
          {d.created_at && (
            <span className="xs secondary">
              {t("outbox.created")} <RelTime t={d.created_at} now={now} />
              <span className="muted"> · {absolute(d.created_at)}</span>
            </span>
          )}
          {d.attachment_count > 0 && (
            <span className="chip"><Paperclip size={12} />{t(d.attachment_count === 1 ? "outbox.attachmentsOne" : "outbox.attachmentsOther", { n: d.attachment_count })}</span>
          )}
          {d.size_bytes != null && <span className="xs muted tabular">{fmtBytes(d.size_bytes)}</span>}
          <span className="mono-12 muted ob-id">{d.id}</span>
        </div>
      </div>

      {!broken && (
        <button className="btn btn-text ob-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((v) => !v)}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          {t(open ? "outbox.hidePreview" : "outbox.preview")}
        </button>
      )}
      {open && <div id={bodyId}><DraftDetail id={d.id} /></div>}

      <div className="ob-actions">
        <button className="btn btn-primary" disabled={!canAct || broken} onClick={() => onAction("approve")}
          aria-label={t("outbox.approveAria", { subject })}>
          <Send size={16} />{t("outbox.approve")}
        </button>
        <button className="btn btn-secondary ob-danger" disabled={!canAct} onClick={() => onAction("reject")}
          aria-label={t("outbox.rejectAria", { subject })}>
          <CircleX size={16} />{t("outbox.reject")}
        </button>
      </div>
    </article>
  );
}

function IntegrityChip({ v }: { v: OutboxDraft["integrity"] }) {
  if (v === "ok") return <span className="chip ob-chip-ok"><ShieldCheck size={12} />{t("outbox.integrity.ok")}</span>;
  if (v === "mismatch") return <span className="chip ob-chip-bad" role="alert"><TriangleAlert size={12} />{t("outbox.integrity.mismatch")}</span>;
  return <span className="chip">{t("outbox.integrity.missing")}</span>;
}

function DraftDetail({ id }: { id: string }) {
  const q = useApi(endpoints.outboxDraft(id), 60_000);
  const d = q.data;
  if (q.loading && !d) return <div className="ob-detail"><Skeleton h={160} r={8} /></div>;
  if (!d) {
    if (q.error?.status === 404) return <div className="ob-detail sm secondary">{t("outbox.detailGone")}</div>;
    return <div className="ob-detail"><ErrorPanel what={t("outbox.what.draft")} error={q.error} onRetry={() => refetch(endpoints.outboxDraft(id))} /></div>;
  }
  const rows: [string, string][] = [
    [t("outbox.from"), d.from],
    [t("outbox.to"), d.to.join(", ")],
    [t("outbox.cc"), d.cc.join(", ")],
    [t("outbox.bcc"), d.bcc.join(", ")],
    [t("outbox.replyTo"), d.reply_to.join(", ")],
    [t("outbox.date"), d.date ?? ""],
  ];
  return (
    <div className="ob-detail">
      <div className="chips"><IntegrityChip v={d.integrity} /></div>
      <dl className="kv ob-kv">
        {rows.filter(([, v]) => v).map(([k, v]) => (<div key={k} className="ob-kv-row"><dt>{k}</dt><dd>{v}</dd></div>))}
      </dl>
      <div className="section">
        <div className="eyebrow">{t("outbox.attachments")}</div>
        {d.attachments.length === 0 ? <div className="sm muted">{t("outbox.noAttachments")}</div> : (
          <ul className="ob-attachments">
            {d.attachments.map((a, i) => (
              <li key={i}>
                <Paperclip size={14} aria-hidden="true" />
                <span className="ob-att-name">{a.filename || t("outbox.unnamed")}</span>
                <span className="xs muted">{a.content_type}</span>
                <span className="xs muted tabular">{fmtBytes(a.size)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="section">
        <div className="eyebrow">{t("outbox.body")}{d.body_kind === "text/html" && <span className="ob-kind"> · {t("outbox.bodyHtml")}</span>}</div>
        {d.body_kind === "none" || !d.body_text ? <div className="sm muted">{t("outbox.bodyNone")}</div> : (
          <pre className="ob-body">{d.body_text}</pre>
        )}
        {d.body_truncated && (
          <div className="xs muted">{t("outbox.bodyTruncated", { shown: fmtNumber(d.body_text.length), total: fmtNumber(d.body_chars) })}</div>
        )}
      </div>
    </div>
  );
}

// ---------- TOTP confirm modal ----------
function errorDetail(e: unknown): OutboxErrorDetail | null {
  if (!(e instanceof ApiError)) return null;
  const d = (e.body as { detail?: unknown } | null | undefined)?.detail;
  return d && typeof d === "object" && !Array.isArray(d) ? (d as OutboxErrorDetail) : null;
}

function ConfirmModal({ draft, action, lockRemaining, onClose, onResult, onGone, onLock }: {
  draft: OutboxDraftSummary; action: OutboxAction; lockRemaining: number;
  onClose: () => void; onResult: (r: OutboxActionResult) => void; onGone: () => void; onLock: (retryAfter: number) => void;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  useFocusTrap(true, panel, input);

  const locked = lockRemaining > 0;
  const approve = action === "approve";
  const titleId = `ob-modal-title-${draft.id}`;

  // Esc closes (not while a request runs: its outcome must stay visible).
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); if (!busyRef.current) onClose(); }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  // Re-focus the input after an attempt (it is disabled while submitting).
  useEffect(() => { if (!busy) input.current?.focus(); }, [busy]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || locked || code.length !== 6) return;
    const totp = code;
    setCode(""); // never keep a used code around
    setBusy(true);
    setError(null);
    try {
      const path = approve ? endpoints.outboxApprove(draft.id) : endpoints.outboxReject(draft.id);
      const r = await apiPost<OutboxActionResult>(path, { totp });
      onResult(r);
      return;
    } catch (err) {
      if (!alive.current) return;
      const det = errorDetail(err);
      const status = err instanceof ApiError ? err.status : 0;
      if (status === 0 || !(err instanceof ApiError)) setError(t("outbox.err.network"));
      else if (status === 404) { onGone(); return; }
      else if (status === 429 || (det?.code === "totp_invalid" && det.locked)) {
        onLock(det?.retry_after ?? 0);
        setError(null);
      } else if (det?.code === "totp_invalid") {
        const n = det.remaining_attempts ?? 0;
        setError(t(n === 1 ? "outbox.err.totpInvalidOne" : "outbox.err.totpInvalidOther", { n }));
      } else if (det?.code === "totp_replay") setError(t("outbox.err.totpReplay"));
      else if (status === 409) setError(t("outbox.err.busy"));
      else if (status === 503) {
        setError(t(det?.code === "disabled" ? "outbox.err.disabled" : "outbox.err.notConfigured"));
        void refetch(endpoints.outbox);
      } else if (status === 422) setError(t("outbox.err.validation"));
      else setError(t("outbox.err.generic", { msg: err.message }));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  const recipients = [...draft.to, ...draft.cc, ...draft.bcc];
  const rcptRows: [TKey, string[]][] = [["outbox.to", draft.to], ["outbox.cc", draft.cc], ["outbox.bcc", draft.bcc]];
  return createPortal(
    <>
      <div className="scrim modal-scrim" onClick={() => { if (!busy) onClose(); }} aria-hidden="true" />
      <div ref={panel} className="modal ob-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="drawer-head">
          <div id={titleId} className="drawer-title" style={{ flex: 1, minWidth: 0 }}>
            {t(approve ? "outbox.modal.approveTitle" : "outbox.modal.rejectTitle")}
          </div>
          <button className="icon-btn" aria-label={t("common.drawer.close")} onClick={onClose} disabled={busy}><X size={18} /></button>
        </div>
        <form className="ob-modal-body" onSubmit={submit}>
          <div className={`ob-modal-note ob-tone-${approve ? "warning" : "info"}`}>
            {approve ? <MailCheck size={16} /> : <Info size={16} />}
            <span>{t(approve ? "outbox.modal.approveNote" : "outbox.modal.rejectNote")}</span>
          </div>
          <dl className="kv ob-kv">
            <div className="ob-kv-row"><dt>{t("outbox.modal.subject")}</dt><dd className="semibold">{subjectOf(draft)}</dd></div>
            {recipients.length
              ? rcptRows.filter(([, l]) => l.length > 0).map(([k, l]) => (
                <div key={k} className="ob-kv-row"><dt>{t(k)}</dt><dd>{l.join(", ")}</dd></div>
              ))
              : <div className="ob-kv-row"><dt>{t("outbox.to")}</dt><dd>{t("outbox.noRecipients")}</dd></div>}
          </dl>

          <label className="ob-code-label" htmlFor={`ob-code-${draft.id}`}>{t("outbox.modal.codeLabel")}</label>
          <input
            ref={input} id={`ob-code-${draft.id}`} className="ob-code"
            type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6}
            value={code} disabled={busy || locked} spellCheck={false} aria-describedby={`ob-code-hint-${draft.id}`}
            aria-invalid={error ? true : undefined}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
          />
          <div id={`ob-code-hint-${draft.id}`} className="xs muted">{t("outbox.modal.codeHint")}</div>

          {locked && (
            <div className="ob-modal-note ob-tone-error" role="alert">
              <Lock size={16} /><span>{t("outbox.locked", { time: fmtCountdown(lockRemaining) })}</span>
            </div>
          )}
          {error && !locked && (
            <div className="ob-modal-note ob-tone-error" role="alert"><CircleX size={16} /><span>{error}</span></div>
          )}
          {busy && (
            <div className="ob-modal-note ob-tone-info" role="status">
              <Loader size={16} className="spin" />
              <span>{t(approve ? "outbox.modal.sending" : "outbox.modal.rejecting")}</span>
            </div>
          )}

          <div className="ob-modal-actions">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>{t("outbox.modal.cancel")}</button>
            <button type="submit" className={`btn ${approve ? "btn-primary" : "btn-secondary ob-danger"}`}
              disabled={busy || locked || code.length !== 6}>
              {busy ? <Loader size={16} className="spin" /> : approve ? <Send size={16} /> : <CircleX size={16} />}
              {t(approve ? "outbox.modal.submitApprove" : "outbox.modal.submitReject")}
            </button>
          </div>
        </form>
      </div>
    </>,
    document.body,
  );
}
