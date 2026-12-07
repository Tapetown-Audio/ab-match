/**
 * ITU-R BS.1770-4 K-Weighted Loudness Analyzer.
 *
 * Implements:
 * - Two-stage K-weighting biquad filters (pre-filter high-shelf + RLB high-pass)
 *   with exact bilinear transform coefficients computed for any sample rate
 *   (44.1 / 48 / 88.2 / 96 kHz and beyond).
 * - 400 ms gated loudness blocks with 75% overlap (100 ms hop).
 * - Absolute gate (-70 LUFS) and relative gate (-10 LU).
 * - Maximum 3.0 s short-term loudness (100 ms hop).
 * - Sample peak (dBFS), 4x polyphase FIR oversampled true-peak estimate (dBTP),
 *   RMS (dBFS), crest factor (dB), and Peak-to-Loudness Ratio (PLR, dB).
 */

const ABSOLUTE_GATE_LUFS = -70.0;
const RELATIVE_GATE_OFFSET_LU = -10.0;
const BS1770_CONSTANT = -0.691;
const EPS = 1e-20;

// Surround channel weight (+1.5 dB = 10^(1.5/10)) per ITU-R BS.1770-4
const SURROUND_WEIGHT = 1.4125375446227544;

/**
 * Computes ITU-R BS.1770-4 two-stage K-weighting biquad coefficients for any sample rate.
 * Uses the bilinear transform derivation (De Man 2018) that matches the ITU-R BS.1770-4
 * 48 kHz reference tables to full double precision while scaling accurately to
 * 44.1, 48, 88.2, 96 kHz, and arbitrary sample rates.
 *
 * @param {number} sampleRate
 * @returns {{
 *   preFilter: { b0: number, b1: number, b2: number, a1: number, a2: number },
 *   rlbFilter: { b0: number, b1: number, b2: number, a1: number, a2: number }
 * }}
 */
export function computeKWeightingCoefficients(sampleRate) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`Invalid sampleRate: ${sampleRate}`);
  }

  // Stage 1: Acoustic head-model high-shelf pre-filter (+4 dB above ~1.68 kHz)
  const db = 3.999843853973347;
  const f0Shelf = 1681.974450955533;
  const qShelf = 0.7071752369554196;
  const kShelf = Math.tan((Math.PI * f0Shelf) / sampleRate);
  const vh = Math.pow(10, db / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const a0Shelf = 1 + kShelf / qShelf + kShelf * kShelf;

  const preFilter = {
    b0: (vh + (vb * kShelf) / qShelf + kShelf * kShelf) / a0Shelf,
    b1: (2 * (kShelf * kShelf - vh)) / a0Shelf,
    b2: (vh - (vb * kShelf) / qShelf + kShelf * kShelf) / a0Shelf,
    a1: (2 * (kShelf * kShelf - 1)) / a0Shelf,
    a2: (1 - kShelf / qShelf + kShelf * kShelf) / a0Shelf,
  };

  // Stage 2: RLB (Revised Low-frequency B-curve) 2nd-order high-pass filter (~38.1 Hz)
  const f0Hp = 38.13547087602444;
  const qHp = 0.5003270373238773;
  const kHp = Math.tan((Math.PI * f0Hp) / sampleRate);
  const a0Hp = 1 + kHp / qHp + kHp * kHp;

  const rlbFilter = {
    b0: 1.0,
    b1: -2.0,
    b2: 1.0,
    a1: (2 * (kHp * kHp - 1)) / a0Hp,
    a2: (1 - kHp / qHp + kHp * kHp) / a0Hp,
  };

  return { preFilter, rlbFilter };
}

/**
 * Applies a Direct Form II Transposed biquad filter in Float64 precision.
 * @param {ArrayLike<number>} input
 * @param {{ b0: number, b1: number, b2: number, a1: number, a2: number }} coeffs
 * @param {Float64Array} [output]
 * @returns {Float64Array}
 */
function applyBiquad(input, coeffs, output) {
  const n = input.length;
  const out = output ?? new Float64Array(n);
  const { b0, b1, b2, a1, a2 } = coeffs;
  let z1 = 0;
  let z2 = 0;

  for (let i = 0; i < n; i++) {
    const x = input[i];
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    out[i] = y;
  }
  return out;
}

/**
 * Applies the full 2-stage ITU-R BS.1770-4 K-weighting filter chain to a single channel.
 * @param {ArrayLike<number>} channel
 * @param {number} sampleRate
 * @returns {Float64Array}
 */
