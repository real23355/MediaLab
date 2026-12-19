import {
  parseH264Sps, parseH264Pps, parseH264Slice,
  parseHevcVps, parseHevcSps, parseHevcPps, parseHevcSlice,
} from "./stream-syntax.mjs";

const H264_NAMES = { 1: "非 IDR Slice", 5: "IDR Slice", 6: "SEI", 7: "SPS", 8: "PPS", 9: "AUD" };
const HEVC_NAMES = { 0: "TRAIL_N", 1: "TRAIL_R", 19: "IDR_W_RADL", 20: "IDR_N_LP", 21: "CRA", 32: "VPS", 33: "SPS", 34: "PPS", 35: "AUD", 39: "SEI Prefix", 40: "SEI Suffix" };
const NO_PARAMETER_SETS = Object.freeze([]);

function beginsNextAccessUnit(avc, type) {
  if (avc) return (type >= 6 && type <= 9) || (type >= 14 && type <= 18);
  return (type >= 32 && type <= 35) || type === 39 || (type >= 41 && type <= 44) || (type >= 48 && type <= 55);
}

function randomAccessType(avc, type) {
  if (avc) return type === 5 ? "idr" : null;
  if (type === 19 || type === 20) return "idr";
  if (type >= 16 && type <= 18) return "bla";
  return type === 21 ? "cra" : null;
}

