/** Optional sound and vibration when a sale is paid. Off by default; the choice is kept on this phone only. */
const KEY = 'kp_paid_cue';

export function cueEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) === 'on';
  } catch {
    return false;
  }
}

export function setCue(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off');
  } catch {
    // storage unavailable: the cue simply stays off
  }
}

export function playPaidCue(): void {
  try {
    navigator.vibrate?.([120, 60, 120]);
  } catch {
    // not supported
  }
  try {
    const Ctx =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const tone = (freq: number, start: number) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + start);
      g.gain.exponentialRampToValueAtTime(0.2, ctx.currentTime + start + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + start + 0.18);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + start);
      o.stop(ctx.currentTime + start + 0.2);
    };
    tone(880, 0);
    tone(1320, 0.2);
    setTimeout(() => ctx.close().catch(() => undefined), 800);
  } catch {
    // audio blocked
  }
}