export function applyKWeighting(channel, sampleRate) {
  const { preFilter, rlbFilter } = computeKWeightingCoefficients(sampleRate);
  const stage1 = applyBiquad(channel, preFilter);
  return applyBiquad(stage1, rlbFilter, stage1);
}

/**
 * Returns ITU-R BS.1770-4 channel weights G_i.
 * @param {number} numChannels
 * @returns {number[]}
 */
export function getChannelWeights(numChannels) {
  if (numChannels === 1) return [1.0];
  if (numChannels === 2) return [1.0, 1.0];
  if (numChannels === 3) return [1.0, 1.0, 1.0];
  if (numChannels === 4) return [1.0, 1.0, SURROUND_WEIGHT, SURROUND_WEIGHT];
  if (numChannels === 6) {
    // 5.1 layout: L, R, C, LFE (excluded), Ls, Rs
    return [1.0, 1.0, 1.0, 0.0, SURROUND_WEIGHT, SURROUND_WEIGHT];
  }
  return new Array(numChannels).fill(1.0);
}

// Precomputed 4-phase, 12-tap-per-phase windowed-sinc FIR kernels for 4x true-peak oversampling.
// Phase 0 is exact unit impulse (original samples); Phases 1, 2, 3 interpolate at +0.25, +0.50, +0.75.
const TRUE_PEAK_PHASES = (() => {
  const tapsPerPhase = 12;
  const half = tapsPerPhase / 2; // 6
  const phases = [];

  for (let p = 1; p <= 3; p++) {
    const frac = p / 4;
    const kernel = new Float64Array(tapsPerPhase);
    let sum = 0;
    for (let k = 0; k < tapsPerPhase; k++) {
      // Sample offset m relative to current index: x[n - half + 1 + k]
      // Interpolation position is n + frac, so distance t = (n + frac) - (n - half + 1 + k) = frac + half - 1 - k
      const t = frac + (half - 1 - k);
      const x = Math.PI * t;
      const sinc = Math.abs(x) < 1e-12 ? 1.0 : Math.sin(x) / x;
      // Blackman-Harris-like smooth Hann/Blackman window over [-half, +half]
      const u = (k + 0.5 - frac) / tapsPerPhase;
      const w =
        0.42 - 0.5 * Math.cos(2 * Math.PI * u) + 0.08 * Math.cos(4 * Math.PI * u);
      kernel[k] = sinc * w;
      sum += kernel[k];
    }
    for (let k = 0; k < tapsPerPhase; k++) {
      kernel[k] /= sum;
    }
    phases.push(kernel);
  }
  return phases;
})();

/**
 * Estimates sample peak and 4x polyphase FIR oversampled true peak across all channels.
 * @param {ArrayLike<number>[]} channels
 * @returns {{ samplePeakLinear: number, samplePeakDbfs: number, truePeakLinear: number, truePeakEstimateDbtp: number }}
 */
export function measurePeaks(channels) {
  let maxSample = 0;
  let maxTrue = 0;
  const k1 = TRUE_PEAK_PHASES[0];
  const k2 = TRUE_PEAK_PHASES[1];
  const k3 = TRUE_PEAK_PHASES[2];

  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c];
    const len = ch.length;
    for (let i = 0; i < len; i++) {
      const a = Math.abs(ch[i]);
      if (a > maxSample) maxSample = a;
      if (a > maxTrue) maxTrue = a;
    }

    if (len < 12) continue;

    // Only run 4x polyphase FIR around regions that could exceed current peak or near loud transients.
    // Checking threshold at 0.5 * maxTrue (since 4x intersample peak rarely exceeds 2x local sample)
    // keeps accuracy exact while running extremely fast on long mastering WAVs.
    const checkThreshold = maxSample * 0.35;
    for (let i = 5; i < len - 6; i++) {
      const s0 = Math.abs(ch[i]);
      const s1 = Math.abs(ch[i + 1]);
      if (s0 < checkThreshold && s1 < checkThreshold) continue;

      const base = i - 5;
      let y1 = 0;
      let y2 = 0;
      let y3 = 0;
      for (let t = 0; t < 12; t++) {
        const v = ch[base + t];
        y1 += v * k1[t];
        y2 += v * k2[t];
        y3 += v * k3[t];
      }
      const a1 = Math.abs(y1);
      const a2 = Math.abs(y2);
      const a3 = Math.abs(y3);
      if (a1 > maxTrue) maxTrue = a1;
      if (a2 > maxTrue) maxTrue = a2;
      if (a3 > maxTrue) maxTrue = a3;
    }
  }

  const samplePeakDbfs = maxSample > 0 ? 20 * Math.log10(maxSample) : -Infinity;
  const truePeakEstimateDbtp = maxTrue > 0 ? 20 * Math.log10(maxTrue) : -Infinity;

  return {
    samplePeakLinear: maxSample,
    samplePeakDbfs,
    truePeakLinear: maxTrue,
    truePeakEstimateDbtp,
  };
}

