import assert from 'node:assert/strict';
import test from 'node:test';
import { processBuild, startBuild, stopBuild } from '../subscription/workspace.js';
import { loopLimits, newLoop, recordAttempt, repairIssues, describeOutcome } from '../src/build-loop.js';

const at = (x, y, z) => ({ x, y, z });
const box = (label, extra = {}) => ({ kind: 'box', label, action: 'add', optional: false, position: at(0, 0, 0), rotation: at(0, 0, 0), size: at(10, 10, 10), ...extra });
const design = (...labels) => ({ engine: 'cadquery', layout: 'single', name: 'Board', summary: 'A board.', needsReview: false, assumptions: [], operations: labels.map(label => box(label)) });
const triangle = () => { const bytes = Buffer.alloc(134); bytes.writeUInt32LE(1, 80); return bytes.toString('base64'); };
const solid = (extra = {}) => ({ status: 200, payload: { stl: triangle(), dimensions: [10, 10, 10], origin: [0, 0, 0], volume: 1000, solidCount: 1, asset: 'a'.repeat(64), render: 'data:image/png;base64,aaaa', failures: [], adjusted: [], omittedOperations: [], ...extra } });
const failure = (index, label) => ({ index, label, code: 'misplaced', error: `Operation ${index + 1} “${label}” did not change the solid.` });
const met = requirement => ({ requirement, status: 'met', evidence: 'Visible.', fix: '' });

/** Runs the whole job with a scripted model and compiler, the way the queue would. */
async function run({ answers, compiles, planning = false, onStep, input = { description: 'A board with a cup.' } }) {
  const files = new Map();
  const store = {
    async read(path) { return structuredClone(files.get(path) ?? null); },
    async remove(path) { files.delete(path); },
    async write(path, data, etag) {
      if (files.get(path)?.etag !== etag) return null;
      files.set(path, { data: structuredClone(data), etag: crypto.randomUUID() });
      return true;
    },
  };
  const queue = [];
  const seen = new Set();
  const enqueue = async (id, phase, attempt, step, wait) => {
    const key = [id, phase, attempt, step, wait].join(':');
    if (!seen.has(key)) { seen.add(key); queue.push({ id, phase, attempt, step, wait }); }
  };
  const calls = [];
  await startBuild(store, enqueue, {
    id: 'job', chat: { id: 'chat', updated: 1, selected: -1, versions: [], messages: [] }, input, ...(planning && { planning: {} }),
  });
  const read = async () => (await store.read('printlab/chats/chat.json')).data;
  for (let count = 0; queue.length; count++) {
    assert.ok(count < 80, 'the build never ended');
    const task = queue.shift();
    await onStep?.({ task, read, store, calls });
    await processBuild(task, {
      store, enqueue,
      call: async (_action, request, _progress, options) => {
        calls.push({ ...request, ticket: options.ticket });
        const answer = answers(request, calls.length);
        return typeof answer.status === 'number' ? answer : { status: 200, payload: answer };
      },
      compile: async (value, selected, options) => {
        assert.equal(options.tolerant, true);
        return compiles(value, options);
      },
    });
  }
  const chat = await read();
  return { chat, calls, reply: chat.messages.at(-1), store };
}

test('a failing detail is repaired over as many rounds as it takes, with every problem listed at once', async () => {
  let round = 0;
  const { chat, calls, reply } = await run({
    answers: request => request.stage === 'review' ? { review: [met('A cup')] } : { reply: 'Here is the board.', design: design('Base', 'Cup', 'Switch') },
    compiles: () => {
      round++;
      return solid({ failures: round === 1 ? [failure(1, 'Cup'), failure(2, 'Switch')] : round < 4 ? [failure(1, 'Cup')] : [] });
    },
  });
  assert.equal(round, 4);
  const repairs = calls.filter(call => call.repair);
  assert.equal(repairs.length, 3);
  assert.equal(repairs[0].repair.issues.length, 2);
  assert.match(repairs[2].repair.issues[0], /failed 3 times.*different way/);
  assert.equal(repairs[2].escalate, true);
  assert.equal(new Set(calls.map(call => call.ticket)).size, calls.length);
  assert.equal(reply.check.rounds, 4);
  assert.deepEqual(reply.check.missing, []);
  assert.equal(reply.issues, undefined);
  assert.equal(chat.versions.length, 1);
  assert.equal(chat.draft, '');
});

