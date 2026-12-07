/**
 * @tapetown-audio/ab-match
 * Zero-dependency ITU-R BS.1770-4 K-weighted loudness analyzer, attenuate-only
 * level matcher, FFT start-offset aligner, WAV decoder, and Blind A/B helper.
 */

export { fft, ifft, hannWindow, isPowerOfTwo, nextPowerOfTwo } from "./fft.js";
export { parseWav, encodeWav } from "./wav.js";
export {
  computeKWeightingCoefficients,
  applyKWeighting,
  getChannelWeights,
  measurePeaks,
  analyzeLoudness,
} from "./loudness.js";
export {
  MIN_MATCH_TRACKS,
  MAX_MATCH_TRACKS,
  dbToGain,
  gainToDb,
  computeLevelMatch,
} from "./match.js";
export { downmixToMono, detectStartOffset, alignTrackGroup } from "./align.js";
export {
  createBlindSession,
  getBlindView,
  resolveBlindTrackIndex,
  recordBlindPick,
  revealBlindSession,
} from "./blind.js";
export { generateDynamicVsBrickwalledDemo } from "./demo.js";

import { analyzeLoudness } from "./loudness.js";
import { computeLevelMatch } from "./match.js";
import { alignTrackGroup } from "./align.js";

/**
 * Convenience end-to-end pipeline: analyzes loudness, computes attenuate-only
 * level matching, and aligns start offsets for 2 to 4 tracks in one call.
 *
 * @param {Array<{ id?: string, label?: string, channels: ArrayLike<number>[], sampleRate: number }>} tracks
 * @param {{ maxTargetLufs?: number, windowSec?: number, maxOffsetSec?: number, minConfidence?: number }} [options]
 */
export function analyzeTrackSet(tracks, options = {}) {
  const loudnessList = tracks.map((t, i) => ({
    id: t.id ?? String.fromCharCode(65 + i),
    label: t.label ?? `Track ${String.fromCharCode(65 + i)}`,
    ...analyzeLoudness(t.channels, t.sampleRate),
  }));

  const levelMatch = computeLevelMatch(loudnessList, {
    maxTargetLufs: options.maxTargetLufs,
  });

  const alignment = alignTrackGroup(tracks, {
    windowSec: options.windowSec,
    maxOffsetSec: options.maxOffsetSec,
    minConfidence: options.minConfidence,
  });

  return {
    referenceLufs: levelMatch.referenceLufs,
    referenceIndex: levelMatch.referenceIndex,
    maxSpreadDb: levelMatch.maxSpreadDb,
    tracks: loudnessList.map((loud, i) => ({
      ...loud,
      trimDb: levelMatch.tracks[i].trimDb,
      trimGainLinear: levelMatch.tracks[i].trimGainLinear,
      matchedLufs: levelMatch.tracks[i].matchedLufs,
      matchedSamplePeakDbfs: levelMatch.tracks[i].matchedSamplePeakDbfs,
      matchedTruePeakDbtp: levelMatch.tracks[i].matchedTruePeakDbtp,
      isReference: levelMatch.tracks[i].isReference,
      offsetSamples: alignment.tracks[i].offsetSamples,
      offsetMs: alignment.tracks[i].offsetMs,
      offsetSec: alignment.tracks[i].offsetSec,
      playbackStartSec: alignment.tracks[i].playbackStartSec,
      alignmentConfidence: alignment.tracks[i].peakCorrelation,
      alignmentConfident: alignment.tracks[i].confident,
    })),
  };
}
