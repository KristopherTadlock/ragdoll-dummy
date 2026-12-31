/**
 * Synthesized hammer thud: filtered noise burst + low sine drop.
 * No audio assets (PWA stays one bundle). The AudioContext is created
 * lazily inside a user gesture (the swing click/tap) so autoplay
 * policies are satisfied; failures are silent by design.
 */

let context: AudioContext | null = null;
let noiseBuffer: AudioBuffer | null = null;

function ensureContext(): AudioContext | null {
  try {
    if (!context) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!Ctor) return null;
      context = new Ctor();
      const length = Math.floor(context.sampleRate * 0.3);
      noiseBuffer = context.createBuffer(1, length, context.sampleRate);
      const data = noiseBuffer.getChannelData(0);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * (1 - i / length);
      }
    }
    if (context.state === 'suspended') void context.resume();
    return context;
  } catch {
    return null;
  }
}

/** Call from the swing gesture so the context unlocks before impact. */
export function primeThudAudio(): void {
  ensureContext();
}

/** intensity 0..1: bigger when bricks break free. */
export function playThud(intensity: number): void {
  const ctx = ensureContext();
  if (!ctx || !noiseBuffer) return;
  try {
    const now = ctx.currentTime;
    const level = 0.25 + 0.55 * Math.max(0, Math.min(1, intensity));

    // Crack/thump body: low-passed noise with a fast decay.
    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(900 + 600 * intensity, now);
    filter.frequency.exponentialRampToValueAtTime(180, now + 0.18);
    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(level, now);
    noiseGain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
    noise.connect(filter).connect(noiseGain).connect(ctx.destination);
    noise.start(now);
    noise.stop(now + 0.25);

    // Low sine "whump" under the crack.
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(95, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.16);
    const oscGain = ctx.createGain();
    oscGain.gain.setValueAtTime(level * 0.9, now);
    oscGain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
    osc.connect(oscGain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.22);
  } catch {
    // Audio is decoration; never break the swing over it.
  }
}
