/**
 * Automatic Start-Offset Alignment via FFT Cross-Correlation.
 *
 * Detects head-silence offsets between two mixes/masters (for example when a
 * master has +240 ms extra intro silence compared to a rough mix) over an
 * initial 10-second active window so A/B switching stays sample-locked.
 */

import { fft, ifft, nextPowerOfTwo } from "./fft.js";

/**
 * Downmixes multi-channel audio to a single Float32Array mono track.
 * @param {ArrayLike<number>[]} channels
 * @returns {Float32Array}
 */
export function downmixToMono(channels) {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new Error("downmixToMono requires at least one channel");
  }
  const len = channels[0].length;
  const mono = new Float32Array(len);
  const numCh = channels.length;
  if (numCh === 1) {
    mono.set(channels[0]);
    return mono;
  }
  const inv = 1 / numCh;
  for (let i = 0; i < len; i++) {
    let sum = 0;
    for (let c = 0; c < numCh; c++) sum += channels[c][i];
    mono[i] = sum * inv;
  }
  return mono;
}

/**
 * Finds the first sample index exceeding a relative amplitude threshold.
 * @param {Float32Array} signal
 * @param {number} relThreshold
 * @returns {number}
 */
function findOnsetIndex(signal, relThreshold = 0.01) {
  let peak = 0;
  for (let i = 0; i < signal.length; i++) {
    const a = Math.abs(signal[i]);
    if (a > peak) peak = a;
  }
  if (peak <= 1e-9) return -1;
  const thresh = peak * relThreshold;
  for (let i = 0; i < signal.length; i++) {
    if (Math.abs(signal[i]) >= thresh) return i;
  }
  return 0;
}

/**
 * Linearly resamples a mono slice from srcRate to dstRate.
 * @param {Float32Array} signal
 * @param {number} srcRate
 * @param {number} dstRate
 * @param {number} maxDstSamples
 * @returns {Float32Array}
 */
function resampleSliceLinear(signal, srcRate, dstRate, maxDstSamples) {
  const ratio = srcRate / dstRate;
  const dstLen = Math.min(maxDstSamples, Math.floor((signal.length - 1) / ratio));
  const out = new Float32Array(Math.max(0, dstLen));
  for (let i = 0; i < out.length; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    out[i] = signal[idx] * (1 - frac) + signal[idx + 1] * frac;
  }
  return out;
}

/**
 * Anti-aliased box-decimation by an integer factor with mean removal.
 * @param {Float32Array} signal
 * @param {number} start
 * @param {number} length
 * @param {number} factor
 * @returns {Float64Array}
 */
function decimateSignal(signal, start, length, factor) {
  const outLen = Math.floor(length / factor);
  const out = new Float64Array(outLen);
  const inv = 1 / factor;
  let mean = 0;
  for (let i = 0; i < outLen; i++) {
    let sum = 0;
    const base = start + i * factor;
    for (let k = 0; k < factor; k++) {
      sum += signal[base + k];
    }
    const v = sum * inv;
    out[i] = v;
    mean += v;
  }
  if (outLen > 0) {
    mean /= outLen;
    for (let i = 0; i < outLen; i++) out[i] -= mean;
  }
  return out;
}

/**
 * Detects start-offset between Track A (reference) and Track B (target).
 *
 * Sign convention:
 * - Positive offset (`offsetSamples > 0`, `offsetMs > 0`): Track B starts LATER
 *   than Track A (Track B has extra head silence). To lock playback in sync,
 *   Track B must start at `t + offsetSec` when Track A is at `t`.
 * - Negative offset (`offsetSamples < 0`, `offsetMs < 0`): Track B starts EARLIER
 *   than Track A (Track A has extra head silence).
 *
 * @param {{ channels: ArrayLike<number>[], sampleRate: number }} trackA
 * @param {{ channels: ArrayLike<number>[], sampleRate: number }} trackB
 * @param {{
 *   windowSec?: number,
 *   maxOffsetSec?: number,
 *   minConfidence?: number
 * }} [options]
 * @returns {{
 *   offsetSamples: number,
 *   offsetMs: number,
 *   offsetSec: number,
 *   rawOffsetSamples: number,
 *   rawOffsetMs: number,
 *   peakCorrelation: number,
 *   polarityInverted: boolean,
 *   confident: boolean,
 *   sampleRate: number,
 *   windowUsedSec: number
 * }}
 */
