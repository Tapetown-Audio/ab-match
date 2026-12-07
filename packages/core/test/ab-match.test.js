import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  analyzeLoudness,
  computeKWeightingCoefficients,
  computeLevelMatch,
  detectStartOffset,
  alignTrackGroup,
  parseWav,
  encodeWav,
  createBlindSession,
  getBlindView,
  resolveBlindTrackIndex,
  recordBlindPick,
  revealBlindSession,
  generateDynamicVsBrickwalledDemo,
  analyzeTrackSet,
} from "../src/index.js";

/**
 * Generates a calibrated stereo sine wave with peak amplitude in dBFS.
 * Per ITU-R BS.1770-4 / EBU Tech 3341, a stereo 997 Hz / 1 kHz sine with peak -20 dBFS
 * (linear amplitude 0.1 per channel -> 0.5*0.01 + 0.5*0.01 = 0.01 -> -20 dB) measures -20.0 LUFS.
 */
function makeStereoSine(freqHz, peakDbfs, sampleRate, durationSec) {
  const n = Math.round(sampleRate * durationSec);
  const amp = Math.pow(10, peakDbfs / 20);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const w = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < n; i++) {
    const s = Math.sin(w * i) * amp;
    left[i] = s;
    right[i] = s;
  }
  return [left, right];
}

