export { analyzeStream } from "../../desktop/src/stream-index.mjs";
export type { FrameRateSource, FrameParameterRange, ParameterRange, StreamAnalysis, StreamFrame } from "../../desktop/src/stream-index.mjs";

export type MediaKind = "yuv" | "raw" | "heic" | "image" | "h264" | "h265";

export type YuvFormat =
  | "I420"
  | "YV12"
  | "NV12"
  | "NV21"
  | "YUY2"
  | "UYVY"
  | "GRAY8";

export type YuvDisplayMode = "rgb" | "y" | "u" | "v";

export const YUV_DISPLAY_MODES: Array<{
  value: YuvDisplayMode;
  label: string;
}> = [
  { value: "rgb", label: "YUV / RGB" },
  { value: "y", label: "Y" },
  { value: "u", label: "U" },
  { value: "v", label: "V" },
];

export interface YuvCandidate {
  colorMatrix?: "bt601" | "bt709" | "bt2020";
  colorRange?: "limited" | "full";
  width: number;
  height: number;
  format: YuvFormat;
  frameBytes: number;
  frameCount: number;
  dataOffset: number;
  score: number;
  reason: string;
}

const COMMON_SIZES = [
  [3840, 2160],
  [2560, 1440],
  [2048, 1080],
  [1920, 1080],
  [1920, 1200],
  [1600, 900],
  [1440, 1080],
  [1280, 720],
  [1280, 960],
  [1024, 768],
  [960, 540],
  [854, 480],
  [800, 600],
  [720, 576],
  [720, 480],
  [640, 480],
  [640, 360],
  [480, 360],
  [352, 288],
  [352, 240],
  [320, 240],
  [320, 180],
  [176, 144],
  [160, 120],
] as const;

export const YUV_FORMATS: YuvFormat[] = [
  "I420",
  "YV12",
  "NV12",
  "NV21",
  "YUY2",
  "UYVY",
  "GRAY8",
];

export function bytesForYuvFrame(
  width: number,
  height: number,
  format: YuvFormat,
) {
  const pixels = width * height;
  if (format === "GRAY8") return pixels;
  if (format === "YUY2" || format === "UYVY") return pixels * 2;
  return Math.floor(pixels * 1.5);
}

function filenameHints(name: string) {
  const dimension = name.match(/(?:^|[_.\-\s])(\d{2,5})[xX×](\d{2,5})(?=$|[_.\-\s])/);
  const upper = name.toUpperCase();
  const format = YUV_FORMATS.find((item) => upper.includes(item));
  return {
    width: dimension ? Number(dimension[1]) : undefined,
    height: dimension ? Number(dimension[2]) : undefined,
    format,
  };
}

function syuvHints(data: Uint8Array, totalSize: number, filename: string) {
  if (!filename.toLowerCase().endsWith(".syuv") || data.byteLength < 16) return null;
  let cursor = 0;
  let width: number | undefined;
  let height: number | undefined;
  while (cursor + 5 <= Math.min(data.byteLength, 4096)) {
    const length =
      data[cursor + 1] |
      (data[cursor + 2] << 8) |
      (data[cursor + 3] << 16) |
      (data[cursor + 4] << 24);
    if (length < 0 || length > 512 || cursor + 5 + length > data.byteLength) break;
    const value = new TextDecoder("ascii")
      .decode(data.subarray(cursor + 5, cursor + 5 + length))
      .replace(/\0/g, "");
    const dimension = value.match(/^(\d{2,5})[xX×](\d{2,5})$/);
    if (dimension) {
      width = Number(dimension[1]);
      height = Number(dimension[2]);
    }
    cursor += 5 + length;
  }
  if (!width || !height) return null;
  const frameBytes = bytesForYuvFrame(width, height, "NV21");
  const dataOffset = totalSize % frameBytes;
  if (dataOffset <= 0 || dataOffset > 4096 || dataOffset > data.byteLength) return null;
  return { width, height, dataOffset };
}

function yuvPixel(
  data: Uint8Array,
  width: number,
  height: number,
  format: YuvFormat,
  x: number,
  y: number,
  offset = 0,
) {
  const pixels = width * height;
  if (format === "GRAY8") {
    return [data[offset + y * width + x] ?? 0, 128, 128] as const;
  }
  if (format === "YUY2" || format === "UYVY") {
    const pair = offset + (y * width + (x & ~1)) * 2;
    if (format === "YUY2") {
      return [
        data[pair + (x % 2) * 2] ?? 0,
        data[pair + 1] ?? 128,
        data[pair + 3] ?? 128,
      ] as const;
    }
    return [
      data[pair + 1 + (x % 2) * 2] ?? 0,
      data[pair] ?? 128,
      data[pair + 2] ?? 128,
    ] as const;
  }
  const yValue = data[offset + y * width + x] ?? 0;
  const chromaIndex = Math.floor(y / 2) * Math.ceil(width / 2) + Math.floor(x / 2);
  const chromaWidth = Math.ceil(width / 2);
  const chromaHeight = Math.ceil(height / 2);
  const chromaSize = chromaWidth * chromaHeight;
  let u = 128;
  let v = 128;
  if (format === "I420") {
    u = data[offset + pixels + chromaIndex] ?? 128;
    v = data[offset + pixels + chromaSize + chromaIndex] ?? 128;
  } else if (format === "YV12") {
    v = data[offset + pixels + chromaIndex] ?? 128;
    u = data[offset + pixels + chromaSize + chromaIndex] ?? 128;
  } else {
    const uv = offset + pixels + Math.floor(y / 2) * width + Math.floor(x / 2) * 2;
    const first = data[uv] ?? 128;
    const second = data[uv + 1] ?? 128;
    [u, v] = format === "NV12" ? [first, second] : [second, first];
  }
  return [yValue, u, v] as const;
}

