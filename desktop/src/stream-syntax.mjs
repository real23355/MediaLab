// Only fields needed by the index are read. Incomplete or unsupported syntax
// is left unknown instead of guessing a picture type or clock.
class BitReader {
  constructor(escaped) {
    this.bytes = new Uint8Array(escaped.length);
    this.length = 0;
    this.position = 0;
    for (let index = 0; index < escaped.length; index += 1) {
      if (index >= 2 && escaped[index] === 3 && escaped[index - 1] === 0 && escaped[index - 2] === 0) continue;
      this.bytes[this.length++] = escaped[index];
    }
  }

  read(count = 1) {
    if (this.position + count > this.length * 8) throw new Error("Truncated video header");
    let value = 0;
    for (let end = this.position + count; this.position < end; this.position += 1) {
      value = value * 2 + ((this.bytes[this.position >> 3] >> (7 - (this.position & 7))) & 1);
    }
    return value;
  }

  skip(count) {
    this.position += count;
    if (this.position > this.length * 8) throw new Error("Truncated video header");
  }

  ue(maximum = 0x7fffffff) {
    let zeros = 0;
    while (this.read() === 0) {
      zeros += 1;
      if (zeros > 30) throw new Error("Invalid Exp-Golomb value");
    }
    const value = 2 ** zeros - 1 + this.read(zeros);
    if (value > maximum) throw new Error("Video header value out of range");
    return value;
  }

  se() {
    const value = this.ue();
    return value & 1 ? (value + 1) / 2 : -value / 2;
  }
}

const H264_PROFILES = new Map([[66, "Baseline"], [77, "Main"], [88, "Extended"], [100, "High"], [110, "High 10"], [122, "High 4:2:2"], [244, "High 4:4:4"]]);
const H264_HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

function pixelFormat(chromaFormat, depth) {
  const base = ["gray", "yuv420p", "yuv422p", "yuv444p"][chromaFormat];
  return base && depth >= 8 && depth <= 16 ? `${base}${depth > 8 ? `${depth}le` : ""}` : undefined;
}

function frameRate(numerator, denominator) {
  if (!numerator || !denominator) return null;
  const value = numerator / denominator;
  return value >= 1 && value <= 1000 ? { fps: value, rate: `${numerator}/${denominator}` } : null;
}

function skipAspectRatio(reader) {
  if (reader.read() && reader.read(8) === 255) reader.skip(32);
}

function skipVideoSignal(reader) {
  if (reader.read()) {
    reader.skip(4);
    if (reader.read()) reader.skip(24);
  }
}

function h264Timing(reader) {
  if (!reader.read()) return null;
  skipAspectRatio(reader);
  if (reader.read()) reader.skip(1); // overscan_appropriate_flag
  skipVideoSignal(reader);
  if (reader.read()) { reader.ue(); reader.ue(); }
  if (!reader.read()) return null;
  const tick = reader.read(32);
  const scale = reader.read(32);
  if (!reader.read()) return null; // the VUI does not assert fixed picture rate
  return frameRate(scale, tick * 2);
}

function skipH264ScalingList(reader, size) {
  let last = 8;
  let next = 8;
  for (let index = 0; index < size; index += 1) {
    if (next !== 0) next = (last + reader.se() + 256) & 255;
    last = next || last;
  }
}

export function parseH264Sps(payload) {
  const reader = new BitReader(payload.subarray(1));
  const profileIdc = reader.read(8);
  const compatibility = reader.read(8);
  const levelIdc = reader.read(8);
  const id = reader.ue(31);
  let chromaFormat = 1;
  let colorPlane = false;
  let bitDepth = 8;
  if (H264_HIGH_PROFILES.has(profileIdc)) {
    chromaFormat = reader.ue(3);
    colorPlane = chromaFormat === 3 && Boolean(reader.read());
    bitDepth = reader.ue(8) + 8;
    reader.ue(8);
    reader.skip(1);
    if (reader.read()) {
      for (let index = 0; index < (chromaFormat === 3 ? 12 : 8); index += 1) {
        if (reader.read()) skipH264ScalingList(reader, index < 6 ? 16 : 64);
      }
    }
  }
  const frameNumBits = reader.ue(12) + 4;
  const pocType = reader.ue(2);
  let pocBits = 0;
  let deltaPocAlwaysZero = false;
  if (pocType === 0) pocBits = reader.ue(12) + 4;
  if (pocType === 1) {
    deltaPocAlwaysZero = Boolean(reader.read());
    reader.se();
    reader.se();
    const cycle = reader.ue(255);
    for (let index = 0; index < cycle; index += 1) reader.se();
  }
  reader.ue();
  reader.skip(1);
  const widthMbs = reader.ue(4095) + 1;
  const heightMap = reader.ue(4095) + 1;
  const frameMbsOnly = reader.read();
  if (!frameMbsOnly) reader.skip(1);
  reader.skip(1);
  let cropX = 0;
  let cropY = 0;
  if (reader.read()) {
    cropX = reader.ue() + reader.ue();
    cropY = reader.ue() + reader.ue();
  }
  const cropChroma = colorPlane ? 0 : chromaFormat;
  const width = widthMbs * 16 - cropX * (cropChroma === 1 || cropChroma === 2 ? 2 : 1);
  const height = (heightMap * 16 - cropY * (cropChroma === 1 ? 2 : 1)) * (2 - frameMbsOnly);
  const hex = value => value.toString(16).padStart(2, "0").toUpperCase();
  let timing = null;
  try { if (frameMbsOnly) timing = h264Timing(reader); } catch { /* VUI may be incomplete */ }
  return {
    id, width, height, colorPlane, frameMbsOnly, frameNumBits, pocType, pocBits, deltaPocAlwaysZero, timing,
    pixelFormat: pixelFormat(chromaFormat, bitDepth),
    profile: H264_PROFILES.get(profileIdc) ?? `Profile ${profileIdc}`,
    level: `${Math.floor(levelIdc / 10)}.${levelIdc % 10}`,
    codecString: `avc1.${hex(profileIdc)}${hex(compatibility)}${hex(levelIdc)}`,
  };
}

