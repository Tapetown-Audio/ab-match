/**
 * Blind A/B Shuffle & Reveal Helper.
 *
 * Randomizes 2 to 4 tracks into anonymous slots (X, Y, Z, W) using
 * crypto.getRandomValues (or an optional deterministic seed for tests),
 * tracks user preference picks while hiding track identities and loudness
 * numbers, and reveals the full mapping on reveal.
 */

const BLIND_LABELS = ["X", "Y", "Z", "W"];

/**
 * Deterministic PRNG (Mulberry32) used only when an explicit numeric seed is supplied.
 * @param {number} seed
 * @returns {() => number}
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a cryptographically uniform random integer in [0, maxExclusive).
 * Falls back to Math.random only if Web Crypto is unavailable.
 * @param {number} maxExclusive
 * @param {(() => number) | null} rng
 * @returns {number}
 */
function randomInt(maxExclusive, rng) {
  if (rng) {
    return Math.floor(rng() * maxExclusive);
  }
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
    const buf = new Uint32Array(1);
    let value;
    do {
      globalThis.crypto.getRandomValues(buf);
      value = buf[0];
    } while (value >= limit);
    return value % maxExclusive;
  }
  return Math.floor(Math.random() * maxExclusive);
}

/**
 * Creates a randomized Blind A/B test session for 2 to 4 tracks.
 *
 * @template T
 * @param {Array<{ id: string, label: string, metrics?: Record<string, any> } & T>} tracks
 * @param {{ seed?: number }} [options]
 */
export function createBlindSession(tracks, options = {}) {
  if (!Array.isArray(tracks) || tracks.length < 2 || tracks.length > BLIND_LABELS.length) {
    throw new Error(`createBlindSession requires between 2 and ${BLIND_LABELS.length} tracks`);
  }

  const rng = Number.isInteger(options.seed) ? mulberry32(options.seed) : null;
  const indices = tracks.map((_, i) => i);

  // Fisher-Yates shuffle
  for (let i = indices.length - 1; i > 0; i--) {
    const j = randomInt(i + 1, rng);
    const tmp = indices[i];
    indices[i] = indices[j];
    indices[j] = tmp;
  }

  const mapping = indices.map((trackIndex, slotIdx) => ({
    blindId: BLIND_LABELS[slotIdx],
    trackIndex,
    track: tracks[trackIndex],
  }));

  return {
    revealed: false,
    picks: [],
    _mapping: mapping,
    slots: mapping.map(({ blindId, trackIndex }) => ({
      blindId,
      trackIndex,
      displayLabel: `Blind ${blindId}`,
    })),
  };
}

/**
 * Returns the sanitized view of a blind session while hidden (no filenames or LUFS leaked).
 * @param {ReturnType<typeof createBlindSession>} session
 */
export function getBlindView(session) {
  if (!session) throw new Error("Invalid blind session");
  if (session.revealed) {
    return revealBlindSession(session);
  }
  return {
    revealed: false,
    slots: session.slots.map((s) => ({
      blindId: s.blindId,
      displayLabel: s.displayLabel,
    })),
    picks: session.picks.map((p) => ({
      blindId: p.blindId,
      note: p.note,
      timestamp: p.timestamp,
    })),
  };
}

/**
 * Resolves a blind slot letter ('X', 'Y', ...) to its underlying original track index
 * for audio playback routing.
 * @param {ReturnType<typeof createBlindSession>} session
 * @param {string} blindId
 * @returns {number}
 */
export function resolveBlindTrackIndex(session, blindId) {
  const entry = session?._mapping?.find((m) => m.blindId === blindId);
  if (!entry) {
    throw new Error(`Unknown blind slot "${blindId}"`);
  }
  return entry.trackIndex;
}

/**
 * Records a user preference pick for a blind slot (e.g. "Preferred X").
 * @param {ReturnType<typeof createBlindSession>} session
 * @param {string} blindId
 * @param {string} [note]
 */
export function recordBlindPick(session, blindId, note = "") {
  if (!session?._mapping) throw new Error("Invalid blind session");
  const entry = session._mapping.find((m) => m.blindId === blindId);
  if (!entry) {
    throw new Error(`Cannot record pick for unknown blind slot "${blindId}"`);
  }
  const pick = {
    blindId,
    trackIndex: entry.trackIndex,
    note: String(note || "").trim(),
    timestamp: Date.now(),
  };
  session.picks.push(pick);
  return {
    blindId: pick.blindId,
    note: pick.note,
    totalPicks: session.picks.length,
  };
}

/**
 * Reveals all blind slot identities, loudness/dynamic metrics, and resolved preference picks.
 * @param {ReturnType<typeof createBlindSession>} session
 */
export function revealBlindSession(session) {
  if (!session?._mapping) throw new Error("Invalid blind session");
  session.revealed = true;

  const revealedSlots = session._mapping.map(({ blindId, trackIndex, track }) => ({
    blindId,
    trackIndex,
    id: track.id,
    label: track.label,
    metrics: track.metrics ?? null,
    pickCount: session.picks.filter((p) => p.blindId === blindId).length,
  }));

  const resolvedPicks = session.picks.map((p) => {
    const slot = session._mapping.find((m) => m.blindId === p.blindId);
    return {
      blindId: p.blindId,
      trackIndex: p.trackIndex,
      id: slot?.track?.id ?? "",
      label: slot?.track?.label ?? "",
      metrics: slot?.track?.metrics ?? null,
      note: p.note,
      timestamp: p.timestamp,
    };
  });

  const latestPick = resolvedPicks.length > 0 ? resolvedPicks[resolvedPicks.length - 1] : null;

  return {
    revealed: true,
    slots: revealedSlots,
    picks: resolvedPicks,
    latestPick,
  };
}
