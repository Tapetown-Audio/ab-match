/**
 * A/B Match Browser Workbench (ab.tapetownstudio.com)
 * Zero-click Web Audio A/B/C/D switcher with ITU-R BS.1770-4 attenuate-only
 * level matching, automatic FFT start-offset alignment, loop regions, and Blind A/B Mode.
 */

import {
  parseWav,
  analyzeTrackSet,
  createBlindSession,
  getBlindView,
  resolveBlindTrackIndex,
  recordBlindPick,
  revealBlindSession,
  generateDynamicVsBrickwalledDemo,
} from "./core/index.js";

const SLOT_LETTERS = ["A", "B", "C", "D"];
const CROSSFADE_SEC = 0.012; // 12 ms zero-click crossfade

const state = {
  slots: [null, null, null, null], // Each entry: { slotIdx, id, label, filename, sampleRate, numChannels, bitDepth, formatName, durationSec, channels, waveformPeaks }
  analysis: null, // Result from analyzeTrackSet(activeTracks)
  loadedIndices: [], // Indices in state.slots that hold a loaded track (2..4 for active playback)
  activeTrackPos: 0, // Position inside loadedIndices (0..loadedIndices.length-1)
  levelMatchOn: true,
  autoAlignOn: true,
  blindModeOn: false,
  blindSession: null,
  blindRevealedData: null,

  // Playback state
  audioCtx: null,
  audioBuffers: new Map(), // slotIdx -> AudioBuffer
  sources: [],
  gainNodes: [],
  masterGain: null,
  isPlaying: false,
  commonDurationSec: 0,
  timelinePosSec: 0,
  playStartCtxTime: 0,
  playStartTimelineSec: 0,
  loopOn: true,
  loopStartSec: 0,
  loopEndSec: 0,
  rafId: null,
};

// DOM Elements
const dom = {
  dropGrid: document.getElementById("drop-grid"),
  loadDemoBtn: document.getElementById("load-demo-btn"),
  clearAllBtn: document.getElementById("clear-all-btn"),
  loadStatus: document.getElementById("load-status"),
  abError: document.getElementById("ab-error"),
  abErrorText: document.getElementById("ab-error-text"),
  playerSection: document.getElementById("player-section"),
  switcherRow: document.getElementById("switcher-row"),
  waveSvg: document.getElementById("wave-svg"),
  loopToggleBtn: document.getElementById("loop-toggle-btn"),
  loopStartSlider: document.getElementById("loop-start-slider"),
  loopEndSlider: document.getElementById("loop-end-slider"),
  loopStartLabel: document.getElementById("loop-start-label"),
  loopEndLabel: document.getElementById("loop-end-label"),
  loopResetBtn: document.getElementById("loop-reset-btn"),
  playPauseBtn: document.getElementById("play-pause-btn"),
  restartBtn: document.getElementById("restart-btn"),
  timeReadout: document.getElementById("time-readout"),
  levelMatchBtn: document.getElementById("level-match-btn"),
  autoAlignBtn: document.getElementById("auto-align-btn"),
  blindModeBtn: document.getElementById("blind-mode-btn"),
  activeTrimIndicator: document.getElementById("active-trim-indicator"),
  blindPanel: document.getElementById("blind-panel"),
  blindStatusTitle: document.getElementById("blind-status-title"),
  blindHelperText: document.getElementById("blind-helper-text"),
  blindReshuffleBtn: document.getElementById("blind-reshuffle-btn"),
  blindRevealBtn: document.getElementById("blind-reveal-btn"),
  blindPickRow: document.getElementById("blind-pick-row"),
  blindPickButtons: document.getElementById("blind-pick-buttons"),
  blindNoteInput: document.getElementById("blind-note-input"),
  blindPicksList: document.getElementById("blind-picks-list"),
  revealSummaryBox: document.getElementById("reveal-summary-box"),
  revealSummaryText: document.getElementById("reveal-summary-text"),
  refLufsBadge: document.getElementById("ref-lufs-badge"),
  copyReportBtn: document.getElementById("copy-report-btn"),
  blindHiddenNotice: document.getElementById("blind-hidden-notice"),
  readoutTableWrap: document.getElementById("readout-table-wrap"),
  readoutTbody: document.getElementById("readout-tbody"),
};

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00.0";
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const whole = Math.floor(rem);
  const tenths = Math.floor((rem - whole) * 10);
  return `${mins}:${String(whole).padStart(2, "0")}.${tenths}`;
}

function fmtDb(val, unit = "dB", signed = false) {
  if (!Number.isFinite(val)) return "-inf " + unit;
  const sign = signed && val > 0.005 ? "+" : "";
  return `${sign}${val.toFixed(1)} ${unit}`;
}

function fmtOffsetMs(ms, confident) {
  if (!confident) return "unaligned";
  const rounded = Math.abs(ms) < 0.05 ? 0 : ms;
  const sign = rounded > 0 ? "+" : "";
  return `${sign}${rounded.toFixed(1)} ms`;
}

function showError(msg) {
  dom.abErrorText.textContent = msg;
  dom.abError.hidden = false;
}

function clearError() {
  dom.abError.hidden = true;
  dom.abErrorText.textContent = "";
}

/**
 * Downsamples audio channels into 240 monochrome peak bars for the timeline scrubber.
 */