describe("ITU-R BS.1770-4 K-weighted loudness analyzer", () => {
  it("matches official ITU-R BS.1770-4 48 kHz biquad table coefficients", () => {
    const { preFilter, rlbFilter } = computeKWeightingCoefficients(48000);
    assert.ok(Math.abs(preFilter.b0 - 1.53512485958697) < 1e-11);
    assert.ok(Math.abs(preFilter.b1 - -2.69169618940638) < 1e-11);
    assert.ok(Math.abs(preFilter.b2 - 1.19839281085285) < 1e-11);
    assert.ok(Math.abs(preFilter.a1 - -1.69065929318241) < 1e-11);
    assert.ok(Math.abs(preFilter.a2 - 0.73248077421585) < 1e-11);

    assert.equal(rlbFilter.b0, 1.0);
    assert.equal(rlbFilter.b1, -2.0);
    assert.equal(rlbFilter.b2, 1.0);
    assert.ok(Math.abs(rlbFilter.a1 - -1.99004745483398) < 1e-11);
    assert.ok(Math.abs(rlbFilter.a2 - 0.99007225036621) < 1e-11);
  });

  it("measures calibrated 997 Hz and 1 kHz -20 dBFS stereo sine waves within +/-0.15 LU across 44.1/48/88.2/96 kHz", () => {
    for (const sr of [44100, 48000, 88200, 96000]) {
      for (const freq of [997, 1000]) {
        const stereo = makeStereoSine(freq, -20.0, sr, 4.0);
        const res = analyzeLoudness(stereo, sr);
        assert.ok(
          Math.abs(res.integratedLufs - -20.0) <= 0.15,
          `Expected -20.0 LUFS +/-0.15 at ${sr} Hz (${freq} Hz), got ${res.integratedLufs.toFixed(4)} LUFS`
        );
        assert.ok(
          Math.abs(res.shortTermMaxLufs - -20.0) <= 0.15,
          `Expected shortTermMaxLufs near -20.0 LUFS at ${sr} Hz, got ${res.shortTermMaxLufs.toFixed(4)}`
        );
        assert.ok(Math.abs(res.samplePeakDbfs - -20.0) <= 0.05);
        assert.ok(Math.abs(res.crestFactorDb - 3.01) <= 0.05);
      }
    }
  });

  it("handles absolute silence (-70 LUFS gate) and relative gating (-10 LU gate) correctly", () => {
    const sr = 48000;
    // Pure silence
    const silent = [new Float32Array(sr * 2), new Float32Array(sr * 2)];
    const silentRes = analyzeLoudness(silent, sr);
    assert.equal(silentRes.isSilent, true);
    assert.equal(silentRes.integratedLufs, -Infinity);
    assert.equal(silentRes.gatedBlockCount, 0);

    // Sub-threshold (-80 dBFS) stays gated out by -70 LUFS absolute gate
    const quietTone = makeStereoSine(997, -80, sr, 2.0);
    const quietRes = analyzeLoudness(quietTone, sr);
    assert.equal(quietRes.isSilent, true);
    assert.equal(quietRes.integratedLufs, -Infinity);

    // Relative gate (-10 LU): 2 s of -14 dBFS followed by 4 s of -32 dBFS (18 LU quieter)
    // Quiet tail must be excluded by the -10 LU relative gate, keeping Integrated near -14 LUFS
    const loudPart = makeStereoSine(997, -14.0, sr, 2.0);
    const tailPart = makeStereoSine(997, -32.0, sr, 4.0);
    const combinedL = new Float32Array(sr * 6);
    const combinedR = new Float32Array(sr * 6);
    combinedL.set(loudPart[0], 0);
    combinedR.set(loudPart[1], 0);
    combinedL.set(tailPart[0], sr * 2);
    combinedR.set(tailPart[1], sr * 2);

    const gatedRes = analyzeLoudness([combinedL, combinedR], sr);
    assert.ok(
      Math.abs(gatedRes.integratedLufs - -14.0) <= 0.4,
      `Relative gate should exclude -32 dBFS tail and read near -14 LUFS; got ${gatedRes.integratedLufs.toFixed(2)}`
    );
  });

  it("detects inter-sample true peak above sample peak on a 45-degree fs/4 sine wave", () => {
    const sr = 48000;
    const n = sr;
    const ch = new Float32Array(n);
    // fs/4 sampled at pi/4 phase hits +/-0.7071 (-3.01 dBFS sample peak), true peak is 1.0 (0.00 dBTP)
    for (let i = 0; i < n; i++) {
      ch[i] = Math.sin(Math.PI / 4 + i * (Math.PI / 2));
    }
    const res = analyzeLoudness([ch, ch], sr);
    assert.ok(Math.abs(res.samplePeakDbfs - -3.01) < 0.05);
    assert.ok(
      res.truePeakEstimateDbtp > res.samplePeakDbfs + 2.5,
      `Expected true peak significantly above sample peak; got sample=${res.samplePeakDbfs.toFixed(2)}, true=${res.truePeakEstimateDbtp.toFixed(2)}`
    );
    assert.ok(Math.abs(res.truePeakEstimateDbtp - 0.0) < 0.25);
  });
});

describe("Attenuate-only level matching", () => {
  it("matches all 2 to 4 tracks to the quietest track with strictly non-positive gain trims", () => {
    const res = computeLevelMatch([
      { id: "A", label: "Rough Mix", integratedLufs: -17.4, samplePeakDbfs: -2.1, truePeakEstimateDbtp: -1.9 },
      { id: "B", label: "Mix Rev 1", integratedLufs: -13.2, samplePeakDbfs: -1.0, truePeakEstimateDbtp: -0.8 },
      { id: "C", label: "Mix Rev 2", integratedLufs: -12.6, samplePeakDbfs: -0.9, truePeakEstimateDbtp: -0.7 },
      { id: "D", label: "Final Master", integratedLufs: -8.4, samplePeakDbfs: -0.3, truePeakEstimateDbtp: -0.1 },
    ]);

    assert.equal(res.referenceIndex, 0);
    assert.ok(Math.abs(res.referenceLufs - -17.4) < 1e-9);
    assert.ok(Math.abs(res.maxSpreadDb - 9.0) < 1e-9);

    for (const t of res.tracks) {
      assert.ok(t.trimDb <= 0, `Track ${t.id} had positive trim ${t.trimDb} dB`);
      assert.ok(t.trimGainLinear > 0 && t.trimGainLinear <= 1.0);
      assert.ok(Math.abs(t.matchedLufs - -17.4) < 1e-9);
    }

    assert.equal(res.tracks[0].trimDb, 0);
    assert.equal(res.tracks[0].trimGainLinear, 1);
    assert.ok(Math.abs(res.tracks[3].trimDb - -9.0) < 1e-9);
    assert.ok(Math.abs(res.tracks[3].matchedTruePeakDbtp - -9.1) < 1e-9);
  });

  it("rejects fewer than 2 or more than 4 tracks", () => {
    assert.throws(() => computeLevelMatch([{ integratedLufs: -14 }]));
    assert.throws(() =>
      computeLevelMatch([
        { integratedLufs: -14 },
        { integratedLufs: -12 },
        { integratedLufs: -10 },
        { integratedLufs: -9 },
        { integratedLufs: -8 },
      ])
    );
  });
});