export function yuvDisplaySize(
  width: number,
  height: number,
  format: YuvFormat,
  mode: YuvDisplayMode,
) {
  if (mode === "rgb" || mode === "y" || format === "GRAY8") {
    return { width, height };
  }
  if (format === "YUY2" || format === "UYVY") {
    return { width: Math.ceil(width / 2), height };
  }
  return { width: Math.ceil(width / 2), height: Math.ceil(height / 2) };
}

function yuvSourceCoordinate(
  format: YuvFormat,
  mode: YuvDisplayMode,
  x: number,
  y: number,
) {
  if (mode === "rgb" || mode === "y" || format === "GRAY8") return { x, y };
  if (format === "YUY2" || format === "UYVY") return { x: x * 2, y };
  return { x: x * 2, y: y * 2 };
}

export function yuvDisplaySample(
  data: Uint8Array,
  candidate: Pick<YuvCandidate, "width" | "height" | "format" | "frameBytes"> &
    Partial<Pick<YuvCandidate, "dataOffset">>,
  frameIndex: number,
  mode: YuvDisplayMode,
  x: number,
  y: number,
) {
  const { width, height, format, frameBytes } = candidate;
  const size = yuvDisplaySize(width, height, format, mode);
  const displayX = Math.max(0, Math.min(size.width - 1, Math.floor(x)));
  const displayY = Math.max(0, Math.min(size.height - 1, Math.floor(y)));
  const source = yuvSourceCoordinate(format, mode, displayX, displayY);
  const offset = (Number(candidate.dataOffset) || 0) + frameIndex * frameBytes;
  const [yv, u, v] = yuvPixel(data, width, height, format, source.x, source.y, offset);
  return {
    x: displayX,
    y: displayY,
    sourceX: source.x,
    sourceY: source.y,
    yValue: yv,
    uValue: u,
    vValue: v,
    value: mode === "y" ? yv : mode === "u" ? u : mode === "v" ? v : undefined,
  };
}

function contentScore(
  data: Uint8Array,
  width: number,
  height: number,
  format: YuvFormat,
) {
  const cols = Math.min(24, width);
  const rows = Math.min(18, height);
  let lumaSum = 0;
  let lumaSq = 0;
  let chromaDistance = 0;
  let chromaJumps = 0;
  let samples = 0;
  for (let gy = 0; gy < rows; gy += 1) {
    let previous: readonly [number, number, number] | undefined;
    const y = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / rows));
    for (let gx = 0; gx < cols; gx += 1) {
      const x = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / cols));
      const pixel = yuvPixel(data, width, height, format, x, y);
      lumaSum += pixel[0];
      lumaSq += pixel[0] * pixel[0];
      chromaDistance += Math.abs(pixel[1] - 128) + Math.abs(pixel[2] - 128);
      if (previous) {
        chromaJumps +=
          Math.abs(pixel[1] - previous[1]) + Math.abs(pixel[2] - previous[2]);
      }
      previous = pixel;
      samples += 1;
    }
  }
  const mean = lumaSum / Math.max(samples, 1);
  const variance = lumaSq / Math.max(samples, 1) - mean * mean;
  const jump = chromaJumps / Math.max(samples - rows, 1);
  const distance = chromaDistance / Math.max(samples, 1);
  return Math.min(10, variance / 500) - jump * 0.045 - Math.max(0, distance - 105) * 0.02;
}