function buildWaveformPeaks(channels, bins = 240) {
  const len = channels[0].length;
  const peaks = new Float32Array(bins);
  if (len === 0) return peaks;
  const numCh = channels.length;
  const step = Math.max(1, len / bins);
  for (let b = 0; b < bins; b++) {
    const start = Math.floor(b * step);
    const end = Math.min(len, Math.max(start + 1, Math.floor((b + 1) * step)));
    const stride = Math.max(1, Math.floor((end - start) / 64));
    let maxAbs = 0;
    for (let i = start; i < end; i += stride) {
      let sum = 0;
      for (let c = 0; c < numCh; c++) sum += Math.abs(channels[c][i]);
      const avg = sum / numCh;
      if (avg > maxAbs) maxAbs = avg;
    }
    peaks[b] = Math.min(1, maxAbs);
  }
  return peaks;
}

function ensureAudioContext() {
  if (!state.audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new AudioCtx();
  }
  if (state.audioCtx.state === "suspended") {
    state.audioCtx.resume();
  }
  return state.audioCtx;
}

function buildAudioBuffer(slotData) {
  const ctx = ensureAudioContext();
  const buf = ctx.createBuffer(
    slotData.numChannels,
    slotData.channels[0].length,
    slotData.sampleRate
  );
  for (let c = 0; c < slotData.numChannels; c++) {
    buf.copyToChannel(slotData.channels[c], c);
  }
  return buf;
}

function getTrackEffectiveStartSec(trackPos) {
  if (!state.autoAlignOn || !state.analysis) return 0;
  return state.analysis.tracks[trackPos]?.playbackStartSec ?? 0;
}

function getTrackTargetGain(trackPos) {
  if (trackPos !== state.activeTrackPos) return 0;
  if (!state.levelMatchOn || !state.analysis) return 1;
  return state.analysis.tracks[trackPos]?.trimGainLinear ?? 1;
}

function computeCommonDuration() {
  if (!state.analysis || state.loadedIndices.length < 2) return 0;
  let minDur = Infinity;
  for (let pos = 0; pos < state.loadedIndices.length; pos++) {
    const slot = state.slots[state.loadedIndices[pos]];
    const startOff = getTrackEffectiveStartSec(pos);
    const usable = Math.max(0.1, slot.durationSec - startOff);
    if (usable < minDur) minDur = usable;
  }
  return Number.isFinite(minDur) ? minDur : 0;
}

function stopPlaybackSources() {
  if (state.rafId !== null) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  for (const src of state.sources) {
    try {
      src.onended = null;
      src.stop();
      src.disconnect();
    } catch {
      // already stopped
    }
  }
  for (const g of state.gainNodes) {
    try {
      g.disconnect();
    } catch {
      // ignore
    }
  }
  if (state.masterGain) {
    try {
      state.masterGain.disconnect();
    } catch {
      // ignore
    }
  }
  state.sources = [];
  state.gainNodes = [];
  state.masterGain = null;
}

function getCurrentTimelinePos() {
  if (!state.isPlaying || !state.audioCtx) return state.timelinePosSec;
  const elapsed = state.audioCtx.currentTime - state.playStartCtxTime;
  const rawPos = state.playStartTimelineSec + elapsed;
  if (state.loopOn && state.loopEndSec > state.loopStartSec + 0.05) {
    const span = state.loopEndSec - state.loopStartSec;
    if (rawPos >= state.loopEndSec) {
      return state.loopStartSec + ((rawPos - state.loopStartSec) % span);
    }
  }
  return Math.min(state.commonDurationSec, Math.max(0, rawPos));
}

function pausePlayback() {
  if (!state.isPlaying) return;
  state.timelinePosSec = getCurrentTimelinePos();
  state.isPlaying = false;
  stopPlaybackSources();
  renderTransportState();
  renderWaveformSvg();
}

function startPlayback(fromSec = state.timelinePosSec) {
  if (!state.analysis || state.loadedIndices.length < 2) return;
  const ctx = ensureAudioContext();
  stopPlaybackSources();

  const dur = state.commonDurationSec;
  let startAt = Math.max(0, Math.min(dur - 0.05, fromSec));
  if (state.loopOn && (startAt < state.loopStartSec || startAt >= state.loopEndSec - 0.02)) {
    startAt = state.loopStartSec;
  }

  const masterGain = ctx.createGain();
  masterGain.gain.value = 1.0;
  masterGain.connect(ctx.destination);
  state.masterGain = masterGain;

  const scheduleTime = ctx.currentTime + 0.015;
  const useLoop = state.loopOn && state.loopEndSec > state.loopStartSec + 0.05;

  const newSources = [];
  const newGains = [];

  for (let pos = 0; pos < state.loadedIndices.length; pos++) {
    const slotIdx = state.loadedIndices[pos];
    const slotData = state.slots[slotIdx];
    let buf = state.audioBuffers.get(slotIdx);
    if (!buf) {
      buf = buildAudioBuffer(slotData);
      state.audioBuffers.set(slotIdx, buf);
    }

    const src = ctx.createBufferSource();
    src.buffer = buf;

    const baseOffset = getTrackEffectiveStartSec(pos);
    if (useLoop) {
      src.loop = true;
      src.loopStart = Math.min(buf.duration - 0.02, baseOffset + state.loopStartSec);
      src.loopEnd = Math.min(buf.duration, baseOffset + state.loopEndSec);
    } else {
      src.loop = false;
    }

    const gainNode = ctx.createGain();
    const targetGain = getTrackTargetGain(pos);
    gainNode.gain.setValueAtTime(0, scheduleTime);
    gainNode.gain.linearRampToValueAtTime(targetGain, scheduleTime + CROSSFADE_SEC);

    src.connect(gainNode);
    gainNode.connect(masterGain);

    const fileSeek = Math.min(buf.duration - 0.01, Math.max(0, baseOffset + startAt));
    if (useLoop) {
      src.start(scheduleTime, fileSeek);
    } else {
      const playDur = Math.max(0.01, dur - startAt);
      src.start(scheduleTime, fileSeek, playDur);
    }

    if (pos === 0 && !useLoop) {
      src.onended = () => {
        if (state.isPlaying && state.sources[0] === src) {
          state.isPlaying = false;
          state.timelinePosSec = 0;
          stopPlaybackSources();
          renderTransportState();
          renderWaveformSvg();
        }
      };
    }

    newSources.push(src);
    newGains.push(gainNode);
  }

  state.sources = newSources;
  state.gainNodes = newGains;
  state.isPlaying = true;
  state.playStartCtxTime = scheduleTime;
  state.playStartTimelineSec = startAt;
  state.timelinePosSec = startAt;

  renderTransportState();
  tickPlayhead();
}