test('a detail that never works is left out, the rest is delivered and the build stops by itself', async () => {
  const { chat, calls, reply, store } = await run({
    answers: () => ({ reply: 'Here is the board.', design: design('Base', 'Cup') }),
    compiles: () => solid({ failures: [failure(1, 'Cup')] }),
  });
  assert.equal(calls.length, 1 + loopLimits.patience);
  assert.match(reply.text, /^“Cup” isn’t right yet\./);
  assert.deepEqual(reply.check.missing, [{ label: 'Cup', reason: 'It kept missing the surface.' }]);
  assert.equal(reply.check.about, 'Here is the board.');
  assert.equal(chat.versions.length, 1);
  const saved = (await store.read(`printlab/versions/${chat.versions[0].ref}.json`)).data;
  assert.deepEqual(saved.operations.map(operation => operation.label), ['Base']);
});

test('the finished shape is compared with the request and corrected until it matches', async () => {
  let reviews = 0;
  const { calls, reply } = await run({
    planning: true,
    answers: request => {
      if (request.stage === 'plan') return { plan: 'A board, then a cup.', requirements: ['A cup at the bottom left', 'Four switches'] };
      if (request.stage !== 'review') return { reply: 'Here is the board.', design: design('Base', 'Cup') };
      assert.deepEqual(request.requirements, ['A cup at the bottom left', 'Four switches']);
      assert.deepEqual(request.built.dimensions, [10, 10, 10]);
      return { review: [met('A cup at the bottom left'), reviews++ ? met('Four switches') : { requirement: 'Four switches', status: 'missing', evidence: 'No slots are visible.', fix: 'Add four slots at y -20.' }] };
    },
    compiles: () => solid(),
  });
  assert.equal(reviews, 2);
  assert.match(calls.find(call => call.repair).repair.issues[0], /Four switches.*missing.*Add four slots at y -20/);
  assert.equal(reply.check.pictured, true);
  assert.deepEqual(reply.check.items.map(item => item.status), ['met', 'met']);
  assert.equal(reply.text, 'Here is the board.');
});

test('a reviewer that is never satisfied cannot keep a build running', async () => {
  const { calls, reply } = await run({
    answers: request => request.stage === 'review' ? { review: [{ requirement: 'A cup', status: 'wrong', evidence: 'The handle is on the wrong side.', fix: 'Mirror it.' }] } : { reply: 'Here.', design: design('Base', 'Cup') },
    compiles: () => solid(),
  });
  assert.ok(calls.filter(call => call.stage === 'review').length <= loopLimits.reviews);
  assert.match(reply.text, /^“A cup” isn’t right yet\..*Everything else is in the model\./);
  assert.ok(Number.isInteger(reply.version));
});

test('a timeout or an unusable answer costs one round and not the build', async () => {
  let turn = 0;
  const { reply } = await run({
    answers: request => {
      if (request.stage === 'review') return { review: [met('A cup')] };
      turn++;
      if (turn === 1) return { status: 504, payload: { code: 'model_timeout', error: 'Timed out.' } };
      if (turn === 2) return { status: 422, payload: { code: 'invalid_design_output', error: 'Bad numbers.' } };
      return { reply: 'Here is the board.', design: design('Base') };
    },
    compiles: () => solid(),
  });
  assert.equal(turn, 3);
  assert.equal(reply.check.missing.length, 0);
  assert.equal(reply.check.rounds, 3);
});

