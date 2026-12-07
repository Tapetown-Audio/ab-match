/**
 * Attenuate-Only Level Matching for 2 to 4 audio tracks.
 *
 * Computes exact gain trims in dB so every track matches the quietest track
 * in the comparison group. Strictly attenuate-only (trimDb <= 0, gain <= 1.0):
 * never applies positive gain and never pushes any track into clipping.
 */

export const MIN_MATCH_TRACKS = 2;
export const MAX_MATCH_TRACKS = 4;

/**
 * Converts decibels to linear gain multiplier.
 * @param {number} db
 * @returns {number}
 */
export function dbToGain(db) {
  if (!Number.isFinite(db)) return 0;
  return Math.pow(10, db / 20);
}

/**
 * Converts linear gain multiplier to decibels.
 * @param {number} gain
 * @returns {number}
 */
export function gainToDb(gain) {
  if (!Number.isFinite(gain) || gain <= 0) return -Infinity;
  return 20 * Math.log10(gain);
}

/**
 * Computes attenuate-only level-match trims for 2 to 4 tracks.
 *
 * @param {Array<{
 *   id?: string,
 *   label?: string,
 *   integratedLufs: number,
 *   samplePeakDbfs?: number,
 *   truePeakEstimateDbtp?: number
 * }>} tracks
 * @param {{ maxTargetLufs?: number }} [options]
 * @returns {{
 *   referenceLufs: number,
 *   referenceIndex: number,
 *   maxSpreadDb: number,
 *   tracks: Array<{
 *     id: string,
 *     label: string,
 *     integratedLufs: number,
 *     trimDb: number,
 *     trimGainLinear: number,
 *     matchedLufs: number,
 *     matchedSamplePeakDbfs: number,
 *     matchedTruePeakDbtp: number,
 *     isReference: boolean,
 *     isSilent: boolean
 *   }>
 * }}
 */
export function computeLevelMatch(tracks, options = {}) {
  if (!Array.isArray(tracks) || tracks.length < MIN_MATCH_TRACKS || tracks.length > MAX_MATCH_TRACKS) {
    throw new Error(
      `computeLevelMatch expects between ${MIN_MATCH_TRACKS} and ${MAX_MATCH_TRACKS} tracks (received ${
        Array.isArray(tracks) ? tracks.length : typeof tracks
      })`
    );
  }

  let quietestLufs = Infinity;
  let loudestLufs = -Infinity;
  let referenceIndex = -1;

  for (let i = 0; i < tracks.length; i++) {
    const lufs = tracks[i]?.integratedLufs;
    if (Number.isFinite(lufs)) {
      if (lufs < quietestLufs) {
        quietestLufs = lufs;
        referenceIndex = i;
      }
      if (lufs > loudestLufs) {
        loudestLufs = lufs;
      }
    }
  }

  if (referenceIndex === -1) {
    return {
      referenceLufs: -Infinity,
      referenceIndex: -1,
      maxSpreadDb: 0,
      tracks: tracks.map((t, i) => ({
        id: t.id ?? String.fromCharCode(65 + i),
        label: t.label ?? `Track ${String.fromCharCode(65 + i)}`,
        integratedLufs: -Infinity,
        trimDb: 0,
        trimGainLinear: 1,
        matchedLufs: -Infinity,
        matchedSamplePeakDbfs: t.samplePeakDbfs ?? -Infinity,
        matchedTruePeakDbtp: t.truePeakEstimateDbtp ?? -Infinity,
        isReference: false,
        isSilent: true,
      })),
    };
  }

  // Optional upper target ceiling (still strictly attenuate-only: never above quietestLufs)
  const targetLufs =
    Number.isFinite(options.maxTargetLufs)
      ? Math.min(quietestLufs, options.maxTargetLufs)
      : quietestLufs;

  const matchedTracks = tracks.map((t, i) => {
    const lufs = t.integratedLufs;
    const isSilent = !Number.isFinite(lufs);
    // Attenuate-only invariant: trimDb <= 0, trimGainLinear <= 1.0
    const rawTrim = isSilent ? 0 : targetLufs - lufs;
    const trimDb = Math.min(0, rawTrim);
    // Avoid -0
    const cleanTrimDb = Object.is(trimDb, -0) ? 0 : trimDb;
    const trimGainLinear = Math.min(1, dbToGain(cleanTrimDb));

    const samplePeak = t.samplePeakDbfs ?? -Infinity;
    const truePeak = t.truePeakEstimateDbtp ?? -Infinity;

    return {
      id: t.id ?? String.fromCharCode(65 + i),
      label: t.label ?? `Track ${String.fromCharCode(65 + i)}`,
      integratedLufs: lufs,
      trimDb: cleanTrimDb,
      trimGainLinear,
      matchedLufs: isSilent ? -Infinity : lufs + cleanTrimDb,
      matchedSamplePeakDbfs: Number.isFinite(samplePeak) ? samplePeak + cleanTrimDb : -Infinity,
      matchedTruePeakDbtp: Number.isFinite(truePeak) ? truePeak + cleanTrimDb : -Infinity,
      isReference: i === referenceIndex,
      isSilent,
    };
  });

  const maxSpreadDb = Number.isFinite(loudestLufs) ? Math.max(0, loudestLufs - quietestLufs) : 0;

  return {
    referenceLufs: targetLufs,
    referenceIndex,
    maxSpreadDb,
    tracks: matchedTracks,
  };
}
