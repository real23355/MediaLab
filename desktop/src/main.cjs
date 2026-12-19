const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { pathToFileURL, fileURLToPath } = require("node:url");
const { extractHeicFrame } = require("./heic.cjs");

app.setName("MediaLab");
app.commandLine.appendSwitch("disable-features", "OutOfBlinkCors");

let mainWindow;
const tempOutputs = new Set();
const children = new Map();
const toolJobs=new Map();
const frameSources = new Map();
const frameJobs = new Map();
let generation = 0;
let encoderChoice = null;

function checkSession(epoch) {
  if (epoch !== generation) throw new Error("解析已取消");
}

function progress(event, jobId, phase, percent, detail = "") {
  if (!event.sender.isDestroyed()) event.sender.send("parse-progress", { jobId, phase, percent, detail });
}

async function clearMediaSession() {
  generation += 1;
  frameSources.clear();
  for (const job of frameJobs.values()) job.abort();
  encoderChoice = null;
  const outputs = [...tempOutputs];
  tempOutputs.clear();
  const pending = [...children.entries()];
  for (const [child] of pending) child.kill();
  await Promise.allSettled(pending.map(([, done]) => done));
  await Promise.allSettled(outputs.map(file => fsp.unlink(file)));
  return { cleared: outputs.length };
}
ipcMain.handle("reset-session", clearMediaSession);

function toolPath(name) {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "ffmpeg", `${name}.exe`);
  }
  return path.join(__dirname, "..", "ffmpeg", "bin", `${name}.exe`);
}

function runTool(executable, args, options = {}) {
  return new Promise((resolve, reject) => {
    const { onStdout, onStderr, jobId, collectStdout = true, input, ...spawnOptions } = options;
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
      ...spawnOptions,
    });
    const stdout = [];
    const stderr = [];
    let closed;
    children.set(child, new Promise(resolve => { closed = resolve; }));
    if(jobId)toolJobs.set(jobId,child);
    if (input) {
      void pipeline(Readable.from(input), child.stdin).catch(error => {
        if (!["EPIPE", "ERR_STREAM_PREMATURE_CLOSE", "ABORT_ERR"].includes(error.code)) child.kill();
      });
    }
    child.stdout.on("data", (chunk) => {
      if (collectStdout) stdout.push(chunk);
      onStdout?.(chunk);
    });
    let stderrSize=0;
    child.stderr.on("data", (chunk) => {stderr.push(chunk);stderrSize+=chunk.length;while(stderrSize>4*1024*1024&&stderr.length>1)stderrSize-=stderr.shift().length;onStderr?.(chunk);});
    child.on("error", reject);
    child.on("close", (code) => {
      children.delete(child);
      if(jobId&&toolJobs.get(jobId)===child)toolJobs.delete(jobId);
      closed();
      const out = Buffer.concat(stdout);
      const err = Buffer.concat(stderr).toString("utf8");
      if (code === 0) resolve({ stdout: out, stderr: err });
      else reject(new Error(err.trim() || `${path.basename(executable)} 退出码 ${code}`));
    });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 1000,
    minHeight: 680,
    backgroundColor: "#f4f5f1",
    title: "MediaLab——视频码流与图像分析工具",
    autoHideMenuBar: true,
    show: false,
    icon: path.join(__dirname, "..", "build", "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
}

ipcMain.handle("select-files", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "选择 YUV / SYUV / Bayer RAW / HEIC / RGB 图片 / H.264 / H.265 文件",
    properties: ["openFile", "multiSelections"],
    filters: [
      {
        name: "MediaLab 支持的文件",
        extensions: ["yuv", "raw", "syuv", "nv12", "nv21", "heic", "heif", "png", "jpg", "jpeg", "bmp", "webp", "264", "h264", "avc", "265", "h265", "hevc"]
      },
      { name: "所有文件", extensions: ["*"] }
    ]
  });
  if (result.canceled || !result.filePaths.length) return [];
  return Promise.all(result.filePaths.map(fileInfo));
});

ipcMain.handle("file-info", async (_event, filePath) => fileInfo(filePath));