function applyGainRamp() {
  if (!state.isPlaying || !state.audioCtx || state.gainNodes.length === 0) return;
  const now = state.audioCtx.currentTime;
  for (let pos = 0; pos < state.gainNodes.length; pos++) {
    const g = state.gainNodes[pos].gain;
    const target = getTrackTargetGain(pos);
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(target, now + CROSSFADE_SEC);
  }
}

function tickPlayhead() {
  if (!state.isPlaying) return;
  state.timelinePosSec = getCurrentTimelinePos();
  dom.timeReadout.textContent = `${fmtTime(state.timelinePosSec)} / ${fmtTime(state.commonDurationSec)}`;
  updatePlayheadLineOnly();
  state.rafId = requestAnimationFrame(tickPlayhead);
}

function switchActiveTrackPos(newPos) {
  if (newPos < 0 || newPos >= state.loadedIndices.length) return;
  state.activeTrackPos = newPos;
  applyGainRamp();
  renderAllUI();
}

function switchByUiPosition(uiIdx) {
  if (uiIdx < 0 || uiIdx >= state.loadedIndices.length) return;
  if (state.blindModeOn && state.blindSession && !state.blindSession.revealed) {
    const blindId = state.blindSession.slots[uiIdx]?.blindId;
    if (!blindId) return;
    const trackPos = resolveBlindTrackIndex(state.blindSession, blindId);
    switchActiveTrackPos(trackPos);
  } else {
    switchActiveTrackPos(uiIdx);
  }
}

function isBlindConcealed() {
  return Boolean(state.blindModeOn && state.blindSession && !state.blindSession.revealed);
}

function recalcAnalysis(preserveLoop = false) {
  pausePlayback();
  state.loadedIndices = [];
  for (let i = 0; i < 4; i++) {
    if (state.slots[i]) state.loadedIndices.push(i);
  }

  dom.clearAllBtn.disabled = state.loadedIndices.length === 0;

  if (state.loadedIndices.length < 2) {
    state.analysis = null;
    state.blindModeOn = false;
    state.blindSession = null;
    state.blindRevealedData = null;
    dom.playerSection.hidden = true;
    dom.loadStatus.textContent =
      state.loadedIndices.length === 1
        ? "1 WAV loaded. Add at least 1 more WAV to enable loudness-matched A/B switching."
        : "Drop 2 to 4 local WAVs (or drop multiple files at once onto any slot).";
    renderSlotBoxes();
    return;
  }

  const tracksInput = state.loadedIndices.map((slotIdx) => {
    const s = state.slots[slotIdx];
    return {
      id: s.id,
      label: s.label,
      channels: s.channels,
      sampleRate: s.sampleRate,
    };
  });

  state.analysis = analyzeTrackSet(tracksInput);
  if (state.activeTrackPos >= state.loadedIndices.length) {
    state.activeTrackPos = 0;
  }

  const prevDur = state.commonDurationSec;
  state.commonDurationSec = computeCommonDuration();
  if (!preserveLoop || prevDur <= 0 || state.loopEndSec > state.commonDurationSec) {
    state.loopStartSec = 0;
    state.loopEndSec = state.commonDurationSec;
    state.timelinePosSec = 0;
  }

  // Reset blind session whenever track set changes
  state.blindModeOn = false;
  state.blindSession = null;
  state.blindRevealedData = null;

  dom.playerSection.hidden = false;
  dom.loadStatus.textContent = `${state.loadedIndices.length} tracks analyzed locally (attenuate-only ref: ${state.analysis.referenceLufs.toFixed(1)} LUFS).`;
  renderAllUI();
}

async function loadWavFileIntoSlot(file, slotIdx) {
  clearError();
  try {
    const buf = await file.arrayBuffer();
    const parsed = parseWav(buf);
    const cleanLabel = file.name.replace(/\.(wav|bwf)$/i, "");
    state.slots[slotIdx] = {
      slotIdx,
      id: SLOT_LETTERS[slotIdx],
      label: cleanLabel,
      filename: file.name,
      sampleRate: parsed.sampleRate,
      numChannels: parsed.numChannels,
      bitDepth: parsed.bitDepth,
      formatName: parsed.formatName,
      durationSec: parsed.durationSec,
      channels: parsed.channels,
      waveformPeaks: buildWaveformPeaks(parsed.channels),
    };
    state.audioBuffers.delete(slotIdx);
  } catch (err) {
    showError(`${file.name}: ${err.message}`);
  }
}