test('a plan limit in the middle keeps the best model made so far', async () => {
  let turn = 0;
  const { reply, chat } = await run({
    answers: () => ++turn === 1 ? { reply: 'Here is the board.', design: design('Base', 'Cup') } : { status: 429, payload: { code: 'usage_limit', error: 'Limit.' } },
    compiles: () => solid({ failures: [failure(1, 'Cup')] }),
  });
  assert.match(reply.text, /plan reached its limit/);
  assert.equal(chat.versions.length, 1);
});

test('a long answer is waited for across several deliveries without starting it twice', async () => {
  let polls = 0;
  const { calls, reply } = await run({
    answers: request => {
      if (request.stage === 'review') return { review: [met('A cup')] };
      return ++polls < 3 ? { status: 202 } : { reply: 'Here is the board.', design: design('Base') };
    },
    compiles: () => solid(),
  });
  assert.equal(new Set(calls.filter(call => call.stage === 'build').map(call => call.ticket)).size, 1);
  assert.equal(reply.check.rounds, 1);
});

test('stopping a build hands over the best model instead of nothing', async () => {
  let stopped;
  const { reply, chat } = await run({
    answers: () => ({ reply: 'Here is the board.', design: design('Base', 'Cup') }),
    compiles: () => solid({ failures: [failure(1, 'Cup')] }),
    onStep: async ({ task, store }) => {
      if (task.step === 3 && !stopped) stopped = await stopBuild(store, 'chat', 'job');
    },
  });
  assert.ok(stopped);
  assert.match(reply.text, /You stopped the build there/);
  assert.equal(chat.versions.length, 1);
  assert.equal(chat.pending, undefined);
});

test('an edit that makes the model much worse is undone before the next try', async () => {
  let turn = 0;
  const { calls } = await run({
    answers: request => request.stage === 'review' ? { review: [met('A cup')] } : { reply: 'Here.', design: ++turn === 2 ? design('Base', 'Wrecked') : design('Base', 'Cup') },
    compiles: value => value.operations[1].label === 'Wrecked' ? solid({ failures: ['a', 'b', 'c', 'd'].map(label => failure(1, label)) })
      : solid({ failures: turn < 3 ? [failure(1, 'Cup')] : [] }),
  });
  assert.equal(calls.filter(call => call.repair)[1].repair.candidate.operations[1].label, 'Cup');
});

test('the loop counts only real progress', () => {
  const problem = { key: 'Cup', weight: 10, text: 'x'.repeat(2000) };
  let loop = newLoop(0);
  const first = recordAttempt(loop, [problem, { ...problem, key: 'Dice' }], { now: 1 });
  assert.equal(first.best, true);
  const second = recordAttempt(first.loop, [problem], { now: 2 });
  assert.equal(second.loop.sinceBest, 0);
  loop = recordAttempt(second.loop, [problem], { now: 3 }).loop;
  assert.equal(loop.sinceBest, 1);
  assert.equal(recordAttempt(loop, [problem], { now: 46 * 60_000 }).stop, 'time');
  assert.ok(repairIssues([problem], loop)[0].length <= 900);
});

test('a model that needs longer than one pass goes on by itself, without another AI turn', async () => {
  const passes = [];
  const labels = [];
  const { chat, calls, reply } = await run({
    answers: request => request.stage === 'review' ? { review: [met('All numbers')] } : { reply: 'Here is the board.', design: design('Base', 'Numbers') },
    onStep: async ({ read }) => labels.push((await read()).pending.label),
    compiles: (_value, options) => {
      passes.push(options.lastPass);
      return passes.length < 4 ? { status: 202, payload: { code: 'unfinished', ...(passes.length > 1 && { done: passes.length, total: 9 }) } } : solid();
    },
  });
  assert.deepEqual(passes, [false, false, false, false]);
  assert.equal(calls.filter(call => call.stage !== 'review').length, 1);
  assert.ok(labels.includes('Building the details · 2 of 9'));
  assert.deepEqual(reply.check.missing, []);
  assert.equal(chat.versions.length, 1);
});

