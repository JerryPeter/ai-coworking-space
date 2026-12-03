// "Task finished" toast shared by the dashboard Office and /live. Shows agent display names only (never task
// titles or ids). A new `seq` re-shows it; 4 s visible, then a 0.2 s fade out. Motion lives in components.css
// (.celebrate-toast; prefers-reduced-motion = fade only). Deliberately no api/client/theme imports (/live bundle).
import { useEffect, useState } from "react";
import { t, useLocale } from "../i18n";

export const TOAST_MS = 4000;
const OUT_MS = 200;

/** "A", "A & B", "A, B & C" (separator word from office.toast.and). */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} ${t("office.toast.and")} ${names[names.length - 1]}`;
}

export function toastText(names: string[]): string {
  if (names.length === 1) return t("office.toast.one", { name: names[0] });
  if (names.length <= 3) return t("office.toast.list", { names: joinNames(names) });
  return t("office.toast.many", { n: names.length });
}

export default function CelebrateToast({ names, seq }: { names: string[]; seq: number }) {
  useLocale(); // re-render on language change
  const [phase, setPhase] = useState<"hidden" | "in" | "out">("hidden");

  useEffect(() => {
    if (!seq || !names.length) return;
    setPhase("in");
    const out = window.setTimeout(() => setPhase("out"), TOAST_MS);
    const end = window.setTimeout(() => setPhase("hidden"), TOAST_MS + OUT_MS);
    return () => { window.clearTimeout(out); window.clearTimeout(end); };
  }, [seq]); // seq is the trigger; `names` belong to that seq

  // The live region stays mounted so screen readers pick up the change; empty while hidden.
  return (
    <div className={`celebrate-toast${phase === "hidden" ? "" : ` is-${phase}`}`} role="status" aria-live="polite" aria-atomic="true">
      {phase === "hidden" ? null : <span key={seq} className="celebrate-toast-msg">{toastText(names)}</span>}
    </div>
  );
}