export function detectStartOffset(trackA, trackB, options = {}) {
  if (!trackA?.channels?.length || !trackB?.channels?.length) {
    throw new Error("detectStartOffset requires two tracks with channels and sampleRate");
  }
  const sr = trackA.sampleRate;
  const windowSec = options.windowSec ?? 10.0;
  const maxOffsetSec = options.maxOffsetSec ?? 3.0;
  const minConfidence = options.minConfidence ?? 0.15;

  const monoA = downmixToMono(trackA.channels);
  let monoB = downmixToMono(trackB.channels);
  if (trackB.sampleRate !== sr) {
    const neededSamples = Math.ceil((windowSec + maxOffsetSec + 5) * sr);
    monoB = resampleSliceLinear(monoB, trackB.sampleRate, sr, neededSamples);
  }

  const onsetA = findOnsetIndex(monoA, 0.01);
  const onsetB = findOnsetIndex(monoB, 0.01);
  if (onsetA < 0 || onsetB < 0) {
    return {
      offsetSamples: 0,
      offsetMs: 0,
      offsetSec: 0,
      rawOffsetSamples: 0,
      rawOffsetMs: 0,
      peakCorrelation: 0,
      polarityInverted: false,
      confident: false,
      sampleRate: sr,
      windowUsedSec: 0,
    };
  }

  // Advance both tracks equally past shared leading dead air so the 10 s window captures music
  const preRoll = Math.round(0.5 * sr);
  const sharedStart = Math.max(0, Math.min(onsetA, onsetB) - preRoll);
  const maxWinSamples = Math.round(windowSec * sr);
  const availA = monoA.length - sharedStart;
  const availB = monoB.length - sharedStart;
  const winLen = Math.min(maxWinSamples, availA, availB);

  if (winLen < Math.round(0.2 * sr)) {
    return {
      offsetSamples: 0,
      offsetMs: 0,
      offsetSec: 0,
      rawOffsetSamples: 0,
      rawOffsetMs: 0,
      peakCorrelation: 0,
      polarityInverted: false,
      confident: false,
      sampleRate: sr,
      windowUsedSec: winLen / sr,
    };
  }

  // Stage 1: Coarse FFT cross-correlation on ~8 kHz decimated audio (covers 0..4 kHz)
  const decim = Math.max(1, Math.round(sr / 8000));
  const decA = decimateSignal(monoA, sharedStart, winLen, decim);
  const decB = decimateSignal(monoB, sharedStart, winLen, decim);
  const nDec = decA.length;

  let energyA = 0;
  let energyB = 0;
  for (let i = 0; i < nDec; i++) {
    energyA += decA[i] * decA[i];
    energyB += decB[i] * decB[i];
  }
  const denomDec = Math.sqrt(energyA * energyB);
  if (denomDec <= 1e-12) {
    return {
      offsetSamples: 0,
      offsetMs: 0,
      offsetSec: 0,
      rawOffsetSamples: 0,
      rawOffsetMs: 0,
      peakCorrelation: 0,
      polarityInverted: false,
      confident: false,
      sampleRate: sr,
      windowUsedSec: winLen / sr,
    };
  }

  // Compute prefix squared-energies for exact overlap normalization at any lag
  const prefA = new Float64Array(nDec + 1);
  const prefB = new Float64Array(nDec + 1);
  for (let i = 0; i < nDec; i++) {
    prefA[i + 1] = prefA[i] + decA[i] * decA[i];
    prefB[i + 1] = prefB[i] + decB[i] * decB[i];
  }

  const fftSize = nextPowerOfTwo(nDec * 2);
  const realA = new Float64Array(fftSize);
  const imagA = new Float64Array(fftSize);
  const realB = new Float64Array(fftSize);
  const imagB = new Float64Array(fftSize);
  realA.set(decA);
  realB.set(decB);

  fft(realA, imagA);
  fft(realB, imagB);

  // Cross-power spectrum: conj(A) * B -> IFFT[lag] = sum_n A[n] * B[n + lag]
  const realC = new Float64Array(fftSize);
  const imagC = new Float64Array(fftSize);
  for (let k = 0; k < fftSize; k++) {
    const ar = realA[k];
    const ai = imagA[k];
    const br = realB[k];
    const bi = imagB[k];
    realC[k] = ar * br + ai * bi;
    imagC[k] = ar * bi - ai * br;
  }
  ifft(realC, imagC);

  const maxLagDec = Math.min(
    Math.round((maxOffsetSec * sr) / decim),
    Math.floor(nDec * 0.65)
  );

  let bestCoarseLag = 0;
  let bestCoarseScore = 0;
  let bestCoarseSigned = 0;

  for (let lag = -maxLagDec; lag <= maxLagDec; lag++) {
    const idx = lag >= 0 ? lag : fftSize + lag;
    const rawDot = realC[idx];

    // Exact overlap energy for this lag
    let eA;
    let eB;
    if (lag >= 0) {
      const ov = nDec - lag;
      eA = prefA[ov] - prefA[0];
      eB = prefB[nDec] - prefB[lag];
    } else {
      const shift = -lag;
      const ov = nDec - shift;
      eA = prefA[nDec] - prefA[shift];
      eB = prefB[ov] - prefB[0];
    }
    const localDenom = Math.sqrt(eA * eB);
    if (localDenom <= 1e-12) continue;

    // Require meaningful overlap energy (at least 15% of each track's window energy)
    if (eA < energyA * 0.15 || eB < energyB * 0.15) continue;

    const corr = rawDot / localDenom;
    const absCorr = Math.abs(corr);
    if (absCorr > bestCoarseScore) {
      bestCoarseScore = absCorr;
      bestCoarseSigned = corr;
      bestCoarseLag = lag;
    }
  }

  // Stage 2: Exact full-sample-rate fine refinement around coarse lag
  const coarseFullLag = bestCoarseLag * decim;
  const searchRadius = decim * 2 + 4;

  // Pick a dense active sub-window (up to 3.0 s) inside the overlap region for exact refinement
  const refineMaxLen = Math.min(Math.round(3.0 * sr), winLen);
  const startA = sharedStart + Math.max(0, -coarseFullLag) + searchRadius;
  const startBBase = sharedStart + Math.max(0, coarseFullLag) + searchRadius;
  const maxAvail = Math.min(
    monoA.length - startA - searchRadius,
    monoB.length - startBBase - searchRadius,
    refineMaxLen
  );

  let bestFineLag = coarseFullLag;
  let bestFineAbsCorr = bestCoarseScore;
  let bestFineSigned = bestCoarseSigned;

  if (maxAvail >= Math.round(0.1 * sr)) {
    // Compute reference slice energy once
    let fineEA = 0;
    for (let i = 0; i < maxAvail; i++) {
      const v = monoA[startA + i];
      fineEA += v * v;
    }

    if (fineEA > 1e-12) {
      let bestScore = -1;
      for (let delta = -searchRadius; delta <= searchRadius; delta++) {
        const lag = coarseFullLag + delta;
        const offB = startA + lag;
        if (offB < 0 || offB + maxAvail > monoB.length) continue;

        let dot = 0;
        let fineEB = 0;
        for (let i = 0; i < maxAvail; i++) {
          const a = monoA[startA + i];
          const b = monoB[offB + i];
          dot += a * b;
          fineEB += b * b;
        }
        const denom = Math.sqrt(fineEA * fineEB);
        if (denom <= 1e-12) continue;
        const corr = dot / denom;
        const absCorr = Math.abs(corr);
        if (absCorr > bestScore) {
          bestScore = absCorr;
          bestFineAbsCorr = absCorr;
          bestFineSigned = corr;
          bestFineLag = lag;
        }
      }
    }
  }

  const peakCorrelation = Math.max(bestFineAbsCorr, bestCoarseScore);
  const confident = peakCorrelation >= minConfidence;
  const rawOffsetMs = (bestFineLag / sr) * 1000;
  const offsetSamples = confident ? bestFineLag : 0;
  const offsetMs = confident ? rawOffsetMs : 0;

  return {
    offsetSamples,
    offsetMs,
    offsetSec: offsetSamples / sr,
    rawOffsetSamples: bestFineLag,
    rawOffsetMs,
    peakCorrelation,
    polarityInverted: bestFineSigned < 0,
    confident,
    sampleRate: sr,
    windowUsedSec: winLen / sr,
  };
}

