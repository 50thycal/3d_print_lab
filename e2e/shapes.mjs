// Builds curved and awkward shapes with the real CAD kernel and checks that each one is a sound, printable solid.
// PRINTLAB_PYTHON=/path/to/python node e2e/shapes.mjs [name ...]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { validateCadDesign } from '../src/cad-spec.js';

const run = promisify(execFile);
const shapes = JSON.parse(await readFile(new URL('shapes.json', import.meta.url)));
const script = new URL('../subscription/build-cad.py', import.meta.url).pathname;
const folder = await mkdtemp(join(tmpdir(), 'printlab-shapes-'));
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(shapes);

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
  assert.equal(payload.solidCount, 1, name + ' must be one piece');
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
