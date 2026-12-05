// /live "How it works" panel. Always starts closed (trigger only).
//   wide (> 780 px):    pill bottom-left of the scene -> non-modal panel (324 px) in the same corner; click outside,
//                       the close button or Esc closes it (same focus/outside-click pattern as MotionPopover).
//   compact (<= 780 px): small round "?" in the top-right .live-corner (next to EN/ID) -> bottom sheet
//                       (role="dialog", aria-modal); every close path returns focus to the "?" trigger.
// 780 px is the breakpoint where the scene's roster leaves the right edge and docks at the bottom (live.css), so
// the bottom-left corner is only free above it.
// The owner name comes from the public feed and is rendered as plain React text (never as HTML).
import { Hand, Info, Lightbulb, Lock, PartyPopper, ShieldCheck, Users, X, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { t } from "../i18n";
import { howtoText, ICON_MARK } from "./howItWorksText";

export const HOWTO_PANEL_ID = "live-howto";
const TITLE_ID = "live-howto-title";
const COMPACT_QUERY = "(max-width: 780px)";
const POINT_ICONS: LucideIcon[] = [Info, Users, Lightbulb, Hand, ShieldCheck];

const compactNow = () => window.matchMedia?.(COMPACT_QUERY).matches ?? false;

/** True at <= 780 px; follows viewport changes. */
export function useCompact(): boolean {
  const [compact, setCompact] = useState(compactNow);
  useEffect(() => {
    const mq = window.matchMedia?.(COMPACT_QUERY);
    if (!mq) return;
    const on = () => setCompact(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return compact;
}

/** Open state + trigger ref. close(true) moves focus back to the trigger after the re-render (the wide pill is
 *  hidden while the panel is open, so it can only take focus once it is visible again). */
export function useHowItWorks() {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const close = useCallback((back: boolean) => { refocus.current = back; setOpen(false); }, []);
  const toggle = useCallback(() => { refocus.current = false; setOpen((o) => !o); }, []);
  useEffect(() => {
    if (!open && refocus.current) { refocus.current = false; btnRef.current?.focus(); }
  }, [open]);
  return { open, close, toggle, btnRef };
}

interface TriggerProps { open: boolean; compact: boolean; onToggle: () => void; btnRef: RefObject<HTMLButtonElement | null> }

/** compact: round "?" for .live-corner; wide: labelled pill bottom-left (hidden while its panel is open). */
export function HowItWorksTrigger({ open, compact, onToggle, btnRef }: TriggerProps) {
  const title = t("live.howto.title");
  return (
    <button ref={btnRef} type="button" className={compact ? "howto-fab" : "howto-pill"} hidden={!compact && open}
      aria-expanded={open} aria-controls={HOWTO_PANEL_ID} aria-label={compact ? title : undefined} title={compact ? title : undefined}
      onClick={onToggle}>
      <span className="howto-q" aria-hidden="true">?</span>
      {!compact && <span className="howto-pill-label">{title}</span>}
    </button>
  );
}

function withIcon(text: string): ReactNode {
  const i = text.indexOf(ICON_MARK);
  if (i < 0) return text;
  return (
    <>
      {text.slice(0, i)}
      <PartyPopper className="howto-inline-icon" aria-hidden="true" focusable="false" size={15} strokeWidth={2} />
      {text.slice(i + ICON_MARK.length)}
    </>
  );
}

interface PanelProps { compact: boolean; owner: unknown; onClose: (refocus: boolean) => void; anchor: RefObject<HTMLButtonElement | null> }

export function HowItWorksPanel({ compact, owner, onClose, anchor }: PanelProps) {
  const box = useRef<HTMLDivElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const text = howtoText(t, owner);

  useEffect(() => {
    closeBtn.current?.focus();
    // Esc works wherever focus is (the panel is plain DOM, not a <dialog>); removed on close/unmount.
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") onClose(true); };
    const onDown = (e: PointerEvent) => {
      const n = e.target as Node;
      // The trigger toggles on its own click; a click elsewhere closes. Wide panel: non-modal, focus stays
      // where the user clicked (MotionPopover pattern). Bottom sheet: focus returns to the trigger.
      if (!box.current?.contains(n) && !anchor.current?.contains(n)) onClose(compact);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("pointerdown", onDown, true); };
  }, [compact, onClose, anchor]);

  // Bottom sheet is modal: keep Tab inside it (close button <-> scrollable body).
  const onTab = (e: KeyboardEvent) => {
    if (!compact || e.key !== "Tab") return;
    const items = [...(box.current?.querySelectorAll<HTMLElement>("button, [tabindex='0']") ?? [])];
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };

  const a11y = compact
    ? { role: "dialog", "aria-modal": true, "aria-labelledby": TITLE_ID }
    : { role: "region", "aria-labelledby": TITLE_ID };
  return (
    <div ref={box} id={HOWTO_PANEL_ID} className={`howto-panel ${compact ? "is-sheet" : "is-float"}`} {...a11y} onKeyDown={onTab}>
      {compact && <div className="howto-handle" aria-hidden="true" />}
      <div className="howto-head">
        <span className="howto-q" aria-hidden="true">?</span>
        <h2 id={TITLE_ID} className="howto-title">{t("live.howto.title")}</h2>
        <button ref={closeBtn} type="button" className="howto-close" aria-label={t("live.howto.close")} title={t("live.howto.close")}
          onClick={() => onClose(true)}><X size={16} strokeWidth={2.75} aria-hidden="true" /></button>
      </div>
      {/* tabIndex: the body can scroll (fallback when it does not fit), so keyboard users can reach it. */}
      <div className="howto-body" tabIndex={0}>
        <p className="howto-callout"><Lock aria-hidden="true" focusable="false" size={16} strokeWidth={2.25} /><span>{text.callout}</span></p>
        <ul className="howto-list">
          {text.points.map((p, i) => {
            const Icon = POINT_ICONS[i];
            return (
              <li key={i}>
                <span className="howto-dot" aria-hidden="true"><Icon size={11} strokeWidth={2.75} /></span>
                <span>{withIcon(p)}</span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
