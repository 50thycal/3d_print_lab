import assert from 'node:assert/strict';
import test from 'node:test';
import { handleSource } from '../api/source.js';
import { handleSubscription } from '../subscription/access.js';
import { processBuild, startBuild } from '../subscription/workspace.js';
import { applyCadPatch } from '../src/cad-spec.js';
import { designPrompt, turnInstructions, turnSchema, validateDesign } from '../src/spec.js';
import { readDesignInput } from '../src/design-input.js';
import { featuresNear } from '../src/marks.js';
import { checkFile, importDesign, introduce, partChoices, scaleChoices, uploadModel } from '../src/model-upload.js';

const at = (x, y, z) => ({ x, y, z });
const source = 'c'.repeat(64);
const info = { id: source, format: 'stl', triangles: 5000, size: [60, 40, 20], exact: false, separate: false, objects: [{ name: 'Boat', size: [60, 40, 20], triangles: 5000, repairs: { holes: 2 } }] };
const file = () => validateDesign(importDesign(info, 'my_boat.stl'));
const tab = { kind: 'box', label: 'Tab', action: 'add', optional: false, position: at(30, 0, 2), rotation: at(0, 0, 0), size: at(10, 10, 4) };
const patch = (...edits) => ({ engine: 'cad-patch', summary: 'Adds a tab.', layout: null, needsReview: false, assumptions: [], outdatedAssumptions: [], edits });

test('an uploaded file is operation 1, and only later operations can change', () => {
  const base = file();
  assert.equal(base.name, 'my boat');
  assert.equal(base.operations[0].source, source);
  const changed = validateDesign(applyCadPatch(base, patch({ action: 'append', operation: { kind: 'stretch', label: 'Longer', axis: 'x', at: 4, amount: 20 } }, { action: 'append', operation: tab })));
  assert.deepEqual(changed.operations.map(({ kind }) => kind), ['import', 'stretch', 'box']);
  assert.deepEqual(changed.operations[0], base.operations[0]);
  for (const edit of [{ action: 'remove', operationIndex: 1 }, { action: 'replace', operationIndex: 1, operation: tab }]) {
    assert.throws(() => applyCadPatch(base, patch(edit)), /uploaded file/);
  }
  const wrong = operation => assert.throws(() => validateDesign({ ...base, operations: [...base.operations, operation] }));
  wrong(base.operations[0]);
  wrong({ kind: 'resize', label: 'Gone', factor: at(0, 1, 1) });
  wrong({ kind: 'split', label: 'Apart', axis: 'w', at: 0, amount: 5 });
  assert.throws(() => validateDesign({ ...base, operations: [{ ...base.operations[0], source: '../secret' }] }));
  assert.throws(() => validateDesign({ ...base, operations: [tab, { kind: 'mirror', label: 'Mirror', axis: 'x' }] }), 'Whole-model changes are only for uploaded files.');
});

test('the AI is told about the file only when there is one', () => {
  const build = { description: 'Add a tab', images: [], previous: file(), advanced: true, stage: 'build', requirements: [] };
  const plain = { ...build, previous: validateDesign({ ...file(), operations: [tab] }) };
  assert.match(turnInstructions(build), /must not redraw, replace or remove it/);
  assert.match(turnInstructions({ ...build, stage: 'plan' }), /everything else in the uploaded model is unchanged/);
  assert.match(turnInstructions({ ...build, stage: 'review', built: { design: file() } }), /new in this version are blue/);
  assert.match(JSON.stringify(turnSchema(build)), /stretch/);
  assert.doesNotMatch(turnInstructions(plain) + turnInstructions({ ...plain, stage: 'plan' }), /uploaded/);
  assert.doesNotMatch(JSON.stringify(turnSchema(plain)), /stretch/);
  const prompt = JSON.parse(designPrompt({ ...build, guide: { picture: '', facts: ['Flat face at z 20.'] } }));
  assert.deepEqual(prompt.measuredModel, ['Flat face at z 20.']);
});