test('a detail that takes too long goes back to the AI by name, and the last pass takes what there is', async () => {
  let compiled = 0;
  const { calls, reply, chat } = await run({
    answers: request => request.stage === 'review' ? { review: [met('A cup')] } : { reply: 'Here is the board.', design: design('Base', 'Cup') },
    compiles: (_value, { lastPass }) => {
      compiled++;
      if (compiled > 8) return solid();
      assert.equal(lastPass, compiled === 8);
      return lastPass ? solid({ failures: [{ index: 1, label: 'Cup', code: 'slow', error: 'Operation 2 “Cup” takes too long to build.' }] }) : { status: 202, payload: { code: 'unfinished' } };
    },
  });
  assert.match(calls.find(call => call.repair).repair.issues[0], /“Cup” takes too long/);
  assert.deepEqual(reply.check.missing, []);
  assert.equal(chat.versions.length, 1);
});

test('the reply names details added from the photo and keeps the unasked ones aside', () => {
  const done = describeOutcome({ reply: 'Cut the slots.', loop: newLoop(), review: [{ requirement: 'Slots', status: 'met', evidence: '' }], added: 2, unasked: [{ detail: 'Two screw heads', where: 'corners' }] });
  assert.match(done.text, /^Cut the slots\.\n\nI also added 2 details from your photo/);
  assert.equal(done.check.unasked[0].detail, 'Two screw heads');
});

test('a color nobody can see in the shape is named for printing and never repaired', async () => {
  const { calls, reply } = await run({
    planning: true,
    answers: request => {
      if (request.stage === 'plan') return { plan: 'A tee.', requirements: ['The name is on the stem', 'The tee is white and the name is green'] };
      if (request.stage === 'review') return { review: [met('The name is on the stem'), { requirement: 'The tee is white and the name is green', status: 'unseen', evidence: 'The shape holds no color.', fix: '' }] };
      return { reply: 'Here is the tee.', design: design('Tee', 'Name') };
    },
    compiles: () => solid(),
  });
  assert.equal(calls.filter(call => call.repair).length, 0);
  assert.deepEqual(reply.check.missing, []);
  assert.equal(reply.text, 'Here is the tee.\n\nNot part of the shape, so still to set when you print: The tee is white and the name is green.');
});

test('a builder that explains twice why something cannot be done is believed, and its reason is kept', async () => {
  const wrong = { requirement: 'The name glows', status: 'missing', evidence: 'It does not glow.', fix: 'Make it glow.' };
  const { calls, reply, chat } = await run({
    answers: request => request.stage === 'review' ? { review: [wrong] }
      : request.repair ? { reply: 'A shape cannot glow.', design: null } : { reply: 'Here is the tee.', design: design('Tee', 'Name') },
    compiles: () => solid(),
  });
  const repairs = calls.filter(call => call.repair);
  assert.equal(repairs.length, loopLimits.declines);
  assert.match(repairs[1].repair.issues[0], /said: “A shape cannot glow\.”/);
  assert.ok(repairs[1].repair.issues.every(issue => issue.length <= 900));
  assert.match(repairs[1].repair.issues[1], /The name glows/);
  assert.equal(repairs[1].escalate, true);
  assert.equal(reply.check.stop, 'declined');
  assert.equal(reply.check.why, 'A shape cannot glow.');
  assert.match(reply.text, /^“The name glows” isn’t right yet\. I stopped because I found no way/);
  assert.equal(chat.versions.length, 1);
});

test('one answer in words does not end a repair that can still be made', async () => {
  let turn = 0;
  let reviews = 0;
  const { reply } = await run({
    answers: request => {
      if (request.stage === 'review') return { review: [reviews++ ? met('A cup') : { requirement: 'A cup', status: 'missing', evidence: 'No cup.', fix: 'Add it.' }] };
      return request.repair && ++turn === 1 ? { reply: 'The cup is there.', design: null } : { reply: 'Here is the board.', design: design('Base', 'Cup') };
    },
    compiles: () => solid(),
  });
  assert.equal(turn, 2);
  assert.deepEqual(reply.check.missing, []);
  assert.equal(reply.check.why, undefined);
});
