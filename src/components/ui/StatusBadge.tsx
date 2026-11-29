// Status badge (spec 5.3): color + icon + text, never color alone.
import {
  CircleCheck, CircleQuestionMark, CircleX, Eye, Loader, Moon, PlugZap, PowerOff, Square,
} from "lucide-react";
import type { ComponentType } from "react";
import { t, type TKey } from "../../i18n";

export type BadgeStatus =
  | "working" | "idle" | "reviewing" | "offline" | "unknown"
  | "online" | "connected" | "running" | "not_running" | "success" | "failed" | "scheduled";

interface Def { token: string; labelKey: TKey; Icon?: ComponentType<{ size?: number; className?: string }>; dot?: "pulse" | "plain"; spin?: boolean; tipKey?: TKey }

// Labels are dictionary keys, translated at render time (never at import time).
const DEFS: Record<BadgeStatus, Def> = {
  working:     { token: "status-working",   labelKey: "common.status.working",   dot: "pulse" },
  idle:        { token: "status-idle",      labelKey: "common.status.idle",      Icon: Moon },
  reviewing:   { token: "status-reviewing", labelKey: "common.status.reviewing", Icon: Eye },
  offline:     { token: "status-offline",   labelKey: "common.status.offline",   Icon: PowerOff },
  unknown:     { token: "status-unknown",   labelKey: "common.status.unknown",   Icon: CircleQuestionMark,
                 tipKey: "common.status.unknownTip" },
  online:      { token: "status-online",    labelKey: "common.status.online",    Icon: PlugZap },
  connected:   { token: "status-online",    labelKey: "common.status.connected", Icon: PlugZap },
  running:     { token: "outcome-running",  labelKey: "common.status.running",   Icon: Loader, spin: true },
  not_running: { token: "status-unknown",   labelKey: "common.status.notRunning", Icon: Square },
  success:     { token: "outcome-success",  labelKey: "common.status.success",   Icon: CircleCheck },
  failed:      { token: "outcome-failed",   labelKey: "common.status.failed",    Icon: CircleX },
  scheduled:   { token: "outcome-scheduled", labelKey: "common.status.scheduled", dot: "plain" },
};

/** Default (translated) label of a status. */
export function statusLabel(s: BadgeStatus): string {
  return t(DEFS[s].labelKey);
}
const tipOf = (d: Def) => (d.tipKey ? t(d.tipKey) : undefined);

export function statusColor(s: BadgeStatus): string {
  return `var(--${DEFS[s].token})`;
}

export function StatusBadge({
  status, label, compact = false, title,
}: { status: BadgeStatus; label?: string; compact?: boolean; title?: string }) {
  const d = DEFS[status];
  const text = label ?? t(d.labelKey);
  const solid = `var(--${d.token})`;
  const bg = status === "scheduled" ? "transparent" : `var(--${d.token}-subtle)`;
  const tip = title ?? tipOf(d) ?? text;
  const lead = d.dot ? (
    <span className={`badge-dot${d.dot === "pulse" ? " pulse" : ""}`} aria-hidden="true" />
  ) : d.Icon ? (
    <d.Icon size={12} className={d.spin ? "spin-1s" : undefined} />
  ) : null;

  if (compact) {
    return (
      <span className="badge compact" style={{ color: solid }} title={tip}>
        {d.dot ? lead : <span className="badge-dot" aria-hidden="true" />}
        <span className="sr-only">{text}</span>
      </span>
    );
  }
  return (
    <span className="badge" style={{ color: solid, background: bg }} title={tip}>
      {lead}
      {text}
    </span>
  );
}

/** Compact text variant used in the team strip: icon/dot + label, no pill background. */
export function StatusText({ status, label, title }: { status: BadgeStatus; label?: string; title?: string }) {
  const d = DEFS[status];
  const text = label ?? t(d.labelKey);
  return (
    <span className="badge compact" style={{ color: `var(--${d.token})` }} title={title ?? tipOf(d) ?? text}>
      {d.dot ? <span className={`badge-dot${d.dot === "pulse" ? " pulse" : ""}`} /> : d.Icon ? <d.Icon size={12} className={d.spin ? "spin-1s" : undefined} /> : null}
      {text}
    </span>
  );
}
