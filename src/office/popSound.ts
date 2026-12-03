// Synthetic celebration "pop" (WebAudio, no audio file). Browsers only allow an AudioContext after a user gesture,
// so the context is created/resumed exclusively by unlockAudio(), called from the sound checkbox handler when it is
// ticked. playPop() is a silent no-op until then (sound is off by default).
let ctx: AudioContext | null = null;

export function unlockAudio(): void {
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    if (!ctx) ctx = new AC();
    if (ctx.state === "suspended") void ctx.resume().catch(() => { /* still locked: stays silent */ });
  } catch { /* audio unavailable */ }
}

/** One rising pop: sine 660 -> 880 Hz in 0.08 s, exponential decay, ~0.15 s total, peak gain 0.12. */
export function playPop(): void {
  if (!ctx || ctx.state !== "running") return;
  try {
    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, t0);
    osc.frequency.exponentialRampToValueAtTime(880, t0 + 0.08);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.15);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0); osc.stop(t0 + 0.16);
    osc.onended = () => { osc.disconnect(); gain.disconnect(); };
  } catch { /* ignore */ }
}
