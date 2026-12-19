// Run with Electron after the local web build. The test pattern and screenshots
// stay in ignored artifacts; no user footage or network service is required.
const {app, BrowserWindow} = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const cp = require("node:child_process");
const root = path.resolve(__dirname, "..");
const fixtures = path.join(root, "artifacts", "compare-fixtures");
const sample = path.join(fixtures, "frame-view-3840x2160.h264");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let extracts = 0;
const spawn = cp.spawn;
cp.spawn = (program, args, options) => {
  if (args.includes("-filter_complex") && args.includes("rawvideo")) extracts++;
  return spawn(program, args, options);
};
require("../desktop/src/main.cjs");

async function checkGeometry(win, label, compare = false) {
  const run = code => win.webContents.executeJavaScript(code);
  const sizes = [];
  for (const [width, height] of [[1920,1080], [1366,768], [1100,720]]) {
    win.setContentSize(width, height);
    await delay(160);
    const records = await run(`[...document.querySelectorAll('.video-picture')].filter(p=>p.offsetHeight).map(p=>{
      const stage=p.parentElement, s=stage.getBoundingClientRect(), r=p.getBoundingClientRect();
      const media=p.querySelector('video,canvas'), v=media.getBoundingClientRect();
      const controls=[...p.querySelectorAll('.current-frame-badge,.playback,.compare-transport')];
      return {width:r.width,height:r.height, ratio:r.width/r.height,
        centered:Math.abs(r.left-s.left-(s.right-r.right))<1 && Math.abs(r.top-s.top-(s.bottom-r.bottom))<1,
        fits:Math.abs(v.width-r.width)<1 && Math.abs(v.height-r.height)<1 && Math.min(s.width-r.width,s.height-r.height)<1,
        panel:getComputedStyle(stage).backgroundColor===getComputedStyle(stage.closest('.panel')).backgroundColor,
        inside:controls.every(node=>{const c=node.getBoundingClientRect();return c.left>=r.left-1&&c.top>=r.top-1&&c.right<=r.right+1&&c.bottom<=r.bottom+1&&node.scrollWidth<=node.clientWidth+1;})};
    })`);
    assert.equal(records.length, compare ? 2 : 1);
    for(const rec of records) {
      assert.ok(rec.width > 100 && Math.abs(rec.ratio-16/9)<0.01 && rec.centered && rec.fits && rec.panel && rec.inside, label+JSON.stringify(rec));
    }
    sizes.push(records.map(r=>[Math.round(r.width),Math.round(r.height)]));
    if(width===1920) fs.writeFileSync(path.join(root, "artifacts", label+".png"),(await win.webContents.capturePage()).toPNG());
  }
  console.log(label, JSON.stringify(sizes));
}

async function desktopCheck(win) {
  const run = code => win.webContents.executeJavaScript(code);
  const inputs = [sample, path.join(fixtures,"rtos_ch0.h265")];
  const loaded = await run(`(async()=>{
    const infos=await Promise.all(${JSON.stringify(inputs)}.map(p=>window.desktop.fileInfo(p)));
    await receiveInfos(infos); await parsePendingFiles();
    const video=document.querySelector('#stream-video');
    if (video.readyState<2) await new Promise(r=>video.addEventListener('loadeddata',r,{once:true}));
    await video.play();
    return {width:video.videoWidth,height:video.videoHeight,backend:state.streams[0].decoder};
  })()`);
  assert.equal(loaded.width,3840);
  assert.equal(loaded.height,2160);
  console.log(JSON.stringify(loaded));
  await checkGeometry(win,"desktop-4k");
  const reuse = await run(`(async()=>{
    const v=document.querySelector('#stream-video');
    v.pause();
    let seeks=0;
    v.addEventListener('seeking',()=>seeks++);
    const visit=async index=>{
      const start=performance.now();
      selectStreamFrame(index,true);
      if (v.seeking) await new Promise(r=>v.addEventListener('seeked',r,{once:true}));
      return +(performance.now()-start).toFixed(2);
    };
    const firstMs=await visit(7);
    const initial=frameStills.get(state.streams[0],7);
    await visit(15);
    const count=seeks;
    const repeatMs=await visit(7);
    await visit(7);
    const result={firstMs,repeatMs,hit:!!initial&&v.still?.canvas===initial,extraSeeks:seeks-count,
      cache:frameStills.bytes,selection:state.stream.currentFrame};
    await v.play();
    await new Promise(r=>setTimeout(r,120));
    result.resume=v.currentTime;result.still=!!v.still;
    v.pause();
    return result;
  })()`);
  console.log(JSON.stringify(reuse));
  assert.ok(reuse.hit && reuse.extraSeeks===0 && reuse.selection===7 && !reuse.still && reuse.resume>=7/30);
  const timings = await run(`(async()=>{
    const times=[];
    for(let i=0;i<2;i++) {
      const start=performance.now();
      await showOriginalFrame(state.streams[0],7);
      const img=document.querySelector('.original-dialog img');
      await img.decode();
      if(img.naturalWidth!==3840)throw Error("wrong original frame size");
      times.push(+(performance.now()-start).toFixed(2));
      closeOriginalFrame();
    }
    return times;
  })()`);
  console.log("original frame ms", timings, "FFmpeg calls",extracts);
  assert.equal(extracts,1);
  await run("document.querySelector('#compare-mode').click()");
  await checkGeometry(win,"desktop-4k-compare",true);
  const cached = await run(`(async()=>{
    const vs=[...document.querySelectorAll('#stream-compare video')];
    const seek=async n=>{
      seekCompareFrame('left',n,true);
      await Promise.all(vs.map(v=>v.seeking?new Promise(r=>v.addEventListener('seeked',r,{once:true})):null));
    };
    const samples=[];
    for (const n of [10,17,10]) {
      await seek(n);
      samples.push(vs.map((v,i)=>{
        const frame=new VideoFrame(v);
        const result={t:v.currentTime,pts:frame.timestamp,requested:v.previewRequest,hover:v.matches(':hover'),hit:v.still?.index,stored:!!frameStills.get(state.streams[i],n),bytes:frameStills.bytes};
        frame.close();
        return result;
      }));
    }
    return {samples, visible:vs.map(v=>[v.still?.index,v.still?.canvas.width])};
  })()`);
  assert.deepEqual(cached.visible,[[10,3840],[10,2560]],JSON.stringify(cached));
  await run("returnHome();resetSessionPromise");
  assert.equal(await run("frameStills.bytes + originalFrames.bytes"),0);
}

