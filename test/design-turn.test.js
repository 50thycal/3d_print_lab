import assert from 'node:assert/strict';
import test from 'node:test';
import { runDesignTurn } from '../src/design-turn.js';
import { buildModel } from '../src/geometry.js';

const vec = ([x, y, z]) => ({ x, y, z });
const box = (label, action, size, center) => ({
  label, kind: 'box', action, size: vec(size), center: vec(center), rotation: vec([0, 0, 0]),
});
const joiner = {
  name: '2×4 T adapter', summary: 'Three blind rectangular sockets.', needsReview: false, assumptions: [],
  features: [
    box('Crossbar', 'add', [190, 100, 49.2], [0, 0, 24.6]),
    box('Branch', 'add', [100, 50, 49.2], [0, 73, 24.6]),
    box('Left socket', 'cut', [43, 90, 39.2], [-74.5, 0, 24.6]),
    box('Right socket', 'cut', [43, 90, 39.2], [74.5, 0, 24.6]),
    box('Branch socket', 'cut', [90, 43, 39.2], [0, 77.5, 24.6]),
  ],
};
function socket(label, direction, center) {
  return { kind: 'socket', label, direction, mouth: vec(center), width: 90, height: 39.2, depth: 42 };
}
const checks = [
  { kind: 'overall', label: 'Overall span', axis: 'x', target: 190 },
  socket('Left socket', '-x', [-95, 0, 24.6]),
  socket('Right socket', '+x', [95, 0, 24.6]),
  socket('Branch socket', '+y', [0, 98, 24.6]),
];
const build = (design, targets) => buildModel(design, undefined, targets);
const input = { description: 'Make a three-socket T adapter. Openings are 90 by 39.2 mm, each 42 mm deep.', previous: joiner };
const answer = (design, targets = checks) => ({ reply: 'Here is the adapter.', model: 'mock-sol', design, checks: targets });
const wrongDepth = structuredClone(joiner);
wrongDepth.features[4].size.y += 5;

test('measures all three socket openings and insertion depths from the final solid', async () => {
  const result = await build(joiner, checks);
  assert.deepEqual(result.dimensionReport.map(row => row.actual), ['190 mm', ...Array(3).fill('90 × 39.2 × 42 mm')]);
  assert.ok(result.dimensionReport.every(row => row.issue === null));

  const narrowed = structuredClone(joiner);
  narrowed.features.push(box('Obstruction', 'add', [20, 5, 10], [39, 75, 10]));
  const obstructed = await build(narrowed, checks);
  assert.match(obstructed.dimensionReport[3].issue, /obstructed/);

  const closed = structuredClone(joiner);
  closed.features.push(box('Cover', 'add', [10, 1, 23], [0, 97.5, 34.6]));
  const covered = await build(closed, checks);
  assert.ok(covered.dimensionReport[3].issue);

  const duplicates = await build(joiner, [checks[1], socket('Same cavity', '-x', [-95, 5, 24.6])]);
  assert.match(duplicates.dimensionReport[1].issue, /same opening/);
});

test('repairs a wrong socket depth once and measures the replacement against the original targets', async () => {
  const received = [];
  const progressMessages = [];
  const result = await runDesignTurn(input, {
    build, progress: message => progressMessages.push(message),
    generate: async value => {
      received.push(value);
      return value.repair ? answer(joiner, []) : answer(wrongDepth);
    },
  });
  assert.equal(received.length, 2);
  assert.deepEqual(received[1].repair.checks, checks);
  assert.deepEqual(received[1].repair.candidate, wrongDepth);
  assert.match(received[1].repair.issues[0], /Branch socket.*expected 90 × 39.2 × 42 mm, measured 90 × 39.2 × 44.5 mm/);
  assert.match(progressMessages[1], /Round 2 · fixing Branch socket/);
  assert.equal(result.repaired, true);
  assert.equal(result.candidate.dimensionReport.length, 4);
});

test('a mismatch that never improves stops by itself and is named in the reply', async () => {
  let calls = 0;
  const result = await runDesignTurn(input, {
    build, progress: () => {},
    generate: async () => {
      calls++;
      return answer(wrongDepth, calls === 1 ? checks : []);
    },
  });
  assert.equal(calls, 4);
  assert.match(result.reply.reply, /Not right yet: Branch socket/);
  assert.match(result.check.missing[0].reason, /44.5 mm/);
  assert.equal(result.candidate.dimensionReport.length, 4);
});

test('a design that never forms a solid leaves the previous model in place', async () => {
  const result = await runDesignTurn(input, { build: () => { throw new Error('No solid.'); }, progress: () => {}, generate: async () => answer(wrongDepth) });
  assert.equal(result.candidate, undefined);
  assert.match(result.reply.reply, /previous model/);
  assert.deepEqual(result.issues, ['No solid.']);
});

test('a conversation-only reply does not build geometry or call the repair route', async () => {
  const result = await runDesignTurn(input, {
    build: () => assert.fail('Unexpected geometry build'), progress: () => {},
    generate: async value => {
      assert.equal(value.repair, undefined);
      return { reply: 'Which socket size are you using?', design: null };
    },
  });
  assert.equal(result.candidate, undefined);
  assert.match(result.reply.reply, /socket size/);
});
