// Run with Electron. Add --test-no-webgl to simulate no available WebGL2 context.
const {app, BrowserWindow} = require("electron");
const assert = require("node:assert/strict");
require("../desktop/src/main.cjs");

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win.webContents.isLoading()) await new Promise(r => win.webContents.once("did-finish-load", r));
  win.hide();
  const disabled = process.argv.includes("--test-no-webgl");
  const result = await win.webContents.executeJavaScript(`(async () => {
    const {renderGpuPreview, releaseGpuPreview} = await import("./gpu-preview.mjs");
    if (${disabled}) {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function(kind, options) {
        return kind === "webgl2" ? null : original.call(this, kind, options);
      };
    }
    const canvas = document.createElement("canvas");
    const width = 512, height = 512, pixels = width*height;
    let cases = 0, maxDiff = 0;
    const check = (task, expected, tolerance = 0) => {
      if (!renderGpuPreview(canvas, task)) throw Error("WebGL2 unavailable or shader compilation failed");
      if (canvas.width !== expected.width || canvas.height !== expected.height) throw Error("wrong display size");
      const actual = canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data;
      for (let i = 0; i < actual.length; i++) {
        const difference = Math.abs(expected.data[i] - actual[i]);
        maxDiff = Math.max(maxDiff, difference);
        if (difference > tolerance) throw Error([task.config.bayer || task.config.format, task.mode, i, actual[i], expected.data[i]].join(" "));
      }
      cases++;
    };
    const values = Uint16Array.from({length:pixels}, (_,i) => (i*53 + (i>>9)*71) & 4095);
    const config = {width,height,bitDepth:12,bayer:"RGGB"};
    const levels = {low:10,high:4034};
    const raw = {action:"render-raw",values,config,mode:"rgb",levels,autoStretch:true,blackLevel:8,gain:1.2};
    const workerResult = await window.MLJobs.render("viewer", () => ({...raw, previewCanvas:canvas}), "render");
    if (${disabled}) {
      const expected = R.render(values,config,"rgb",levels,true,8,1.2);
      if (!workerResult || !workerResult.data.every((v,i)=>v === expected.data[i])) throw Error("wrong software fallback");
      return {fallback:true};
    }
    if (workerResult !== null) throw Error("GPU preview not used");
    for (const bayer of ["RGGB","BGGR","GRBG","GBRG"]) {
      config.bayer = bayer;
      for (const mode of ["gray","rgb"]) check({...raw,mode}, R.render(values,config,mode,levels,true,8,1.2), 1);
    }
    for (const format of ["I420","YV12","NV12","NV21","YUY2","UYVY","GRAY8"]) {
      const frameBytes = M.frameBytes(width,height,format);
      const bytes = Uint8Array.from({length:frameBytes*2+151}, (_,i) => (i*73+(i>>9)*13+(i>>16)*7)&255);
      const current = bytes.subarray(151+frameBytes);
      const cfg = {width,height,format,frameBytes,dataOffset:151};
      const yuv = {action:"render-yuv",bytes,frame:1,config:cfg};
      for (const mode of ["rgb","y","u","v"]) check({...yuv,mode}, M.renderYuv(current,width,height,format,mode));
      for (const colorMatrix of ["bt709","bt2020"]) {
        const color = {colorMatrix,colorRange:"full"};
        check({...yuv,mode:"rgb",config:{...cfg,...color}}, M.renderYuv(current,width,height,format,"rgb",color),1);
      }
      releaseGpuPreview();
    }
    // Two views must not alias the same last uploaded texture.
    const image = (id, gray) => ({
      id, kind:"yuv",file:{name:id+".yuv"},displayMode:"y",frame:0,
      config:{width,height,format:"GRAY8",frameBytes:pixels,frameCount:1,dataOffset:0},
      yuvFrameData:new Uint8Array(pixels).fill(gray),yuvFrameKey:"0:0:"+pixels,
    });
    state.docs = [image("left", 73), image("right", 201)];
    state.compareMode = true;
    state.leftId = "left";
    state.rightId = "right";
    await renderImageCompare();
    const sides = Array.from(document.querySelectorAll("#image-compare .image-surface canvas"),
      c => c.getContext("2d").getImageData(10,10,1,1).data[0]);
    return {cases, maxDiff, sides};
  })()`);
  if (disabled) assert.equal(result.fallback, true);
  else {
    assert.equal(result.cases, 50);
    assert.deepEqual(result.sides, [73, 201]);
  }
  console.log(JSON.stringify(result));
  app.quit();
}).catch(e => {console.error(e); app.exit(1);});
