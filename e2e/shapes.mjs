// Builds curved and awkward shapes with the real CAD kernel and checks that each one is a sound, printable solid.
// PRINTLAB_PYTHON=/path/to/python node e2e/shapes.mjs [name ...]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readPartsFile } from '../src/bambu-file.js';
import { validateCadDesign } from '../src/cad-spec.js';

const run = promisify(execFile);
const shapes = JSON.parse(await readFile(new URL('shapes.json', import.meta.url)));
const script = new URL('../subscription/build-cad.py', import.meta.url).pathname;
const folder = await mkdtemp(join(tmpdir(), 'printlab-shapes-'));
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(shapes);

const edgesOf = positions => {
  const stl = Buffer.alloc(84 + positions.length / 9 * 50);
  stl.writeUInt32LE(positions.length / 9, 80);
  positions.forEach((value, index) => stl.writeFloatLE(value, 96 + Math.floor(index / 9) * 50 + index % 9 * 4));
  return openEdges(stl);
};
function volume(positions) {
  let total = 0;
  for (let i = 0; i < positions.length; i += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = positions.subarray(i, i + 9);
    total += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
  }
  return total;
}

/** Every colored piece must be closed, and together they must be exactly the part: no gap and nothing twice. */
async function checkPieces(name, payload) {
  const { pieces, parts, plates } = shapes[name];
  const found = readPartsFile(new Uint8Array(await readFile(join(folder, name + '.mesh'))));
  const regions = found.flatMap((part, index) => part.regions.map(region => ({ part: index + 1, ...region })));
  assert.deepEqual(regions.map(({ part, color }) => part + ':' + color).sort(), pieces.map(([part, color]) => part + ':' + color).sort(), name + ' has other pieces');
  for (const [part, color, size] of pieces) {
    const { positions } = regions.find(region => region.part === part && region.color === color);
    assert.equal(edgesOf(positions), 0, `${name}: color ${color} of part ${part} is not closed`);
    if (size) assert(Math.abs(volume(positions) / size - 1) < 0.01, `${name}: color ${color} of part ${part} holds ${volume(positions)}, not ${size}`);
  }
  const total = regions.reduce((sum, { positions }) => sum + volume(positions), 0);
  assert(Math.abs(total / payload.volume - 1) < 0.005, `${name}: the pieces hold ${total} and the model ${payload.volume}`);
  parts?.forEach(([label, ...sizes], index) => {
    assert.equal(payload.parts[index].name, label);
    sizes.forEach((size, axis) => assert(Math.abs(payload.parts[index].dimensions[axis] - size) < 0.1, `${name}: ${label} measures ${payload.parts[index].dimensions}`));
  });
  if (plates) assert.equal(Math.max(...payload.parts.map(part => part.plate)) + 1, plates, name + ' uses another number of plates');
}

function openEdges(stl) {
  const uses = new Map();
  const count = stl.readUInt32LE(80);
  for (let index = 0; index < count; index += 1) {
    const corners = [0, 1, 2].map(corner => [0, 1, 2].map(axis => Math.round(stl.readFloatLE(84 + index * 50 + 12 + corner * 12 + axis * 4) * 1e4)).join());
    if (new Set(corners).size < 3) continue;
    for (let side = 0; side < 3; side += 1) {
      const edge = [corners[side], corners[(side + 1) % 3]].sort().join('|');
      uses.set(edge, (uses.get(edge) || 0) + 1);
    }
  }
  return [...uses.values()].filter(total => total === 1).length;
}

async function check(name) {
  const { design, dimensions, failures } = shapes[name];
  const rejected = [];
  const input = join(folder, name + '.in.json');
  const output = join(folder, name + '.json');
  await writeFile(input, JSON.stringify(validateCadDesign(design, rejected)));
  assert.deepEqual(rejected, [], name + ' has rejected operations');
  await run(process.env.PRINTLAB_PYTHON || 'python3', [script, input, output, '', 'tolerant'], { maxBuffer: 1e8 });
  const { status, payload } = JSON.parse(await readFile(output));
  assert.equal(status, 200, name + ': ' + payload.error);
  assert.equal(payload.failures.length, failures, name + ': ' + JSON.stringify(payload.failures));
  assert.equal(payload.solidCount, design.parts?.length || 1, name + ' must be one piece for each part');
  if (shapes[name].pieces) await checkPieces(name, payload);
  for (const view of shapes[name].views ?? []) assert(payload.views.includes(view), `${name} is not shown from “${view}”, only from ${payload.views}`);
  dimensions?.forEach((size, axis) => assert(Math.abs(payload.dimensions[axis] - size) < 0.1, `${name} measures ${payload.dimensions}`));
  assert.equal(openEdges(await readFile(join(folder, name + '.stl'))), 0, name + ' has gaps in its surface');
  console.log('PASS:', name);
}

try {
  const waiting = [...names];
  const results = await Promise.allSettled(Array.from({ length: 4 }, async () => {
    const problems = [];
    while (waiting.length) await check(waiting.shift()).catch(error => problems.push(error.message));
    return problems;
  }));
  const problems = results.flatMap(result => result.value ?? [String(result.reason)]);
  for (const problem of problems) console.error('FAIL:', problem);
  process.exitCode = problems.length ? 1 : 0;
} finally {
  await rm(folder, { recursive: true, force: true });
}
