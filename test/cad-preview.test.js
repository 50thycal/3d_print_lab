import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCadPreview } from '../src/cad-preview.js';
import { checkDimensions, checksHeading } from '../src/dimension-checks.js';
import { validateDesign, finishChatTurn } from '../src/spec.js';

const at = (x, y, z) => ({ x, y, z });
const placed = { position: at(0, 0, 0), rotation: at(0, 0, 0), action: 'add' };
const cad = {
  engine: 'cadquery', name: 'Thread concept', summary: 'Continuous thread.', needsReview: false, assumptions: [],
  operations: [
    { ...placed, kind: 'cylinder', label: 'Core', radius: 4, height: 24 },
    { ...placed, kind: 'thread', label: 'Thread', position: at(0, 0, 2), rootRadius: 4, pitch: 3.2, length: 19.2, crestHeight: 1.15, leftHanded: false },
  ],
};
test('prototype geometry retains its source and review status on reopen', () => {
  const turn = finishChatTurn({ reply: 'A concept.', design: cad }, { stage: 'build', prototype: true });
  assert.equal(turn.design.concept, true);
  assert.equal(turn.design.needsReview, true);
  assert.deepEqual(validateDesign(JSON.parse(JSON.stringify(turn.design))), turn.design);
  assert.equal(finishChatTurn({ reply: 'A concept.', design: cad }, { stage: 'discuss' }).design, null);
});
test('rejects arbitrary CAD operations and expensive thread input before compilation', () => {
  const changed = structuredClone(cad);
  changed.operations[1].pitch = 0.2;
  assert.throws(() => validateDesign(changed), /unsupported operations/);
  changed.operations[1].kind = 'python';
  assert.throws(() => validateDesign(changed), /unsupported operations/);
});
test('a filled shape such as a logo can be laid onto a curved surface', () => {
  const flat = (x, y) => ({ x, y });
  const triangle = size => ({ start: flat(0, size), segments: [{ to: flat(size, -size), via: null }, { to: flat(-size, -size), via: null }] });
  const emblem = { ...placed, kind: 'extrude', label: 'Emblem', position: at(0, -8, 12), rotation: at(90, 0, 0), profile: triangle(3), holes: [triangle(1)], depth: 0.6, cornerRadius: 0, smooth: false };
  const read = follow => validateDesign({ ...cad, operations: [cad.operations[0], { ...emblem, follow }] }).operations[1];
  assert.equal(read(true).follow, true);
  // Designs saved before this existed stay exactly as they were.
  assert.equal('follow' in read(false), false);
});
test('a CadQuery preview reads the STL positions and checks the kernel dimensions', async () => {
  const data = Buffer.alloc(134);
  data.writeUInt32LE(1, 80);
  data.writeFloatLE(4, 96);
  const checks = [{ kind: 'overall', label: 'Overall height', axis: 'z', target: 24 }];
  const result = await buildCadPreview(cad, checks, async design => {
    assert.deepEqual(design, cad);
    return { stl: data.toString('base64'), step: 'U1RFUA==', dimensions: [10, 10, 24], origin: [0, 0, 0], volume: 999 };
  });
  assert.equal(result.positions[0], 4);
  assert.equal(result.triangles, 1);
  assert.equal(result.dimensionReport[0].issue, null);
});

test('the size table says passed only when every size is right', () => {
  const read = (...targets) => checkDimensions(targets.map(([axis, target]) => ({ kind: 'overall', label: axis, axis, target })), { dimensions: [79.57, 47.67, 76.43] });
  assert.equal(checksHeading(read(['x', 79.5])), 'Dimension checks passed');
  assert.equal(checksHeading(read(['x', 100])), 'This size is not right yet');
  assert.equal(checksHeading(read(['x', 100], ['z', 76.43])), '1 of 2 sizes not right yet');
});

test('a prototype saves only the operations in the compiled solid and names omissions', async () => {
  const data = Buffer.alloc(134);
  data.writeUInt32LE(1, 80);
  const design = { ...cad, concept: true, operations: [
    ...cad.operations, { ...placed, kind: 'sphere', label: 'Left eye', radius: 1, optional: true },
  ] };
  const saved = validateDesign(design);
  assert.equal(saved.operations[2].optional, true);
  const result = await buildCadPreview(saved, [], async () => ({
    stl: data.toString('base64'), dimensions: [8, 8, 24], origin: [0, 0, 0], volume: 999, omittedOperations: [2],
  }));
  assert.deepEqual(result.omittedLabels, ['Left eye']);
  assert.deepEqual(result.design.operations, saved.operations.slice(0, 2));
  assert.equal(result.design.concept, true);
});
