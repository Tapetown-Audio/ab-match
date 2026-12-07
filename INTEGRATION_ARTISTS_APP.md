# Integrating `@tapetown-audio/ab-match` into `artists.tapetownstudio.com`

This guide gives Gustav Scheel drop-in React + Web Audio code to add loudness-matched Rough Mix vs. Mix Rev 1 vs. Mix Rev 2 vs. Final Master switching (plus optional Blind A/B mode) inside the `artists.tapetownstudio.com` client review portal.

## Why Drop `@tapetown-audio/ab-match` Into the Artist Portal

- **Zero backend audio processing:** Works directly on decoded `AudioBuffer` channel arrays already fetched from your existing audio URLs (WAV, FLAC, or high-bitrate MP3 decoded via `audioContext.decodeAudioData`), or directly on raw WAV files via `parseWav`.
- **Attenuate-only safety:** Loud masters are turned down to match quiet rough mixes (`trimDb <= 0`), so client headphones and laptop speakers never clip.
- **Automatic intro-silence alignment:** When a mastering pass trims or adds 150 to 400 ms of head silence compared to a rough mix, `analyzeTrackSet()` detects the offset and aligns `playbackStartSec` automatically so switching versions stays locked to the beat.

## 1. Install the Package

```sh
npm install @tapetown-audio/ab-match
```

## 2. Reusable React Hook: `useAbMatchPlayer.ts`

Pass an array of 2 to 4 version objects from a song revision thread (`[{ id, label, url }]`):

