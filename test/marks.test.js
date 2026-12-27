import assert from 'node:assert/strict';
import test from 'node:test';
import { readDesignInput } from '../src/design-input.js';
import { featuresNear, markRequirements, middleOf, noteStarters, readMarks } from '../src/marks.js';
import { bracket, designPrompt, readRequirements, readUnlisted } from '../src/spec.js';

const spin = { x: 0, y: 0, z: 0 };
const design = { operations: [
  { kind: 'box', action: 'add', label: 'Board', position: { x: 0, y: 0, z: 0 }, rotation: spin, size: { x: 180, y: 240, z: 6 } },
  { kind: 'text', action: 'cut', label: 'Number 4', text: '4', fontSize: 6, position: { x: -34, y: 80, z: 3 }, rotation: spin },
  { kind: 'repeat', action: 'cut', label: 'Dice slots', mode: 'grid', count: 3, step: { x: 25, y: 0, z: 0 }, rows: 1, rowStep: { x: 0, y: 1, z: 0 }, position: { x: 0, y: -60, z: 3 }, rotation: spin,
    members: [{ kind: 'box', action: 'cut', label: 'Dice slot', position: { x: 0, y: 0, z: 0 }, rotation: spin, size: { x: 16, y: 16, z: 4 } }] },
] };

test('a mark names the feature under it, not the board around it', () => {
  assert.equal(featuresNear(design, { x: -33, y: 81, z: 3 })[0].label, 'Number 4');
  assert.equal(featuresNear(design, { x: 50, y: -60, z: 3 })[0].label, 'Dice slots', 'the last copy of a repeat counts');
  assert.equal(featuresNear(design, { x: 60, y: 20, z: 3 })[0].label, 'Board');
  assert.deepEqual(middleOf(design.operations[2]), { x: 25, y: -60, z: 3 });
  assert.ok(noteStarters(design.operations[1]).includes('Change the text to '));
  assert.ok(noteStarters().at(-1).includes('size in mm'));
});

test('marks are cleaned, limited and carried into the request', () => {
  const good = { note: '  A cup slot is\n missing ', at: { x: 1.234, y: 2, z: 3 }, area: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 4, z: 4 } }, facing: '+z', near: ['Panel'], photo: 1, extra: 'x' };
  assert.deepEqual(readMarks([good, { note: '', at: good.at }, { note: 'x', at: { x: NaN, y: 0, z: 0 } }], 0), [
    { note: 'A cup slot is missing', at: { x: 1.2, y: 2, z: 3 }, near: ['Panel'], area: good.area, facing: '+z' },
  ]);
  assert.equal(readMarks(Array(20).fill(good)).length, 8);
  const input = readDesignInput({ description: 'Make the changes I marked.', previous: bracket, stage: 'build', images: ['data:image/png;base64,iVBORw0KGgo='], marks: [good] });
  assert.equal(input.marks[0].photo, 1);
  const prompt = JSON.parse(designPrompt(input));
  assert.equal(prompt.markedSpots.spots[0].note, 'A cup slot is missing');
  assert.deepEqual(readRequirements(markRequirements(input.marks)), ['Mark 1 (near “Panel”): A cup slot is missing']);
  assert.equal(JSON.parse(designPrompt(readDesignInput({ description: 'Hi' }))).markedSpots, undefined);
});

test('details that only the photo shows are read with care', () => {
  assert.deepEqual(readUnlisted({ unlisted: [{ detail: 'A warning triangle', where: 'below the slot', wanted: true }, { detail: '' }, { detail: 'A screw', where: 3 }] }), [
    { detail: 'A warning triangle', where: 'below the slot', wanted: true }, { detail: 'A screw', where: '', wanted: false },
  ]);
  assert.deepEqual(readUnlisted({ items: [] }), []);
});
