// These two session caches must never share data: the playback proxy may be lossy.
class FrameShelf {
  constructor(mib) {
    this.limit = mib * 1024 * 1024;
    this.bytes = 0;
    this.items = new Map();
  }
  key(doc, index) { return JSON.stringify([doc.id, index]); }
  get(doc, index) {
    const key = this.key(doc, index);
    const entry = this.items.get(key);
    if (!entry) return;
    this.items.delete(key);
    this.items.set(key, entry);
    return entry.value;
  }
  set(doc, index, value, size) {
    if (!(size > 0 && size <= this.limit)) return;
    const key = this.key(doc, index);
    this.bytes -= this.items.get(key)?.size || 0;
    this.items.delete(key);
    this.items.set(key, {size, value});
    this.bytes += size;
    while (this.bytes > this.limit || this.items.size > 128) {
      const oldest = this.items.keys().next().value;
      this.bytes -= this.items.get(oldest).size;
      this.items.delete(oldest);
    }
  }
  clear() { this.items.clear(); this.bytes = 0; }
}
const frameStills = new FrameShelf(128);
const originalFrames = new FrameShelf(128);

function hideStill(video) {
  video.still?.canvas.remove();
  video.still = null;
}

function releaseFrameStills(video) {
  video.stillEvents?.abort();
  video.stillEvents = null;
  video.previewRequest = null;
  hideStill(video);
}

function bindFrameStills(video, doc) {
  releaseFrameStills(video);
  video.stillEvents = new AbortController();
  const options = {signal: video.stillEvents.signal};
  // A cached chart selection needs no native seek. Rejoin the native timeline
  // only when playback or interaction with its built-in controls resumes.
  const resumeNative = () => {
    const still = video.still;
    if (!still || still.syncing) return;
    if (!video.seeking && Math.abs(video.currentTime - still.seconds) < 0.00001) {
      hideStill(video);
      return;
    }
    still.syncing = true;
    video.currentTime = nativeSeekTime(doc, still.seconds);
  };
  for (const event of ["pointerenter", "pointerdown", "focus", "play"]) {
    video.addEventListener(event, resumeNative, options);
  }
  video.addEventListener("seeked", () => {
    if (video.seeking || !video.isConnected) return;
    if (video.still?.syncing) hideStill(video);
    const requested = video.previewRequest;
    if (requested == null || !video.paused || video.readyState < 2 || video.still) return;
    if (frameFromPreviewTime(doc, video.currentTime) !== requested) return;
    video.previewRequest = null;
    // Snapshot only settled selections, not every playing frame. Copy to a
    // canvas so a cached still never holds a hardware decoder surface hostage.
    const {videoWidth: width, videoHeight: height} = video;
    if (!width || !height || width * height * 4 > frameStills.limit) return;
    let frame;
    try {
      frame = new VideoFrame(video);
      if (frameFromPreviewTime(doc, frame.timestamp / 1e6) !== requested) return;
      const canvas = document.createElement("canvas");
      canvas.className = "cached-picture";
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d", {alpha: false}).drawImage(frame, 0, 0, width, height);
      frameStills.set(doc, requested, canvas, width * height * 4);
    } catch {
      // Native video still works where snapshot capture isn't supported.
    } finally {
      frame?.close();
    }
  }, options);
}

function seekForPreview(video, doc, index) {
  const seconds = previewTimeForFrame(doc, index);
  if (seconds == null || video.readyState < 1) return;
  if (video.still?.index === index) return;
  hideStill(video);
  video.previewRequest = null;
  const target = nativeSeekTime(doc, seconds);
  if (Math.abs(video.currentTime - target) < 0.00001) {
    if (video.seeking) video.previewRequest = index;
    return;
  }
  const canvas = frameStills.get(doc, index);
  if (canvas && !canvas.isConnected && !video.seeking && video.paused && !video.matches(":hover")) {
    video.after(canvas);
    video.still = {index, seconds, canvas, syncing: false};
    return;
  }
  video.previewRequest = index;
  video.currentTime = target;
}
