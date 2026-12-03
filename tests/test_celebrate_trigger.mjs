// Unit tests for the pure celebration trigger + motion prefs. Run: node tests/test_celebrate_trigger.mjs
// (Node >= 23 strips the TypeScript types of the imported .ts modules; no build step, no dependencies.)
import { CompletionTrigger, TRIGGER_DEFAULTS } from "../src/office/celebrateTrigger.ts";
import { LIVE_MOTION_KEY, MOTION_DEFAULTS, MOTION_KEY, ORBIT_SPEEDS, orbitSpeed, parseMotion, readMotion, writeMotion } from "../src/office/motionPrefs.ts";

let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
}
const S = 1000;
/** Poll every 250 ms from `from` to `to` (inclusive); return every non-null result with its time. */
function run(tr, from, to) {
  const out = [];
  for (let t = from; t <= to; t += 250) { const r = tr.poll(t); if (r) out.push([t, r]); }
  return out;
}

// --- trigger: basic finish ---
{
  const tr = new CompletionTrigger();
  tr.observe("a", "working", 0); // baseline
  tr.observe("a", "working", 5 * S);
  tr.observe("a", "idle", 20 * S);
  const fired = run(tr, 20 * S, 40 * S);
  check("working(20s) -> idle fires exactly once", fired.length, 1);
  check("fires after confirm + merge window", fired[0]?.[0], 20 * S + TRIGGER_DEFAULTS.confirmMs + TRIGGER_DEFAULTS.mergeMs);
  check("fired ids", fired[0]?.[1], ["a"]);
}
// --- initial data never celebrates ---
{
  const tr = new CompletionTrigger();
  tr.observe("a", "idle", 0); tr.observe("b", "break", 0);
  check("first sighting idle/break = baseline only", run(tr, 0, 30 * S).length, 0);
  check("nothing pending after baseline", tr.pending, 0);
}
// --- short working blip (one poll) does not celebrate ---
{
  const tr = new CompletionTrigger();
  tr.observe("a", "idle", 0); tr.observe("a", "working", 10 * S); tr.observe("a", "idle", 15 * S);
  check("working for 5 s (1 poll) -> no celebration", run(tr, 15 * S, 40 * S).length, 0);
}
// --- idle flicker inside a long job does not celebrate ---
{
  const tr = new CompletionTrigger();
  tr.observe("a", "working", 0); tr.observe("a", "idle", 60 * S);
  const early = run(tr, 60 * S, 64.75 * S); // polls keep running while the idle blip is visible
  tr.observe("a", "working", 65 * S);
  check("idle for one poll then working again -> no celebration", early.length + run(tr, 65 * S, 90 * S).length, 0);
}
// --- working -> offline / error / meeting is not a finished task ---
for (const st of ["offline", "error", "meeting"]) {
  const tr = new CompletionTrigger();
  tr.observe("a", "working", 0); tr.observe("a", st, 30 * S);
  check(`working -> ${st} -> no celebration`, run(tr, 30 * S, 60 * S).length, 0);
}
// --- idle then offline during confirmation cancels ---
{
  const tr = new CompletionTrigger();
  tr.observe("a", "working", 0); tr.observe("a", "idle", 30 * S); tr.observe("a", "offline", 33 * S);
  check("idle -> offline within confirm window -> cancelled", run(tr, 30 * S, 60 * S).length, 0);
}
// --- OpenClaw style: working -> break ---
{
  const tr = new CompletionTrigger();
  tr.observe("openclaw:x", "working", 0); tr.observe("openclaw:x", "break", 30 * S);
  check("working -> break celebrates", run(tr, 30 * S, 60 * S).map((x) => x[1]), [["openclaw:x"]]);
}
// --- merge: two finishers close together become one celebration ---
{
  const tr = new CompletionTrigger();
  tr.observe("a", "working", 0); tr.observe("b", "working", 0);
  tr.observe("a", "idle", 30 * S); tr.observe("b", "idle", 31 * S);
  const fired = run(tr, 30 * S, 60 * S);
  check("two finishers 1 s apart -> one merged celebration", fired.map((x) => x[1]), [["a", "b"]]);
}
// --- cooldown + queue length 1 ---
{
  const tr = new CompletionTrigger();
  for (const id of ["a", "b", "c"]) tr.observe(id, "working", 0);
  tr.observe("a", "idle", 30 * S);
  tr.observe("b", "idle", 39 * S); tr.observe("c", "idle", 40 * S); // confirmed during a's cooldown
  const fired = run(tr, 30 * S, 80 * S);
  check("cooldown: 2 celebrations total", fired.length, 2);
  check("cooldown: second is the merged queue", fired[1]?.[1], ["b", "c"]);
  check("cooldown: second waits >= cooldownMs", (fired[1]?.[0] ?? 0) - (fired[0]?.[0] ?? 0) >= TRIGGER_DEFAULTS.cooldownMs, true);
}
// --- cooldown is the spec value (>= 8 s) and actually delays a lone follower ---
{
  check("cooldown spec value 8-10 s", TRIGGER_DEFAULTS.cooldownMs >= 8_000 && TRIGGER_DEFAULTS.cooldownMs <= 10_000, true);
  check("confirm window longer than one 5 s poll", TRIGGER_DEFAULTS.confirmMs > 5_000, true);
  const tr = new CompletionTrigger();
  tr.observe("a", "working", 0); tr.observe("b", "working", 0);
  tr.observe("a", "idle", 30 * S);
  const first = run(tr, 30 * S, 38 * S); // a fires at 37.5 s
  tr.observe("b", "idle", 38 * S);     // b confirmed at 44 s, still inside a's cooldown
  const second = run(tr, 38.25 * S, 60 * S);
  check("lone follower waits for the cooldown", [first.length, second.length, second[0]?.[0] - first[0]?.[0] >= 8_000], [1, 1, true]);
}
// --- rebaseline (tab back from hidden): backlog never replays ---
{
  const tr = new CompletionTrigger();
  tr.observe("a", "working", 0); tr.observe("b", "working", 0);
  tr.observe("a", "idle", 30 * S); // pending, then the tab is hidden
  tr.rebaseline(32 * S);
  tr.observe("b", "idle", 34 * S); // first poll after returning (inside the hold)
  check("rebaseline drops pending + ignores backlog", run(tr, 32 * S, 60 * S).length, 0);
  tr.observe("a", "working", 60 * S); tr.observe("a", "idle", 90 * S);
  check("after the hold, real finishes celebrate again", run(tr, 90 * S, 120 * S).map((x) => x[1]), [["a"]]);
}
// --- forget ---
{
  const tr = new CompletionTrigger();
  tr.observe("a", "working", 0); tr.observe("a", "idle", 30 * S); tr.forget("a");
  check("forgotten agent never fires", run(tr, 30 * S, 60 * S).length, 0);
  tr.observe("a", "idle", 61 * S);
  check("re-added agent = fresh baseline", run(tr, 61 * S, 90 * S).length, 0);
}