test('a marked spot on an uploaded file is passed on, and only features that are still in place are named', () => {
  const later = { ...tab, label: 'Later tab' };
  const design = validateDesign({ ...file(), operations: [...file().operations, tab, { kind: 'turn', label: 'Turned', rotation: at(90, 0, 0) }, later] });
  assert.deepEqual(featuresNear(design, at(30, 0, 2)).map(({ label }) => label), ['Later tab']);
  assert.deepEqual(featuresNear(file(), at(30, 0, 2)), []);
  const guide = { picture: 'data:image/png;base64,aaaa', facts: ['Flat face at z 20.'] };
  const input = readDesignInput({ description: 'Change it', previous: file(), advanced: true, stage: 'build', guide, marks: [{ note: 'Close this hole', at: at(10, 5, 20), facing: '+z' }] });
  const prompt = JSON.parse(designPrompt(input));
  assert.equal(prompt.markedSpots.spots[0].note, 'Close this hole');
  assert.deepEqual(prompt.measuredModel, guide.facts);
  assert.match(turnInstructions(input), /photo numbers count only those/);
});

test('units and parts are only asked about when the file leaves them open', () => {
  assert.equal(scaleChoices([60, 40, 20]).unsure, false);
  const inches = scaleChoices([2.4, 1.6, 0.8]);
  assert.deepEqual([inches.unsure, inches.suggested], [true, 25.4]);
  assert.match(inches.choices.find(({ scale }) => scale === 25.4).label, /61 × 40\.6 × 20\.3 mm/);
  assert.equal(scaleChoices([0.06, 0.04, 0.02]).suggested, 1000);
  assert.equal(scaleChoices([900, 100, 100]).unsure, true);
  assert.equal(partChoices(info).unsure, false);
  const two = { ...info, objects: [info.objects[0], { ...info.objects[0], name: 'Lid' }] };
  assert.equal(partChoices(two).unsure, false);
  assert.equal(partChoices({ ...two, separate: true }).unsure, true);
  assert.deepEqual(importDesign({ ...two, separate: true }, 'parts.zip', { part: '1' }).operations[0].objects, [1]);
  const said = introduce(info, { dimensions: [60, 40, 20], solidCount: 1 }, 'my_boat.stl');
  assert.match(said.text, /^my boat is open\. It’s 60 × 40 × 20 mm, in one piece\./);
  assert.match(said.about.join(' '), /closed 2 gaps/);
});

test('a file that cannot be opened is refused before it is sent, with what to do instead', () => {
  assert.throws(() => checkFile({ name: 'part.f3d', size: 10 }), /Fusion file\. Download the STL/);
  assert.throws(() => checkFile({ name: 'part.stl', size: 0 }), /empty/);
  assert.throws(() => checkFile({ name: 'part.stl', size: 200e6 }), /up to 100 MB/);
});

test('a file is sent in parts once, and a dropped part is sent again', async t => {
  const bytes = new Uint8Array(9 * 1024 * 1024).fill(7);
  const received = new Map();
  let drop = true;
  let stored = false;
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const part = new URL(url, 'https://x').searchParams.get('part');
    if (part !== null) {
      if (part === '1' && drop) { drop = false; throw new TypeError('network'); }
      received.set(Number(part), body.byteLength);
      return Response.json({ received: Number(part) });
    }
    if (!JSON.parse(body).parts && !stored) return Response.json({ code: 'missing_upload' }, { status: 404 });
    stored = true;
    return Response.json(info);
  });
  const model = new File([bytes], 'boat.stl');
  const seen = [];
  const result = await uploadModel(model, { onProgress: share => seen.push(share) });
  assert.match(result.id, /^[a-f0-9]{64}$/);
  assert.equal(received.size, 3);
  assert.equal([...received.values()].reduce((sum, size) => sum + size, 0), bytes.length);
  assert.deepEqual([seen[0], seen.at(-1)], [0, null]);
  received.clear();
  await uploadModel(model);
  assert.equal(received.size, 0, 'A known file is not sent again.');
});

