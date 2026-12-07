export interface BiquadCoefficients {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export interface KWeightingCoefficients {
  preFilter: BiquadCoefficients;
  rlbFilter: BiquadCoefficients;
}

export interface ParsedWav {
  sampleRate: number;
  numChannels: number;
  bitDepth: number;
  formatTag: number;
  formatName: string;
  numFrames: number;
  durationSec: number;
  channels: Float32Array[];
}

export interface EncodeWavOptions {
  bitDepth?: 16 | 24 | 32;
  float?: boolean;
}

export interface PeakMeasurement {
  samplePeakLinear: number;
  samplePeakDbfs: number;
  truePeakLinear: number;
  truePeakEstimateDbtp: number;
}

export interface LoudnessAnalysis {
  sampleRate: number;
  numChannels: number;
  numFrames: number;
  durationSec: number;
  integratedLufs: number;
  shortTermMaxLufs: number;
  samplePeakDbfs: number;
  truePeakEstimateDbtp: number;
  rmsDbfs: number;
  crestFactorDb: number;
  plrDb: number;
  gatedBlockCount: number;
  totalBlockCount: number;
  isSilent: boolean;
}

export interface LevelMatchTrackInput {
  id?: string;
  label?: string;
  integratedLufs: number;
  samplePeakDbfs?: number;
  truePeakEstimateDbtp?: number;
}

export interface LevelMatchTrackResult {
  id: string;
  label: string;
  integratedLufs: number;
  trimDb: number;
  trimGainLinear: number;
  matchedLufs: number;
  matchedSamplePeakDbfs: number;
  matchedTruePeakDbtp: number;
  isReference: boolean;
  isSilent: boolean;
}

export interface LevelMatchResult {
  referenceLufs: number;
  referenceIndex: number;
  maxSpreadDb: number;
  tracks: LevelMatchTrackResult[];
}

export interface AudioTrackInput {
  id?: string;
  label?: string;
  channels: ArrayLike<number>[];
  sampleRate: number;
}

export interface AlignOptions {
  windowSec?: number;
  maxOffsetSec?: number;
  minConfidence?: number;
}

export interface OffsetDetectionResult {
  offsetSamples: number;
  offsetMs: number;
  offsetSec: number;
  rawOffsetSamples: number;
  rawOffsetMs: number;
  peakCorrelation: number;
  polarityInverted: boolean;
  confident: boolean;
  sampleRate: number;
  windowUsedSec: number;
}

export interface AlignedTrackEntry {
  id: string;
  label: string;
  offsetSamples: number;
  offsetMs: number;
  offsetSec: number;
  playbackStartSec: number;
  peakCorrelation: number;
  polarityInverted: boolean;
  confident: boolean;
}

export interface AlignedGroupResult {
  referenceIndex: number;
  tracks: AlignedTrackEntry[];
}

export interface BlindTrackDescriptor {
  id: string;
  label: string;
  metrics?: Record<string, unknown> | null;
}

export interface BlindSlotHidden {
  blindId: string;
  displayLabel: string;
}

export interface BlindSlotRevealed {
  blindId: string;
  trackIndex: number;
  id: string;
  label: string;
  metrics: Record<string, unknown> | null;
  pickCount: number;
}

export interface BlindPickHidden {
  blindId: string;
  note: string;
  timestamp: number;
}

export interface BlindPickRevealed extends BlindPickHidden {
  trackIndex: number;
  id: string;
  label: string;
  metrics: Record<string, unknown> | null;
}

export interface BlindSession {
  revealed: boolean;
  picks: Array<{ blindId: string; trackIndex: number; note: string; timestamp: number }>;
  slots: Array<{ blindId: string; trackIndex: number; displayLabel: string }>;
}

export interface BlindRevealResult {
  revealed: true;
  slots: BlindSlotRevealed[];
  picks: BlindPickRevealed[];
  latestPick: BlindPickRevealed | null;
}

export interface DemoTrack {
  id: string;
  label: string;
  filename: string;
  sampleRate: number;
  numChannels: number;
  bitDepth: number;
  formatName: string;
  durationSec: number;
  channels: Float32Array[];
}

export interface AnalyzedTrackSetEntry extends LoudnessAnalysis {
  id: string;
  label: string;
  trimDb: number;
  trimGainLinear: number;
  matchedLufs: number;
  matchedSamplePeakDbfs: number;
  matchedTruePeakDbtp: number;
  isReference: boolean;
  offsetSamples: number;
  offsetMs: number;
  offsetSec: number;
  playbackStartSec: number;
  alignmentConfidence: number;
  alignmentConfident: boolean;
}

export interface AnalyzedTrackSetResult {
  referenceLufs: number;
  referenceIndex: number;
  maxSpreadDb: number;
  tracks: AnalyzedTrackSetEntry[];
}

export const MIN_MATCH_TRACKS: number;
export const MAX_MATCH_TRACKS: number;

export function isPowerOfTwo(n: number): boolean;
export function nextPowerOfTwo(n: number): number;
export function fft(real: Float64Array, imag: Float64Array): void;
export function ifft(real: Float64Array, imag: Float64Array): void;
export function hannWindow(length: number): Float64Array;

export function parseWav(input: ArrayBuffer | ArrayBufferView): ParsedWav;
export function encodeWav(
  channels: Float32Array[],
  sampleRate: number,
  options?: EncodeWavOptions
): ArrayBuffer;

export function computeKWeightingCoefficients(sampleRate: number): KWeightingCoefficients;
export function applyKWeighting(channel: ArrayLike<number>, sampleRate: number): Float64Array;
export function getChannelWeights(numChannels: number): number[];
export function measurePeaks(channels: ArrayLike<number>[]): PeakMeasurement;
export function analyzeLoudness(channels: ArrayLike<number>[], sampleRate: number): LoudnessAnalysis;

export function dbToGain(db: number): number;
export function gainToDb(gain: number): number;
export function computeLevelMatch(
  tracks: LevelMatchTrackInput[],
  options?: { maxTargetLufs?: number }
): LevelMatchResult;

export function downmixToMono(channels: ArrayLike<number>[]): Float32Array;
export function detectStartOffset(
  trackA: AudioTrackInput,
  trackB: AudioTrackInput,
  options?: AlignOptions
): OffsetDetectionResult;
export function alignTrackGroup(
  tracks: AudioTrackInput[],
  options?: AlignOptions
): AlignedGroupResult;

export function createBlindSession<T extends BlindTrackDescriptor>(
  tracks: T[],
  options?: { seed?: number }
): BlindSession;
export function getBlindView(
  session: BlindSession
): { revealed: false; slots: BlindSlotHidden[]; picks: BlindPickHidden[] } | BlindRevealResult;
export function resolveBlindTrackIndex(session: BlindSession, blindId: string): number;
export function recordBlindPick(
  session: BlindSession,
  blindId: string,
  note?: string
): { blindId: string; note: string; totalPicks: number };
export function revealBlindSession(session: BlindSession): BlindRevealResult;

export function generateDynamicVsBrickwalledDemo(options?: {
  sampleRate?: number;
  durationSec?: number;
  brickwalledHeadSilenceMs?: number;
}): { sampleRate: number; tracks: DemoTrack[] };

export function analyzeTrackSet(
  tracks: AudioTrackInput[],
  options?: AlignOptions & { maxTargetLufs?: number }
): AnalyzedTrackSetResult;
