import type { StreamAnalysis, StreamFrame } from "./media";

type Input = { file: File; analysis: StreamAnalysis; fps: number };
type ReadWindow = { offset: number; bytes: Uint8Array };
let windows = new WeakMap<File, ReadWindow>();
const READ_AHEAD = 2 * 1024 * 1024;
const yieldToBrowser = (delay = 0) => new Promise<void>(resolve => setTimeout(resolve, delay));

// Never hold a collection of decoder surfaces: even a short GOP can exhaust a
// browser's hardware frame pool. Copy hot frames to independent native planes,
// not RGB screenshots, so the original-frame inspector retains the real data.
const CACHE_BYTES = 128 * 1024 * 1024;
const CACHE_COUNT = 96;
const sourceIds = new WeakMap<File, number>();
let sourceSequence = 0;
type CachedFrame = { frame: VideoFrame; bytes: number };
const frames = new Map<string, CachedFrame>();
let usedBytes = 0;
let copies = new Set<string>();

function cacheKey(doc: Input, index: number) {
  let source = sourceIds.get(doc.file);
  if (source == null) sourceIds.set(doc.file, source = ++sourceSequence);
  return `${source}:${doc.analysis.kind}:${doc.fps}:${index}`;
}

function evict(key: string) {
  const entry = frames.get(key);
  if (!entry) return;
  frames.delete(key);
  usedBytes -= entry.bytes;
  entry.frame.close();
}

export function clearVideoCache() {
  for (const key of frames.keys()) evict(key);
  copies = new Set();
  windows = new WeakMap();
}

export function cachedVideoFrame(doc: Input, index: number) {
  const key = cacheKey(doc, index);
  const entry = frames.get(key);
  if (!entry) return;
  frames.delete(key);
  frames.set(key, entry);
  return entry.frame.clone();
}

export function rememberVideoFrame(doc: Input, index: number, frame: VideoFrame, priority = false) {
  const key = cacheKey(doc, index);
  const {format, visibleRect, displayWidth, displayHeight, timestamp} = frame;
  if (frames.has(key) || !format || !visibleRect || copies.size >= (priority ? 6 : 3)) return;
  let size: number;
  try { size = frame.allocationSize(); } catch { return; }
  if (!size || size > CACHE_BYTES / 2) return;
  while (usedBytes + size > CACHE_BYTES || frames.size >= CACHE_COUNT) {
    evict(frames.keys().next().value!);
  }
  const session = copies;
  session.add(key);
  const entry = {frame: frame.clone(), bytes: size};
  frames.set(key, entry);
  usedBytes += size;
  void (async () => {
    try {
      const bytes = new Uint8Array(size);
      const layout = await entry.frame.copyTo(bytes);
      if (frames.get(key) !== entry) return;
      const snapshot = new VideoFrame(bytes, {
        format, layout, timestamp, displayWidth, displayHeight,
        codedWidth: visibleRect.width, codedHeight: visibleRect.height,
        colorSpace: entry.frame.colorSpace.toJSON(),
      });
      entry.frame.close();
      entry.frame = snapshot;
    } catch {
      // Opaque/unsupported surfaces still render directly and can be re-decoded.
      if (frames.get(key) === entry) evict(key);
    } finally {
      session.delete(key);
    }
  })();
}

async function readRange(file: File, start: number, end: number) {
  const cached = windows.get(file);
  if (cached && start >= cached.offset && end <= cached.offset + cached.bytes.length) {
    return cached.bytes.subarray(start - cached.offset, end - cached.offset);
  }
  if (end - start > READ_AHEAD) return new Uint8Array(await file.slice(start, end).arrayBuffer());
  const session = windows;
  const bytes = new Uint8Array(await file.slice(start, Math.max(end, start + READ_AHEAD)).arrayBuffer());
  session.set(file, { offset: start, bytes });
  return bytes.subarray(0, end - start);
}

function frameFromTimestamp(timestamp: number, fps: number) {
  return Math.round(timestamp * fps / 1_000_000);
}

async function encodedFrame(doc: Input, frame: StreamFrame, initialize: boolean) {
  const data = await readRange(doc.file, frame.start, frame.end);
  let bytes = data;
  if (initialize && frame.parameterSets?.length) {
    const prefix = await Promise.all(frame.parameterSets.map(range =>
      doc.file.slice(range.start, range.end).arrayBuffer()
    ));
    bytes = new Uint8Array(prefix.reduce((n, buffer) => n + buffer.byteLength, data.length));
    let offset = 0;
    for (const buffer of prefix) {
      bytes.set(new Uint8Array(buffer), offset);
      offset += buffer.byteLength;
    }
    bytes.set(data, offset);
  }
  return new EncodedVideoChunk({
    type: frame.key ? "key" : "delta",
    timestamp: Math.round(frame.index * 1_000_000 / doc.fps),
    duration: Math.round(1_000_000 / doc.fps),
    data: bytes,
  });
}

export function videoIndexAt(seconds: number, fps: number, count: number) {
  return Math.max(0, Math.min(count - 1, Math.round(seconds * fps)));
}

export function fpsSourceLabel(source: string | null | undefined) {
  if (source === "manual") return "手动设置";
  if (source === "sps" || source === "vps") return "码流参数";
  if (source === "ffprobe") return "工具估算";
  return "默认估算";
}

