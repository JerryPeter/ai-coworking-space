// Auto orbit + celebration controls shared by the dashboard Options tab and the /live popover.
// Stateless: the caller owns the MotionPrefs state and persistence (separate storage keys per page).
import { t, type TKey } from "../i18n";
import { unlockAudio } from "./popSound";
import type { MotionPrefs } from "./motionPrefs";

const LEVELS: readonly TKey[] = ["office.opt.orbitLvl1", "office.opt.orbitLvl2", "office.opt.orbitLvl3", "office.opt.orbitLvl4", "office.opt.orbitLvl5"];

export const prefersReducedMotion = () =>
  typeof window !== "undefined" && (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);

interface Props {
  prefs: MotionPrefs;
  onChange: (next: MotionPrefs) => void;
  /** Unique prefix for input ids / radio group names. */
  name: string;
}

/** Orbit on/off, speed level 1..5 and direction (+ the reduced-motion hint when that media query matches). */
export function OrbitFields({ prefs, onChange, name }: Props) {
  const set = (patch: Partial<MotionPrefs>) => onChange({ ...prefs, ...patch });
  const off = !prefs.orbit;
  const speedId = `${name}-speed`;
  return (
    <>
      <label className="opt-chk"><input type="checkbox" checked={prefs.orbit} onChange={(e) => set({ orbit: e.target.checked })} /> {t("office.opt.orbitOn")}</label>
      <div className={`opt-range${off ? " is-off" : ""}`}>
        <label htmlFor={speedId}>{t("office.opt.orbitSpeed")}</label>
        <input id={speedId} type="range" min={1} max={5} step={1} value={prefs.speed} disabled={off}
          aria-valuetext={t(LEVELS[prefs.speed - 1])}
          onChange={(e) => { const v = Number(e.target.value); if (v >= 1 && v <= 5) set({ speed: v as MotionPrefs["speed"] }); }} />
        <span className="opt-range-val" aria-hidden="true">{t(LEVELS[prefs.speed - 1])}</span>
      </div>
      <div role="radiogroup" aria-label={t("office.opt.orbitDir")}>
        <label className="opt-chk"><input type="radio" name={`${name}-dir`} checked={prefs.dir === 1} disabled={off} onChange={() => set({ dir: 1 })} /> {t("office.opt.orbitCW")}</label>
        <label className="opt-chk"><input type="radio" name={`${name}-dir`} checked={prefs.dir === -1} disabled={off} onChange={() => set({ dir: -1 })} /> {t("office.opt.orbitCCW")}</label>
      </div>
      {prefersReducedMotion() && <p className="opt-hint">{t("office.opt.reduceHint")}</p>}
    </>
  );
}

/** Celebration on/off + sound on/off. Labels differ per page (dashboard: long form, /live popover: short form). */
export function CelebrateFields({ prefs, onChange, labels }: Omit<Props, "name"> & { labels: { celebrate: TKey; sound: TKey } }) {
  const set = (patch: Partial<MotionPrefs>) => onChange({ ...prefs, ...patch });
  return (
    <>
      <label className="opt-chk"><input type="checkbox" checked={prefs.celebrate} onChange={(e) => set({ celebrate: e.target.checked })} /> {t(labels.celebrate)}</label>
      <label className="opt-chk"><input type="checkbox" checked={prefs.sound} onChange={(e) => { if (e.target.checked) unlockAudio(); set({ sound: e.target.checked }); }} /> {t(labels.sound)}</label>
    </>
  );
}