async function handleFileSelection(files, startSlotIdx) {
  const fileList = Array.from(files || []).filter(Boolean);
  if (fileList.length === 0) return;

  dom.loadStatus.textContent = "Decoding & measuring ITU-R BS.1770-4 loudness locally...";
  if (fileList.length === 1) {
    await loadWavFileIntoSlot(fileList[0], startSlotIdx);
  } else {
    // Fill starting from clicked/dropped slot, then any empty slots up to 4
    let target = startSlotIdx;
    for (const f of fileList) {
      if (target >= 4) break;
      await loadWavFileIntoSlot(f, target);
      target++;
    }
  }
  recalcAnalysis(false);
}

function loadBuiltInDemo() {
  clearError();
  pausePlayback();
  dom.loadStatus.textContent = "Synthesizing Dynamic (-13 LUFS) vs. Brickwalled (-7 LUFS) demo...";
  const demo = generateDynamicVsBrickwalledDemo();
  state.slots = [null, null, null, null];
  state.audioBuffers.clear();

  demo.tracks.forEach((t, idx) => {
    state.slots[idx] = {
      slotIdx: idx,
      id: SLOT_LETTERS[idx],
      label: t.label,
      filename: t.filename,
      sampleRate: t.sampleRate,
      numChannels: t.numChannels,
      bitDepth: t.bitDepth,
      formatName: t.formatName,
      durationSec: t.durationSec,
      channels: t.channels,
      waveformPeaks: buildWaveformPeaks(t.channels),
    };
  });

  state.levelMatchOn = true;
  state.autoAlignOn = true;
  state.activeTrackPos = 0;
  recalcAnalysis(false);
  dom.loadStatus.textContent =
    "Demo loaded: Dynamic Master (-13 LUFS) vs. Brickwalled Master (-7 LUFS, +180 ms intro shift). Press Play and toggle Level Match OFF/ON.";
}

function clearSlot(slotIdx) {
  pausePlayback();
  state.slots[slotIdx] = null;
  state.audioBuffers.delete(slotIdx);
  recalcAnalysis(false);
}

function clearAllSlots() {
  pausePlayback();
  clearError();
  state.slots = [null, null, null, null];
  state.audioBuffers.clear();
  recalcAnalysis(false);
}

// Rendering functions
function renderSlotBoxes() {
  const concealed = isBlindConcealed();
  for (let i = 0; i < 4; i++) {
    const box = document.getElementById(`drop-${i}`);
    const stateEl = document.getElementById(`state-${i}`);
    const nameEl = document.getElementById(`name-${i}`);
    const metaEl = document.getElementById(`meta-${i}`);
    const clearBtn = box.querySelector(".slot-clear-btn");
    const slot = state.slots[i];

    box.classList.toggle("is-loaded", Boolean(slot));
    const loadedPos = state.loadedIndices.indexOf(i);
    const isActive = !concealed && loadedPos !== -1 && loadedPos === state.activeTrackPos;
    box.classList.toggle("is-active", isActive);
    clearBtn.hidden = !slot || concealed;

    if (!slot) {
      stateEl.textContent = "empty";
      nameEl.textContent = "Drop WAV or click to select";
      const hints = [
        "e.g. Rough Mix or Reference",
        "e.g. Mix Rev 1 or Dynamic Master",
        "e.g. Mix Rev 2",
        "e.g. Final Master",
      ];
      metaEl.textContent = hints[i];
    } else if (concealed) {
      stateEl.textContent = "hidden";
      nameEl.textContent = "Concealed during Blind A/B Test";
      metaEl.textContent = `${fmtTime(slot.durationSec)} | ${slot.sampleRate / 1000} kHz`;
    } else {
      const m = state.analysis && loadedPos !== -1 ? state.analysis.tracks[loadedPos] : null;
      stateEl.textContent = m ? `${m.integratedLufs.toFixed(1)} LUFS` : "loaded";
      nameEl.textContent = slot.label;
      metaEl.textContent = `${slot.formatName} | ${(slot.sampleRate / 1000).toFixed(1)} kHz | ${
        slot.numChannels === 2 ? "Stereo" : `${slot.numChannels} ch`
      } | ${fmtTime(slot.durationSec)}`;
    }
  }
}

function renderSwitcherButtons() {
  dom.switcherRow.innerHTML = "";
  const concealed = isBlindConcealed();
  const count = state.loadedIndices.length;

  for (let uiIdx = 0; uiIdx < count; uiIdx++) {
    let trackPos = uiIdx;
    let letter = state.slots[state.loadedIndices[uiIdx]].id;
    let subText = state.slots[state.loadedIndices[uiIdx]].label;

    if (concealed && state.blindSession) {
      const blindSlot = state.blindSession.slots[uiIdx];
      letter = blindSlot.blindId;
      trackPos = blindSlot.trackIndex;
      subText = "Blind track";
    } else if (state.blindRevealedData) {
      const revealedSlot = state.blindRevealedData.slots.find((s) => s.trackIndex === trackPos);
      if (revealedSlot) {
        subText = `${revealedSlot.blindId} = ${subText}`;
      }
    }

    const isActive = trackPos === state.activeTrackPos;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "slot-switch-btn";
    btn.setAttribute("aria-pressed", String(isActive));
    btn.innerHTML = `
      <span class="switch-head">
        <span class="switch-letter">${letter}</span>
        <kbd>${uiIdx + 1}</kbd>
      </span>
      <span class="switch-sub"></span>
    `;
    btn.querySelector(".switch-sub").textContent = subText;
    btn.addEventListener("click", () => switchActiveTrackPos(trackPos));
    dom.switcherRow.appendChild(btn);
  }
}

