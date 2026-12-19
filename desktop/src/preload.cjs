const { contextBridge, ipcRenderer, webUtils } = require("electron");

let session = new AbortController();

function supportsDirectPlay(kind) {
  const codec = kind === "h265" ? "hvc1.1.6.L120.B0" : "avc1.42E01E";
  return !!document.createElement("video").canPlayType(`video/mp4; codecs="${codec}"`);
}

// A positive canPlayType result does not guarantee that this GPU/driver can
// decode the actual stream. Require a decoded frame before publishing its URL.
function verifyDirectPlay(result, fps, signal) {
  return new Promise(resolve => {
    const video = document.createElement("video");
    const cancel = () => finish(false);
    const finish = accepted => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      video.onloadeddata = video.onerror = null;
      video.removeAttribute("src");
      video.load();
      resolve(accepted);
    };
    const timer = setTimeout(cancel, 3000);
    signal.addEventListener("abort", cancel, {once: true});
    video.onloadeddata = () => finish(video.videoWidth > 0 && video.videoHeight > 0 &&
      Math.abs(video.duration * fps - result.frameCount) < 0.1);
    video.onerror = cancel;
    video.muted = true;
    video.preload = "auto";
    video.src = result.url;
  });
}

async function createProxy(filePath, kind, fps, frameCount, jobId, allowRemux = true) {
  const {signal} = session;
  const args = [filePath, kind, fps, frameCount, jobId];
  const result = await ipcRenderer.invoke("create-proxy", ...args, allowRemux && supportsDirectPlay(kind));
  signal.throwIfAborted();
  if (!result.remuxed) return result;
  const playable = await verifyDirectPlay(result, fps, signal);
  signal.throwIfAborted();
  await ipcRenderer.invoke("confirm-remux", filePath, kind, result.url, jobId, playable);
  signal.throwIfAborted();
  return playable ? result : ipcRenderer.invoke("create-proxy", ...args, false);
}

contextBridge.exposeInMainWorld("desktop", {
  selectFiles: () => ipcRenderer.invoke("select-files"),
  fileInfo: (filePath) => ipcRenderer.invoke("file-info", filePath),
  pathForFile: (file) => webUtils.getPathForFile(file),
  readSlice: (filePath, start, length) =>
    ipcRenderer.invoke("read-slice", filePath, start, length),
  decodeHeic: (filePath,jobId) => ipcRenderer.invoke("decode-heic", filePath,jobId),
  probeStream: (filePath, kind, jobId, preparePreview = false) =>
    ipcRenderer.invoke("probe-stream", filePath, kind, jobId, preparePreview, supportsDirectPlay(kind)),
  createProxy,
  resetSession: () => {
    session.abort();
    session = new AbortController();
    return ipcRenderer.invoke("reset-session");
  },
  extractFrame: (...args) => ipcRenderer.invoke("extract-frame",...args),
  cancelJob: id=>ipcRenderer.invoke("cancel-job",id),
  onProgress: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on("parse-progress", listener);
    return () => ipcRenderer.removeListener("parse-progress", listener);
  },
  appVersion: () => ipcRenderer.invoke("app-version"),
  restartApp: () => ipcRenderer.invoke("restart-app")
});
