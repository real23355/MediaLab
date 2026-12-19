const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

const repo = path.join(__dirname, "..");
const site = path.join(repo, "web", "dist", "client");
const fixtureDir = path.join(repo, "artifacts", "web-image-batch-smoke");
fs.mkdirSync(fixtureDir, { recursive: true });
const fixtures = [
  ["empty.raw", 0],
  ["first_64x32_12bit.raw", 64 * 32 * 2],
  ["unknown_dimensions.raw", 37 * 29 * 2],
  ["last_80x40_12bit.raw", 80 * 40 * 2],
].map(([name, byteCount]) => {
  const file = path.join(fixtureDir, name);
  fs.writeFileSync(file, Buffer.alloc(byteCount));
  return file;
});

const mime = {".js": "application/javascript", ".css": "text/css", ".html": "text/html"};
const server = http.createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const file = path.resolve(site, url.pathname === "/" ? "index.html" : "." + url.pathname);
  if (!file.startsWith(site + path.sep)) return response.writeHead(403).end();
  fs.readFile(file, (error, bytes) => {
    if (error) return response.writeHead(404).end();
    response.setHeader("Content-Type", mime[path.extname(file)] || "application/octet-stream");
    response.end(bytes);
  });
});

app.whenReady().then(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  await win.loadURL(`http://127.0.0.1:${server.address().port}`);
  const run = code => win.webContents.executeJavaScript(code);
  async function waitFor(expression) {
    for (let i = 0; i < 150; i++) {
      if (await run(expression)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out: ${expression}`);
  }
  await waitFor("!!document.querySelector('input[type=file]')");
  await new Promise(resolve => setTimeout(resolve, 150));
  await run(`window.workerMessages = [];
    const NativeWorker = window.Worker;
    let workerId = 0;
    window.Worker = class extends NativeWorker {
      constructor(...args) { super(...args); this.testId = ++workerId; }
      postMessage(task, ...args) {
        workerMessages.push({id: this.testId, action: task.action});
        return super.postMessage(task, ...args);
      }
    };
    void 0;`);
  win.webContents.debugger.attach("1.3");
  const {root} = await win.webContents.debugger.sendCommand("DOM.getDocument");
  const {nodeId} = await win.webContents.debugger.sendCommand("DOM.querySelector", {nodeId: root.nodeId, selector: "input[type=file]"});
  await win.webContents.debugger.sendCommand("DOM.setFileInputFiles", {nodeId, files: fixtures});
  await waitFor("!!document.querySelector('.parse-button')");
  await run("document.querySelector('.parse-button').click()");

  await waitFor("!!document.querySelector('.raw-config-dialog[open]')");
  const tabNames = "[...document.querySelectorAll('.file-tab-main span')].map(span => span.textContent)";
  assert.deepEqual(await run(tabNames), ["first_64x32_12bit.raw"]);
  assert.match(await run("document.querySelector('.parse-progress:not(.work-progress) strong').textContent"), /3\/4.*unknown_dimensions/);
  await run("document.querySelector('.raw-config-actions button[type=button]').click()");
  await waitFor("document.querySelectorAll('.file-tab-main').length === 2 && !document.querySelector('.parse-button').disabled");
  assert.deepEqual(await run(tabNames), ["first_64x32_12bit.raw", "last_80x40_12bit.raw"]);
  assert.equal(await run("document.querySelector('.file-tab-row.active .file-tab-main span').textContent"), "first_64x32_12bit.raw");
  assert.deepEqual(await run("[...document.querySelectorAll('.pending-row strong')].map(node => node.textContent)"), ["empty.raw", "unknown_dimensions.raw"]);
  assert.match(await run("[...document.querySelectorAll('.pending-error')].at(-1).textContent"), /已跳过/);
  await run("document.querySelector('.pending-row .remove-pending').click()");
  await waitFor("document.querySelectorAll('.pending-row').length === 1");
  await run("document.querySelector('.parse-button').click()");
  await waitFor("!!document.querySelector('.raw-config-dialog[open]')");
  await run(`(() => {
    const form = document.querySelector('.raw-config-dialog form');
    for (const [name, value] of [['width', '37'], ['height', '29']]) {
      const input = form.elements[name];
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', {bubbles: true}));
    }
  })()`);
  await waitFor("document.querySelector('.raw-size-hint').textContent.includes('匹配')");
  await run("document.querySelector('.raw-config-dialog form').requestSubmit()");
  await waitFor("document.querySelectorAll('.file-tab-main').length === 3 && !document.querySelector('.parse-button')");
  assert.equal(await run("document.querySelector('.file-tab-row.active .file-tab-main span').textContent"), "first_64x32_12bit.raw");
  assert.deepEqual(await run(tabNames), ["first_64x32_12bit.raw", "last_80x40_12bit.raw", "unknown_dimensions.raw"]);
  const imports = (await run("workerMessages")).filter(job => job.action === "parse-raw");
  assert.equal(imports.length, 5);
  assert.equal(new Set(imports.map(job => job.id)).size, 1);

  console.log("Web image batch isolates errors, keeps the active image, and reuses one import worker.");
  win.destroy();
  server.close();
  app.quit();
}).catch(error => {
  console.error(error);
  server.close();
  app.exit(1);
});
