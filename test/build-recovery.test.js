import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverBuild, processBuild, startBuild, stopBuild } from '../subscription/workspace.js';

function setup() {
  const chatKey = 'printlab/chats/test-chat.json';
  const jobKey = 'printlab/jobs/test-job.json';
  const chat = { id: 'test-chat', updated: 1, pending: { id: 'test-job', phase: 'build', label: 'Preparing the CAD response' }, versions: [], selected: -1, messages: [], draft: 'Make a bean.' };
  const files = new Map([[chatKey, { data: chat, etag: 'a' }], [jobKey, {
    etag: 'b', data: { chatId: chat.id, phase: 'build', input: { description: chat.draft } },
  }]]);
  const store = {
    async read(path) { return structuredClone(files.get(path) ?? null); },
    async write(path, data, etag) {
      if (files.get(path)?.etag !== etag) return null;
      files.set(path, { data: structuredClone(data), etag: crypto.randomUUID() });
      return true;
    },
  };
  return { chat, chatKey, store };
}

test('an old stalled build resumes once and then unlocks the draft if it stalls again', async () => {
  const { chat, store, chatKey } = setup();
  const queued = [];
  const enqueue = (...args) => queued.push(args);
  const now = 360_005;
  assert.deepEqual(await recoverBuild(store, enqueue, chat, now - 10), chat);
  const recovered = await recoverBuild(store, enqueue, chat, now);
  assert.deepEqual(queued, [['test-job', 'build', 1, 0, 0]]);
  assert.equal(recovered.pending.attempt, 1);
  await processBuild({ id: 'test-job', phase: 'build' }, { store, enqueue, call: () => assert.fail('stale delivery started') });
  const unlocked = await recoverBuild(store, enqueue, (await store.read(chatKey)).data, now + 360_000);
  assert.equal(unlocked.pending, undefined);
  assert.equal(unlocked.draft, 'Make a bean.');
  assert.match(unlocked.buildError, /stalled/);
  assert.equal(queued.length, 1);
});

test('stopping a build preserves the draft and fences late replies from the worker', async () => {
  const { chat, store, chatKey } = setup();
  await processBuild({ id: 'test-job', phase: 'build' }, {
    store, enqueue: () => assert.fail('stopped job advanced'),
    call: async () => {
      await stopBuild(store, chat.id, chat.pending.id);
      return { status: 200, payload: { reply: 'Done.', design: null } };
    },
  });
  const saved = (await store.read(chatKey)).data;
  assert.equal(saved.pending, undefined);
  assert.equal(saved.draft, chat.draft);
  assert.deepEqual(saved.messages, []);
});

test('a failed recovery publish remains retriable on the next poll', async () => {
  const { chat, store, chatKey } = setup();
  const now = 360_005;
  await assert.rejects(() => recoverBuild(store, () => { throw new Error('Queue unavailable'); }, chat, now), /Queue unavailable/);
  const queued = [];
  await recoverBuild(store, (...args) => queued.push(args), (await store.read(chatKey)).data, now + 1);
  assert.deepEqual(queued, [['test-job', 'build', 1, 0, 0]]);
});

test('a delayed progress update cannot block or overwrite a completed build', async () => {
  const { store, chatKey } = setup();
  const write = store.write;
  let release;
  const delayProgress = new Promise(resolve => { release = resolve; });
  let pendingWrite;
  store.write = (path, data, etag) => {
    if (data.pending?.label === 'Preparing the CAD response') {
      pendingWrite = delayProgress.then(() => write(path, data, etag));
      return pendingWrite;
    }
    return write(path, data, etag);
  };
  await processBuild({ id: 'test-job', phase: 'build' }, {
    store, enqueue: () => assert.fail('discussion should finish'),
    call: async (_action, _input, progress) => {
      progress('replying');
      return { status: 200, payload: { reply: 'Could you confirm the size?', design: null } };
    },
  });
  release();
  assert.equal(await pendingWrite, null);
  assert.equal((await store.read(chatKey)).data.pending, undefined);
});

test('a timed-out revision retries with its original geometry and less context', async () => {
  const { chatKey, store } = setup();
  const jobKey = 'printlab/jobs/test-job.json';
  const job = await store.read(jobKey);
  const previous = { engine: 'cadquery', name: 'Subway' };
  const conversation = Array.from({ length: 8 }, (_, index) => ({ role: 'user', text: String(index) }));
  await store.write(jobKey, { ...job.data, input: { ...job.data.input, previous, conversation, effort: 'high' } }, job.etag);
  const queued = [];
  await processBuild({ id: 'test-job', phase: 'build' }, {
    store, enqueue: (...args) => queued.push(args),
    call: async () => ({ status: 504, payload: { code: 'model_timeout', error: 'Timed out' } }),
  });
  const retry = (await store.read(jobKey)).data.input;
  assert.deepEqual(retry.previous, previous);
  assert.deepEqual(retry.conversation, conversation.slice(-4));
  assert.equal(retry.effort, null);
  assert.deepEqual(queued, [['test-job', 'repair', 0, 1, 0]]);
  assert.equal((await store.read(chatKey)).data.draft, 'Make a bean.');
});

test('an unavailable revision base never starts an unrelated build', async () => {
  const { chat, store } = setup();
  await assert.rejects(() => startBuild(store, () => assert.fail('a job was queued'), {
    id: 'missing-base', chat: { ...chat, selected: 0, versions: [{ ref: 'a'.repeat(64) }] },
    input: { description: 'Make each car longer' },
  }), /unavailable model version selected/);
});

test('accepting a build saves its user message immediately and finishing appends only the reply', async () => {
  const { store } = setup();
  const chat = { id: 'echo-chat', updated: 10, selected: -1, versions: [], messages: [], draft: 'Make a small fixture.' };
  const jobId = 'echo-job';
  const body = { id: jobId, chat, input: { description: chat.draft, measurement: '30 mm wide' } };
  const enqueue = async () => {};
  const accepted = await startBuild(store, enqueue, body);
  const turn = { role: 'user', text: 'Make a small fixture.\nMeasurements: 30 mm wide', buildId: jobId };
  assert.deepEqual(accepted.messages, [turn]);
  assert.deepEqual((await startBuild(store, enqueue, body)).messages, [turn]);
  await processBuild({ id: jobId, phase: 'build' }, {
    store, enqueue,
    call: async () => ({ status: 200, payload: { reply: 'What height?', design: null } }),
  });
  const saved = (await store.read('printlab/chats/echo-chat.json')).data;
  assert.deepEqual(saved.messages.map(message => message.text), [turn.text, 'What height?']);
  assert.equal(saved.pending, undefined);
});
