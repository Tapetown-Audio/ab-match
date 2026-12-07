/**
 * Built-in Synthetic "Dynamic vs. Brickwalled" Mastering Demo Generator.
 *
 * Synthesizes an 8-second stereo studio rhythm groove (punchy kick, snappy snare,
 * hi-hat, warm bassline, and stereo chord stabs) rendered in two mastering passes:
 * - Track A: Dynamic Master (~ -13.0 LUFS, open transients, high crest factor)
 * - Track B: Brickwalled Master (~ -7.0 LUFS, heavily limited/crushed transients,
 *   plus +180 ms extra head silence so Auto-Align Offset is immediately demonstrable)
 */

import { analyzeLoudness } from "./loudness.js";

/**
 * Deterministic PRNG for noise transients (snare wire / hi-hat).
 * @param {number} seed
 */
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return (s / 4294967296) * 2 - 1;
  };
}

/**
 * Simple lookahead-free soft-clip + brickwall envelope limiter to model an
 * over-pushed mastering chain (~6 dB louder, crushed drum transients).
 * @param {Float32Array[]} channels
 * @param {number} sampleRate
 * @param {number} driveGain
 * @param {number} ceiling
 * @returns {Float32Array[]}
 */
function applyBrickwallLimiter(channels, sampleRate, driveGain, ceiling = 0.944) {
  const len = channels[0].length;
  const outL = new Float32Array(len);
  const outR = new Float32Array(len);
  const inL = channels[0];
  const inR = channels[1];

  const releaseCoeff = Math.exp(-1 / (0.045 * sampleRate));
  let env = 0;

  for (let i = 0; i < len; i++) {
    const xL = inL[i] * driveGain;
    const xR = inR[i] * driveGain;
    const peak = Math.max(Math.abs(xL), Math.abs(xR));
    if (peak > env) {
      env = peak;
    } else {
      env = env * releaseCoeff + peak * (1 - releaseCoeff);
    }
    const gain = env > ceiling ? ceiling / env : 1.0;
    // Soft saturate residual overshoots before hard ceiling
    const yL = xL * gain;
    const yR = xR * gain;
    outL[i] = Math.tanh(yL / ceiling) * ceiling;
    outR[i] = Math.tanh(yR / ceiling) * ceiling;
  }

  return [outL, outR];
}

/**
 * Scales stereo channels to hit an exact target Integrated LUFS.
 * @param {Float32Array[]} channels
 * @param {number} sampleRate
 * @param {number} targetLufs
 * @param {number} [ceilingLinear]
 * @returns {Float32Array[]}
 */
function scaleToTargetLufs(channels, sampleRate, targetLufs, ceilingLinear = 0.944) {
  const m = analyzeLoudness(channels, sampleRate);
  if (!Number.isFinite(m.integratedLufs)) return channels;
  const gain = Math.pow(10, (targetLufs - m.integratedLufs) / 20);
  return channels.map((ch) => {
    const out = new Float32Array(ch.length);
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i] * gain;
      out[i] = v > ceilingLinear ? ceilingLinear : v < -ceilingLinear ? -ceilingLinear : v;
    }
    return out;
  });
}

/**
 * Prepends exact head silence (in milliseconds) to a stereo track.
 * @param {Float32Array[]} channels
 * @param {number} sampleRate
 * @param {number} headSilenceMs
 * @returns {Float32Array[]}
 */
function prependSilence(channels, sampleRate, headSilenceMs) {
  const pad = Math.max(0, Math.round((headSilenceMs / 1000) * sampleRate));
  if (pad === 0) return channels;
  return channels.map((ch) => {
    const out = new Float32Array(ch.length + pad);
    out.set(ch, pad);
    return out;
  });
}

/**
 * Generates the built-in 2-track Dynamic (-13 LUFS) vs. Brickwalled (-7 LUFS) demo.
 *
 * @param {{ sampleRate?: number, durationSec?: number, brickwalledHeadSilenceMs?: number }} [options]
 * @returns {{
 *   sampleRate: number,
 *   tracks: Array<{
 *     id: string,
 *     label: string,
 *     filename: string,
 *     sampleRate: number,
 *     numChannels: number,
 *     bitDepth: number,
 *     formatName: string,
 *     durationSec: number,
 *     channels: Float32Array[]
 *   }>
 * }}
 */
