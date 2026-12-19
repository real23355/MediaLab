import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { analyzeStream, createStreamIndexer } from "../desktop/src/stream-index.mjs";

function indexByChunks(data, kind, chunkSize) {
  const indexer = createStreamIndexer(kind);
  for (let start = 0; start < data.length; start += chunkSize) {
    indexer.push(data.subarray(start, start + chunkSize));
  }
  return indexer.finish();
}

test("chunk boundaries preserve Annex-B offsets and exact byte totals", () => {
  const bytes = Uint8Array.of(
    89, 55, // out-of-band data, not part of an Annex-B unit
    0, 0, 1, 9, 16, // AUD for the first picture
    0, 0, 0, 1, 0x65, 184, 128, // IDR, first_mb_in_slice = 0
    0, 0, 1, 6, 128, // SEI belongs to the following picture
    0, 0, 1, 0x41, 184, 128, // non-IDR with an I slice
  );
  const single = analyzeStream(bytes, "h264");
  assert.equal(single.frameCount, 2);
  assert.equal(single.unassignedBytes, 2);
  assert.equal(single.indexedBytes, bytes.length - 2);
  assert.deepEqual(single.frames.map(frame => [frame.start, frame.end, frame.firstVclPayload, frame.key]), [[2, 14, 11, true], [14, 25, 22, false]]);
  for (const size of [1, 2, 3, 4, 7, 19]) assert.deepEqual(indexByChunks(bytes, "h264", size), single);
});

test("invalid HEVC NAL padding cannot become a phantom picture", () => {
  const bytes = Uint8Array.of(
    0, 0, 1, 2, 1, 128,
    0, 0, 0, 1, 0, 0, 0, // impossible nuh_temporal_id_plus1 = 0
    0, 0, 0, 1, 2, 1, 128,
  );
  const result = indexByChunks(bytes, "h265", 2);
  assert.equal(result.frameCount, 2);
  assert.equal(result.nalCount, 2);
  assert.equal(result.indexedBytes, bytes.length);
});

test("150,000 frames retain usable statistics without expanding argument lists", () => {
  const count = 150_000;
  const accessUnit = Uint8Array.of(0, 0, 1, 2, 1, 128);
  const bytes = new Uint8Array(count * accessUnit.length);
  for (let offset = 0; offset < bytes.length; offset += accessUnit.length) bytes.set(accessUnit, offset);
  const result = indexByChunks(bytes, "h265", 65_537);
  assert.equal(result.frames.length, count);
  assert.equal(result.indexedBytes, bytes.length);
  assert.equal(result.frames.at(-1).end, bytes.length);
  assert.equal(result.minFrameSize, 6);
  assert.equal(result.maxFrameSize, 6);
  assert.equal(result.averageFrameSize, 6);
  assert.equal(result.frameRateSource, "assumed");
});

for (const [filename, kind, count, fps, hasBFrames] of [
  ["left.h264", "h264", 50, null, false],
  ["right.h265", "h265", 50, 25, true],
  ["rtos_ch0_before.h265", "h265", 297, 30, false],
  ["rtos_ch0.h265", "h265", 224, 30, false],
]) {
  const file = new URL(`../artifacts/compare-fixtures/${filename}`, import.meta.url);
  test(`${filename}: frame count, timing, type, and byte coverage`, { skip: !existsSync(file) }, () => {
    const bytes = readFileSync(file);
    const result = indexByChunks(bytes, kind, 31_337);
    assert.equal(result.frameCount, count);
    assert.equal(result.fps, fps);
    assert.equal(result.hasBFrames, hasBFrames);
    assert.equal(result.unknownFrameCount, 0);
    assert.equal(result.indexedBytes, bytes.length);
    assert.equal(result.frames.reduce((size, frame) => size + frame.size, 0), bytes.length);
  });
}