```tsx
import { useEffect, useRef, useState, useCallback } from "react";
import {
  analyzeTrackSet,
  createBlindSession,
  resolveBlindTrackIndex,
  recordBlindPick,
  revealBlindSession,
  type AnalyzedTrackSetResult,
  type BlindSession,
  type BlindRevealResult,
} from "@tapetown-audio/ab-match";

export interface RevisionTrack {
  id: string;
  label: string; // e.g. "Rough Mix", "Mix Rev 1", "Final Master"
  url: string;
}

const CROSSFADE_SEC = 0.012;

function extractChannels(buffer: AudioBuffer): Float32Array[] {
  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    channels.push(buffer.getChannelData(c));
  }
  return channels;
}

export function useAbMatchPlayer(tracks: RevisionTrack[]) {
  const ctxRef = useRef<AudioContext | null>(null);
  const buffersRef = useRef<AudioBuffer[]>([]);
  const sourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const gainsRef = useRef<GainNode[]>([]);
  const startCtxTimeRef = useRef(0);
  const startOffsetRef = useRef(0);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<AnalyzedTrackSetResult | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [levelMatchOn, setLevelMatchOn] = useState(true);
  const [autoAlignOn, setAutoAlignOn] = useState(true);
  const [blindSession, setBlindSession] = useState<BlindSession | null>(null);
  const [blindReveal, setBlindReveal] = useState<BlindRevealResult | null>(null);

  const stopSources = useCallback(() => {
    for (const src of sourcesRef.current) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // already stopped
      }
    }
    for (const g of gainsRef.current) {
      try {
        g.disconnect();
      } catch {
        // ignore
      }
    }
    sourcesRef.current = [];
    gainsRef.current = [];
  }, []);

  // Decode audio URLs once per song version set and compute BS.1770-4 loudness + start offsets
  useEffect(() => {
    let cancelled = false;
    if (tracks.length < 2 || tracks.length > 4) {
      setAnalysis(null);
      return;
    }

    async function loadAndAnalyze() {
      setLoading(true);
      setError(null);
      stopSources();
      setIsPlaying(false);

      try {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!ctxRef.current) ctxRef.current = new AudioCtx();
        const ctx = ctxRef.current;

        const decodedBuffers = await Promise.all(
          tracks.map(async (t) => {
            const res = await fetch(t.url);
            if (!res.ok) throw new Error(`Failed to fetch ${t.label} (${res.status})`);
            const arr = await res.arrayBuffer();
            return ctx.decodeAudioData(arr);
          })
        );

        if (cancelled) return;
        buffersRef.current = decodedBuffers;

        const analyzed = analyzeTrackSet(
          tracks.map((t, i) => ({
            id: t.id,
            label: t.label,
            channels: extractChannels(decodedBuffers[i]),
            sampleRate: decodedBuffers[i].sampleRate,
          }))
        );

        setAnalysis(analyzed);
        setActiveIndex(0);
        setBlindSession(null);
        setBlindReveal(null);
        startOffsetRef.current = 0;
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Audio decode failed");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadAndAnalyze();
    return () => {
      cancelled = true;
      stopSources();
    };
  }, [tracks, stopSources]);

  const computeTargetGain = useCallback(
    (idx: number, currentActive: number, matched: boolean) => {
      if (idx !== currentActive) return 0;
      if (!matched || !analysis) return 1;
      return analysis.tracks[idx]?.trimGainLinear ?? 1;
    },
    [analysis]
  );

  const rampGains = useCallback(
    (nextActive: number, matched: boolean) => {
      const ctx = ctxRef.current;
      if (!ctx || gainsRef.current.length === 0) return;
      const now = ctx.currentTime;
      gainsRef.current.forEach((gainNode, i) => {
        const target = computeTargetGain(i, nextActive, matched);
        gainNode.gain.cancelScheduledValues(now);
        gainNode.gain.setValueAtTime(gainNode.gain.value, now);
        gainNode.gain.linearRampToValueAtTime(target, now + CROSSFADE_SEC);
      });
    },
    [computeTargetGain]
  );

  const playFrom = useCallback(
    (timelineSec = startOffsetRef.current) => {
      const ctx = ctxRef.current;
      if (!ctx || !analysis || buffersRef.current.length < 2) return;
      if (ctx.state === "suspended") ctx.resume();
      stopSources();

      const scheduleTime = ctx.currentTime + 0.015;
      const nextSources: AudioBufferSourceNode[] = [];
      const nextGains: GainNode[] = [];

      buffersRef.current.forEach((buf, i) => {
        const src = ctx.createBufferSource();
        src.buffer = buf;

        const gainNode = ctx.createGain();
        const targetGain = computeTargetGain(i, activeIndex, levelMatchOn);
        gainNode.gain.setValueAtTime(0, scheduleTime);
        gainNode.gain.linearRampToValueAtTime(targetGain, scheduleTime + CROSSFADE_SEC);

        src.connect(gainNode);
        gainNode.connect(ctx.destination);

        const alignOff = autoAlignOn ? analysis.tracks[i].playbackStartSec : 0;
        const fileStart = Math.max(0, Math.min(buf.duration - 0.01, alignOff + timelineSec));
        src.start(scheduleTime, fileStart);

        nextSources.push(src);
        nextGains.push(gainNode);
      });

      sourcesRef.current = nextSources;
      gainsRef.current = nextGains;
      startCtxTimeRef.current = scheduleTime;
      startOffsetRef.current = timelineSec;
      setIsPlaying(true);
    },
    [analysis, activeIndex, levelMatchOn, autoAlignOn, computeTargetGain, stopSources]
  );

  const pause = useCallback(() => {
    const ctx = ctxRef.current;
    if (ctx && isPlaying) {
      startOffsetRef.current += Math.max(0, ctx.currentTime - startCtxTimeRef.current);
    }
    stopSources();
    setIsPlaying(false);
  }, [isPlaying, stopSources]);

  const selectTrack = useCallback(
    (idx: number) => {
      setActiveIndex(idx);
      if (isPlaying) rampGains(idx, levelMatchOn);
    },
    [isPlaying, levelMatchOn, rampGains]
  );

  const toggleLevelMatch = useCallback(() => {
    setLevelMatchOn((prev) => {
      const next = !prev;
      if (isPlaying) rampGains(activeIndex, next);
      return next;
    });
  }, [isPlaying, activeIndex, rampGains]);

  const startBlindTest = useCallback(() => {
    if (!analysis) return;
    const session = createBlindSession(
      analysis.tracks.map((t) => ({ id: t.id, label: t.label, metrics: t }))
    );
    setBlindSession(session);
    setBlindReveal(null);
    const startIdx = resolveBlindTrackIndex(session, "X");
    selectTrack(startIdx);
  }, [analysis, selectTrack]);

  const pickBlindSlot = useCallback(
    (blindId: string, note = "") => {
      if (!blindSession) return;
      recordBlindPick(blindSession, blindId, note);
    },
    [blindSession]
  );

  const revealBlindTest = useCallback(() => {
    if (!blindSession) return;
    setBlindReveal(revealBlindSession(blindSession));
  }, [blindSession]);

  return {
    loading,
    error,
    analysis,
    activeIndex,
    isPlaying,
    levelMatchOn,
    autoAlignOn,
    blindSession,
    blindReveal,
    playFrom,
    pause,
    selectTrack,
    toggleLevelMatch,
    setAutoAlignOn,
    startBlindTest,
    pickBlindSlot,
    revealBlindTest,
  };
}
```

