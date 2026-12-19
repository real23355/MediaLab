// Run with Electron after web/build:local. Count actual WebCodecs decoders and
// compare decoded native planes, not only the selected frame number in the UI.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");
const repo = path.resolve(__dirname, "..");
const site = path.join(repo, "web/dist/client");
const files = ["left.h264", "rtos_ch0.h265"].map(name => path.join(repo, "artifacts/compare-fixtures", name));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const server = http.createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1/");
  const file = path.resolve(site, url.pathname === "/" ? "index.html" : "." + url.pathname);
  if (!file.startsWith(site + path.sep)) return response.writeHead(403).end();
  fs.readFile(file, (error, bytes) => {
    if (error) return response.writeHead(404).end();
    const mime = {".js": "application/javascript", ".css": "text/css", ".html": "text/html"};
    response.setHeader("Content-Type", mime[path.extname(file)] || "application/octet-stream");
    response.end(bytes);
  });
});

app.whenReady().then(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const win = new BrowserWindow({show: false, width: 1600, height: 900, webPreferences: {backgroundThrottling: false}});
  const run = code => win.webContents.executeJavaScript(code);
  async function wait(expression) {
    for (let n = 0; n < 250; n++) {
      if (await run(expression)) return;
      await delay(40);
    }
    throw Error("Timed out: " + expression + " / " + await run("document.body.innerText.slice(-600)"));
  }
  await win.loadURL("http://127.0.0.1:" + server.address().port);
  await delay(200);
  await run(`
    window.decoders = 0;
    window.VideoDecoder = class extends VideoDecoder {
      constructor(options) { super(options); window.decoders++; }
    };
    window.draws = [];
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(source, ...args) {
      if (source instanceof VideoFrame && !this.canvas.closest("dialog")) {
        const record = { timestamp: source.timestamp, width: source.displayWidth };
        draws.push(record);
        const bytes = new Uint8Array(source.allocationSize());
        source.copyTo(bytes).then(() => {
          let sum = 0;
          for(let i = 0; i < bytes.length; i += 97) sum = (sum * 31 + bytes[i]) | 0;
          record.sum = sum;
        });
      }
      return draw.call(this, source, ...args);
    };
    void 0;
  `);
  win.webContents.debugger.attach("1.3");
  const {root} = await win.webContents.debugger.sendCommand("DOM.getDocument");
  const {nodeId} = await win.webContents.debugger.sendCommand("DOM.querySelector", {nodeId: root.nodeId, selector: "input[type=file]"});
  await win.webContents.debugger.sendCommand("DOM.setFileInputFiles", {nodeId, files});
  await wait("!!document.querySelector('.parse-button')");
  await run("document.querySelector('.parse-button').click()");
  await wait("draws[0]?.sum != null && !document.querySelector('.parse-button')");
  assert.equal(await run("draws[0].timestamp"), 0);
  await run("[...document.querySelectorAll('.topbar button')].find(b=>b.textContent==='Compare').click()");
  await wait("draws.length >= 3 && !document.querySelector('.work-progress')");
  async function seek(index) {
    const cursor = await run("draws.length");
    await run(`document.querySelectorAll('.video-compare-grid .frame-chart button')[${index}].click()`);
    await wait(`draws.length === ${cursor + 2} && draws.slice(-2).every(d => d.sum != null) && !document.querySelector('.work-progress')`);
    return run("draws.slice(-2).sort((a,b)=>a.width-b.width)");
  }
  const first = await seek(20);
  await seek(36);
  const before = await run("decoders");
  const repeated = await seek(20);
  assert.deepEqual(first, repeated, "native decoded samples must be identical after cache hit");
  assert.equal(await run("decoders"), before, "both sides must reuse the selected frame");
  const draws = await run("draws.length");
  await run("document.querySelectorAll('.video-compare-grid .frame-chart button')[20].click()");
  await delay(150);
  assert.equal(await run("draws.length"), draws, "same selected frame should not be repainted");
  await run("document.querySelectorAll('.video-compare-grid .original-frame-button')[1].click()");
  await wait("document.querySelector('dialog p')?.textContent.includes('100%')");
  assert.equal(await run("document.querySelector('dialog canvas').width"), 2560);
  assert.equal(await run("decoders"), before, "original viewer should use the same native frame");
  await run("document.querySelector('dialog button').click()");
  await run("document.querySelector('.brand-button').click()");
  await wait("!!document.querySelector('.landing')");
  console.log(JSON.stringify({first, repeated, repeatedDecodes: 0, duplicateRepaints: 0, originalDecodes: 0}));
  win.destroy();
  server.close();
  app.quit();
}).catch(error => { console.error(error); server.close(); app.exit(1); });