function renderTransportState() {
  dom.playPauseBtn.textContent = state.isPlaying ? "Pause" : "Play";
  dom.playPauseBtn.classList.toggle("btn-playing", state.isPlaying);
  dom.playPauseBtn.classList.toggle("btn-primary", !state.isPlaying);
  dom.timeReadout.textContent = `${fmtTime(state.timelinePosSec)} / ${fmtTime(state.commonDurationSec)}`;

  dom.loopToggleBtn.setAttribute("aria-pressed", String(state.loopOn));
  dom.loopToggleBtn.textContent = state.loopOn ? "Loop: ON" : "Loop: OFF";

  const dur = Math.max(0.001, state.commonDurationSec);
  dom.loopStartSlider.value = String(Math.round((state.loopStartSec / dur) * 1000));
  dom.loopEndSlider.value = String(Math.round((state.loopEndSec / dur) * 1000));
  dom.loopStartLabel.textContent = fmtTime(state.loopStartSec);
  dom.loopEndLabel.textContent = fmtTime(state.loopEndSec);

  dom.levelMatchBtn.setAttribute("aria-pressed", String(state.levelMatchOn));
  dom.levelMatchBtn.textContent = state.levelMatchOn ? "Level Match: ON" : "Level Match: OFF";

  dom.autoAlignBtn.setAttribute("aria-pressed", String(state.autoAlignOn));
  dom.autoAlignBtn.textContent = state.autoAlignOn ? "Auto-Align Offset: ON" : "Auto-Align Offset: OFF";

  dom.blindModeBtn.setAttribute("aria-pressed", String(state.blindModeOn));
  dom.blindModeBtn.textContent = state.blindModeOn ? "Blind A/B Mode: ON" : "Blind A/B Mode: OFF";

  const concealed = isBlindConcealed();
  const activeMetrics = state.analysis?.tracks[state.activeTrackPos];
  if (!activeMetrics) {
    dom.activeTrimIndicator.textContent = "";
  } else if (concealed) {
    dom.activeTrimIndicator.textContent = state.levelMatchOn
      ? "Level Match active (trim hidden)"
      : "Level Match OFF (raw gain)";
    dom.activeTrimIndicator.classList.toggle("is-off", !state.levelMatchOn);
  } else if (state.levelMatchOn) {
    const trimStr =
      Math.abs(activeMetrics.trimDb) < 0.05
        ? "0.0 dB (quietest ref)"
        : `${activeMetrics.trimDb.toFixed(1)} dB (attenuate-only)`;
    dom.activeTrimIndicator.textContent = `Active trim: ${trimStr}`;
    dom.activeTrimIndicator.classList.remove("is-off");
  } else {
    dom.activeTrimIndicator.textContent = "Level Match OFF (0.0 dB raw loudness)";
    dom.activeTrimIndicator.classList.add("is-off");
  }
}

function renderWaveformSvg() {
  const svg = dom.waveSvg;
  const W = 780;
  const H = 96;
  const midY = H / 2;
  const dur = Math.max(0.001, state.commonDurationSec);

  const activeSlotIdx = state.loadedIndices[state.activeTrackPos];
  const slot = state.slots[activeSlotIdx];
  const peaks = slot?.waveformPeaks;

  const loopX1 = (state.loopStartSec / dur) * W;
  const loopX2 = (state.loopEndSec / dur) * W;
  const playX = (state.timelinePosSec / dur) * W;

  let barsMarkup = "";
  if (peaks) {
    const n = peaks.length;
    const barW = W / n;
    for (let i = 0; i < n; i++) {
      const h = Math.max(2, peaks[i] * (H - 16));
      const x = (i * barW).toFixed(2);
      const y = (midY - h / 2).toFixed(2);
      const inLoop = !state.loopOn || (i * barW >= loopX1 && i * barW <= loopX2);
      const fill = inLoop ? "#7a7a7a" : "#2f2f2f";
      barsMarkup += `<rect x="${x}" y="${y}" width="${Math.max(1, barW - 0.8).toFixed(2)}" height="${h.toFixed(2)}" fill="${fill}"/>`;
    }
  }

  const loopShade = state.loopOn
    ? `<rect x="${loopX1.toFixed(2)}" y="0" width="${Math.max(2, loopX2 - loopX1).toFixed(2)}" height="${H}" fill="#ffffff" fill-opacity="0.06"/>
       <line x1="${loopX1.toFixed(2)}" y1="0" x2="${loopX1.toFixed(2)}" y2="${H}" stroke="#7ad696" stroke-width="1.5" stroke-dasharray="3 2"/>
       <line x1="${loopX2.toFixed(2)}" y1="0" x2="${loopX2.toFixed(2)}" y2="${H}" stroke="#7ad696" stroke-width="1.5" stroke-dasharray="3 2"/>`
    : "";

  svg.innerHTML = `
    <rect x="0" y="0" width="${W}" height="${H}" fill="#000000"/>
    <line x1="0" y1="${midY}" x2="${W}" y2="${midY}" stroke="#262626" stroke-width="1"/>
    ${loopShade}
    ${barsMarkup}
    <line id="playhead-line" x1="${playX.toFixed(2)}" y1="0" x2="${playX.toFixed(2)}" y2="${H}" stroke="#ffffff" stroke-width="2"/>
  `;
  svg.setAttribute("aria-valuenow", String(Math.round((state.timelinePosSec / dur) * 100)));
}

