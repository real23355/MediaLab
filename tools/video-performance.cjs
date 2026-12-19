const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.join(__dirname, '..');
const started = performance.now();
const compare = process.argv.includes('--compare');
let baseline = false;
if (compare) {
  const cp = require('node:child_process');
  const spawn = cp.spawn;
  // Reproduce the previous default-thread FFprobe without modifying product code.
  cp.spawn = (exe, args, options) => {
    const i = args.indexOf('-threads');
    if (baseline && exe.endsWith('ffprobe.exe') && i >= 0) args = [...args.slice(0, i), ...args.slice(i + 2)];
    return spawn(exe, args, options);
  };
}
require('../desktop/src/main.cjs');
app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win.webContents.isLoading()) await new Promise(r => win.webContents.once('did-finish-load', r));
  win.hide();
  const readyMs = performance.now() - started;
  const files = ['rtos_ch0_before.h265', 'rtos_ch0.h265', 'left.h264'].map(n => path.join(root, 'artifacts/compare-fixtures', n));
  const measure = () => win.webContents.executeJavaScript(`(async () => {
    const fast = ${!baseline};
    const results=[];
    for(const file of ${JSON.stringify(files)}) {
      await window.desktop.resetSession();
      const kind=file.endsWith('.h264')?'h264':'h265';
      const start=performance.now();
      const analysis=await window.desktop.probeStream(file,kind,'benchmark',fast);
      const probeMs=performance.now()-start;
      const proxy=await window.desktop.createProxy(file,kind,analysis.fps||25,analysis.frames.length,'benchmark',fast);
      if(proxy.frameCount!==analysis.decodedFrameCount) throw Error('Preview count mismatch: '+file);
      results.push({file,probeMs,totalMs:performance.now()-start,frames:analysis.frames.length,decoder:proxy.decoder,encoder:proxy.encoder,url:proxy.url});
      if (${compare}) results.at(-1).mapping = analysis.frames.map(f=>[f.start,f.size,f.type,f.decodeIndex]);
    }
    return results;
  })()`);
  const results = await measure();
  assert.ok(results.every(r => r.frames > 0 && r.url));
  const report={readyMs,results};
  if (compare) {
    const timings = files.map(file => ({name:path.basename(file), oldMs:[], fastMs:[]}));
    // Warm-up above. Reverse execution order on alternate pairs.
    for (const old of [true,false,false,true,true,false]) {
      baseline = old;
      const sample = await measure();
      sample.forEach((item,i)=>{
        assert.deepEqual(item.mapping, results[i].mapping);
        timings[i][old?'oldMs':'fastMs'].push(Math.round(item.totalMs));
      });
    }
    const median = arr => [...arr].sort((a,b)=>a-b)[1];
    report.timings = timings.map(item=>({...item,oldMedian:median(item.oldMs),fastMedian:median(item.fastMs)}));
    for (const result of results) delete result.mapping;
  }
  fs.writeFileSync(path.join(root,'artifacts',`performance-${process.env.MEDIALAB_BENCH_LABEL || 'latest'}.json`),JSON.stringify(report,null,2));
  process.stdout.write(JSON.stringify(report,null,2)+'\n');
  app.quit();
}).catch(e=>{process.stderr.write(e.stack+'\n');app.exit(1)});