test('only the owner can upload, and only in parts that fit', async () => {
  const secret = 'a-test-owner-code-that-is-long';
  const unlocked = await handleSubscription({ method: 'POST', headers: { host: 'lab.test', origin: 'https://lab.test', 'content-type': 'application/json' }, body: { action: 'unlock', code: secret } }, { secret });
  const cookie = unlocked.setCookie[0].split(';')[0];
  const written = new Map();
  const ask = async ({ url = '/api/source', headers = {}, body, method = 'POST' }) => {
    const answer = {};
    const response = { setHeader() {}, status(status) { answer.status = status; return this; }, json(data) { answer.data = data; } };
    await handleSource({ url, method, body, headers: { host: 'lab.test', origin: 'https://lab.test', cookie, 'content-type': 'application/octet-stream', ...headers } }, response,
      { secret, store: { writeAsset: async (path, bytes) => { written.set(path, bytes.length); } }, inspect: async request => ({ status: 200, payload: { asked: request } }) });
    return answer;
  };
  const part = `/api/source?id=${source}&part=0`;
  assert.equal((await ask({ url: part, body: Buffer.alloc(10), headers: { cookie: '' } })).status, 401);
  assert.equal((await ask({ url: part, body: Buffer.alloc(10), headers: { origin: 'https://evil.test' } })).status, 403);
  assert.equal((await ask({ url: '/api/source?id=../x&part=0', body: Buffer.alloc(10) })).status, 400);
  assert.equal((await ask({ url: `/api/source?id=${source}&part=30`, body: Buffer.alloc(10) })).status, 400);
  assert.equal((await ask({ url: part, body: Buffer.alloc(5e6) })).status, 413);
  assert.equal(written.size, 0);
  assert.equal((await ask({ url: part, body: Buffer.alloc(10) })).status, 200);
  assert.deepEqual([...written.keys()], [`printlab/uploads/${source}.part-0`]);
  const json = { 'content-type': 'application/json' };
  assert.equal((await ask({ body: { id: source, name: 'a.stl', parts: 31 }, headers: json })).status, 400);
  assert.deepEqual((await ask({ body: { id: source, name: 'a.stl', parts: 1 }, headers: json })).data.asked, { id: source, name: 'a.stl', parts: 1 });
});

test('every turn about an uploaded file gets the measurements of the model it changes', async () => {
  const picture = 'data:image/png;base64,aaaa';
  const files = new Map();
  const [before, after] = ['1'.repeat(64), '2'.repeat(64)];
  const guides = { [before]: 'Before', [after]: 'After' };
  const store = {
    read: async path => structuredClone(files.get(path) ?? null),
    remove: async path => { files.delete(path); },
    write: async (path, data, etag) => { if (files.get(path)?.etag !== etag) return null; files.set(path, { data: structuredClone(data), etag: crypto.randomUUID() }); return true; },
    asset: async path => {
      const [, id, kind] = path.match(/([a-f0-9]{64})\.(.+)$/) ?? [];
      if (!guides[id]) return null;
      return kind.endsWith('png') ? { stream: new Response(Buffer.from('aaaa', 'base64')).body } : { stream: new Response(JSON.stringify({ landmarks: [guides[id]] })).body };
    },
  };
  const queue = [];
  const enqueue = async (id, phase, attempt = 0, step = 0, wait = 0) => { queue.push({ id, phase, attempt, step, wait }); };
  const version = { design: file(), parent: -1, asset: before };
  await startBuild(store, enqueue, { id: 'job', chat: { id: 'chat', updated: 1, selected: 0, versions: [version], messages: [] }, input: { description: 'Add a tab', previous: file(), advanced: true }, planning: {} });
  const calls = [];
  const stl = Buffer.alloc(134); stl.writeUInt32LE(1, 80);
  while (queue.length) {
    assert.ok(calls.length < 20);
    await processBuild(queue.shift(), {
      store, enqueue,
      call: async (_action, request) => {
        calls.push(request);
        if (request.stage === 'review') return { status: 200, payload: { review: [{ requirement: 'A tab', status: calls.length < 5 ? 'missing' : 'met', evidence: 'Seen.', fix: 'Move it.' }] } };
        if (request.stage === 'plan') return { status: 200, payload: { reply: 'Plan', action: 'build', components: [], checks: [], requirements: ['A tab'] } };
        return { status: 200, payload: { reply: 'Added a tab.', choices: [], checks: [], design: validateDesign({ ...file(), operations: [...file().operations, { ...tab, size: at(10, 10, 4 + calls.length) }] }) } };
      },
      compile: async () => ({ status: 200, payload: { stl: stl.toString('base64'), dimensions: [65, 40, 20], origin: [0, 0, 0], volume: 1000, solidCount: 1, asset: after, imported: true, render: picture, views: ['top'], change: ['Material added'], keptSurface: 0.98, failures: [], adjusted: [], omittedOperations: [] } }),
    });
  }
  const seen = calls.map(({ stage, repair, guide }) => [repair ? 'repair' : stage, guide?.facts[0]]);
  assert.deepEqual(seen.slice(0, 4), [['plan', 'Before'], ['build', 'Before'], ['review', 'Before'], ['repair', 'After']]);
  assert.deepEqual(calls.find(({ stage }) => stage === 'review').built.change, ['Material added']);
  const chat = files.get('printlab/chats/chat.json').data;
  assert.equal(chat.messages.at(-1).check.kept, 0.98);
});

