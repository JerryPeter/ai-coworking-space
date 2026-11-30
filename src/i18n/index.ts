// Lightweight i18n: typed key -> string dictionaries per locale, no dependencies.
//
// Locale resolution (first match wins):
//   1. a per-browser choice from the language toggle in the top bar (localStorage "mc.locale")
//   2. the server's `locale` from GET /api/team ($MISSION_CONTROL_V2_LOCALE, else "locale" in the agents config)
//   3. "en"
// The committed default is English. The "id" dictionary keeps the dashboard's original Indonesian wording.
//
// Dictionaries live in ./dict/*.ts, one file per UI area. Each file exports `en` (the source of truth for the
// key set) and `id` typed as Dict<typeof en>, so a missing translation is a type error.
// Non-React code (the 3D office) calls t() directly; it is built after the locale is applied (App waits for
// /api/team), and the Office view remounts the scene when the locale changes.
import { useSyncExternalStore } from "react";
import * as common from "./dict/common";
import * as office from "./dict/office";
import * as views from "./dict/views";
import * as insights from "./dict/insights";
import * as live from "./dict/live";
import * as outbox from "./dict/outbox";

export type Locale = "en" | "id";
export const LOCALES: readonly Locale[] = ["en", "id"];
export const DEFAULT_LOCALE: Locale = "en";
/** BCP 47 tags for Intl date/number formatting. en-GB keeps the 24h, day-first format the UI always used. */
const INTL: Record<Locale, string> = { en: "en-GB", id: "id-ID" };
export const LOCALE_NAMES: Record<Locale, string> = { en: "English", id: "Bahasa Indonesia" };

export type Dict<T> = { [K in keyof T]: string };

const EN = { ...common.en, ...office.en, ...views.en, ...insights.en, ...live.en, ...outbox.en };
export type TKey = keyof typeof EN;
const ID: Dict<typeof EN> = { ...common.id, ...office.id, ...views.id, ...insights.id, ...live.id, ...outbox.id };
const DICTS: Record<Locale, Dict<typeof EN>> = { en: EN, id: ID };

const USER_KEY = "mc.locale";
/** Last server locale seen, so the loading screen before /api/team answers is already in the right language. */
const SERVER_KEY = "mc.locale.server";

export const isLocale = (v: unknown): v is Locale => typeof v === "string" && (LOCALES as readonly string[]).includes(v);

function readStored(key: string): Locale | null {
  try { const v = localStorage.getItem(key); return isLocale(v) ? v : null; } catch { return null; }
}

let serverLocale: Locale = readStored(SERVER_KEY) ?? DEFAULT_LOCALE;
let userLocale: Locale | null = readStored(USER_KEY);
let current: Locale = userLocale ?? serverLocale;
const listeners = new Set<() => void>();

function update() {
  const next = userLocale ?? serverLocale;
  if (next === current) return;
  current = next;
  if (typeof document !== "undefined") document.documentElement.lang = current;
  listeners.forEach((l) => l());
}
if (typeof document !== "undefined") document.documentElement.lang = current;

export const getLocale = (): Locale => current;
export const getServerLocale = (): Locale => serverLocale;
export const intlLocale = (l: Locale = current): string => INTL[l];

/** Locale configured on the server (GET /api/team `locale`). Unknown values fall back to "en". */
export function setServerLocale(v: unknown) {
  serverLocale = isLocale(v) ? v : DEFAULT_LOCALE;
  try { localStorage.setItem(SERVER_KEY, serverLocale); } catch { /* ignore */ }
  update();
}

/** Per-browser override (language toggle). null = follow the server config again. */
export function setUserLocale(v: Locale | null) {
  userLocale = v;
  try { if (v) localStorage.setItem(USER_KEY, v); else localStorage.removeItem(USER_KEY); } catch { /* ignore */ }
  update();
}

export function subscribeLocale(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Re-render on locale change; returns the active locale. */
export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

export type TParams = Record<string, string | number | null | undefined>;

/** Translate `key`; "{name}" placeholders are replaced from `params`. Falls back to English, then the key. */
export function t(key: TKey, params?: TParams): string {
  const s: string = (DICTS[current] as Record<string, string>)[key] ?? (EN as Record<string, string>)[key] ?? String(key);
  return params ? s.replace(/\{(\w+)\}/g, (m: string, k: string) => (params[k] != null ? String(params[k]) : m)) : s;
}

/** True when `key` exists (for server-provided codes such as insight ids). */
export const hasKey = (key: string): key is TKey => Object.prototype.hasOwnProperty.call(EN, key);

/** Locale-aware number formatting (grouping separators follow the active locale). */
export function fmtNumber(n: number, opts?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(intlLocale(), opts).format(n);
}

/** Date formatting via Intl in the active locale. */
export function fmtDate(d: Date, opts: Intl.DateTimeFormatOptions): string {
  return d.toLocaleDateString(intlLocale(), opts);
}
