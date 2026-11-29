// Time formatting per spec conventions: local time, 24h. Relative for < 24h, absolute otherwise.
import { useEffect, useState } from "react";
import { intlLocale, t } from "../i18n";

export type TimeInput = string | number | Date | null | undefined;

/** Accepts ISO strings, epoch seconds or epoch ms. */
export function toDate(v: TimeInput): Date | null {
  if (v == null || v === "") return null;
  if (v instanceof Date) return v;
  if (typeof v === "number") return new Date(v < 1e12 ? v * 1000 : v);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Formatters follow the active UI locale (src/i18n): en -> en-GB, id -> id-ID. Cached per locale tag.
const fmtCache = new Map<string, { abs: Intl.DateTimeFormat; hm: Intl.DateTimeFormat }>();
function formatters() {
  const tag = intlLocale();
  let f = fmtCache.get(tag);
  if (!f) {
    f = {
      abs: new Intl.DateTimeFormat(tag, {
        weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
      }),
      hm: new Intl.DateTimeFormat(tag, { hour: "2-digit", minute: "2-digit", hour12: false }),
    };
    fmtCache.set(tag, f);
  }
  return f;
}

export function absolute(v: TimeInput): string {
  const d = toDate(v);
  return d ? formatters().abs.format(d).replace(/,(?= \d\d:)/, ",") : t("common.na");
}
export function clock(v: TimeInput): string {
  const d = toDate(v);
  return d ? formatters().hm.format(d) : "—";
}

export function relative(v: TimeInput, now = Date.now()): string {
  const d = toDate(v);
  if (!d) return t("common.na");
  let diff = now - d.getTime();
  if (diff < 0 && diff > -60_000) diff = 0; // clock skew between poll timestamp and render: treat as "now"
  const future = diff < 0;
  const s = Math.abs(diff) / 1000;
  if (s >= 86400) return absolute(d);
  let txt: string;
  if (s < 5 && !future) return t("common.time.justNow");
  if (s < 45) txt = t("common.time.s", { n: Math.round(s) });
  else if (s < 3600) txt = t("common.time.m", { n: Math.round(s / 60) });
  else {
    const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
    txt = m && h < 6 ? t("common.time.hm", { h, m }) : t("common.time.h", { n: h });
  }
  return future ? t("common.time.in", { t: txt }) : t("common.time.ago", { t: txt });
}

export function duration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return t("common.time.s", { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t("common.time.ms", { m, s: s % 60 });
  return t("common.time.hm", { h: Math.floor(m / 60), m: m % 60 });
}

export function startOfDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
export function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Re-render every `ms` so relative times stay fresh. */
export function useNow(ms = 10_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}