describe("Automatic start-offset alignment", () => {
  it("recovers an exact +240 ms head-silence shift between Track A and Track B", () => {
    const sr = 48000;
    const demo = generateDynamicVsBrickwalledDemo({
      sampleRate: sr,
      durationSec: 6.0,
      brickwalledHeadSilenceMs: 240,
    });

    const trackA = demo.tracks[0];
    const trackB = demo.tracks[1];
    const res = detectStartOffset(trackA, trackB);

    const expectedSamples = Math.round(0.24 * sr); // 11520 samples
    assert.equal(res.confident, true);
    assert.ok(
      Math.abs(res.offsetMs - 240.0) <= 0.5,
      `Expected +240.0 ms offset (+/-0.5 ms), got ${res.offsetMs.toFixed(3)} ms`
    );
    assert.ok(
      Math.abs(res.offsetSamples - expectedSamples) <= 24,
      `Expected ~${expectedSamples} samples, got ${res.offsetSamples}`
    );
    assert.ok(res.peakCorrelation > 0.5);

    // Verify group alignment computes clean non-negative playbackStartSec
    const group = alignTrackGroup([trackA, trackB]);
    assert.equal(group.tracks[0].playbackStartSec, 0);
    assert.ok(Math.abs(group.tracks[1].playbackStartSec - 0.24) <= 0.001);
  });

  it("recovers negative offset when Track A has extra head silence", () => {
    const sr = 44100;
    const demo = generateDynamicVsBrickwalledDemo({
      sampleRate: sr,
      durationSec: 5.0,
      brickwalledHeadSilenceMs: 150,
    });
    // Swap order: Track A is the one with +150 ms extra silence, so Track B is -150 ms relative to A
    const res = detectStartOffset(demo.tracks[1], demo.tracks[0]);
    assert.equal(res.confident, true);
    assert.ok(
      Math.abs(res.offsetMs - -150.0) <= 0.5,
      `Expected -150.0 ms offset, got ${res.offsetMs.toFixed(3)} ms`
    );

    const group = alignTrackGroup([demo.tracks[1], demo.tracks[0]]);
    assert.ok(Math.abs(group.tracks[0].playbackStartSec - 0.15) <= 0.001);
    assert.equal(group.tracks[1].playbackStartSec, 0);
  });
});