async function fileInfo(filePath) {
  const stat = await fsp.stat(filePath);
  return {
    path: filePath,
    name: path.basename(filePath),
    size: stat.size,
    modified: stat.mtimeMs
  };
}

ipcMain.handle("read-slice", async (_event, filePath, start, length) => {
  const handle = await fsp.open(filePath, "r");
  try {
    const safeLength = Math.max(0, Math.min(Number(length), 256 * 1024 * 1024));
    const buffer = Buffer.allocUnsafe(safeLength);
    const { bytesRead } = await handle.read(buffer, 0, safeLength, Number(start));
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
});

ipcMain.handle("decode-heic", async (event, filePath,jobId) => {
  const epoch = generation;
  progress(event,jobId,"读取 HEIC",0);
  const source = await fsp.readFile(filePath);
  checkSession(epoch);
  progress(event,jobId,"提取 HEIC 图像",30);
  const extracted = extractHeicFrame(source);
  const base = path.basename(filePath, path.extname(filePath)).replace(/[^\w.-]+/g, "_");
  const input = path.join(
    os.tmpdir(),
    `MediaLab-heic-${base}-${Date.now()}-${Math.random().toString(16).slice(2)}.h265`
  );
  tempOutputs.add(input);
  try {
    await fsp.writeFile(input, extracted.annexB);
    checkSession(epoch);
    progress(event,jobId,"解码 HEIC",50);
    const { stdout } = await runTool(toolPath("ffmpeg"), [
      "-hide_banner",
      "-loglevel", "error",
      "-f", "hevc",
      "-i", input,
      "-frames:v", "1",
      "-f", "image2pipe",
      "-c:v", "png",
      "pipe:1"
    ]);
    checkSession(epoch);
    progress(event,jobId,"HEIC 完成",100);
    return {
      bytes: stdout,
      width: extracted.width,
      height: extracted.height
    };
  } finally {
    tempOutputs.delete(input);
    try {
      await fsp.unlink(input);
    } catch {
      // Temporary cleanup failure is safe to ignore.
    }
  }
});

function matchPacketFrame(frames, packetStart, packetSize) {
  if (!Number.isSafeInteger(packetStart) || packetStart < 0 || !Number.isSafeInteger(packetSize) || packetSize < 1) return undefined;
  const packetEnd = packetStart + packetSize;
  let low = 0;
  let high = frames.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    // Use the VCL header byte so differing start-code zero ownership is irrelevant.
    if (frames[middle].firstVclPayload < packetStart) low = middle + 1;
    else high = middle;
  }
  if (frames[low]?.firstVclPayload < packetEnd && !(frames[low + 1]?.firstVclPayload < packetEnd)) return frames[low];
  return undefined;
}