function makeDecoder(doc: Input, onFrame: (frame: VideoFrame, index: number) => void) {
  let error: DOMException | undefined;
  const decoder = new VideoDecoder({
    output: frame => onFrame(frame, frameFromTimestamp(frame.timestamp, doc.fps)),
    error: reason => { error = reason; },
  });
  try {
    decoder.configure({ codec: doc.analysis.codecString, optimizeForLatency: true });
  } catch (reason) {
    decoder.close();
    throw reason;
  }
  return {
    decoder,
    check() {
      if (error) throw error;
      if (decoder.state !== "configured") throw new Error("解码器已关闭");
    },
  };
}

function firstKey(doc: Input) {
  return doc.analysis.keyframeIndices[0] ?? -1;
}

function seekAnchors(doc: Input, target: number) {
  const first = firstKey(doc);
  if (first < 0 || target < first) {
    throw new Error("此帧缺少前置关键帧，仍可查看原始码流统计。");
  }
  const anchor = doc.analysis.frames[target]?.seekAnchor;
  if (anchor != null && anchor !== first) return [anchor, first];
  return [first];
}

export async function seekVideoFrame(
  doc: Input,
  target: number,
  signal: AbortSignal,
  onProgress?: (percent: number, phase: string) => void,
): Promise<VideoFrame> {
  signal.throwIfAborted();
  const hit = cachedVideoFrame(doc, target);
  if (hit) return hit;
  let failure: unknown;
  let progress = 0;
  const anchors = seekAnchors(doc, target);
  let end = target;
  // Do not cross a random access point or read ahead on re-ordered streams.
  if (!doc.analysis.hasBFrames && !doc.analysis.metadataChange) {
    while (end < target + 2 && doc.analysis.frames[end + 1]?.type === "P") end++;
  }
  // A damaged neighbour must not make a valid selected frame inaccessible.
  if (end > target) anchors.unshift(anchors[0]);
  for (const [attempt, anchor] of anchors.entries()) {
    signal.throwIfAborted();
    let selected: VideoFrame | undefined;
    const { decoder, check } = makeDecoder(doc, (frame, index) => {
      if (index === target && !signal.aborted) {
        selected?.close();
        selected = frame;
      } else {
        if (!signal.aborted && Math.abs(target - index) <= 2) rememberVideoFrame(doc, index, frame);
        frame.close();
      }
    });
    const cancel = () => { if (decoder.state !== "closed") decoder.close(); };
    signal.addEventListener("abort", cancel, { once: true });
    const phase = attempt === 0 ? "解码目标帧" : "重试目标帧";
    try {
      if (attempt) end = target;
      for (let i = anchor; i <= end; i++) {
        const chunk = await encodedFrame(doc, doc.analysis.frames[i], i === anchor);
        signal.throwIfAborted();
        check();
        decoder.decode(chunk);
        while (decoder.decodeQueueSize > 4 && !signal.aborted) await yieldToBrowser(2);
        if ((i - anchor) % 12 === 0) {
          progress = Math.max(progress, (i - anchor + 1) / (end - anchor + 1) * 95);
          onProgress?.(progress, phase);
        }
      }
      await decoder.flush();
      signal.throwIfAborted();
      if (!selected) throw new Error("解码器未输出目标帧");
      const result = selected;
      selected = undefined;
      rememberVideoFrame(doc, target, result, true);
      onProgress?.(100, "定位完成");
      return result;
    } catch (error) {
      failure = error;
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
      selected?.close();
    }
  }
  signal.throwIfAborted();
  throw failure;
}

export async function playVideoFrames(
  doc: Input,
  requested: number,
  signal: AbortSignal,
  onFrame: (frame: VideoFrame, index: number) => void,
  catchUpTo = () => 0,
  clockFps = doc.fps,
) {
  const first = firstKey(doc);
  if (first < 0) throw new Error("此码流没有可用的关键帧。");
  const last = doc.analysis.frames.length - 1;
  const start = Math.max(first, requested >= last ? first : requested);
  let displayed = false;
  let failure: unknown;
  for (const anchor of seekAnchors(doc, start)) {
    signal.throwIfAborted();
    const { decoder, check } = makeDecoder(doc, (frame, index) => {
      if (signal.aborted || index < start) frame.close();
      else {
        displayed = true;
        onFrame(frame, index);
      }
    });
    const cancel = () => { if (decoder.state !== "closed") decoder.close(); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      let nextTick = performance.now();
      for (let i = anchor; i <= last; i++) {
        if (i > start && i > catchUpTo()) {
          await yieldToBrowser(Math.max(0, nextTick - performance.now()));
        }
        const chunk = await encodedFrame(doc, doc.analysis.frames[i], i === anchor);
        signal.throwIfAborted();
        check();
        decoder.decode(chunk);
        while (decoder.decodeQueueSize > 4 && !signal.aborted) await yieldToBrowser(2);
        if (i >= start) nextTick = performance.now() + 1000 / clockFps;
      }
      await decoder.flush();
      signal.throwIfAborted();
      return;
    } catch (error) {
      failure = error;
      if (signal.aborted || displayed) throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
    }
  }
  throw failure;
}