// --- motion prefs ---
check("defaults", parseMotion(null), MOTION_DEFAULTS);
check("defaults: celebrate on, sound off, orbit off", [MOTION_DEFAULTS.celebrate, MOTION_DEFAULTS.sound, MOTION_DEFAULTS.orbit], [true, false, false]);
check("corrupt JSON -> defaults", parseMotion("{oops"), MOTION_DEFAULTS);
check("array -> defaults", parseMotion("[1,2]"), MOTION_DEFAULTS);
check("bad fields -> per-field defaults", parseMotion(JSON.stringify({ orbit: "yes", speed: 9, dir: 0, celebrate: false, sound: 1 })),
  { ...MOTION_DEFAULTS, celebrate: false });
check("valid round trip", parseMotion(JSON.stringify({ orbit: true, speed: 5, dir: -1, celebrate: false, sound: true })),
  { orbit: true, speed: 5, dir: -1, celebrate: false, sound: true });
check("keys differ dashboard vs live", MOTION_KEY !== LIVE_MOTION_KEY, true);
{
  const mem = new Map();
  const st = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) };
  writeMotion(MOTION_KEY, { ...MOTION_DEFAULTS, orbit: true, speed: 4 }, st);
  check("write/read dashboard key", readMotion(MOTION_KEY, st), { ...MOTION_DEFAULTS, orbit: true, speed: 4 });
  check("live key untouched", readMotion(LIVE_MOTION_KEY, st), MOTION_DEFAULTS);
  const broken = { getItem: () => { throw new Error("SecurityError"); }, setItem: () => { throw new Error("quota"); } };
  check("throwing storage -> defaults", readMotion(MOTION_KEY, broken), MOTION_DEFAULTS);
  writeMotion(MOTION_KEY, MOTION_DEFAULTS, broken); pass++; console.log("PASS throwing storage write is swallowed");
}
check("5 speed levels, increasing", ORBIT_SPEEDS.length === 5 && ORBIT_SPEEDS.every((v, i) => i === 0 || v > ORBIT_SPEEDS[i - 1]), true);
check("direction flips the sign", Math.sign(orbitSpeed({ speed: 3, dir: 1 })) === -Math.sign(orbitSpeed({ speed: 3, dir: -1 })), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