export function detectYuv(
  data: Uint8Array,
  filename: string,
): YuvCandidate[] {
  const hints = filenameHints(filename);
  const syuv = syuvHints(data, data.byteLength, filename);
  const sizes: Array<readonly [number, number]> = hints.width && hints.height
    ? [[hints.width, hints.height], ...COMMON_SIZES]
    : syuv
      ? [[syuv.width, syuv.height], ...COMMON_SIZES]
      : [...COMMON_SIZES];
  const unique = new Set<string>();
  const candidates: YuvCandidate[] = [];

  for (const [width, height] of sizes) {
    const key = `${width}x${height}`;
    if (unique.has(key)) continue;
    unique.add(key);
    for (const format of YUV_FORMATS) {
      if ((format === "YUY2" || format === "UYVY") && width % 2 !== 0) continue;
      if (!["YUY2", "UYVY", "GRAY8"].includes(format) && (width % 2 || height % 2)) {
        continue;
      }
      const frameBytes = bytesForYuvFrame(width, height, format);
      const dataOffset =
        syuv && syuv.width === width && syuv.height === height ? syuv.dataOffset : 0;
      const payloadBytes = data.byteLength - dataOffset;
      if (frameBytes <= 0 || payloadBytes <= 0 || payloadBytes % frameBytes !== 0) continue;
      const frameCount = payloadBytes / frameBytes;
      if (frameCount < 1 || frameCount > 100000) continue;
      let score = contentScore(data.subarray(dataOffset), width, height, format);
      const reasons: string[] = [];
      if (dataOffset > 0) {
        score += format === "NV21" ? 220 : 150;
        reasons.push(`SYUV 文件头 ${dataOffset} B`);
      }
      if (hints.width === width && hints.height === height) {
        score += 100;
        reasons.push("文件名含分辨率");
      }
      if (hints.format === format) {
        score += 60;
        reasons.push("文件名含像素格式");
      }
      if (frameCount >= 2 && frameCount <= 3600) score += 7;
      if (width >= height) score += 2;
      if (width * height >= 320 * 180) score += 1;
      reasons.push(`${frameCount.toLocaleString("zh-CN")} 帧整除`);
      candidates.push({
        width,
        height,
        format,
        frameBytes,
        frameCount,
        dataOffset,
        score,
        reason: reasons.join(" · "),
      });
    }
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 20);
}

export function renderYuvFrame(
  data: Uint8Array,
  candidate: Pick<YuvCandidate, "width" | "height" | "format" | "frameBytes" | "colorMatrix" | "colorRange">,
  frameIndex: number,
  mode: YuvDisplayMode = "rgb",
  onProgress?: (percent: number) => void,
) {
  const { width, height, format, frameBytes } = candidate;
  const size = yuvDisplaySize(width, height, format, mode);
  const output = new ImageData(size.width, size.height);
  const offset = ("dataOffset" in candidate ? Number(candidate.dataOffset) || 0 : 0) +
    frameIndex * frameBytes;
  for (let y = 0; y < size.height; y += 1) {
    if (y % 32 === 0) onProgress?.(y / size.height * 100);
    for (let x = 0; x < size.width; x += 1) {
      const source = yuvSourceCoordinate(format, mode, x, y);
      const [yv, u, v] = yuvPixel(data, width, height, format, source.x, source.y, offset);
      const i = (y * size.width + x) * 4;
      if (mode !== "rgb") {
        const value = mode === "y" ? yv : mode === "u" ? u : v;
        output.data[i] = value;
        output.data[i + 1] = value;
        output.data[i + 2] = value;
        output.data[i + 3] = 255;
        continue;
      }
      const rgb = yuvToRgb(yv, u, v, candidate.colorMatrix, candidate.colorRange);
      output.data[i] = rgb[0];
      output.data[i + 1] = rgb[1];
      output.data[i + 2] = rgb[2];
      output.data[i + 3] = 255;
    }
  }
  return output;
}

export function yuvToRgb(y: number, u: number, v: number, matrix = "bt601", range = "limited") {
  if (matrix === "bt601" && range === "limited") {
    const c = y - 16, d = u - 128, e = v - 128;
    return [clamp((298*c+409*e+128)>>8), clamp((298*c-100*d-208*e+128)>>8), clamp((298*c+516*d+128)>>8)];
  }
  const [kr, kb] = matrix === "bt709" ? [.2126,.0722] : matrix === "bt2020" ? [.2627,.0593] : [.299,.114];
  const yy = range === "full" ? y : (y-16)*255/219;
  const cb = (u-128)*(range === "full" ? 1 : 255/224), cr = (v-128)*(range === "full" ? 1 : 255/224);
  return [yy+2*(1-kr)*cr, yy-2*kb*(1-kb)/(1-kr-kb)*cb-2*kr*(1-kr)/(1-kr-kb)*cr, yy+2*(1-kb)*cb].map(n=>clamp(Math.round(n)));
}

function clamp(value: number) {
  return Math.max(0, Math.min(255, value));
}

export function detectKind(file: File): MediaKind {
  const name = file.name.toLowerCase();
  if (/\.raw$/.test(name)) return "raw";
  if (/\.(heic|heif)$/.test(name)) return "heic";
  if (/\.(png|jpe?g|bmp|webp)$/.test(name)) return "image";
  if (/\.(265|h265|hevc)$/.test(name)) return "h265";
  if (/\.(264|h264|avc)$/.test(name)) return "h264";
  return "yuv";
}

export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i += 1) {
    value /= 1024;
    unit = units[i];
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${unit}`;
}