ipcMain.handle("probe-stream", async (event, filePath, kind, jobId, preparePreview = false, canPlay = false) => {
  const epoch = generation;
  const { createStreamIndexer } = await import("./stream-index.mjs");
  const {size, mtimeMs} = await fsp.stat(filePath);
  checkSession(epoch);
  const indexer = createStreamIndexer(kind);
  let bytesRead = 0;
  let last = 0;
  progress(event, jobId, "读取并建立帧索引", 0);
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 512 * 1024 })) {
    checkSession(epoch);
    indexer.push(chunk);
    bytesRead += chunk.length;
    if (Date.now() - last > 120) {
      last = Date.now();
      progress(event, jobId, "读取并建立帧索引", Math.min(28, bytesRead / size * 28));
    }
  }
  checkSession(epoch);
  const analysis = indexer.finish();
  const { frames } = analysis;
  // The parser determines coding order. A direct MP4 must also start at an
  // independently decodable picture and have a verified, linear display order.
  let canRemux = !analysis.metadataChange && !analysis.hasBFrames &&
    !analysis.unknownFrameCount && frames[0].canSeek && frames[0].randomAccess === "idr" &&
    frames.every(frame => !frame.key || (frame.canSeek && frame.randomAccess === "idr")) &&
    analysis.pixelFormat === "yuv420p";
  let prepared;
  function startCompatiblePreview() {
    if (!preparePreview || prepared || epoch !== generation || !analysis.fps) return;
    // Start the known-needed transcode while FFprobe verifies the frame order.
    // Only the foreground operation publishes progress, preserving monotonicity.
    const pending = { fps: analysis.fps };
    prepared = pending;
    pending.result = encodeProxy(filePath, kind, analysis.fps, frames.length, epoch, (phase, percent, detail) => {
      if (epoch === generation) pending.report?.(phase, percent, detail);
    }).catch(error => ({error}));
  }
  if (!canRemux || !canPlay) startCompatiblePreview();
  for (const frame of frames) {
    frame.offset = frame.start;
    frame.decodeIndex = null;
    frame.timestamp = null;
  }

  // The canonical byte ranges come from the common index. FFprobe supplies only
  // decoder output order, observed picture types, and supplemental metadata.
  progress(event, jobId, "核对解码输出顺序", 30);
  let stream = {};
  let decodedFrameCount = 0;
  let matchedFrames = 0;
  let maxPosition = 0;
  let tail = "";
  let mappingError = "";
  last = 0;
  function consumeLine(line) {
    const fields = line.split("|");
    if (fields[0] !== "frame" && fields[0] !== "stream") return;
    const values = {};
    for (const field of fields.slice(1)) {
      const equal = field.indexOf("=");
      if (equal > 0) values[field.slice(0, equal)] = field.slice(equal + 1);
    }
    if (fields[0] === "stream") {
      stream = values;
      return;
    }
    const decodeIndex = decodedFrameCount++;
    const packetStart = Number(values.pkt_pos);
    const frame = matchPacketFrame(frames, packetStart, Number(values.pkt_size));
    if (frame?.decodeIndex === null && frame.mappedTwice !== true) {
      frame.decodeIndex = decodeIndex;
      if (frame.index !== decodeIndex) canRemux = false;
      const timestamp = Number(values.best_effort_timestamp_time);
      frame.timestamp = Number.isFinite(timestamp) ? timestamp : null;
      if (values.pict_type === "B") {
        analysis.hasBFrames = true;
        canRemux = false;
      }
      matchedFrames += 1;
    } else if (frame?.decodeIndex != null) {
      frame.mappedTwice = true;
      frame.decodeIndex = null;
      frame.timestamp = null;
      matchedFrames -= 1;
    }
    if (Number.isFinite(packetStart)) maxPosition = Math.max(maxPosition, packetStart);
  }

  try {
    // The bundled probe otherwise uses a single decoder thread. Bound frame
    // parallelism on very large pictures so reference surfaces stay affordable.
    const pixels = (analysis.width || 3840) * (analysis.height || 2160);
    const threads = Math.max(1, Math.min(os.availableParallelism(), 8, Math.floor(50_000_000 / pixels)));
    await runTool(toolPath("ffprobe"), [
      "-v", "error", "-f", analysis.codec, "-threads", String(threads),
      "-skip_loop_filter", "all", "-skip_idct", "all",
      "-show_entries", "stream=profile,level,width,height,pix_fmt,r_frame_rate,avg_frame_rate:frame=pict_type,pkt_size,pkt_pos,best_effort_timestamp_time",
      "-of", "compact=p=1:nk=0", filePath,
    ], {
      jobId,
      collectStdout: false,
      onStderr() {
        // -v error: missing references and damaged access units must not be
        // handed to platform MP4 decoders, even if FFprobe conceals the damage.
        canRemux = false;
        startCompatiblePreview();
      },
      onStdout(chunk) {
        const lines = (tail + chunk.toString("utf8")).split("\n");
        tail = lines.pop();
        for (const line of lines) consumeLine(line.trimEnd());
        if (Date.now() - last > 120 && epoch === generation) {
          last = Date.now();
          progress(event, jobId, "核对解码输出顺序", Math.min(44, 30 + maxPosition / size * 14));
        }
      },
    });
    if (tail) consumeLine(tail.trimEnd());
  } catch (error) {
    checkSession(epoch);
    mappingError = error.message;
    for (const frame of frames) {
      frame.decodeIndex = null;
      frame.timestamp = null;
    }
    matchedFrames = 0;
    decodedFrameCount = 0;
  }
  checkSession(epoch);

  // A raw stream may have no usable clock. FFprobe's 25/1 default is then a
  // guess too, so leave the source explicitly marked as assumed.
  if (analysis.fps === null && !analysis.metadataChange) {
    for (const rate of [stream.avg_frame_rate, stream.r_frame_rate]) {
      if (!rate) continue;
      const [top, bottom] = rate.split("/").map(Number);
      const fps = top / bottom;
      if (Number.isFinite(fps) && fps >= 1 && fps <= 1000 && fps !== 25) {
        analysis.fps = fps;
        analysis.rate = rate;
        analysis.frameRateSource = "ffprobe";
        break;
      }
    }
  }
  progress(event, jobId, "帧结构分析完成", 45);
  const source = buildFrameSource(analysis, size, mtimeMs);
  source.prepared = prepared;
  source.canRemux = canRemux && matchedFrames === frames.length && decodedFrameCount === frames.length &&
    stream.pix_fmt === "yuv420p" && !mappingError;
  frameSources.set(JSON.stringify([filePath, kind]), source);
  return {
    ...analysis,
    profile: stream.profile || analysis.profile || "—",
    level: Number(stream.level) > 0 ? Number(stream.level) : analysis.level ?? null,
    width: Number(stream.width) || analysis.width || null,
    height: Number(stream.height) || analysis.height || null,
    pixelFormat: stream.pix_fmt || analysis.pixelFormat || "—",
    formatName: analysis.codec,
    decodedFrameCount,
    matchedFrames,
    mappingError,
  };
});

