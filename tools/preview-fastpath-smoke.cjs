// Exercise the real preload, FFmpeg and platform decoder, independently of the UI.
const {app, BrowserWindow} = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {fileURLToPath} = require("node:url");
const cp = require("node:child_process");
const spawn = cp.spawn;
let rejectCopy = false;
let copyAttempts = 0;
cp.spawn = (file, args, options) => {
  if (file.endsWith("ffmpeg.exe") && args.includes("copy")) {
    copyAttempts++;
    if (rejectCopy) args = ["-invalid-remux-test"];
  }
  return spawn(file, args, options);
};
require("../desktop/src/main.cjs");

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once("did-finish-load", resolve));
  win.hide();
  const run = script => win.webContents.executeJavaScript(script);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "MediaLab-quick-preview-"));
  const fixtures = path.resolve(__dirname, "../artifacts/compare-fixtures");
  const sample = path.join(scratch, "clean.h265");
  const preview = async file => {
    const result = await run(`(async () => {
      const file = ${JSON.stringify(file)};
      const kind = file.endsWith(".h264") ? "h264" : "h265";
      const analysis = await window.desktop.probeStream(file, kind, "preview", true);
      const fps = analysis.fps || 25;
      const proxy = await window.desktop.createProxy(file, kind, fps, analysis.decodedFrameCount, "preview");
      return {name:file.split(/[\\\\/]/).pop(), fps, frames:analysis.frames.length, ...proxy};
    })()`);
    assert.equal(result.frameCount, result.frames);
    assert.ok(fs.existsSync(fileURLToPath(result.url)));
    await run("window.desktop.resetSession()");
    assert.ok(!fs.existsSync(fileURLToPath(result.url)));
    console.log(result.name, result.encoder, result.frames, result.fps);
    return result;
  };
  try {
    const clean = cp.spawnSync(path.resolve(__dirname, "../desktop/ffmpeg/bin/ffmpeg.exe"), [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=3840x2160:rate=30",
      "-frames:v", "8", "-c:v", "libx265", "-preset", "ultrafast",
      "-x265-params", "log-level=error:bframes=0:pools=2", "-y", sample
    ], {windowsHide: true});
    assert.equal(clean.status, 0, clean.stderr.toString());
    const h264 = path.join(fixtures, "left.h264");
    assert.equal((await preview(h264)).remuxed, true);
    rejectCopy = true;
    const before = copyAttempts;
    assert.notEqual((await preview(h264)).encoder, "copy");
    assert.equal(copyAttempts, before + 1);
    rejectCopy = false;
    assert.notEqual((await preview(path.join(fixtures, "right.h265"))).encoder, "copy");
    assert.notEqual((await preview(path.join(fixtures, "rtos_ch0.h265"))).encoder, "copy");
    assert.equal(copyAttempts, before + 1, "reordered and incomplete streams must not be remuxed");
    const hevc = await preview(sample);
    assert.equal(hevc.frames, 8);
    if (await run(`!!document.createElement("video").canPlayType('video/mp4; codecs="hvc1.1.6.L120.B0"')`)) {
      assert.ok(copyAttempts > before + 1, "try direct playback when HEVC is supported");
    }
  } finally {
    fs.rmSync(sample, {force: true});
    fs.rmdirSync(scratch);
  }
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