// The source is read once in chunks. Only a NAL's header prefix is copied.
// Index memory grows with picture count, not file size or slice data volume.
export function createStreamIndexer(kind) {
  if (kind !== "h264" && kind !== "h265") throw new Error("请选择 H.264 或 H.265 裸码流");
  const avc = kind === "h264";
  const frames = [];
  const keyframeIndices = [];
  const histogram = new Uint32Array(64);
  const vpsById = new Map();
  const spsById = new Map();
  const ppsById = new Map();
  const nalTypeLists = new Map();
  const header = new Uint8Array(4096);
  let inputOffset = 0;
  let zeroRun = 0;
  let unitStart = -1;
  let payloadStart = 0;
  let captured = 0;
  let firstSps;
  let activeSps;
  let nalCount = 0;
  let keyframes = 0;
  let unknownFrameCount = 0;
  let hasBFrames = false;
  let indexedBytes = 0;
  let minFrameSize = Infinity;
  let maxFrameSize = 0;
  let metadataChange = false;
  let anchor = null;
  let finished = false;
  let accessUnit = null;

  function storeParameterSet(type, payload, start, end) {
    const range = { start, end, type };
    try {
      if ((!avc && type === 33) || (avc && type === 7)) {
        const sps = { ...(avc ? parseH264Sps(payload) : parseHevcSps(payload)), range };
        spsById.set(sps.id, sps);
        firstSps ??= sps;
      } else if ((!avc && type === 34) || (avc && type === 8)) {
        const pps = { ...(avc ? parseH264Pps(payload) : parseHevcPps(payload)), range };
        ppsById.set(pps.id, pps);
      } else if (!avc && type === 32) {
        const vps = { ...parseHevcVps(payload), range };
        vpsById.set(vps.id, vps);
      }
    } catch { /* Malformed or incomplete parameter sets cannot initialize a decoder. */ }
  }

  function pushFrame(end) {
    const unit = accessUnit;
    accessUnit = null;
    if (!unit || unit.firstVclOffset === null) return;
    const size = end - unit.start;
    const index = frames.length;
    const key = unit.randomAccess !== null;
    const allParameters = unit.parameters;
    const canSeek = Boolean(key && allParameters);
    if (canSeek && unit.randomAccess !== "cra") anchor = index;
    const referencedParameters = canSeek ? allParameters.filter(range => range.start < unit.start) : NO_PARAMETER_SETS;
    const parameterSets = referencedParameters.length ? referencedParameters : NO_PARAMETER_SETS;
    let nalTypes = [...unit.nalTypes];
    const typeSignature = nalTypes.join(",");
    if (nalTypeLists.has(typeSignature)) nalTypes = nalTypeLists.get(typeSignature);
    else if (nalTypeLists.size < 128) nalTypeLists.set(typeSignature, nalTypes);
    frames.push({
      index, start: unit.start, end, size, type: unit.type, key,
      firstVclOffset: unit.firstVclOffset, firstVclPayload: unit.firstVclPayload, randomAccess: unit.randomAccess,
      canSeek, seekAnchor: anchor, parameterSets, nalTypes,
    });
    indexedBytes += size;
    minFrameSize = Math.min(minFrameSize, size);
    maxFrameSize = Math.max(maxFrameSize, size);
    if (key) {
      keyframes += 1;
      keyframeIndices.push(index);
    }
    if (unit.type === "B") hasBFrames = true;
    if (unit.type === "其他") unknownFrameCount += 1;
  }

  function consumeNal(end) {
    const payload = header.subarray(0, Math.min(captured, end - payloadStart));
    if (payload.length < (avc ? 1 : 2)) return;
    if ((payload[0] & 0x80) || (!avc && (payload[1] & 7) === 0) || (avc && (payload[0] & 31) === 0)) return;
    const type = avc ? payload[0] & 31 : (payload[0] >> 1) & 63;
    nalCount += 1;
    histogram[type] += 1;
    const vcl = avc ? type >= 1 && type <= 5 : type <= 31;
    const slice = vcl ? (avc ? parseH264Slice(payload, spsById, ppsById) : parseHevcSlice(payload, type, ppsById)) : null;
    if (accessUnit?.firstVclOffset != null) {
      const samePicture = Boolean(avc && slice?.identity && accessUnit.identity === slice.identity);
      const changedPicture = Boolean(avc && slice?.identity && accessUnit.identity && accessUnit.identity !== slice.identity);
      if ((!vcl && beginsNextAccessUnit(avc, type)) || changedPicture || (slice?.first && !samePicture)) pushFrame(unitStart);
    }
    accessUnit ??= { start: unitStart, firstVclOffset: null, type: "其他", randomAccess: null, identity: null, nalTypes: new Set(), parameters: null };
    accessUnit.nalTypes.add(type);
    if (!slice) {
      storeParameterSet(type, payload, unitStart, end);
      return;
    }
    if (accessUnit.firstVclOffset !== null) return;
    accessUnit.firstVclOffset = unitStart;
    accessUnit.firstVclPayload = payloadStart;
    accessUnit.identity = slice.identity;
    accessUnit.type = slice.type;
    accessUnit.randomAccess = randomAccessType(avc, type);
    const pps = slice.pps;
    const sps = pps && spsById.get(pps.spsId);
    const vps = sps && vpsById.get(sps.vpsId);
    if (sps) {
      const timing = sps.timing ?? vps?.timing;
      activeSps ??= { ...sps, timing, source: sps.timing ? "sps" : "vps" };
      if (activeSps.width !== sps.width || activeSps.height !== sps.height || activeSps.timing?.fps !== timing?.fps || activeSps.pixelFormat !== sps.pixelFormat || activeSps.codecString !== sps.codecString) {
        metadataChange = true;
      }
      if (accessUnit.randomAccess && (avc || vps)) {
        accessUnit.parameters = avc ? [sps.range, pps.range] : [vps.range, sps.range, pps.range];
      }
    }
  }

  function push(bytes) {
    if (finished) throw new Error("码流索引已完成");
    let copyFrom = 0;
    const appendPrefix = end => {
      if (unitStart >= 0 && captured < header.length && end > copyFrom) {
        const prefix = bytes.subarray(copyFrom, Math.min(end, copyFrom + header.length - captured));
        header.set(prefix, captured);
        captured += prefix.length;
      }
    };
    for (let index = 0; index < bytes.length; index += 1) {
      const byte = bytes[index];
      if (byte === 0) {
        zeroRun = Math.min(3, zeroRun + 1);
        continue;
      }
      if (byte === 1 && zeroRun >= 2) {
        const boundary = inputOffset + index - zeroRun;
        if (unitStart >= 0) {
          appendPrefix(Math.max(0, index - zeroRun));
          consumeNal(boundary);
        }
        unitStart = boundary;
        payloadStart = inputOffset + index + 1;
        copyFrom = index + 1;
        captured = 0;
      }
      zeroRun = 0;
    }
    appendPrefix(bytes.length);
    inputOffset += bytes.length;
  }

  function finish() {
    if (finished) throw new Error("码流索引已完成");
    finished = true;
    if (unitStart >= 0) consumeNal(inputOffset);
    pushFrame(inputOffset);
    if (!nalCount) throw new Error("没有找到 Annex-B 起始码（00 00 01）");
    if (!frames.length) throw new Error("码流中没有找到 H.264/H.265 图像帧");
    const meta = activeSps ?? firstSps;
    const names = avc ? H264_NAMES : HEVC_NAMES;
    return {
      kind, codec: avc ? "h264" : "hevc", codecLabel: avc ? "H.264 / AVC" : "H.265 / HEVC",
      codecString: meta?.codecString ?? (avc ? "avc1.42E01E" : "hev1.1.6.L93.B0"),
      width: meta?.width || undefined, height: meta?.height || undefined,
      profile: meta?.profile, level: meta?.level, pixelFormat: meta?.pixelFormat,
      fps: metadataChange ? null : meta?.timing?.fps ?? null,
      rate: metadataChange ? null : meta?.timing?.rate ?? null,
      frameRateSource: !metadataChange && meta?.timing ? meta.source ?? "sps" : "assumed",
      frames, frameCount: frames.length, nalCount, keyframes, keyframeIndices, hasBFrames, unknownFrameCount, metadataChange,
      size: inputOffset, indexedBytes, unassignedBytes: inputOffset - indexedBytes,
      nalHistogram: Array.from(histogram, (count, type) => ({ type, label: names[type] ?? `NAL ${type}`, count }))
        .filter(item => item.count)
        .sort((a, b) => b.count - a.count),
      averageFrameSize: indexedBytes / frames.length, maxFrameSize, minFrameSize,
    };
  }

  return { push, finish };
}

export function analyzeStream(data, kind, onProgress) {
  const indexer = createStreamIndexer(kind);
  const chunkSize = 1024 * 1024;
  for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
    const end = Math.min(data.byteLength, offset + chunkSize);
    indexer.push(data.subarray(offset, end));
    onProgress?.(end / data.byteLength * 99);
  }
  return indexer.finish();
}
