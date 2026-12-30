import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { makeCodeShapes, readAnswer, usesCode } from '../subscription/design-code.js';
import { applyCadPatch, cadDefinitions, importPatchDefinitions, importPatchSchema } from '../src/cad-spec.js';
import { validateDesign } from '../src/spec.js';
import { codeShapes, withCode } from '../e2e/code-fixtures.mjs';

const clip = (change = {}) => { const design = withCode('clip', codeShapes.clip.code, structuredClone(codeShapes.clip.sizes)); Object.assign(design.operations[1], change); return design; };
const memory = () => { const files = new Map(); return { files, async asset(path) { return files.has(path) ? { stream: new Response(files.get(path)).body } : null; }, async writeAsset(path, bytes) { files.set(path, bytes); } }; };

test('code is one more operation in a design, with named sizes', () => {
  const design = validateDesign(clip());
  assert.equal(usesCode(design), true);
  assert.deepEqual(design.operations[1].sizes[0], { name: 'inside', label: 'Inside width', value: 30 });
  assert.equal(validateDesign(design).operations[1].code, codeShapes.clip.code);
  assert.throws(() => validateDesign(clip({ action: 'paint' })), /unsupported/);
  assert.throws(() => validateDesign(clip({ code: '' })), /1 and 14,000/);
  assert.throws(() => validateDesign(clip({ code: 'x'.repeat(14_001) })), /1 and 14,000/);
  for (const name of ['Inside', 'import', '__class__', 'a b', 'cq', '1st']) assert.throws(() => validateDesign(clip({ sizes: [{ name, label: 'Size', value: 1 }] })), /cannot be the name/, name);
  assert.throws(() => validateDesign(clip({ sizes: [{ name: 'a', label: 'A', value: 1 }, { name: 'a', label: 'B', value: 2 }] })), /cannot be the name/);
  assert.throws(() => validateDesign(clip({ sizes: [{ name: 'a', label: 'A', value: Infinity }] })), /between/);
});

test('code cannot be hidden inside a repeat or put on an uploaded model', () => {
  const [foot, code] = clip().operations;
  const repeat = { ...foot, kind: 'repeat', mode: 'linear', count: 2, rows: 1, step: { x: 30, y: 0, z: 0 }, rowStep: { x: 0, y: 0, z: 0 }, angle: 360, members: [foot, code] };
  assert.throws(() => validateDesign({ ...clip(), operations: [foot, repeat] }), /unsupported/);
  assert.ok(cadDefinitions.code);
  assert.equal(importPatchDefinitions.code, undefined);
  assert.equal(JSON.stringify(importPatchSchema).includes('#/$defs/code'), false);
});

test('a change can replace the code or only one of its sizes', () => {
  const base = validateDesign(clip());
  const operation = { ...clip().operations[1], sizes: [{ name: 'inside', label: 'Inside width', value: 41 }] };
  const patch = { engine: 'cad-patch', name: base.name, summary: 'Wider.', layout: null, colors: null, parts: null, needsReview: false, assumptions: [], outdatedAssumptions: [], edits: [{ action: 'replace', operationIndex: 2, operation }] };
  assert.equal(applyCadPatch(base, patch).operations[1].sizes[0].value, 41);
});

test('only the finished solid comes back from the machine that ran the code', async () => {
  const store = memory();
  const ran = [];
  const run = async jobs => { ran.push(jobs); return jobs.map(({ sizes }) => sizes[0].value === 30 ? { brep: Buffer.from('solid') } : { error: 'line 3: no' }); };
  const design = validateDesign(clip());
  const made = await makeCodeShapes(design, { store, run });
  assert.deepEqual(Object.keys(ran[0][0]), ['code', 'sizes'], 'The machine gets the code and its numbers, and nothing about the project.');
  assert.equal(made.design.operations[1].code, undefined, 'The builder that has uploads on it never sees the code.');
  assert.equal(made.design.operations[1].file, made.files[0].name);
  assert.equal(made.files[0].content.toString(), 'solid');
  assert.equal(design.operations[1].code, codeShapes.clip.code);
  await makeCodeShapes(design, { store, run });
  assert.equal(ran.length, 1, 'It is not made twice.');
  design.operations[1].sizes[0].value = 31;
  const failed = await makeCodeShapes(design, { store, run });
  assert.equal(failed.design.operations[1].fault, 'line 3: no');
  assert.deepEqual(failed.files, []);
});

test('what the machine says is cut down to one short plain line', () => {
  assert.deepEqual(readAnswer(Buffer.from('{"solids":1}')), {});
  assert.equal(readAnswer(Buffer.from(JSON.stringify({ error: 'a\n\u0000b' + 'x'.repeat(900) }))).error.length, 400);
  assert.match(readAnswer(Buffer.from('nonsense')).error, /did not finish/);
});

test('the machine is closed off, made for one use and holds no secret', async () => {
  const source = await readFile(new URL('../subscription/design-code.js', import.meta.url), 'utf8');
  assert.match(source, /source: \{ type: 'snapshot', snapshotId \}, networkPolicy: 'deny-all'/);
  assert.match(source, /if \(machine\.networkPolicy !== 'deny-all'\) throw/);
  assert.match(source, /finally \{\s+await machine\.stop\(\)/);
  assert.equal(/process\.env|\benv:/.test(source), false);
  assert.equal(/printlab-chatgpt|openCad|getOrCreate/.test(source), false);
});