function previewOutput(filePath) {
  const base = path.basename(filePath, path.extname(filePath)).replace(/[^\w.-]+/g, "_");
  const output = path.join(
    os.tmpdir(),
    `MediaLab-${base}-${Date.now()}-${Math.random().toString(16).slice(2)}.mp4`
  );
  tempOutputs.add(output);
  return output;
}

async function discardPreview(output) {
  try {
    await fsp.unlink(output);
    tempOutputs.delete(output);
  } catch {
    // Keep the file registered for session cleanup if a media handle is still open.
  }
}

async function remuxPreview(filePath, kind, fps, source, epoch) {
  const output = previewOutput(filePath);
  try {
    let count = 0, remaining = "";
    const {stderr} = await runTool(toolPath("ffmpeg"), [
      "-hide_banner", "-v", "error", "-xerror", "-fflags", "+genpts",
      "-r", String(fps), "-f", kind === "h265" ? "hevc" : "h264", "-i", filePath,
      "-map", "0:v:0", "-c:v", "copy", ...(kind === "h265" ? ["-tag:v", "hvc1"] : []),
      "-progress", "pipe:1", "-nostats", "-y", output
    ], {
      collectStdout: false,
      onStdout(chunk) {
        const lines = (remaining + chunk.toString()).split("\n");
        remaining = lines.pop();
        for (const line of lines) if (line.startsWith("frame=")) count = Number(line.slice(6));
      }
    });
    checkSession(epoch);
    if (stderr.trim() || count !== source.decodedFrameCount) throw Error("直接封装的帧数不匹配");
    // Stream-copy timestamps can follow a source time base other than the
    // requested clock. Check every packet, not just the aggregate duration.
    let index = 0, valid = true, tail = "";
    const verify = line => {
      if (!line.trim()) return;
      const [pts, dts] = line.trim().split(",").map(Number);
      if (!Number.isFinite(pts) || pts !== dts || Math.abs(pts * fps - index) > 0.005) valid = false;
      index++;
    };
    const metadata = await runTool(toolPath("ffprobe"), [
      "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,dts_time",
      "-of", "csv=p=0", output
    ], {
      collectStdout: false,
      onStdout(chunk) {
        const lines = (tail + chunk.toString()).split("\n");
        tail = lines.pop();
        for (const line of lines) verify(line);
      }
    });
    checkSession(epoch);
    verify(tail);
    if (metadata.stderr.trim() || !valid || index !== count) throw Error("直接封装的帧时间不匹配");
    source.remuxPath = output;
    return { url: pathToFileURL(output).toString(), decoder: "原码流直放", encoder: "copy", remuxed: true, hardware: false, frameCount: count };
  } catch (error) {
    await discardPreview(output);
    throw error;
  }
}