## 3. Minimal Component Inside a Song Revision Page

```tsx
import { useAbMatchPlayer } from "./useAbMatchPlayer";

export function RevisionABComparison({
  versions,
}: {
  versions: Array<{ id: string; label: string; url: string }>;
}) {
  const ab = useAbMatchPlayer(versions);
  const isBlindHidden = Boolean(ab.blindSession && !ab.blindReveal);

  if (ab.loading) return <p>Measuring ITU-R BS.1770-4 loudness and alignment...</p>;
  if (ab.error) return <p role="alert">{ab.error}</p>;
  if (!ab.analysis) return null;

  return (
    <section aria-label="Loudness-Matched A/B Comparison">
      <div>
        {isBlindHidden && ab.blindSession
          ? ab.blindSession.slots.map((slot) => (
              <button
                key={slot.blindId}
                type="button"
                aria-pressed={ab.activeIndex === slot.trackIndex}
                onClick={() => ab.selectTrack(slot.trackIndex)}
              >
                Blind {slot.blindId}
              </button>
            ))
          : ab.analysis.tracks.map((track, idx) => (
              <button
                key={track.id}
                type="button"
                aria-pressed={ab.activeIndex === idx}
                onClick={() => ab.selectTrack(idx)}
              >
                {track.label} ({track.integratedLufs.toFixed(1)} LUFS
                {ab.levelMatchOn && track.trimDb < -0.05 ? `, ${track.trimDb.toFixed(1)} dB` : ""})
              </button>
            ))}
      </div>

      <div>
        <button type="button" onClick={() => (ab.isPlaying ? ab.pause() : ab.playFrom())}>
          {ab.isPlaying ? "Pause" : "Play"}
        </button>
        <button type="button" onClick={ab.toggleLevelMatch}>
          Level Match: {ab.levelMatchOn ? "ON" : "OFF"}
        </button>
        {!isBlindHidden ? (
          <button type="button" onClick={ab.startBlindTest}>
            Start Blind A/B
          </button>
        ) : (
          <button type="button" onClick={ab.revealBlindTest}>
            Reveal &amp; Compare
          </button>
        )}
      </div>
    </section>
  );
}
```

## Notes for `artists.tapetownstudio.com`

- **CORS headers on R2 / audio bucket:** Ensure audio URLs served to `artists.tapetownstudio.com` return `Access-Control-Allow-Origin` so `fetch()` + `decodeAudioData()` succeeds in the browser.
- **Caching loudness analysis:** Because `analyzeTrackSet()` is deterministic, you can optionally cache `{ integratedLufs, truePeakEstimateDbtp, crestFactorDb, offsetMs }` on the song version record in your database once computed, then pass stored values directly into `computeLevelMatch()` for instant load times on repeat visits.
- **Time-stamped revision notes:** When `autoAlignOn` is active, subtract `analysis.tracks[activeIndex].playbackStartSec` from the active file's playhead so time-coded mix notes exported to `@tapetown-audio/mix-notes-markers` stay synchronized across versions.