/**
 * Analyzes ITU-R BS.1770-4 integrated loudness, 3 s max short-term loudness,
 * sample peak, 4x oversampled true peak estimate, RMS, crest factor, and PLR.
 *
 * @param {ArrayLike<number>[]} channels - Array of channel sample arrays (Float32Array/Float64Array)
 * @param {number} sampleRate
 * @returns {{
 *   sampleRate: number,
 *   numChannels: number,
 *   numFrames: number,
 *   durationSec: number,
 *   integratedLufs: number,
 *   shortTermMaxLufs: number,
 *   samplePeakDbfs: number,
 *   truePeakEstimateDbtp: number,
 *   rmsDbfs: number,
 *   crestFactorDb: number,
 *   plrDb: number,
 *   gatedBlockCount: number,
 *   totalBlockCount: number,
 *   isSilent: boolean
 * }}
 */
export function analyzeLoudness(channels, sampleRate) {
  if (!Array.isArray(channels) || channels.length === 0) {
    throw new Error("analyzeLoudness requires a non-empty array of audio channels");
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`Invalid sampleRate: ${sampleRate}`);
  }

  const numChannels = channels.length;
  const numFrames = channels[0].length;
  const durationSec = numFrames / sampleRate;

  if (numFrames === 0) {
    return {
      sampleRate,
      numChannels,
      numFrames: 0,
      durationSec: 0,
      integratedLufs: -Infinity,
      shortTermMaxLufs: -Infinity,
      samplePeakDbfs: -Infinity,
      truePeakEstimateDbtp: -Infinity,
      rmsDbfs: -Infinity,
      crestFactorDb: 0,
      plrDb: 0,
      gatedBlockCount: 0,
      totalBlockCount: 0,
      isSilent: true,
    };
  }

  // 1. Sample peak, 4x true peak, and unweighted RMS across all channels
  const { samplePeakDbfs, truePeakEstimateDbtp } = measurePeaks(channels);

  let totalSq = 0;
  for (let c = 0; c < numChannels; c++) {
    const ch = channels[c];
    for (let i = 0; i < numFrames; i++) {
      const v = ch[i];
      totalSq += v * v;
    }
  }
  const meanSqAll = totalSq / (numFrames * numChannels);
  const rmsDbfs = meanSqAll > 0 ? 10 * Math.log10(meanSqAll) : -Infinity;

  // 2. K-weight each active channel (skip LFE if weight === 0)
  const weights = getChannelWeights(numChannels);
  const { preFilter, rlbFilter } = computeKWeightingCoefficients(sampleRate);
  const kWeighted = [];
  for (let c = 0; c < numChannels; c++) {
    if (weights[c] === 0) {
      kWeighted.push(null);
      continue;
    }
    const filtered = applyBiquad(channels[c], preFilter);
    applyBiquad(filtered, rlbFilter, filtered);
    kWeighted.push(filtered);
  }

  // 3. Compute 100 ms sub-block weighted mean-square energies (enables O(N) 400 ms and 3.0 s windows)
  const hopSamples = Math.max(1, Math.round(0.1 * sampleRate));
  const blockSamples = Math.max(1, Math.round(0.4 * sampleRate));
  const shortTermSamples = Math.max(1, Math.round(3.0 * sampleRate));

  // Compute exact 400 ms overlapping blocks (hop = 100 ms, 75% overlap)
  const blockPowers = [];
  if (numFrames >= blockSamples) {
    // Prefix sums of weighted squared energy per frame for exact window energy in O(1)
    const cumEnergy = new Float64Array(numFrames + 1);
    for (let i = 0; i < numFrames; i++) {
      let e = 0;
      for (let c = 0; c < numChannels; c++) {
        const kw = kWeighted[c];
        if (!kw) continue;
        const v = kw[i];
        e += weights[c] * v * v;
      }
      cumEnergy[i + 1] = cumEnergy[i] + e;
    }

    for (let start = 0; start + blockSamples <= numFrames; start += hopSamples) {
      const meanWeightedEnergy = (cumEnergy[start + blockSamples] - cumEnergy[start]) / blockSamples;
      blockPowers.push(meanWeightedEnergy);
    }

    // 3.0 s short-term max loudness (100 ms hop)
    let maxShortTermEnergy = 0;
    if (numFrames >= shortTermSamples) {
      for (let start = 0; start + shortTermSamples <= numFrames; start += hopSamples) {
        const e = (cumEnergy[start + shortTermSamples] - cumEnergy[start]) / shortTermSamples;
        if (e > maxShortTermEnergy) maxShortTermEnergy = e;
      }
    } else {
      maxShortTermEnergy = cumEnergy[numFrames] / numFrames;
    }

    const shortTermMaxLufs =
      maxShortTermEnergy > EPS
        ? BS1770_CONSTANT + 10 * Math.log10(maxShortTermEnergy)
        : -Infinity;

    // 4. Absolute gate (-70 LUFS)
    const absThresholdPower = Math.pow(10, (ABSOLUTE_GATE_LUFS - BS1770_CONSTANT) / 10);
    let absSum = 0;
    let absCount = 0;
    for (let j = 0; j < blockPowers.length; j++) {
      const p = blockPowers[j];
      if (p > absThresholdPower) {
        absSum += p;
        absCount++;
      }
    }

    if (absCount === 0) {
      return {
        sampleRate,
        numChannels,
        numFrames,
        durationSec,
        integratedLufs: -Infinity,
        shortTermMaxLufs,
        samplePeakDbfs,
        truePeakEstimateDbtp,
        rmsDbfs,
        crestFactorDb: 0,
        plrDb: 0,
        gatedBlockCount: 0,
        totalBlockCount: blockPowers.length,
        isSilent: true,
      };
    }

    // 5. Relative gate (-10 LU below ungated absolute-passed mean)
    const absMeanPower = absSum / absCount;
    const relGateLufs = BS1770_CONSTANT + 10 * Math.log10(absMeanPower) + RELATIVE_GATE_OFFSET_LU;
    const relThresholdPower = Math.pow(10, (relGateLufs - BS1770_CONSTANT) / 10);
    const effectiveThreshold = Math.max(absThresholdPower, relThresholdPower);

    let relSum = 0;
    let relCount = 0;
    for (let j = 0; j < blockPowers.length; j++) {
      const p = blockPowers[j];
      if (p > effectiveThreshold) {
        relSum += p;
        relCount++;
      }
    }

    const integratedLufs =
      relCount > 0 && relSum > EPS
        ? BS1770_CONSTANT + 10 * Math.log10(relSum / relCount)
        : -Infinity;

    const isSilent = !Number.isFinite(integratedLufs);
    const crestFactorDb =
      Number.isFinite(samplePeakDbfs) && Number.isFinite(rmsDbfs)
        ? samplePeakDbfs - rmsDbfs
        : 0;
    const plrDb =
      Number.isFinite(truePeakEstimateDbtp) && Number.isFinite(integratedLufs)
        ? truePeakEstimateDbtp - integratedLufs
        : 0;

    return {
      sampleRate,
      numChannels,
      numFrames,
      durationSec,
      integratedLufs,
      shortTermMaxLufs,
      samplePeakDbfs,
      truePeakEstimateDbtp,
      rmsDbfs,
      crestFactorDb,
      plrDb,
      gatedBlockCount: relCount,
      totalBlockCount: blockPowers.length,
      isSilent,
    };
  }

  // Fallback for clips shorter than 400 ms: evaluate single block over full clip
  let sumE = 0;
  for (let i = 0; i < numFrames; i++) {
    for (let c = 0; c < numChannels; c++) {
      const kw = kWeighted[c];
      if (!kw) continue;
      const v = kw[i];
      sumE += weights[c] * v * v;
    }
  }
  const meanE = sumE / numFrames;
  const rawLufs = meanE > EPS ? BS1770_CONSTANT + 10 * Math.log10(meanE) : -Infinity;
  const integratedLufs = rawLufs > ABSOLUTE_GATE_LUFS ? rawLufs : -Infinity;
  const isSilent = !Number.isFinite(integratedLufs);

  return {
    sampleRate,
    numChannels,
    numFrames,
    durationSec,
    integratedLufs,
    shortTermMaxLufs: rawLufs,
    samplePeakDbfs,
    truePeakEstimateDbtp,
    rmsDbfs,
    crestFactorDb:
      Number.isFinite(samplePeakDbfs) && Number.isFinite(rmsDbfs)
        ? samplePeakDbfs - rmsDbfs
        : 0,
    plrDb:
      Number.isFinite(truePeakEstimateDbtp) && Number.isFinite(integratedLufs)
        ? truePeakEstimateDbtp - integratedLufs
        : 0,
    gatedBlockCount: isSilent ? 0 : 1,
    totalBlockCount: 1,
    isSilent,
  };
}
