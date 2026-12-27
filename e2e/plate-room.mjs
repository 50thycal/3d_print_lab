// Lays out many sets of parts with the CAD worker and checks that the Bambu Studio file finds room for the tower on every plate.
// PRINTLAB_PYTHON=/path/to/python node e2e/plate-room.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { placeTowers, towerSize } from '../src/plate-room.js';

let seed = 7;
const random = (low, high) => low + (seed = seed * 48271 % 2147483647) / 2147483647 * (high - low);
const board = [175.3, 244.2, 8];
const sets = [
  [[...board, [1, 2, 3, 4]]],
  [[...board, [1, 2, 3, 4]], ...Array.from({ length: 5 }, (_, index) => [20 + index * 2, 30, 8, [index % 4 + 1]])],
  [[244, 175, 8, [1, 2]]], [[180, 180, 200, [1, 2]]], [[250, 250, 5, [1]]], [[60, 185, 120, [1, 2]]],
  ...Array.from({ length: 400 }, () => Array.from({ length: Math.ceil(random(0, 12)) }, () => {
    const colors = Array.from({ length: Math.ceil(random(0, 4)) }, () => Math.ceil(random(0, 4)));
    return [random(5, 190), random(5, 244), random(1, 240), [...new Set(colors)]];
  })),
];
const code = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("worker", "subscription/build-cad.py")
worker = importlib.util.module_from_spec(spec)
sys.path.insert(0, "subscription")
spec.loader.exec_module(worker)
print(json.dumps([worker.lay_out([part[:3] for part in parts], [set(part[3]) for part in parts]) for parts in json.load(sys.stdin)]))`;
const layouts = JSON.parse(execFileSync(process.env.PRINTLAB_PYTHON ?? 'python3', ['-c', code], { input: JSON.stringify(sets), maxBuffer: 1e8 }));

let [plates, crowded] = [0, 0];
sets.forEach((set, number) => {
  const parts = set.map(([width, depth, height, colors], index) => ({ size: [width, depth, height], colors, plate: layouts[number][index][0], bed: layouts[number][index].slice(1) }));
  const label = JSON.stringify(set);
  placeTowers(parts).forEach(({ tower, move, crowded: full }, plate) => {
    plates++;
    const mates = parts.filter(part => part.plate === plate);
    const boxes = mates.map(({ size, bed }) => [0, 1].map(axis => [bed[axis] - size[axis] / 2 + move[axis], bed[axis] + size[axis] / 2 + move[axis]]));
    for (const [x, y] of boxes) assert([...x, ...y].every(value => value > 0 && value < 256), 'Off the plate: ' + label);
    const filaments = new Set(mates.flatMap(part => part.colors)).size;
    if (full) {
      crowded++;
      return assert.equal(mates.length, 1, 'Only a single part may leave no room: ' + label);
    }
    if (filaments > 1) {
      const { side, brim } = towerSize(filaments, Math.max(...mates.map(part => part.size[2])));
      boxes.push([[tower.x - brim, tower.x + side + brim], [tower.y - brim, tower.y + side + brim]]);
      assert(tower.x >= 15 && tower.y >= 15 && tower.x + side <= 241.001 && tower.y + side <= 241.001, 'The tower is too close to the edge: ' + label);
      assert.deepEqual(move, [0, 0], 'The worker left no room for the tower: ' + label);
    }
    boxes.forEach((a, index) => boxes.slice(index + 1).forEach(b => assert(a.some(([low, high], axis) => high <= b[axis][0] + 1e-3 || b[axis][1] <= low + 1e-3), `Parts on plate ${plate} overlap: ${label}`)));
  });
});
assert.deepEqual(layouts[1].map(([plate]) => plate).filter(Boolean), [], 'The board and its small parts fit on one plate');
console.log(`PASS: ${sets.length} sets of parts on ${plates} plates, ${crowded} with a part that leaves no room`);
