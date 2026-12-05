// Text selection for the /live "How it works" panel. Pure (no React), so tests/test_live_howto.mjs can run it.
// A configured owner name is interpolated into the "{owner}" variants; without one the panel uses separately
// worded fallback sentences ("the owner" / "pemilik"), never "{owner}" replaced by an empty string.

/** The keys this module reads; a subset of the i18n TKey union (kept structural so no React import is needed). */
export type HowtoKey =
  | "live.howto.owner" | "live.howto.ownerNone"
  | "live.howto.what" | "live.howto.whatNone"
  | "live.howto.who" | "live.howto.status" | "live.howto.controls" | "live.howto.privacy";

type Tr = (key: HowtoKey, params?: Record<string, string>) => string;

/** Owner name from the public feed: a trimmed non-empty string, else null (missing, null, blank, wrong type). */
export function ownerName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  return s ? s : null;
}

export interface HowtoText {
  callout: string;
  /** Five points in display order; the status point (index 2) contains the "{icon}" marker. */
  points: string[];
}

export function howtoText(tr: Tr, rawOwner: unknown): HowtoText {
  const owner = ownerName(rawOwner);
  return {
    callout: owner ? tr("live.howto.owner", { owner }) : tr("live.howto.ownerNone"),
    points: [
      owner ? tr("live.howto.what", { owner }) : tr("live.howto.whatNone"),
      tr("live.howto.who"),
      tr("live.howto.status"),
      tr("live.howto.controls"),
      tr("live.howto.privacy"),
    ],
  };
}

export const ICON_MARK = "{icon}";
