// Hold detection off the main thread: analyzing and segmenting a wall photo takes seconds on a phone and would freeze the UI.
// Same pure functions as before; the result is structured-cloned back (shared references between analysis and segmentation survive).
import { analyzeWall, segmentHolds } from './holds.js';

self.onmessage = (e) => {
  const { id, img, pxPerCm } = e.data;
  try {
    const t1 = performance.now();
    const analysis = analyzeWall(img);
    const t2 = performance.now();
    const seg = segmentHolds(analysis, pxPerCm);
    self.postMessage({ id, analysis, seg, analyzeMs: Math.round(t2 - t1), segmentMs: Math.round(performance.now() - t2) });
  } catch (err) {
    self.postMessage({ id, error: err?.message || String(err) });
  }
};