export function generateDynamicVsBrickwalledDemo(options = {}) {
  const sampleRate = options.sampleRate ?? 44100;
  const bpm = 112;
  const beatSec = 60 / bpm;
  const beats = 16; // 4 bars (~8.57 s)
  const durationSec = options.durationSec ?? beats * beatSec;
  const numFrames = Math.round(durationSec * sampleRate);
  const headSilenceMs = options.brickwalledHeadSilenceMs ?? 180;

  const left = new Float32Array(numFrames);
  const right = new Float32Array(numFrames);
  const rng = makeRng(20261207);

  // Subtle bar chord progression in A minor (A2/E3/A3/C4 -> F2/C3/F3/A3 -> C3/G3/C4/E4 -> G2/D3/G3/B3)
  const chordRoots = [110.0, 87.31, 130.81, 98.0];
  const chordVoicings = [
    [220.0, 261.63, 329.63, 440.0],
    [174.61, 220.0, 261.63, 349.23],
    [196.0, 261.63, 329.63, 392.0],
    [196.0, 246.94, 293.66, 392.0],
  ];

  // 1. Synthesize musical bass + warm stereo guitar/keys pad with rhythmic pulse
  for (let i = 0; i < numFrames; i++) {
    const t = i / sampleRate;
    const beatPos = t / beatSec;
    const barIdx = Math.min(3, Math.floor(beatPos / 4));
    const eighthPos = (beatPos * 2) % 1;
    const bassEnv = Math.exp(-eighthPos * 4.5);

    const rootHz = chordRoots[barIdx];
    const bass =
      (Math.sin(2 * Math.PI * rootHz * t) * 0.72 +
        Math.sin(2 * Math.PI * rootHz * 2 * t) * 0.22 +
        Math.sin(2 * Math.PI * rootHz * 3 * t) * 0.06) *
      bassEnv *
      0.16;

    // Gentle stereo electric guitar/organ chord pulse on beat subdivisions
    const chordPulse = 0.45 + 0.55 * Math.exp(-((beatPos % 1) * 3.8));
    const freqs = chordVoicings[barIdx];
    let gL = 0;
    let gR = 0;
    for (let v = 0; v < freqs.length; v++) {
      const f = freqs[v];
      // Slight stereo detune and panning across voices
      const sL = Math.sin(2 * Math.PI * (f * (1 - 0.0012 * (v - 1.5))) * t + v * 0.6);
      const sR = Math.sin(2 * Math.PI * (f * (1 + 0.0012 * (v - 1.5))) * t + v * 1.1);
      const panL = v % 2 === 0 ? 0.72 : 0.36;
      const panR = v % 2 === 0 ? 0.36 : 0.72;
      gL += sL * panL;
      gR += sR * panR;
    }
    gL *= 0.045 * chordPulse;
    gR *= 0.045 * chordPulse;

    left[i] += bass + gL;
    right[i] += bass + gR;
  }

  // 2. Synthesize punchy dynamic drum transients (kick, snare, closed hi-hat)
  const addKick = (startSample, amp = 0.72) => {
    const dur = Math.round(0.24 * sampleRate);
    let phase = 0;
    for (let n = 0; n < dur && startSample + n < numFrames; n++) {
      const t = n / sampleRate;
      const freq = 48 + 115 * Math.exp(-t * 42);
      phase += (2 * Math.PI * freq) / sampleRate;
      const body = Math.sin(phase) * Math.exp(-t * 14);
      const click = Math.sin(2 * Math.PI * 1900 * t) * Math.exp(-t * 240) * 0.28;
      const sample = (body + click) * amp;
      left[startSample + n] += sample;
      right[startSample + n] += sample;
    }
  };

  const addSnare = (startSample, amp = 0.68) => {
    const dur = Math.round(0.22 * sampleRate);
    let lpL = 0;
    let lpR = 0;
    for (let n = 0; n < dur && startSample + n < numFrames; n++) {
      const t = n / sampleRate;
      const shell =
        (Math.sin(2 * Math.PI * 192 * t) * 0.7 + Math.sin(2 * Math.PI * 335 * t) * 0.3) *
        Math.exp(-t * 22);
      const snap = Math.sin(2 * Math.PI * 1100 * t) * Math.exp(-t * 160) * 0.35;
      const nL = rng();
      const nR = rng();
      lpL = lpL * 0.35 + nL * 0.65;
      lpR = lpR * 0.35 + nR * 0.65;
      const wireEnv = Math.exp(-t * 26) * 0.48;
      const sL = (shell + snap + lpL * wireEnv) * amp;
      const sR = (shell + snap + lpR * wireEnv) * amp;
      left[startSample + n] += sL;
      right[startSample + n] += sR;
    }
  };

  const addHat = (startSample, amp = 0.16, open = false) => {
    const dur = Math.round((open ? 0.14 : 0.045) * sampleRate);
    let prev = 0;
    for (let n = 0; n < dur && startSample + n < numFrames; n++) {
      const t = n / sampleRate;
      const white = rng();
      // Simple high-pass difference filter for crisp hat shimmer
      const hp = white - prev * 0.88;
      prev = white;
      const env = Math.exp(-t * (open ? 22 : 85));
      const s = hp * env * amp;
      // Pan hat slightly left
      left[startSample + n] += s * 0.68;
      right[startSample + n] += s * 0.42;
    }
  };

  // Schedule 4 bars of a crisp rock/indie drum pattern
  for (let bar = 0; bar < 4; bar++) {
    const barBeat = bar * 4;
    const kickBeats = [0, 1.5, 2, 2.75];
    const snareBeats = [1, 3];
    for (const kb of kickBeats) {
      addKick(Math.round((barBeat + kb) * beatSec * sampleRate), kb === 0 ? 0.78 : 0.66);
    }
    for (const sb of snareBeats) {
      addSnare(Math.round((barBeat + sb) * beatSec * sampleRate), 0.72);
    }
    for (let eighth = 0; eighth < 8; eighth++) {
      const accent = eighth % 2 === 0 ? 0.17 : 0.11;
      addHat(
        Math.round((barBeat + eighth * 0.5) * beatSec * sampleRate),
        accent,
        bar === 3 && eighth === 7
      );
    }
  }

  // Smooth 10 ms fade-in and 80 ms fade-out on source groove
  const fadeIn = Math.round(0.01 * sampleRate);
  const fadeOut = Math.round(0.08 * sampleRate);
  for (let i = 0; i < fadeIn; i++) {
    const g = i / fadeIn;
    left[i] *= g;
    right[i] *= g;
  }
  for (let i = 0; i < fadeOut; i++) {
    const g = i / fadeOut;
    const idx = numFrames - 1 - i;
    left[idx] *= g;
    right[idx] *= g;
  }

  // Pass A: Dynamic Master (~ -13.0 LUFS, -1.0 dBFS peak headroom, intact drum punch)
  const dynamicChannels = scaleToTargetLufs([left, right], sampleRate, -13.0, 0.891);

  // Pass B: Brickwalled Master (~ -7.0 LUFS, heavily limited + +180 ms extra head silence)
  // Drive hard into brickwall limiter so transients squash by ~6 dB and RMS rises to -7.0 LUFS
  const driven = applyBrickwallLimiter(dynamicChannels, sampleRate, 3.6, 0.955);
  const brickwalledRaw = scaleToTargetLufs(driven, sampleRate, -7.0, 0.966);
  const brickwalledChannels = prependSilence(brickwalledRaw, sampleRate, headSilenceMs);

  return {
    sampleRate,
    tracks: [
      {
        id: "A",
        label: "Dynamic Master (-13 LUFS)",
        filename: "demo-dynamic-master-13lufs.wav",
        sampleRate,
        numChannels: 2,
        bitDepth: 24,
        formatName: "24-bit PCM (Demo)",
        durationSec: dynamicChannels[0].length / sampleRate,
        channels: dynamicChannels,
      },
      {
        id: "B",
        label: "Brickwalled Master (-7 LUFS)",
        filename: "demo-brickwalled-master-7lufs.wav",
        sampleRate,
        numChannels: 2,
        bitDepth: 24,
        formatName: "24-bit PCM (Demo)",
        durationSec: brickwalledChannels[0].length / sampleRate,
        channels: brickwalledChannels,
      },
    ],
  };
}