function updatePlayheadLineOnly() {
  const line = dom.waveSvg.querySelector("#playhead-line");
  if (!line || state.commonDurationSec <= 0) return;
  const x = ((state.timelinePosSec / state.commonDurationSec) * 780).toFixed(2);
  line.setAttribute("x1", x);
  line.setAttribute("x2", x);
}

function renderBlindPanel() {
  if (!state.blindModeOn || !state.blindSession) {
    dom.blindPanel.hidden = true;
    dom.revealSummaryBox.hidden = true;
    return;
  }

  dom.blindPanel.hidden = false;
  const concealed = isBlindConcealed();
  dom.blindRevealBtn.disabled = !concealed;
  dom.blindPickRow.hidden = !concealed;

  if (concealed) {
    dom.blindStatusTitle.textContent = "Blind A/B Test Active (Filenames & LUFS Hidden)";
    dom.blindHelperText.textContent =
      "Switch freely across blind slots using keys 1-4. Log your preferred version below, then click Reveal & Compare.";
    dom.revealSummaryBox.hidden = true;

    dom.blindPickButtons.innerHTML = "";
    for (const s of state.blindSession.slots) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn";
      btn.textContent = `Prefer ${s.blindId}`;
      btn.addEventListener("click", () => {
        recordBlindPick(state.blindSession, s.blindId, dom.blindNoteInput.value);
        dom.blindNoteInput.value = "";
        renderBlindPanel();
      });
      dom.blindPickButtons.appendChild(btn);
    }

    const view = getBlindView(state.blindSession);
    if (view.picks.length === 0) {
      dom.blindPicksList.hidden = true;
      dom.blindPicksList.innerHTML = "";
    } else {
      dom.blindPicksList.hidden = false;
      dom.blindPicksList.innerHTML = view.picks
        .map(
          (p, idx) =>
            `<div class="blind-pick-item"><span class="bright">Pick #${idx + 1}: Blind ${p.blindId}</span>${
              p.note ? `<span class="muted">${escapeHtml(p.note)}</span>` : ""
            }</div>`
        )
        .join("");
    }
  } else if (state.blindRevealedData) {
    dom.blindStatusTitle.textContent = "Blind A/B Test Revealed";
    dom.blindHelperText.textContent =
      "Identities and loudness metrics are unlocked below. Click Reshuffle to start a fresh blind round.";

    const mappingSummary = state.blindRevealedData.slots
      .map((s) => `${s.blindId} = ${s.label} (${s.metrics.integratedLufs.toFixed(1)} LUFS)`)
      .join(" | ");

    const pickSummary =
      state.blindRevealedData.latestPick
        ? `Your latest blind pick was ${state.blindRevealedData.latestPick.blindId}: ${state.blindRevealedData.latestPick.label} (${state.blindRevealedData.latestPick.metrics.integratedLufs.toFixed(1)} LUFS, crest ${state.blindRevealedData.latestPick.metrics.crestFactorDb.toFixed(1)} dB). `
        : "No blind pick was logged before revealing. ";

    dom.revealSummaryText.textContent = `${pickSummary}Mapping: ${mappingSummary}.`;
    dom.revealSummaryBox.hidden = false;

    if (state.blindRevealedData.picks.length > 0) {
      dom.blindPicksList.hidden = false;
      dom.blindPicksList.innerHTML = state.blindRevealedData.picks
        .map(
          (p, idx) =>
            `<div class="blind-pick-item"><span class="val-pass">Pick #${idx + 1}: ${p.blindId} -> ${escapeHtml(
              p.label
            )}</span><span class="num muted">${p.metrics.integratedLufs.toFixed(1)} LUFS / Crest ${p.metrics.crestFactorDb.toFixed(
              1
            )} dB</span>${p.note ? `<span class="muted">"${escapeHtml(p.note)}"</span>` : ""}</div>`
        )
        .join("");
    } else {
      dom.blindPicksList.hidden = true;
    }
  }
}