ipcMain.handle("confirm-remux", async (event, filePath, kind, url, jobId, accepted) => {
  const source = frameSources.get(JSON.stringify([filePath, kind]));
  const output = source?.remuxPath;
  if (!output || pathToFileURL(output).toString() !== url) throw Error("播放准备已取消");
  source.remuxPath = null;
  if (accepted) progress(event, jobId, "解析完成", 100, "原码流直放");
  else {
    source.canRemux = false;
    await discardPreview(output);
  }
});

ipcMain.handle("create-proxy", async (event, filePath, kind, fps, frameCount = 0, jobId, allowRemux = false) => {
  const epoch = generation;
  const source = frameSources.get(JSON.stringify([filePath, kind]));
  const prepared = source?.prepared;
  if (prepared) source.prepared = null;
  let highest = 45;
  const report = (phase, percent, detail) => {
    if (percent != null) highest = Math.max(highest, percent);
    progress(event, jobId, phase, percent == null ? null : highest, detail);
  };
  if (prepared && prepared.fps === fps) {
    prepared.report = report;
    report("核对已准备的播放画面", 45);
    const result = await prepared.result;
    checkSession(epoch);
    if (result.error) throw result.error;
    if (!source.decodedFrameCount || result.frameCount === source.decodedFrameCount) {
      report("解析完成", 100, result.encoder);
      return result;
    }
    await discardPreview(fileURLToPath(result.url));
    checkSession(epoch);
  } else if (prepared) {
    void prepared.result.then(result => result.url && discardPreview(fileURLToPath(result.url)));
  }
  if (allowRemux && source?.canRemux && fps > 0 && fps <= 1000) {
    report("直接封装播放画面", 45);
    try {
      return await remuxPreview(filePath, kind, fps, source, epoch);
    } catch {
      checkSession(epoch);
      report("切换兼容播放", 45);
    }
  }
  const result = await encodeProxy(filePath, kind, fps, frameCount, epoch, report);
  report("解析完成", 100, result.encoder);
  return result;
});