describe("Blind A/B shuffle and reveal helper", () => {
  it("hides identities during blind test, records preference picks, and reveals exact metrics", () => {
    const tracks = [
      { id: "A", label: "Dynamic Master", metrics: { integratedLufs: -13.0, crestFactorDb: 12.1 } },
      { id: "B", label: "Brickwalled Master", metrics: { integratedLufs: -7.0, crestFactorDb: 6.2 } },
      { id: "C", label: "Rough Mix", metrics: { integratedLufs: -16.4, crestFactorDb: 13.8 } },
    ];

    const session = createBlindSession(tracks, { seed: 42 });
    const hidden = getBlindView(session);
    assert.equal(hidden.revealed, false);
    assert.deepEqual(
      hidden.slots.map((s) => s.blindId),
      ["X", "Y", "Z"]
    );
    // Ensure hidden view leaks zero filenames or LUFS
    assert.equal("label" in hidden.slots[0], false);
    assert.equal("metrics" in hidden.slots[0], false);

    // Every original track index appears exactly once
    const resolvedIndices = ["X", "Y", "Z"].map((id) => resolveBlindTrackIndex(session, id)).sort();
    assert.deepEqual(resolvedIndices, [0, 1, 2]);

    recordBlindPick(session, "Y", "Cleaner snare punch");
    const revealed = revealBlindSession(session);
    assert.equal(revealed.revealed, true);
    assert.equal(revealed.picks.length, 1);
    assert.equal(revealed.latestPick.blindId, "Y");
    assert.equal(revealed.latestPick.note, "Cleaner snare punch");
    assert.equal(revealed.latestPick.label, tracks[resolveBlindTrackIndex(session, "Y")].label);
    assert.ok(Number.isFinite(revealed.latestPick.metrics.integratedLufs));
  });
});

describe("WAV reader and encoder roundtrip", () => {
  it("roundtrips 16-bit PCM, 24-bit PCM, 32-bit PCM, and 32-bit float stereo WAV cleanly", () => {
    const sr = 44100;
    const stereo = makeStereoSine(440, -6.0, sr, 0.25);

    const configs = [
      { bitDepth: 16, float: false, tol: 1e-4 },
      { bitDepth: 24, float: false, tol: 1e-6 },
      { bitDepth: 32, float: false, tol: 1e-7 },
      { bitDepth: 32, float: true, tol: 1e-7 },
    ];

    for (const cfg of configs) {
      const encoded = encodeWav(stereo, sr, { bitDepth: cfg.bitDepth, float: cfg.float });
      const decoded = parseWav(encoded);
      assert.equal(decoded.sampleRate, sr);
      assert.equal(decoded.numChannels, 2);
      assert.equal(decoded.bitDepth, cfg.bitDepth);
      assert.equal(decoded.numFrames, stereo[0].length);

      let maxErr = 0;
      for (let c = 0; c < 2; c++) {
        for (let i = 0; i < stereo[c].length; i++) {
          const err = Math.abs(decoded.channels[c][i] - stereo[c][i]);
          if (err > maxErr) maxErr = err;
        }
      }
      assert.ok(
        maxErr <= cfg.tol,
        `WAV ${cfg.bitDepth}-bit (float=${cfg.float}) max error ${maxErr} exceeded ${cfg.tol}`
      );
    }
  });
});

describe("Built-in Dynamic vs. Brickwalled demo & full analyzeTrackSet pipeline", () => {
  it("synthesizes a realistic -13 LUFS dynamic master vs -7 LUFS brickwalled master with clear crest difference", () => {
    const demo = generateDynamicVsBrickwalledDemo();
    const report = analyzeTrackSet(demo.tracks);

    const dyn = report.tracks[0];
    const brick = report.tracks[1];

    assert.ok(Math.abs(dyn.integratedLufs - -13.0) <= 0.6, `Dynamic LUFS=${dyn.integratedLufs}`);
    assert.ok(Math.abs(brick.integratedLufs - -7.0) <= 0.6, `Brickwalled LUFS=${brick.integratedLufs}`);
    assert.ok(
      dyn.crestFactorDb > brick.crestFactorDb + 2.5,
      `Expected dynamic crest (${dyn.crestFactorDb.toFixed(1)} dB) well above brickwalled (${brick.crestFactorDb.toFixed(1)} dB)`
    );
    assert.equal(dyn.trimDb, 0);
    assert.ok(brick.trimDb < -5.0 && brick.trimDb > -7.0);
    assert.ok(Math.abs(brick.offsetMs - 180.0) <= 1.0);
  });
});
