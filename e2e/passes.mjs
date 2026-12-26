// A long build is cut into passes, and must give the same solid as one that runs through.
// PRINTLAB_PYTHON=/path/to/python node e2e/passes.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { validateCadDesign } from '../src/cad-spec.js';

const run = promisify(execFile);
const shapes = JSON.parse(await readFile(new URL('shapes.json', import.meta.url)));
const script = new URL('../subscription/build-cad.py', import.meta.url).pathname;
const font = new URL('../subscription/fonts/DejaVuSans-Bold-Latin.ttf', import.meta.url).pathname;
const folder = await mkdtemp(join(tmpdir(), 'printlab-passes-'));
const input = join(folder, 'in.json');
const design = validateCadDesign(shapes.manyparts.design);
await writeFile(input, JSON.stringify(design));

async function pass(name, env = {}) {
  const output = join(folder, name + '.json');
  await run(process.env.PRINTLAB_PYTHON || 'python3', [script, input, output, '', 'tolerant'], { maxBuffer: 1e8, env: { ...process.env, PRINTLAB_CAD_FONT: font, ...env } });
  return JSON.parse(await readFile(output, 'utf8'));
}

async function inPasses(name, env) {
  const progress = join(folder, name + '-progress');
  for (let count = 1; count < 30; count++) {
    const result = await pass(name, { PRINTLAB_PROGRESS: progress, ...env });
    if (result.status !== 202) {
      assert.deepEqual((await readdir(folder)).filter(file => file.startsWith(name + '-progress')), [], 'progress is cleared at the end');
      return { count, ...result };
    }
  }
  throw new Error('The build never ended.');
}

try {
  const whole = await pass('whole');
  const parts = await inPasses('parts', { PRINTLAB_PASS_SECONDS: '3' });
  assert(parts.count > 1, 'the build was not cut');
  assert.equal(parts.status, 200);
  assert(Math.abs(parts.payload.volume - whole.payload.volume) < 0.01, `${parts.payload.volume} is not ${whole.payload.volume}`);
  assert.deepEqual(parts.payload.failures.map(failure => failure.index), whole.payload.failures.map(failure => failure.index));
  console.log(`PASS: ${design.operations.length} operations in ${parts.count} passes give the same solid as in one.`);

  // What a pass leaves behind when it is stopped in the middle of one operation.
  const stuck = 20;
  await writeFile(join(folder, 'stuck-progress.now'), JSON.stringify([stuck]));
  const rest = await inPasses('stuck', {});
  assert.equal(rest.status, 200);
  assert.equal(rest.payload.failures.find(failure => failure.index === stuck)?.code, 'slow');
  assert.equal(rest.payload.failures.length, whole.payload.failures.length + 1);
  console.log('PASS: one stuck operation is left out and named, and the rest is built.');
} finally {
  await rm(folder, { recursive: true, force: true });
}
