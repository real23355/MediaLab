import { createStreamIndexer } from "../../desktop/src/stream-index.mjs";

// One worker per parse: returning home terminates both reading and analysis.
self.onmessage = async ({ data }: MessageEvent<{ file: File; kind: "h264" | "h265" }>) => {
  try {
    const indexer = createStreamIndexer(data.kind);
    const reader = data.file.stream().getReader();
    let loaded = 0;
    let lastPercent = -1;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        indexer.push(value);
        loaded += value.byteLength;
        const percent = Math.min(99, Math.floor(loaded / data.file.size * 100));
        if (percent !== lastPercent) {
          self.postMessage({ percent, phase: "读取并建立帧索引" });
          lastPercent = percent;
        }
      }
    } finally {
      reader.releaseLock();
    }
    const analysis = indexer.finish();
    self.postMessage({ percent: 100, phase: "完成", analysis });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "文件解析失败" });
  }
};