export function parseH264Pps(payload) {
  const reader = new BitReader(payload.subarray(1));
  const id = reader.ue(255);
  const spsId = reader.ue(31);
  reader.skip(1);
  return { id, spsId, bottomFieldPoc: Boolean(reader.read()) };
}

export function parseH264Slice(payload, spsById, ppsById) {
  const result = { first: false, type: "其他", identity: null, pps: undefined };
  try {
    if ((payload[0] & 31) > 5 || [3, 4].includes(payload[0] & 31)) return result;
    const reader = new BitReader(payload.subarray(1, 512));
    result.first = reader.ue() === 0;
    const type = reader.ue(9) % 5;
    result.type = type === 2 || type === 4 ? "I" : type === 1 ? "B" : "P";
    const ppsId = reader.ue(255);
    const pps = ppsById.get(ppsId);
    result.pps = pps;
    const sps = pps && spsById.get(pps.spsId);
    if (!sps) return result;
    if (sps.colorPlane) reader.skip(2);
    const frameNum = reader.read(sps.frameNumBits);
    const field = !sps.frameMbsOnly && Boolean(reader.read());
    const bottom = field && Boolean(reader.read());
    const idr = (payload[0] & 31) === 5;
    const idrId = idr ? reader.ue() : 0;
    const ref = Boolean(payload[0] & 0x60);
    let poc = 0;
    let deltaPoc0 = 0;
    let deltaPoc1 = 0;
    if (sps.pocType === 0) {
      poc = reader.read(sps.pocBits);
      if (pps.bottomFieldPoc && !field) deltaPoc0 = reader.se();
    }
    if (sps.pocType === 1 && !sps.deltaPocAlwaysZero) {
      deltaPoc0 = reader.se();
      if (pps.bottomFieldPoc && !field) deltaPoc1 = reader.se();
    }
    result.identity = `${frameNum}/${ppsId}/${field}/${bottom}/${ref}/${idr}/${idrId}/${poc}/${deltaPoc0}/${deltaPoc1}`;
  } catch { /* The first_mb or type may still have been read. */ }
  return result;
}

function hevcProfileTierLevel(reader, subLayers) {
  const space = reader.read(2);
  const tier = reader.read();
  const profileIdc = reader.read(5);
  let compatibility = 0;
  for (let bit = 0; bit < 32; bit += 1) compatibility += reader.read() * 2 ** bit;
  const constraints = Array.from({ length: 6 }, () => reader.read(8));
  while (constraints.length > 1 && constraints.at(-1) === 0) constraints.pop();
  const levelIdc = reader.read(8);
  const flags = Array.from({ length: subLayers }, () => [reader.read(), reader.read()]);
  if (subLayers) reader.skip((8 - subLayers) * 2);
  for (const [profile, level] of flags) {
    if (profile) reader.skip(88);
    if (level) reader.skip(8);
  }
  return {
    profile: profileIdc === 1 ? "Main" : profileIdc === 2 ? "Main 10" : `HEVC ${profileIdc}`,
    level: String(levelIdc / 30),
    codecString: `hev1.${["", "A", "B", "C"][space]}${profileIdc}.${compatibility.toString(16).toUpperCase()}.${tier ? "H" : "L"}${levelIdc}.${constraints.map(value => value.toString(16).toUpperCase()).join(".")}`,
  };
}

function skipHevcScalingLists(reader) {
  for (let size = 0; size < 4; size += 1) {
    for (let matrix = 0; matrix < 6; matrix += size === 3 ? 3 : 1) {
      if (!reader.read()) {
        reader.ue();
      } else {
        if (size > 1) reader.se();
        const count = Math.min(64, 1 << (4 + 2 * size));
        for (let index = 0; index < count; index += 1) reader.se();
      }
    }
  }
}

function skipHevcReferenceSets(reader) {
  const sets = reader.ue(64);
  let previousCount = 0;
  for (let index = 0; index < sets; index += 1) {
    if (index && reader.read()) {
      reader.skip(1);
      reader.ue();
      let count = 0;
      for (let entry = 0; entry <= previousCount; entry += 1) {
        if (reader.read() || reader.read()) count += 1;
      }
      previousCount = count;
    } else {
      const negative = reader.ue(16);
      const positive = reader.ue(16);
      previousCount = negative + positive;
      for (let entry = 0; entry < previousCount; entry += 1) { reader.ue(); reader.skip(1); }
    }
  }
}

