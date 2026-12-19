const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

const repo = path.join(__dirname, "..");
const fixtureDir = path.join(repo, "artifacts", "image-batch-smoke");
fs.mkdirSync(fixtureDir, { recursive: true });

function fixture(name, byteCount) {
  const file = path.join(fixtureDir, name);
  fs.writeFileSync(file, Buffer.alloc(byteCount));
  return file;
}

const invalid = fixture("empty.raw", 0);
const first = fixture("first_64x32_12bit.raw", 64 * 32 * 2);
const manual = fixture("unknown_dimensions.raw", 37 * 29 * 2);
const last = fixture("last_80x40_12bit.raw", 80 * 40 * 2);

require("../desktop/src/main.cjs");
app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win.webContents.isLoading()) await new Promise(resolve => win.webContents.once("did-finish-load", resolve));
  win.hide();
  const run = code => win.webContents.executeJavaScript(code);
  async function waitFor(expression) {
    for (let i = 0; i < 120; i++) {
      if (await run(expression)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out: ${expression}`);
  }

  await run(`(async () => {
    const files = await Promise.all(${JSON.stringify([invalid, first, manual, last])}.map(path => window.desktop.fileInfo(path)));
    await receiveInfos(files);
    window.batch = parsePendingFiles();
  })()`);
  await waitFor("!!document.querySelector('.raw-config-dialog[open]')");
  assert.deepEqual(await run("state.docs.map(doc => doc.file.name)"), ["first_64x32_12bit.raw"]);
  assert.match(await run("document.querySelector('#progress-title').textContent"), /3\/4.*unknown_dimensions/);
  await run("document.querySelector('.raw-config-dialog [data-cancel]').click(); window.batch");
  assert.deepEqual(await run("state.docs.map(doc => doc.file.name)"), ["first_64x32_12bit.raw", "last_80x40_12bit.raw"]);
  assert.equal(await run("activeDocument().file.name"), "first_64x32_12bit.raw");
  assert.deepEqual(await run("state.pending.map(file => file.name)"), ["empty.raw", "unknown_dimensions.raw"]);
  assert.match(await run("state.pending[1].importError"), /已跳过/);

  await run("document.querySelector('.remove-pending').click(); window.batch = parsePendingFiles(); void 0");
  await waitFor("!!document.querySelector('.raw-config-dialog[open]')");
  await run(`(() => {
    const form = document.querySelector(".raw-config-dialog form");
    form.elements.width.value = "37";
    form.elements.height.value = "29";
    form.requestSubmit();
    return window.batch;
  })()`);
  assert.equal(await run("state.docs.length"), 3);
  assert.equal(await run("activeDocument().file.name"), "first_64x32_12bit.raw");
  assert.equal(await run("state.pending.length"), 0);

  // Post one render, then queue a burst while that worker is still converting.
  // The worker must see only the first and last payload, and only the last
  // result should resolve. Use a loopback worker stub to control completions.
  const queue = await run(`(async () => {
    window.MLJobs.cancel();
    const NativeWorker = window.Worker;
    const workers = [];
    const posted = [];
    class ControlledWorker {
      constructor() { workers.push(this); }
      postMessage(task) { posted.push(task.frame); }
      terminate() { this.terminated = true; }
    }
    window.Worker = ControlledWorker;
    try {
      const render = frame => window.MLJobs.render("test-latest", () => ({action: "render-yuv", frame}), "test").catch(error => error.name);
      const first = render(1);
      await Promise.resolve(); await Promise.resolve();
      const middle = render(2);
      const last = render(3);
      const early = await Promise.all([first, middle]);
      workers[0].onmessage({data: {result: 1}});
      await Promise.resolve(); await Promise.resolve();
      workers[0].onmessage({data: {result: 3}});
      const final = await last;
      return {posted, workers: workers.length, early, final};
    } finally {
      window.MLJobs.cancel();
      window.Worker = NativeWorker;
    }
  })()`);
  assert.deepEqual(queue, { posted: [1, 3], workers: 1, early: ["AbortError", "AbortError"], final: 3 });
  console.log("Image batch commits successful files individually, retries skipped files, and coalesces renders on one worker.");
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
