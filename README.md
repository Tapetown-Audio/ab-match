# ab-match (`@tapetown-audio/ab-match`)

A/B Match plays two to four versions of a song at the same measured loudness, so the louder one does not win just because it is louder. It turns the louder files down, lines up the starts and has a blind mode that hides names and numbers until you have picked. Use it at [ab.tapetownstudio.com](https://ab.tapetownstudio.com/).

**A/B Match** is a zero-dependency ITU-R BS.1770 loudness-matched A/B reference player and ESM library built by [Tapetown Studio](https://www.tapetownstudio.com/) in Aarhus, Denmark.

- **Web App:** [ab.tapetownstudio.com](https://ab.tapetownstudio.com/)
- **Library:** `@tapetown-audio/ab-match` in this repository (ESM + TypeScript `.d.ts`, zero runtime dependencies). Not published on npm: clone the repository to use it.
- **License:** MIT

Every measurement and playback pass runs locally inside your browser or Node.js process. Unreleased mixes and masters never leave your computer.

## Why A/B Match Exists

Even a 1 dB loudness difference tricks human hearing into preferring the louder file, regardless of actual tonal balance or transient punch. Comparing a rough mix at -16 LUFS against a limited master at -8 LUFS without matching levels makes fair mix and mastering decisions nearly impossible.

`ab-match` removes loudness bias and intro-silence mismatch in three steps:

1. **ITU-R BS.1770 K-Weighted Integrated Loudness (`src/loudness.js`):** Two-stage K-weighting biquad filters (acoustic head-model high-shelf + RLB high-pass) with exact bilinear coefficients computed for any sample rate (`44.1 / 48 / 88.2 / 96 kHz`), 400 ms overlapping gated blocks (75% overlap / 100 ms hop), `-70 LUFS` absolute gate and `-10 LU` relative gate, 3 s max short-term loudness, sample peak (`dBFS`), 4x polyphase FIR oversampled true-peak estimate (`dBTP`), RMS (`dBFS`), and crest factor (`dB`).
2. **Attenuate-Only Level Matching (`src/match.js`):** Matches 2 to 4 tracks down to the quietest track (`trimDb <= 0`). Never adds positive gain and never clips peaks into distortion.
3. **Automatic Start-Offset Alignment (`src/align.js`):** Lightweight FFT cross-correlation over an initial 10-second active window detects head-silence shifts (such as +200 ms extra silence on a master compared to a rough mix) so switching `A <-> B` stays sample-locked to the beat.

## Library Quick Start

```js
import {
  parseWav,
  analyzeTrackSet,
  createBlindSession,
  recordBlindPick,
  revealBlindSession,
} from "@tapetown-audio/ab-match";

const rough = parseWav(roughArrayBuffer);
const master = parseWav(masterArrayBuffer);

const result = analyzeTrackSet([
  { id: "A", label: "Rough Mix", channels: rough.channels, sampleRate: rough.sampleRate },
  { id: "B", label: "Final Master", channels: master.channels, sampleRate: master.sampleRate },
]);

console.log(result.referenceLufs); // Quietest track LUFS (attenuate-only reference)
for (const track of result.tracks) {
  console.log(
    track.id,
    track.integratedLufs.toFixed(1), "LUFS |",
    "Trim:", track.trimDb.toFixed(1), "dB |",
    "Offset:", track.offsetMs.toFixed(1), "ms |",
    "Playback start:", track.playbackStartSec.toFixed(3), "s"
  );
}

// Optional Blind A/B session
const blind = createBlindSession(
  result.tracks.map((t) => ({ id: t.id, label: t.label, metrics: t }))
);
recordBlindPick(blind, "X", "Cleaner vocal clarity on chorus");
const revealed = revealBlindSession(blind);
console.log(revealed.latestPick);
```

## API Overview

| Module | Exports | Purpose |
| :--- | :--- | :--- |
| `src/loudness.js` | `analyzeLoudness`, `computeKWeightingCoefficients`, `applyKWeighting`, `measurePeaks`, `getChannelWeights` | ITU-R BS.1770 K-weighted loudness, 3 s short-term max, 4x true peak, RMS, and crest factor |
| `src/match.js` | `computeLevelMatch`, `dbToGain`, `gainToDb`, `MIN_MATCH_TRACKS`, `MAX_MATCH_TRACKS` | Attenuate-only level matching for 2 to 4 tracks (`trimDb <= 0`) |
| `src/align.js` | `detectStartOffset`, `alignTrackGroup`, `downmixToMono` | FFT cross-correlation head-silence alignment + fine sample refinement |
| `src/wav.js` | `parseWav`, `encodeWav` | Browser/Node WAV decoder and encoder (16/24/32-bit PCM, 32/64-bit IEEE float, BWF, RF64) |
| `src/blind.js` | `createBlindSession`, `getBlindView`, `resolveBlindTrackIndex`, `recordBlindPick`, `revealBlindSession` | Cryptographically randomized Blind A/B shuffle (`X / Y / Z / W`), pick tracking, and reveal |
| `src/demo.js` | `generateDynamicVsBrickwalledDemo` | Synthetic -13 LUFS Dynamic vs. -7 LUFS Brickwalled mastering demo (+180 ms intro shift) |
| `src/index.js` | `analyzeTrackSet` + all module exports | Single-call loudness, level-match, and offset-alignment pipeline |

## Artist Portal Integration

Drop-in React and Web Audio integration code for `artists.tapetownstudio.com` is documented in [INTEGRATION_ARTISTS_APP.md](./INTEGRATION_ARTISTS_APP.md).

## Local Development & Tests

Requires Node.js 18+ with zero npm installs:

```sh
npm test       # Runs ITU-R BS.1770, gating, level-match, +240 ms alignment, Blind A/B, and WAV roundtrip tests
npm run build  # Syncs packages/core/src/ -> site/public/core/
npm run dev    # Builds and serves site/public/ on http://127.0.0.1:8791
```

## About Tapetown Studio

Tapetown Studio is an independent recording, mixing, and mastering studio founded in 2011 at Feedback in Viby. Our mix studio operates in central Aarhus, alongside our recording studio on Djursland. We are building [The Reserve](https://thereserve.dk/) at Friland on Djursland, inside Mols Bjerge National Park, about 30 minutes from Aarhus (under 10 minutes from Aarhus Airport), opening in 2027.

Since 2011, the studio team has worked with more than 200 artists across indie rock, post-punk, shoegaze, dream pop, slowcore, noise/garage rock, indie folk, Americana, alt-country, indie pop, and live albums. Mastering is handled in-house (Gustav Scheel), and with Emil Thomsen at ET Mastering.

- **Gustav Scheel** - mixing and mastering engineer ([tapetownstudio.com/gustav-scheel](https://www.tapetownstudio.com/gustav-scheel))
- **Rasmus Bredvig** - producer and mixing engineer ([tapetownstudio.com/rasmus-bredvig](https://www.tapetownstudio.com/rasmus-bredvig))
- **Contact & Quotes:** [tapetownstudio.com/contact](https://www.tapetownstudio.com/contact) (individual quotes in DKK, EUR, or USD after hearing a rough mix, with no public prices)

## Citation

Machine-readable citation metadata is provided in [`CITATION.cff`](./CITATION.cff).