test('a first answer without a change is sent back once, and a question still reaches the user', async () => {
  const run = async answers => {
    const files = new Map();
    const store = {
      read: async path => structuredClone(files.get(path) ?? null),
      remove: async path => { files.delete(path); },
      write: async (path, data, etag) => { if (files.get(path)?.etag !== etag) return null; files.set(path, { data: structuredClone(data), etag: crypto.randomUUID() }); return true; },
      asset: async () => null,
    };
    const queue = [];
    const enqueue = async (id, phase, attempt = 0, step = 0, wait = 0) => { queue.push({ id, phase, attempt, step, wait }); };
    const version = { design: file(), parent: -1, asset: '1'.repeat(64) };
    await startBuild(store, enqueue, { id: 'job', chat: { id: 'chat', updated: 1, selected: 0, versions: [version], messages: [] }, input: { description: 'Add a tab', previous: file(), advanced: true }, planning: {} });
    const builds = [];
    const stl = Buffer.alloc(134); stl.writeUInt32LE(1, 80);
    const [components, ...replies] = answers;
    while (queue.length) {
      await processBuild(queue.shift(), {
        store, enqueue,
        call: async (_action, request) => {
          if (request.stage === 'review') return { status: 200, payload: { review: [{ requirement: 'A tab', status: 'met', evidence: 'Seen.', fix: '' }] } };
          if (request.stage === 'plan') return { status: 200, payload: { reply: 'Plan', action: 'build', components, checks: [], requirements: ['A tab'] } };
          builds.push(request);
          const words = replies[builds.length - 1];
          return { status: 200, payload: { reply: words ?? 'Added a tab.', choices: [], checks: [], design: words ? null : validateDesign({ ...file(), operations: [...file().operations, tab] }) } };
        },
        compile: async () => ({ status: 200, payload: { stl: stl.toString('base64'), dimensions: [65, 40, 20], origin: [0, 0, 0], volume: 1000, solidCount: 1, asset: '2'.repeat(64), imported: true, failures: [], adjusted: [], omittedOperations: [] } }),
      });
    }
    return { builds, chat: files.get('printlab/chats/chat.json').data };
  };
  const pushed = await run([['Tab'], 'I could not access the mesh.']);
  assert.equal(pushed.builds.length, 2);
  assert.match(pushed.builds[1].repair.issues[0], /could not access the mesh.*Return the change now/s);
  assert.equal(pushed.chat.versions.length, 2);
  const asked = await run([['Tab'], 'Which side is the front?', 'Which side is the front?']);
  assert.equal(asked.builds.length, 2);
  assert.equal(asked.chat.versions.length, 1);
  assert.match(asked.chat.messages.at(-1).text, /Which side is the front/);
  assert.equal((await run([[], 'It is 65 mm long.'])).builds.length, 1, 'A plain question is answered at once.');
});