function renderReadoutTable() {
  if (!state.analysis) return;
  const concealed = isBlindConcealed();

  dom.blindHiddenNotice.hidden = !concealed;
  dom.readoutTableWrap.hidden = concealed;
  dom.copyReportBtn.disabled = concealed;

  if (concealed) {
    dom.refLufsBadge.textContent = "BLIND MODE: METRICS HIDDEN";
    dom.refLufsBadge.className = "badge badge-warn";
    return;
  }

  dom.refLufsBadge.textContent = `ATTENUATE-ONLY REF: ${state.analysis.referenceLufs.toFixed(1)} LUFS`;
  dom.refLufsBadge.className = "badge badge-pass";

  dom.readoutTbody.innerHTML = "";
  state.analysis.tracks.forEach((t, pos) => {
    const tr = document.createElement("tr");
    if (pos === state.activeTrackPos) tr.classList.add("row-active");

    const blindBadge =
      state.blindRevealedData?.slots.find((s) => s.trackIndex === pos)?.blindId ?? "";
    const slotCell = blindBadge ? `${t.id} (${blindBadge})` : t.id;

    const tpClass = t.truePeakEstimateDbtp > -0.1 ? "val-fail" : t.truePeakEstimateDbtp > -1.0 ? "val-warn" : "val-pass";
    const trimStr =
      Math.abs(t.trimDb) < 0.05 ? "0.0 dB (ref)" : `${t.trimDb.toFixed(1)} dB`;
    const trimClass = Math.abs(t.trimDb) < 0.05 ? "val-pass" : "val-info";
    const offsetStr = pos === 0 ? "0.0 ms (ref)" : fmtOffsetMs(t.offsetMs, t.alignmentConfident);

    tr.innerHTML = `
      <td class="num bright">${escapeHtml(slotCell)}</td>
      <td>${escapeHtml(t.label)}</td>
      <td class="num">${fmtDb(t.integratedLufs, "LUFS")}</td>
      <td class="num">${fmtDb(t.shortTermMaxLufs, "LUFS")}</td>
      <td class="num">${fmtDb(t.samplePeakDbfs, "dBFS")}</td>
      <td class="num ${tpClass}">${fmtDb(t.truePeakEstimateDbtp, "dBTP")}</td>
      <td class="num">${t.crestFactorDb.toFixed(1)} dB</td>
      <td class="num ${trimClass}">${trimStr}</td>
      <td class="num">${offsetStr}</td>
    `;
    dom.readoutTbody.appendChild(tr);
  });
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderAllUI() {
  renderSlotBoxes();
  renderSwitcherButtons();
  renderTransportState();
  renderWaveformSvg();
  renderBlindPanel();
  renderReadoutTable();
}

function startBlindMode() {
  if (!state.analysis || state.loadedIndices.length < 2) return;
  const descriptors = state.analysis.tracks.map((t) => ({
    id: t.id,
    label: t.label,
    metrics: {
      integratedLufs: t.integratedLufs,
      shortTermMaxLufs: t.shortTermMaxLufs,
      samplePeakDbfs: t.samplePeakDbfs,
      truePeakEstimateDbtp: t.truePeakEstimateDbtp,
      crestFactorDb: t.crestFactorDb,
      trimDb: t.trimDb,
      offsetMs: t.offsetMs,
    },
  }));
  state.blindSession = createBlindSession(descriptors);
  state.blindRevealedData = null;
  state.blindModeOn = true;
  // Switch active track to blind slot X so starting track does not leak Slot A identity
  state.activeTrackPos = resolveBlindTrackIndex(state.blindSession, "X");
  applyGainRamp();
  renderAllUI();
}

function exitBlindMode() {
  state.blindModeOn = false;
  state.blindSession = null;
  state.blindRevealedData = null;
  renderAllUI();
}

function copyReportToClipboard() {
  if (!state.analysis || isBlindConcealed()) return;
  const lines = [
    "A/B Match Loudness & Alignment Report (ab.tapetownstudio.com)",
    `Attenuate-only reference loudness: ${state.analysis.referenceLufs.toFixed(1)} LUFS (max spread ${state.analysis.maxSpreadDb.toFixed(1)} LU)`,
    "",
  ];
  for (let i = 0; i < state.analysis.tracks.length; i++) {
    const t = state.analysis.tracks[i];
    const trim = Math.abs(t.trimDb) < 0.05 ? "0.0 dB (ref)" : `${t.trimDb.toFixed(1)} dB`;
    const off = i === 0 ? "0.0 ms (ref)" : fmtOffsetMs(t.offsetMs, t.alignmentConfident);
    lines.push(
      `[${t.id}] ${t.label}: ${t.integratedLufs.toFixed(1)} LUFS | ST Max ${t.shortTermMaxLufs.toFixed(
        1
      )} LUFS | Peak ${t.samplePeakDbfs.toFixed(1)} dBFS | True Peak ${t.truePeakEstimateDbtp.toFixed(
        1
      )} dBTP | Crest ${t.crestFactorDb.toFixed(1)} dB | Trim ${trim} | Offset ${off}`
    );
  }
  navigator.clipboard?.writeText(lines.join("\n")).then(() => {
    const prev = dom.copyReportBtn.textContent;
    dom.copyReportBtn.textContent = "Copied";
    setTimeout(() => {
      dom.copyReportBtn.textContent = prev;
    }, 1400);
  });
}

// Event Wiring
function wireEvents() {
  // Slot dropzones & file inputs
  for (let i = 0; i < 4; i++) {
    const box = document.getElementById(`drop-${i}`);
    const input = document.getElementById(`input-${i}`);
    const clearBtn = box.querySelector(".slot-clear-btn");

    box.addEventListener("click", (e) => {
      if (e.target === clearBtn || isBlindConcealed()) return;
      input.click();
    });
    box.addEventListener("keydown", (e) => {
      if (isBlindConcealed()) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        input.click();
      }
    });
    input.addEventListener("change", () => {
      if (input.files?.length) {
        handleFileSelection(input.files, i);
        input.value = "";
      }
    });
    clearBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      clearSlot(i);
    });

    box.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (!isBlindConcealed()) box.classList.add("is-dragover");
    });
    box.addEventListener("dragleave", () => box.classList.remove("is-dragover"));
    box.addEventListener("drop", (e) => {
      e.preventDefault();
      box.classList.remove("is-dragover");
      if (isBlindConcealed()) return;
      if (e.dataTransfer?.files?.length) {
        handleFileSelection(e.dataTransfer.files, i);
      }
    });
  }

  dom.loadDemoBtn.addEventListener("click", loadBuiltInDemo);
  dom.clearAllBtn.addEventListener("click", clearAllSlots);

  dom.playPauseBtn.addEventListener("click", () => {
    if (state.isPlaying) {
      pausePlayback();
    } else {
      startPlayback(state.timelinePosSec);
    }
  });

  dom.restartBtn.addEventListener("click", () => {
    const target = state.loopOn ? state.loopStartSec : 0;
    state.timelinePosSec = target;
    if (state.isPlaying) {
      startPlayback(target);
    } else {
      renderTransportState();
      renderWaveformSvg();
    }
  });

  dom.levelMatchBtn.addEventListener("click", () => {
    state.levelMatchOn = !state.levelMatchOn;
    applyGainRamp();
    renderTransportState();
  });

  dom.autoAlignBtn.addEventListener("click", () => {
    const wasPlaying = state.isPlaying;
    const pos = getCurrentTimelinePos();
    pausePlayback();
    state.autoAlignOn = !state.autoAlignOn;
    state.commonDurationSec = computeCommonDuration();
    state.loopEndSec = Math.min(state.loopEndSec, state.commonDurationSec);
    state.loopStartSec = Math.min(state.loopStartSec, Math.max(0, state.loopEndSec - 0.1));
    state.timelinePosSec = Math.min(pos, Math.max(0, state.commonDurationSec - 0.05));
    renderAllUI();
    if (wasPlaying) startPlayback(state.timelinePosSec);
  });

  dom.blindModeBtn.addEventListener("click", () => {
    if (state.blindModeOn) {
      exitBlindMode();
    } else {
      startBlindMode();
    }
  });

  dom.blindReshuffleBtn.addEventListener("click", startBlindMode);
  dom.blindRevealBtn.addEventListener("click", () => {
    if (!state.blindSession) return;
    state.blindRevealedData = revealBlindSession(state.blindSession);
    renderAllUI();
  });

  dom.loopToggleBtn.addEventListener("click", () => {
    const wasPlaying = state.isPlaying;
    const pos = getCurrentTimelinePos();
    pausePlayback();
    state.loopOn = !state.loopOn;
    renderTransportState();
    renderWaveformSvg();
    if (wasPlaying) startPlayback(pos);
  });

  dom.loopStartSlider.addEventListener("input", () => {
    const dur = state.commonDurationSec;
    const val = (Number(dom.loopStartSlider.value) / 1000) * dur;
    state.loopStartSec = Math.min(val, Math.max(0, state.loopEndSec - 0.25));
    renderTransportState();
    renderWaveformSvg();
  });
  dom.loopStartSlider.addEventListener("change", () => {
    if (state.isPlaying) startPlayback(state.loopStartSec);
  });

  dom.loopEndSlider.addEventListener("input", () => {
    const dur = state.commonDurationSec;
    const val = (Number(dom.loopEndSlider.value) / 1000) * dur;
    state.loopEndSec = Math.max(val, Math.min(dur, state.loopStartSec + 0.25));
    renderTransportState();
    renderWaveformSvg();
  });
  dom.loopEndSlider.addEventListener("change", () => {
    if (state.isPlaying) startPlayback(getCurrentTimelinePos());
  });

  dom.loopResetBtn.addEventListener("click", () => {
    const wasPlaying = state.isPlaying;
    const pos = getCurrentTimelinePos();
    state.loopStartSec = 0;
    state.loopEndSec = state.commonDurationSec;
    renderTransportState();
    renderWaveformSvg();
    if (wasPlaying) startPlayback(pos);
  });

  // Click-to-seek on waveform SVG
  dom.waveSvg.addEventListener("pointerdown", (e) => {
    if (state.commonDurationSec <= 0) return;
    const rect = dom.waveSvg.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const targetSec = frac * state.commonDurationSec;
    state.timelinePosSec = targetSec;
    if (state.isPlaying) {
      startPlayback(targetSec);
    } else {
      renderTransportState();
      renderWaveformSvg();
    }
  });

  dom.copyReportBtn.addEventListener("click", copyReportToClipboard);

  // Global keyboard shortcuts (1-4 switch, Space play/pause, M level match, O auto-align)
  window.addEventListener("keydown", (e) => {
    if (!state.analysis || state.loadedIndices.length < 2) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

    if (e.key === " " || e.code === "Space") {
      e.preventDefault();
      if (state.isPlaying) pausePlayback();
      else startPlayback(state.timelinePosSec);
    } else if (e.key >= "1" && e.key <= "4") {
      const idx = Number(e.key) - 1;
      if (idx < state.loadedIndices.length) {
        e.preventDefault();
        switchByUiPosition(idx);
      }
    } else if (e.key === "m" || e.key === "M") {
      e.preventDefault();
      dom.levelMatchBtn.click();
    } else if (e.key === "o" || e.key === "O") {
      e.preventDefault();
      dom.autoAlignBtn.click();
    }
  });
}

wireEvents();
renderSlotBoxes();
