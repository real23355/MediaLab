let sequence=0;
const activeActivities = new Set<() => void>();
export function activity(name:string) {
  const id=++sequence;
  const end = () => {
    if (activeActivities.delete(end)) {
      window.dispatchEvent(new CustomEvent("medialab-activity", {detail: {id, done: true}}));
    }
  };
  const update = (percent: number, phase: string) => {
    if (activeActivities.has(end)) {
      window.dispatchEvent(new CustomEvent("medialab-activity", {detail: {id, name, percent, phase}}));
    }
  };
  activeActivities.add(end);
  update(0,"准备");
  return {update, end};
}
type Request = {
  task: object;
  cancelled: boolean;
  update: (percent: number, phase: string) => void;
  finish: (error?: unknown, result?: unknown) => void;
  cancel: () => void;
};
type Lane = {worker: Worker | null; active: Request | null; pending: Request[]; scheduled: boolean};
const lanes = new Map<string, Lane>();

function prepareTask(task: object): {message: object; transfer: Transferable[]} {
  const input = task as {
    action: string;
    bytes?: Uint8Array;
    frame?: number;
    config?: {dataOffset?: number; frameBytes: number};
    [key: string]: unknown;
  };
  if (input.action === "render-yuv" && input.config && input.bytes) {
    const offset = (input.config.dataOffset || 0) + (input.frame || 0) * input.config.frameBytes;
    const bytes = input.bytes.slice(offset, offset + input.config.frameBytes);
    return {
      message: {action: input.action, bytes, config: {...input.config, dataOffset: 0}, frame: 0, mode: input.mode},
      transfer: [bytes.buffer],
    };
  }
  if (input.action === "render-raw") {
    const {action, values, config, mode, levels, autoStretch, blackLevel, gain} = input;
    return {message: {action, values, config, mode, levels, autoStretch, blackLevel, gain}, transfer: []};
  }
  return {message: task, transfer: []};
}

function schedule(lane: Lane) {
  if (lane.active || lane.scheduled || !lane.pending.length) return;
  lane.scheduled = true;
  queueMicrotask(() => {
    lane.scheduled = false;
    const request = lane.pending.shift();
    if (!request) return;
    lane.active = request;
    const finish = (error?: unknown, result?: unknown) => {
      if (lane.active !== request) return;
      lane.active = null;
      if (lane.worker) lane.worker.onmessage = lane.worker.onmessageerror = lane.worker.onerror = null;
      request.finish(error, result);
      schedule(lane);
    };
    try {
      const worker = lane.worker ??= new Worker(new URL("./image-worker.ts", import.meta.url), {type: "module"});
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
      worker.onmessage = ({data}) => {
        if (data.error) finish(new Error(data.error));
        else if ("result" in data) finish(undefined, data.result);
        else if (!request.cancelled) request.update(data.percent, data.phase);
      };
      const {message, transfer} = prepareTask(request.task);
      worker.postMessage(message, transfer);
    } catch (error) {
      finish(error);
    }
  });
}

function cancelLane(lane: Lane, terminate = false) {
  for (const request of lane.pending.splice(0)) request.cancel();
  lane.active?.cancel();
  // A running synchronous conversion can finish, but its result is discarded.
  // Its lane receives at most one pending render, so input copies cannot pile up.
  if (terminate) {
    lane.worker?.terminate();
    lane.worker = null;
    lane.active = null;
  }
}

function submit<T>(key: string, task: object, name: string, latest: boolean): Promise<T> {
  let lane = lanes.get(key);
  if (!lane) {
    lane = {worker: null, active: null, pending: [], scheduled: false};
    lanes.set(key, lane);
  }
  if (latest) cancelLane(lane);
  const status = activity(name);
  return new Promise((resolve, reject) => {
    let finished = false;
    const request: Request = {
      task,
      cancelled: false,
      update: status.update,
      finish(error, result) {
        if (finished) return;
        finished = true;
        status.end();
        if (error) reject(error);
        else resolve(result as T);
      },
      cancel() {
        request.cancelled = true;
        request.finish(new DOMException("解析已取消", "AbortError"));
      }
    };
    lane.pending.push(request);
    schedule(lane);
  });
}

export function imageJob<T>(task: object, name: string) {
  return submit<T>("import", task, name, false);
}

export function renderImageJob<T>(key: string, task: object, name: string) {
  return submit<T>(key, task, name, true);
}

export function cancelImageRender(key: string) {
  const lane = lanes.get(key);
  if (lane) cancelLane(lane);
}

export function cancelImageJobs() {
  for (const lane of lanes.values()) cancelLane(lane, true);
  lanes.clear();
  for (const end of activeActivities) end();
}
