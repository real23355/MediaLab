export type StreamKind = "h264" | "h265";
export type StreamFrameType = "I" | "P" | "B" | "其他";
export type FrameRateSource = "sps" | "vps" | "ffprobe" | "assumed";

export interface ParameterRange {
  start: number;
  end: number;
  type: number;
}
export type FrameParameterRange = ParameterRange;

export interface StreamFrame {
  index: number;
  start: number;
  end: number;
  size: number;
  type: StreamFrameType;
  key: boolean;
  firstVclOffset: number;
  firstVclPayload: number;
  randomAccess: "idr" | "bla" | "cra" | null;
  canSeek: boolean;
  seekAnchor: number | null;
  parameterSets: ParameterRange[];
  nalTypes: number[];
  decodeIndex?: number | null;
  timestamp?: number | null;
}

export interface StreamAnalysis {
  kind: StreamKind;
  codec: "h264" | "hevc";
  codecLabel: string;
  codecString: string;
  width?: number;
  height?: number;
  profile?: string;
  level?: string;
  pixelFormat?: string;
  frames: StreamFrame[];
  fps: number | null;
  rate: string | null;
  frameRateSource: FrameRateSource;
  frameCount: number;
  nalCount: number;
  nalHistogram: Array<{ type: number; label: string; count: number }>;
  keyframes: number;
  keyframeIndices: number[];
  hasBFrames: boolean;
  unknownFrameCount: number;
  metadataChange: boolean;
  size: number;
  indexedBytes: number;
  unassignedBytes: number;
  averageFrameSize: number;
  maxFrameSize: number;
  minFrameSize: number;
}

export function createStreamIndexer(kind: StreamKind): {
  push(bytes: Uint8Array): void;
  finish(): StreamAnalysis;
};

export function analyzeStream(data: Uint8Array, kind: StreamKind, onProgress?: (percent: number) => void): StreamAnalysis;