async function encodeProxy(filePath, kind, fps, frameCount, epoch, report) {
  const inputFormat = kind === "h265" ? "hevc" : "h264";
  const output = previewOutput(filePath);
  const expectedCount = frameSources.get(JSON.stringify([filePath, kind]))?.decodedFrameCount;
  let lastProgress = 45;
  let outputFrameCount = 0;
  let tail = "";
  const monitor = chunk => {
    tail += chunk.toString("utf8");
    const lines = tail.split(/\r?\n/); tail = lines.pop();
    for (const line of lines) {
      const match = /^frame=\s*(\d+)/.exec(line);
      if (match && epoch === generation) {
        outputFrameCount = Number(match[1]);
        lastProgress = Math.max(lastProgress, Math.min(99, 45 + Number(match[1]) / Math.max(1, frameCount) * 54));
        report("生成播放画面", frameCount ? lastProgress : null, `已处理 ${match[1]} 帧`);
      }
    }
  };
  const proxyArgs = (accel, encoder) => [
    "-hide_banner",
    "-loglevel", "error",
    ...(accel ? ["-hwaccel", accel] : []),
    ...(accel === "cuda" ? ["-hwaccel_output_format", "cuda"] : []),
    // Use the same incomplete-leading-GOP policy as the FFprobe frame mapping.
    "-flags2", "+showall",
    "-fflags", "+genpts",
    "-r", String(Math.max(1, Number(fps) || 25)),
    "-f", inputFormat,
    "-i", filePath,
    "-an",
    "-c:v", encoder,
    ...(encoder === "h264_nvenc" ? ["-preset", "p1", "-rc", "constqp", "-qp", "20"] :
      encoder === "h264_qsv" ? ["-preset", "veryfast", "-global_quality", "20"] :
      encoder === "h264_amf" ? ["-quality", "speed", "-rc", "cqp", "-qp_i", "20", "-qp_p", "20"] :
      ["-preset", "ultrafast", "-crf", "20"]),
    "-bf", "0",
    "-fps_mode", "passthrough",
    ...(accel === "cuda" ? [] : ["-pix_fmt", "yuv420p"]),
    "-movflags", "+faststart",
    "-progress", "pipe:1", "-nostats",
    "-y",
    output
  ];
  const gpu = await app.getGPUInfo("basic").catch(() => ({}));
  checkSession(epoch);
  const vendors = (gpu.gpuDevice || []).map(device => device.vendorId);
  const encoders = [vendors.includes(0x10de) && "h264_nvenc", vendors.includes(0x8086) && "h264_qsv", vendors.includes(0x1002) && "h264_amf"].filter(Boolean);
  const attempts = [];
  if (encoderChoice?.encoder !== "libx264" && encoderChoice) attempts.push(encoderChoice);
  if (vendors.includes(0x10de)) attempts.push({ accel: "cuda", encoder: "h264_nvenc" });
  attempts.push(...encoders.map(encoder => ({ accel: "d3d11va", encoder })));
  attempts.push({ accel: "d3d11va", encoder: "libx264" }, { accel: null, encoder: "libx264" });
  const tried = new Set();
  let failure;
  for (const attempt of attempts) {
    const key = JSON.stringify(attempt);
    if (tried.has(key)) continue;
    tried.add(key);
    checkSession(epoch);
    tail = "";
    outputFrameCount = 0;
    report(failure ? "切换备用解码/编码方案" : "准备播放画面", lastProgress, `${attempt.accel?.toUpperCase() || "CPU"} → ${attempt.encoder}`);
    try {
      await runTool(toolPath("ffmpeg"), proxyArgs(attempt.accel, attempt.encoder), { onStdout: monitor });
      checkSession(epoch);
      if (!outputFrameCount) throw new Error("播放代理未输出画面。");
      if (attempt.accel && expectedCount && outputFrameCount !== expectedCount) {
        throw new Error(`硬件解码输出 ${outputFrameCount} 帧，索引记录 ${expectedCount} 帧，改用兼容解码以保留帧定位。`);
      }
      encoderChoice = attempt;
      return { url: pathToFileURL(output).toString(), decoder: attempt.accel ? `Hardware Decode: ${attempt.accel.toUpperCase()}` : "Software Decode", hardware: Boolean(attempt.accel), encoder: attempt.encoder, frameCount: outputFrameCount || null, fallbackReason: failure?.message };
    } catch (error) {
      checkSession(epoch);
      failure = error;
    }
  }
  await fsp.unlink(output).catch(() => {});
  tempOutputs.delete(output);
  throw failure;
}

ipcMain.handle("app-version", () => app.getVersion());
ipcMain.handle("cancel-job",async(_event,id)=>{
  frameJobs.get(id)?.abort();
  const child=toolJobs.get(id);
  if(child){const done=children.get(child);child.kill();await done;}
});

function buildFrameSource(analysis, size, mtimeMs) {
  const { frames } = analysis;
  const ordinals = new Int32Array(frames.length).fill(-1);
  const anchors = new Map();
  const seekStarts = new Int32Array(frames.length).fill(-1);
  const ends = new Float64Array(frames.length);
  let contiguous = -1;
  const allowFastSeek = !analysis.hasBFrames && !analysis.metadataChange;
  for (const frame of frames) {
    const i = frame.index;
    if (frame.decodeIndex != null) ordinals[i] = frame.decodeIndex;
    if (!allowFastSeek || frame.decodeIndex == null) {
      contiguous = -1;
      continue;
    }
    if (frame.canSeek && frame.seekAnchor === i) {
      anchors.set(i, { start: frame.start, parameterSets: frame.parameterSets });
      contiguous = i;
    } else if (contiguous !== frame.seekAnchor || ordinals[i] !== ordinals[i - 1] + 1) {
      contiguous = -1;
    }
    if (contiguous >= 0 && frame.end > frames[contiguous].start) {
      seekStarts[i] = contiguous;
      ends[i] = frame.end;
    }
  }
  return { size, mtimeMs, ordinals, anchors, seekStarts, ends, decodedFrameCount: ordinals.reduce((max, ordinal) => Math.max(max, ordinal + 1), 0) };
}

async function* frameInput(filePath, ranges, signal) {
  for (const {start, end} of ranges) {
    if (start < end) yield* fs.createReadStream(filePath, { start, end: end - 1, signal });
  }
}

