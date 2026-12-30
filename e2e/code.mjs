// Shapes the AI wrote as code: made, joined to a part, changed by a named size, and turned down when they reach for anything else.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { localCompile, memoryStore, runCodeHere } from './harness.mjs';
import { makeCodeShapes } from '../subscription/design-code.js';
import { validateDesign } from '../src/spec.js';
import { codeShapes, withCode } from './code-fixtures.mjs';

const store = memoryStore();
if (process.argv[2]) await mkdir(process.argv[2], { recursive: true });
await Promise.all(Object.entries(codeShapes).map(async ([name, { code, sizes, size }]) => {
  const design = validateDesign(withCode(name, code, sizes));
  const { status, payload } = await localCompile(store, design, null, { tolerant: true });
  assert.equal(status, 200, name + ': ' + payload.error);
  assert.deepEqual(payload.failures, [], name);
  assert.equal(payload.solidCount, 1, name);
  if (process.argv[2]) await writeFile(`${process.argv[2]}/code-${name}.png`, Buffer.from(payload.render.split(',')[1], 'base64'));
  size.forEach((expected, axis) => assert.ok(Math.abs(payload.dimensions[axis] - expected) < 0.6, `${name} is ${payload.dimensions}`));
}));
console.log(`PASS: ${Object.keys(codeShapes).length} shapes written as code become solid parts.`);

const clip = validateDesign(withCode('clip', codeShapes.clip.code, codeShapes.clip.sizes));
const wider = structuredClone(clip);
wider.operations[1].sizes.find(size => size.name === 'inside').value += 6;
const [before, after] = await Promise.all([clip, wider].map(design => localCompile(store, design, null, { tolerant: true })));
assert.ok(Math.abs(after.payload.dimensions[0] - before.payload.dimensions[0] - 6) < 0.05);
let asked = 0;
await makeCodeShapes(clip, { store, run: async jobs => { asked += jobs.length; return runCodeHere(jobs); } });
assert.equal(asked, 0, 'A shape that was made before is not made again.');
console.log('PASS: a named size changes the shape without new code, and finished shapes are kept.');

const refused = {
  'import os\nresult = cq.Workplane().box(9, 9, 9)': /line 1: “os” cannot be imported/,
  'import socket\nresult = 1': /“socket” cannot be imported/,
  'result = open("/etc/passwd")': /“open” cannot be used/,
  'result = ().__class__.__bases__': /“__class__” cannot be used|“__bases__” cannot be used/,
  'result = cq.exporters': /“exporters” cannot be used/,
  'result = cq.Workplane().box(1, 2': /line 1: /,
  'x = cq.Workplane().box(1, 2, 3)': /never assigns/,
  'result = cq.Workplane().box(10, 10, 10)\nresult = result.edges("|Q").fillet(1)': /line 2: /,
  'result = cq.Workplane().box(10, 10, 10).edges().fillet(9)': /line 1: |crosses or touches itself/,
  'result = 5': /has to be a cadquery Workplane/,
  'result = cq.Workplane().box(900, 5, 5)': /within 500 mm/,
  'result = cq.Workplane().rect(4, 4)': /no solid|has to be/,
};
const answers = await runCodeHere(Object.keys(refused).map(code => ({ code, sizes: [] })));
Object.values(refused).forEach((expected, index) => assert.match(answers[index].error ?? 'It was built.', expected, Object.keys(refused)[index]));
const broken = structuredClone(clip);
broken.operations[1].code = 'result = cq.Workplane().box(10, 10, 10).edges("|Q").fillet(1)';
const failed = await localCompile(store, broken, null, { tolerant: true });
assert.equal(failed.status, 200, 'The rest of the part is still built.');
assert.match(failed.payload.failures[0].error, /line 1: /);
assert.equal(failed.payload.failures[0].index, 1);
console.log(`PASS: ${Object.keys(refused).length} pieces of code that go wrong or reach too far get a plain answer.`);
