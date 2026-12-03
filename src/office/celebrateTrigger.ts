// "Task finished" detector for the 3D Office celebration. Pure (no Three.js, no DOM, no imports) so it can be
// unit-tested with plain node (tests/test_celebrate_trigger.mjs).
//
// Source of truth = status transitions the scene already receives (dashboard: /api/office/state + OpenClaw;
// /live: /api/public/office). A celebration fires for an agent that went working -> idle|break and:
//   - was seen working for >= minWorkMs (two 5 s polls: a one-poll "working" blip never celebrates),
//   - stays out of "working" for confirmMs (a one-poll idle flicker inside a long job never celebrates),
//   - the first sighting of an agent is only a baseline (page load, scene remount, new agent: no celebration),
//   - transitions seen during the quiet period after rebaseline() (tab back from hidden, long frame gap) only
//     update the baseline, so a backlog never replays.
// Finishers confirmed within mergeMs of each other become one celebration; at most one celebration per
// cooldownMs, and anything confirmed during the cooldown waits as ONE merged group (queue length 1).
// Times are caller-supplied milliseconds, never read here.

export interface TriggerConfig {
  minWorkMs: number;
  confirmMs: number;
  mergeMs: number;
  cooldownMs: number;
  /** Statuses that count as "finished" when reached from "working". */
  done: readonly string[];
}

export const TRIGGER_DEFAULTS: TriggerConfig = {
  minWorkMs: 8_000,
  confirmMs: 6_000,
  mergeMs: 1_500,
  cooldownMs: 10_000,
  done: ["idle", "break"],
};

interface Track { status: string; since: number; cand: number | null }

export class CompletionTrigger {
  private cfg: TriggerConfig;
  private agents = new Map<string, Track>();
  /** Confirmed finishers waiting to be celebrated (insertion order = finish order) -> confirm time. */
  private ready = new Map<string, number>();
  private quietUntil = -Infinity;
  private lastFire = -Infinity;

  constructor(cfg: Partial<TriggerConfig> = {}) {
    this.cfg = { ...TRIGGER_DEFAULTS, ...cfg };
  }

  /** Feed the agent's current status (call on every data push; repeated equal statuses are no-ops). */
  observe(id: string, status: string, now: number): void {
    const tr = this.agents.get(id);
    if (!tr) { this.agents.set(id, { status, since: now, cand: null }); return; } // first sighting = baseline
    if (tr.status === status) return;
    const prev = tr.status, workedMs = now - tr.since; // `since` = start of the previous status
    tr.status = status; tr.since = now;
    const done = this.cfg.done.includes(status);
    if (prev === "working" && done && now >= this.quietUntil && workedMs >= this.cfg.minWorkMs) tr.cand = now;
    else if (!done) { tr.cand = null; this.ready.delete(id); } // back to work (flicker) / offline / error: cancel
  }

  /** Agent removed from the scene. */
  forget(id: string): void { this.agents.delete(id); this.ready.delete(id); }

  /** Drop pending celebrations and ignore transitions until now + holdMs (they only move the baseline). */
  rebaseline(now: number, holdMs = 6_000): void {
    this.quietUntil = now + holdMs;
    this.ready.clear();
    for (const tr of this.agents.values()) tr.cand = null;
  }

  /** Call every frame (or at least every ~250 ms). Returns the ids to celebrate now, or null. */
  poll(now: number): string[] | null {
    for (const [id, tr] of this.agents) {
      if (tr.cand !== null && now - tr.cand >= this.cfg.confirmMs) {
        tr.cand = null;
        if (!this.ready.has(id)) this.ready.set(id, now);
      }
    }
    if (!this.ready.size) return null;
    let first = Infinity;
    for (const v of this.ready.values()) first = Math.min(first, v);
    if (now - first < this.cfg.mergeMs || now - this.lastFire < this.cfg.cooldownMs) return null;
    const ids = [...this.ready.keys()];
    this.ready.clear(); this.lastFire = now;
    return ids;
  }

  /** Confirmed + awaiting-confirmation count (tests / debugging). */
  get pending(): number {
    let n = this.ready.size;
    for (const tr of this.agents.values()) if (tr.cand !== null) n++;
    return n;
  }
}
