// Worker progress stays responsive even during 4K image processing.
window.MLJobs = (() => {
  const tasks = new Map();
  const panel = document.createElement("section");
  panel.className = "parse-progress work-progress hidden";
  panel.setAttribute("aria-live","polite");
  document.body.append(panel);
  function draw() {
    panel.classList.toggle("hidden", !tasks.size);
    panel.replaceChildren();
    for (const t of tasks.values()) {
      const title = document.createElement("div"); title.textContent = `${t.name} · ${t.phase} · ${Math.floor(t.percent)}%`;
      const bar = document.createElement("progress"); bar.max = 100; bar.value = t.percent;
      panel.append(title,bar);
    }
  }
  function begin(name) {
    const id = Symbol(); tasks.set(id,{name,phase:"准备",percent:0}); draw();
    return {update(percent,phase){const t=tasks.get(id);if(t){t.percent=percent;t.phase=phase;draw();}},end(){tasks.delete(id);draw();}};
  }
  const lanes = new Map();
  let gpuPreview;
  let generation=0;
  const cancelled = () => new DOMException("解析已取消", "AbortError");

  function createLane() {
    return { worker: null, active: null, pending: [], scheduled: false };
  }

  function schedule(lane) {
    if (lane.active || lane.scheduled || !lane.pending.length) return;
    lane.scheduled = true;
    queueMicrotask(async () => {
      lane.scheduled = false;
      const request = lane.pending.shift();
      if (!request) return;
      lane.active = request;
      const finish = (error, result) => {
        if (lane.active !== request) return;
        lane.active = null;
        if (lane.worker) lane.worker.onmessage = lane.worker.onmessageerror = lane.worker.onerror = null;
        request.finish(error, result);
        schedule(lane);
      };
      try {
        let task = await request.prepare(request.controller.signal);
        if (request.controller.signal.aborted) { finish(cancelled()); return; }
        const target = task.previewCanvas;
        if (target) {
          delete task.previewCanvas;
          if (task.config.width * task.config.height >= 512 * 512) {
            gpuPreview ??= await import("./gpu-preview.mjs").catch(() => null);
            if (request.controller.signal.aborted) { finish(cancelled()); return; }
            if (gpuPreview?.renderGpuPreview(target, task)) {
              finish(null, null); // Already drawn; no worker round-trip or RGBA allocation.
              return;
            }
          }
        }
        if (task.action === "render-raw") {
          const { action, values, config, mode, levels, autoStretch, blackLevel, gain } = task;
          task = { action, values, config, mode, levels, autoStretch, blackLevel, gain };
        }
        const worker = lane.worker ??= new Worker("./image-worker.js");
        worker.onerror = event => {
          worker.terminate();
          lane.worker = null;
          finish(new Error(event.message || "图像处理线程异常"));
        };
        worker.onmessageerror = () => {
          worker.terminate();
          lane.worker = null;
          finish(new Error("无法接收图像处理结果"));
        };
        worker.onmessage = ({ data }) => {
          if (data.error) finish(new Error(data.error));
          else if ("result" in data) finish(null, data.result);
          else if (!request.controller.signal.aborted) request.update(data.percent, data.phase);
        };
        worker.postMessage(task);
      } catch (error) {
        finish(error);
      }
    });
  }

  function cancelLane(lane, terminate = false) {
    for (const request of lane.pending.splice(0)) request.cancel();
    lane.active?.cancel();
    // A synchronous conversion already inside the worker may finish. Keep the
    // lane occupied until then so rapid changes never queue more pixel copies.
    if (terminate) {
      lane.worker?.terminate();
      lane.worker = null;
      lane.active = null;
    }
  }

  function submit(key, prepare, name, latest) {
    let lane = lanes.get(key);
    if (!lane) {
      lane = createLane();
      lanes.set(key, lane);
    }
    if (latest) cancelLane(lane);
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const status = begin(name);
      let finished = false;
      const finish = (error, result) => {
        if (finished) return;
        finished = true;
        status.end();
        if (error) reject(error);
        else resolve(result);
      };
      lane.pending.push({
        controller, prepare, finish, update: status.update,
        cancel() { controller.abort(); finish(cancelled()); }
      });
      schedule(lane);
    });
  }
  async function read(file,start,size,signal) {
    const epoch=generation;
    const status = begin(file.name + " · 读取");
    try {
      const bytes = new Uint8Array(size);
      for(let pos=0;pos<size;pos+=4*1024*1024){
        if (signal?.aborted) throw cancelled();
        const chunk = await window.desktop.readSlice(file.path,start+pos,Math.min(4*1024*1024,size-pos));
        if(epoch!==generation || signal?.aborted)throw cancelled();
        if(chunk.length !== Math.min(4*1024*1024,size-pos))throw Error("文件读取不完整");
        bytes.set(chunk,pos);status.update((pos+chunk.length)/size*100,"读取文件");
      }
      return bytes;
    } finally {status.end();}
  }
  return {
    run: (task, name) => submit("import", () => task, name, false),
    render: (key, prepare, name) => submit(key, prepare, name, true),
    cancelRender(key) {
      const lane = lanes.get(key);
      if (lane) cancelLane(lane);
    },
    read,
    begin,
    cancel() {
      generation++;
      gpuPreview?.releaseGpuPreview();
      for (const lane of lanes.values()) cancelLane(lane, true);
      lanes.clear();
      tasks.clear();
      draw();
    }
  };
})();
