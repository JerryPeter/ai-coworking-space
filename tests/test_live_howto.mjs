// Unit tests for the /live "How it works" text selection (owner name vs fallback wording) and its dictionary.
// Run: node tests/test_live_howto.mjs   (Node >= 23 strips the TypeScript types; no build step, no dependencies.)
import { howtoText, ICON_MARK, ownerName } from "../src/live/howItWorksText.ts";
import * as live from "../src/i18n/dict/live.ts";

let checks = 0, failed = 0;
function check(label, got, want) {
  checks++;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(ok ? "PASS" : "FAIL", label, ok ? "" : `(got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`);
}
// Same placeholder rule as t() in src/i18n/index.ts.
const tr = (dict) => (key, params) => {
  const s = dict[key] ?? key;
  return params ? s.replace(/\{(\w+)\}/g, (m, k) => (params[k] != null ? String(params[k]) : m)) : s;
};
const en = tr(live.en), id = tr(live.id);

check("ownerName: trims", ownerName("  Your Name "), "Your Name");
for (const [label, v] of [["null", null], ["undefined", undefined], ["empty", ""], ["blank", "   "], ["number", 7], ["object", {}]]) {
  check(`ownerName: ${label} -> null`, ownerName(v), null);
}

const withName = howtoText(en, "Your Name");
check("en owner: callout", withName.callout, "Only tasks from the owner, Your Name, are carried out here.");
check("en owner: point 1", withName.points[0],
  "What is this: the 3D virtual office of Your Name's AI agents, where they work in real time. Each character is one AI agent with its own role.");
check("en: five points", withName.points.length, 5);
check("en: status point carries the icon marker once", withName.points[2].split(ICON_MARK).length, 2);
check("en: only the status point has the icon marker", withName.points.filter((p) => p.includes(ICON_MARK)).length, 1);

for (const v of [null, undefined, "", "  "]) {
  const f = howtoText(en, v);
  check(`en fallback (${JSON.stringify(v)}): callout`, f.callout, "Only tasks from the owner are carried out here.");
  check(`en fallback (${JSON.stringify(v)}): point 1`, f.points[0],
    "What is this: the 3D virtual office of the owner's AI agents, where they work in real time. Each character is one AI agent with its own role.");
}

const idName = howtoText(id, "Your Name");
check("id owner: callout", idName.callout, "Hanya tugas dari pemilik, Your Name, yang dijalankan di sini.");
check("id owner: point 1", idName.points[0],
  "Apa ini: kantor virtual 3D tempat AI Agent milik Your Name bekerja secara real-time. Setiap karakter adalah satu agen AI dengan perannya masing-masing.");
const idNone = howtoText(id, null);
check("id fallback: callout", idNone.callout, "Hanya tugas dari pemilik yang dijalankan di sini.");
check("id fallback: point 1", idNone.points[0],
  "Apa ini: kantor virtual 3D tempat AI Agent milik pemilik bekerja secara real-time. Setiap karakter adalah satu agen AI dengan perannya masing-masing.");
check("id: status point carries the icon marker", idNone.points[2].includes(ICON_MARK), true);

check("no {owner} left over in any rendered string",
  [withName, idName, howtoText(en, null), idNone].flatMap((x) => [x.callout, ...x.points]).filter((s) => s.includes("{owner}")), []);
check("owner name is inserted literally (no second placeholder pass)", howtoText(en, "{icon}").callout,
  "Only tasks from the owner, {icon}, are carried out here.");
const howtoKeys = Object.keys(live.en).filter((k) => k.startsWith("live.howto."));
check("id has every live.howto key", howtoKeys.filter((k) => !(k in live.id)), []);
check("no emoji in the howto strings (icons are SVG)",
  howtoKeys.flatMap((k) => [live.en[k], live.id[k]]).filter((s) => /\p{Extended_Pictographic}/u.test(s)), []);

console.log(`\n${checks - failed}/${checks} passed`);
process.exit(failed ? 1 : 0);