function hevcTiming(reader) {
  const tick = reader.read(32);
  const scale = reader.read(32);
  const ticksPerFrame = reader.read() ? reader.ue(1023) + 1 : 1;
  return frameRate(scale, tick * ticksPerFrame);
}

function hevcSpsTiming(reader, subLayers, pocBits) {
  const orderingAllLayers = reader.read();
  for (let layer = orderingAllLayers ? 0 : subLayers; layer <= subLayers; layer += 1) {
    reader.ue(); reader.ue(); reader.ue();
  }
  for (let index = 0; index < 6; index += 1) reader.ue(); // block and transform hierarchy
  if (reader.read() && reader.read()) skipHevcScalingLists(reader);
  reader.skip(2);
  if (reader.read()) { reader.skip(8); reader.ue(); reader.ue(); reader.skip(1); }
  skipHevcReferenceSets(reader);
  if (reader.read()) {
    const longTermCount = reader.ue(32);
    reader.skip(longTermCount * (pocBits + 1));
  }
  reader.skip(2);
  if (!reader.read()) return null; // vui_parameters_present_flag
  skipAspectRatio(reader);
  if (reader.read()) reader.skip(1);
  skipVideoSignal(reader);
  if (reader.read()) { reader.ue(); reader.ue(); }
  reader.skip(1); // neutral_chroma_indication_flag
  const fieldSequence = reader.read();
  reader.skip(1); // frame_field_info_present_flag
  if (reader.read()) { reader.ue(); reader.ue(); reader.ue(); reader.ue(); }
  return !fieldSequence && reader.read() ? hevcTiming(reader) : null;
}

export function parseHevcSps(payload) {
  const reader = new BitReader(payload.subarray(2));
  const vpsId = reader.read(4);
  const subLayers = reader.read(3);
  reader.skip(1);
  const profile = hevcProfileTierLevel(reader, subLayers);
  const id = reader.ue(15);
  const chromaFormat = reader.ue(3);
  const colorPlane = chromaFormat === 3 && Boolean(reader.read());
  const codedWidth = reader.ue(65535);
  const codedHeight = reader.ue(65535);
  let cropX = 0;
  let cropY = 0;
  if (reader.read()) {
    cropX = reader.ue() + reader.ue();
    cropY = reader.ue() + reader.ue();
  }
  const cropChroma = colorPlane ? 0 : chromaFormat;
  const width = codedWidth - cropX * (cropChroma === 1 || cropChroma === 2 ? 2 : 1);
  const height = codedHeight - cropY * (cropChroma === 1 ? 2 : 1);
  const bitDepth = reader.ue(8) + 8;
  reader.ue(8);
  const pocBits = reader.ue(12) + 4;
  let timing = null;
  try { timing = hevcSpsTiming(reader, subLayers, pocBits); } catch { /* VUI may be incomplete */ }
  return { ...profile, id, vpsId, width, height, timing, pixelFormat: pixelFormat(chromaFormat, bitDepth) };
}

export function parseHevcVps(payload) {
  const reader = new BitReader(payload.subarray(2));
  const id = reader.read(4);
  reader.skip(8); // base_layer flags and max_layers_minus1
  const subLayers = reader.read(3);
  reader.skip(17);
  hevcProfileTierLevel(reader, subLayers);
  const orderingAllLayers = reader.read();
  for (let layer = orderingAllLayers ? 0 : subLayers; layer <= subLayers; layer += 1) {
    reader.ue(); reader.ue(); reader.ue();
  }
  const maxLayerId = reader.read(6);
  const layerSets = reader.ue(1023);
  reader.skip(layerSets * (maxLayerId + 1));
  return { id, timing: reader.read() ? hevcTiming(reader) : null };
}

export function parseHevcPps(payload) {
  const reader = new BitReader(payload.subarray(2));
  const id = reader.ue(63);
  const spsId = reader.ue(15);
  reader.skip(2); // dependent_slice_segments_enabled and output_flag_present
  return { id, spsId, extraSliceHeaderBits: reader.read(3) };
}

export function parseHevcSlice(payload, nalType, ppsById) {
  const first = Boolean(payload[2] & 0x80);
  const irap = nalType >= 16 && nalType <= 23;
  const result = { first, type: irap ? "I" : "其他", identity: null, pps: undefined };
  try {
    const reader = new BitReader(payload.subarray(2, 512));
    reader.skip(1);
    if (irap) reader.skip(1);
    const pps = ppsById.get(reader.ue(63));
    result.pps = pps;
    // The first slice has no segment address or dependent_slice_segment_flag.
    if (first && pps) {
      reader.skip(pps.extraSliceHeaderBits);
      result.type = ["B", "P", "I"][reader.ue(2)];
    }
  } catch { /* Keep the access-unit boundary, type remains unknown. */ }
  return result;
}
