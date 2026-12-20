// A small synthetic board pack for the tests. Every number is made up (seeded jitter on grids), nothing is real board data.
// Same format as the real pack (see tools/build-board-pack.py): inches, x right, y UP, [position, holeId, x, y].
import { rng } from '../unit/helpers.js';

/** One board: cols x rows grid with pitch `pitch` inches, a seeded jitter, positions run row by row from the bottom left. */
function grid({ key, boardType = 'kilter', product, size, layout, cols, rows, pitch, seed, sets, setOf = (i) => sets[0].id, edges, holeBase = 1000, placeBase = 5000, skip = 0.03 }) {
  const r = rng(seed), leds = [], placements = [];
  let pos = 0;
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    if (r() < skip) continue;
    const hole = holeBase + j * cols + i, x = 6 + i * pitch + (r() - 0.5) * 1.2 + (j % 2) * pitch * 0.2, y = 6 + j * pitch + (r() - 0.5) * 1.2;
    leds.push([pos++, hole, +x.toFixed(2), +y.toFixed(2)]);
    placements.push([placeBase + hole, hole, setOf(i + j)]);
  }
  return { key, boardType, product: { id: 1, name: product }, size: { id: 1, name: size, description: '' }, layout: { id: 1, name: layout }, edges: edges || { l: 0, r: (cols + 1) * pitch, b: 0, t: (rows + 1) * pitch }, unitCm: 2.54, sets, leds, placements };
}

const SETS_O = [{ id: 1, name: 'Bolt Ons', hsm: 1 }, { id: 20, name: 'Screw Ons', hsm: 2 }];
const SETS_H = [{ id: 26, name: 'Mainline', hsm: 1 }, { id: 27, name: 'Auxiliary', hsm: 2 }];

export function makePack() {
  const boards = [
    grid({ key: 'kilter:s1:l1', product: 'Kilter Board Original', size: '12 x 12 with kickboard', layout: 'Kilter Board Original', cols: 14, rows: 14, pitch: 8.6, seed: 11, sets: SETS_O, setOf: (n) => (n % 3 ? 1 : 20) }),
    grid({ key: 'kilter:s2:l8', product: 'Kilter Board Homewall', size: '10x12 Full Ride LED Kit', layout: 'Kilter Board Homewall', cols: 15, rows: 17, pitch: 7.7, seed: 22, sets: SETS_H, setOf: (n) => (n % 2 ? 26 : 27), holeBase: 3000, placeBase: 9000 }),
    grid({ key: 'kilter:s3:l8', product: 'Kilter Board Homewall', size: '10x12 Mainline LED Kit', layout: 'Kilter Board Homewall', cols: 15, rows: 17, pitch: 7.7, seed: 23, sets: SETS_H.slice(0, 1), holeBase: 3000, placeBase: 9000, skip: 0.45 }),
    grid({ key: 'kilter:s4:l8', product: 'Kilter Board Homewall', size: '7x10 Full Ride LED Kit', layout: 'Kilter Board Homewall', cols: 11, rows: 14, pitch: 8.1, seed: 33, sets: SETS_H, setOf: (n) => (n % 2 ? 26 : 27), holeBase: 3000, placeBase: 9000 }),
    grid({ key: 'tension:s1:l9', boardType: 'tension', product: 'Tension Board 2', size: '12 high x 12 wide', layout: 'Mirror', cols: 13, rows: 15, pitch: 8.9, seed: 44, sets: [{ id: 5, name: 'Wood', hsm: 1 }], holeBase: 7000, placeBase: 2000 }),
  ];
  return { format: 'bv-boards', version: 1, source: { name: 'Synthetic test pack', builtAt: '2026-01-02T03:04:05+00:00', meta: {} }, kits: [['kilter', '123456', 'Homewall'], ['kilter', '654321', 'Original'], ['tension', '222222', 'Tension Board 2']], boards };
}