/**
 * Aligns 2 to 4 tracks relative to Track A (index 0) and computes non-negative
 * playback start offsets so every track stays sample-locked when switching A/B/C/D.
 *
 * @param {Array<{ id?: string, label?: string, channels: ArrayLike<number>[], sampleRate: number }>} tracks
 * @param {{ windowSec?: number, maxOffsetSec?: number, minConfidence?: number }} [options]
 * @returns {{
 *   referenceIndex: number,
 *   tracks: Array<{
 *     id: string,
 *     label: string,
 *     offsetSamples: number,
 *     offsetMs: number,
 *     offsetSec: number,
 *     playbackStartSec: number,
 *     peakCorrelation: number,
 *     polarityInverted: boolean,
 *     confident: boolean
 *   }>
 * }}
 */
export function alignTrackGroup(tracks, options = {}) {
  if (!Array.isArray(tracks) || tracks.length < 2) {
    throw new Error("alignTrackGroup requires at least 2 tracks");
  }

  const ref = tracks[0];
  const rawResults = [
    {
      id: ref.id ?? "A",
      label: ref.label ?? "Track A",
      offsetSamples: 0,
      offsetMs: 0,
      offsetSec: 0,
      peakCorrelation: 1,
      polarityInverted: false,
      confident: true,
    },
  ];

  let minOffsetSec = 0;

  for (let i = 1; i < tracks.length; i++) {
    const t = tracks[i];
    const res = detectStartOffset(ref, t, options);
    if (res.offsetSec < minOffsetSec) {
      minOffsetSec = res.offsetSec;
    }
    rawResults.push({
      id: t.id ?? String.fromCharCode(65 + i),
      label: t.label ?? `Track ${String.fromCharCode(65 + i)}`,
      offsetSamples: res.offsetSamples,
      offsetMs: res.offsetMs,
      offsetSec: res.offsetSec,
      peakCorrelation: res.peakCorrelation,
      polarityInverted: res.polarityInverted,
      confident: res.confident,
    });
  }

  // Normalize playbackStartSec so all values are >= 0 while preserving exact relative deltas
  const aligned = rawResults.map((r) => ({
    ...r,
    playbackStartSec: Math.max(0, r.offsetSec - minOffsetSec),
  }));

  return {
    referenceIndex: 0,
    tracks: aligned,
  };
}