async function webCheck() {
  const site=path.join(root,"web/dist/client");
  const server=http.createServer((req,res)=>{
    const url=new URL(req.url,"http://127.0.0.1");
    const file=path.resolve(site,url.pathname==="/"?"index.html":"."+url.pathname);
    if (!file.startsWith(site+path.sep)) return res.writeHead(403).end();
    fs.readFile(file,(err,bytes)=>{
      if(err)return res.writeHead(404).end();
      res.setHeader("Content-Type",({".js":"application/javascript",".css":"text/css",".html":"text/html"})[path.extname(file)]||"application/octet-stream");
      res.end(bytes);
    });
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
  try {
    await win.loadURL("http://127.0.0.1:"+server.address().port);
    const run=code=>win.webContents.executeJavaScript(code);
    await delay(350);
    const debug=win.webContents.debugger;
    debug.attach("1.3");
    const {root: dom}=await debug.sendCommand("DOM.getDocument");
    const {nodeId}=await debug.sendCommand("DOM.querySelector",{nodeId:dom.nodeId,selector:"input[type=file]"});
    await debug.sendCommand("DOM.setFileInputFiles",{nodeId,files:[sample,path.join(fixtures,"rtos_ch0.h265")]});
    await delay(150);
    await run("document.querySelector('.parse-button').click()");
    for(let n=0;n<160;n++) {
      if(await run("document.querySelector('.stream-stage canvas')?.width===3840 && !document.querySelector('.parse-button')"))break;
      await delay(60);
    }
    assert.equal(await run("document.querySelector('.stream-stage canvas')?.width"),3840);
    await run("document.querySelector('.stream-stage .play-button').click()");
    await checkGeometry(win,"web-4k");
    await run("[...document.querySelectorAll('.topbar button')].find(b=>b.textContent==='Compare').click()");
    await delay(260);
    await checkGeometry(win,"web-4k-compare",true);
  } finally { win.destroy();server.close(); }
}

const timeout=setTimeout(()=>{console.error("Timed out waiting for media");app.exit(1);},80000);
app.whenReady().then(async()=>{
  const win=BrowserWindow.getAllWindows()[0];
  if(win.webContents.isLoading())await new Promise(r=>win.webContents.once("did-finish-load",r));
  win.hide();
  fs.mkdirSync(fixtures,{recursive:true});
  if(!fs.existsSync(sample)){
    const result=cp.spawnSync(path.join(root,"desktop/ffmpeg/bin/ffmpeg.exe"),[
      "-v","error","-f","lavfi","-i","testsrc2=size=3840x2160:rate=30","-frames:v","45",
      "-c:v","libx264","-preset","ultrafast","-crf","26","-bf","0","-g","15","-n",sample
    ],{windowsHide:true});
    assert.equal(result.status,0,result.stderr.toString());
  }
  await desktopCheck(win);
  await webCheck();
  clearTimeout(timeout);
  app.quit();
}).catch(e=>{console.error(e);app.exit(1);});