ipcMain.handle("extract-frame",async(event,filePath,kind,index,width,height,pixelFormat,jobId)=>{
  const epoch=generation;
  if(!Number.isInteger(index)||index<0||index>10000000)throw Error("无效帧号");
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<=0||height<=0||width*height>40000000)throw Error("无效分辨率");
  if(!/^(yuv(420|422|444)p(10le|12le|16le)?|gray(10le|12le|16le)?)$/.test(pixelFormat))throw Error("原始采样查看暂不支持此像素格式："+pixelFormat);
  const raw=path.join(os.tmpdir(),`MediaLab-frame-${Date.now()}-${Math.random().toString(16).slice(2)}.raw`);
  const job = new AbortController();
  frameJobs.set(jobId, job);
  tempOutputs.add(raw);
  try{
    const source = frameSources.get(JSON.stringify([filePath, kind]));
    if (source) {
      const stat = await fsp.stat(filePath);
      if (stat.size !== source.size || stat.mtimeMs !== source.mtimeMs) throw Error("原文件已变化，请重新载入文件。");
    }
    const ordinal = source ? source.ordinals[index] : index;
    if (!(ordinal >= 0)) throw Error("此访问单元没有可确认的解码画面。");
    const anchorIndex = source?.seekStarts[index] ?? -1;
    const anchor = source?.anchors.get(anchorIndex);
    let bestProgress = 0;
    const extract = async (target, ranges) => {
      checkSession(epoch);
      job.signal.throwIfAborted();
      const phase = ranges ? "从最近关键帧解码" : "顺序解码原始帧";
      let tail = "", last = 0;
      progress(event,jobId,phase,bestProgress);
      const { stdout } = await runTool(toolPath("ffmpeg"),[
        "-hide_banner","-loglevel","info",
        ...(ranges ? ["-xerror","-err_detect","explode"] : []),
        "-flags2","+showall",
        "-f",kind==="h265"?"hevc":"h264","-i",ranges ? "pipe:0" : filePath,
        "-filter_complex",`[0:v]showinfo,select=eq(n\\,${target}),split[r][p];[p]format=rgb24[png]`,
        "-map","[png]","-frames:v","1","-c:v","png","-f","image2pipe","pipe:1",
        "-map","[r]","-frames:v","1","-c:v","rawvideo","-pix_fmt",pixelFormat,"-f","rawvideo","-y",raw
      ],{jobId,signal:job.signal,input:ranges && frameInput(filePath, ranges, job.signal),onStderr(chunk){
        tail+=chunk.toString();
        const matches=[...tail.matchAll(/\bn:\s*(\d+)/g)];
        tail=tail.slice(-150);
        if(matches.length&&Date.now()-last>100&&epoch===generation){
          last=Date.now();
          bestProgress=Math.max(bestProgress,Math.min(98,Number(matches.at(-1)[1])/(target+1)*98));
          progress(event,jobId,phase,bestProgress);
        }
      }});
      if(!stdout.length)throw Error("该帧未成功解码，可能缺少参考帧");
      return { png: stdout, bytes: await fsp.readFile(raw) };
    };
    let output;
    if (anchor && anchor.start > 0) {
      try {
        output = await extract(ordinal - source.ordinals[anchorIndex], [
          ...anchor.parameterSets,
          {start: anchor.start, end: source.ends[index]},
        ]);
      } catch {
        checkSession(epoch);
        job.signal.throwIfAborted();
      }
    }
    if (!output) output = await extract(ordinal);
    checkSession(epoch);
    job.signal.throwIfAborted();
    progress(event,jobId,"原始帧完成",100);
    return {...output,width,height,pixelFormat,index};
  }finally{
    if(frameJobs.get(jobId)===job)frameJobs.delete(jobId);
    tempOutputs.delete(raw);
    await fsp.unlink(raw).catch(()=>{});
  }
});
ipcMain.handle("restart-app", () => {
  app.relaunch();
  app.exit(0);
});

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  for (const child of children.keys()) child.kill();
  for (const output of tempOutputs) {
    try {
      fs.unlinkSync(output);
    } catch {
      // A failed cleanup must never block shutdown.
    }
  }
});
