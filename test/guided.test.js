import assert from 'node:assert/strict';
import test from 'node:test';
import { processBuild, readWorkspaceChat, removePhotos, startBuild } from '../subscription/workspace.js';
import { loadPhotos } from '../subscription/guided-steps.js';
import { aroundColor, bothUnits, describeTime, estimatePrint, inches, measureSketch, readOptions } from '../src/guided.js';
import { designPrompt, turnInstructions, turnSchema } from '../src/spec.js';
import { hoseIdeas, hoseRequest } from '../e2e/guided-fixtures.mjs';

const photo = 'data:image/jpeg;base64,aGVsbG8=';
const mesh = (count = 1) => { const bytes = Buffer.alloc(84 + count * 50); bytes.writeUInt32LE(count, 80); return bytes.toString('base64'); };

/** A project that goes through its steps the way the queue would take it, with scripted answers. */
export function project({ answer, compile, chat = {} }) {
  const files = new Map();
  const store = {
    files,
    async read(path) { const found = files.get(path); return found?.etag ? structuredClone(found) : null; },
    async remove(path) { files.delete(path); },
    async write(path, data, etag) {
      if (files.get(path)?.etag !== etag) return null;
      files.set(path, { data: structuredClone(data), etag: crypto.randomUUID() });
      return true;
    },
    async asset(path) { return files.get(path)?.bytes ? { stream: new Response(files.get(path).bytes).body } : null; },
    async writeAsset(path, bytes) { files.set(path, { bytes }); },
    async paths(prefix) { return { paths: [...files.keys()].filter(path => path.startsWith(prefix)), cursor: null }; },
  };
  const calls = [];
  const compiled = [];
  let count = 0;
  let current = { id: 'chat', updated: 1, selected: -1, versions: [], messages: [], ...chat };
  return {
    store, calls, compiled, chat: () => current,
    async step(body, change = {}) {
      const queue = [];
      const enqueue = async (id, phase, attempt, step, wait) => { queue.push({ id, phase, attempt, step, wait }); };
      await startBuild(store, enqueue, { id: 'job' + ++count, chat: { ...current, ...change }, ...body, input: { description: 'x', ...body.input } });
      while (queue.length) {
        await processBuild(queue.shift(), {
          store, enqueue,
          call: async (_action, request) => { calls.push(request); const payload = answer(request, calls.length); return typeof payload.status === 'number' ? payload : { status: 200, payload }; },
          compile: async (design, selected, options) => {
            compiled.push({ design, options });
            const asset = String(compiled.length).padStart(64, 'a');
            const result = compile?.(design, options, compiled.length) ?? { status: 200, payload: { stl: mesh(), dimensions: [10, 20, 30], origin: [0, 0, 0], volume: 6000, solidCount: 1, asset, pictured: true, failures: [], adjusted: [], omittedOperations: [], render: 'data:image/png;base64,aaaa' } };
            if (result.payload.asset) files.set(`printlab/assets/${asset}.png`, { bytes: Buffer.from('picture') });
            return result;
          },
        });
      }
      current = readWorkspaceChat((await store.read('printlab/chats/chat.json')).data);
      return current.messages.at(-1);
    },
  };
}
const ideas = () => readOptions(hoseIdeas);

test('three ideas are drawn, weighed and shown, and nothing is built', async () => {
  const hose = project({ answer: ideas });
  const reply = await hose.step({ step: 'options', input: { description: hoseRequest, images: [photo] } });
  assert.equal(reply.text, hoseIdeas.reply);
  assert.deepEqual(reply.options.map(idea => idea.title), ['Wide hook', 'Round saddle', 'Shelf clamp']);
  for (const idea of reply.options) {
    assert.match(idea.asset, /^a+\d$/);
    assert.ok(idea.minutes > 0 && idea.grams > 0);
    assert.equal(idea.guesses.length, 1);
    assert.equal(idea.design, undefined);
  }
  assert.equal(hose.chat().versions.length, 0);
  assert.equal(hose.calls.length, 1);
  assert.equal(hose.calls[0].stage, 'options');
  assert.deepEqual(hose.calls[0].images, [photo]);
  assert.ok(hose.compiled.every(({ options }) => options.view.length === 3 && options.tolerant));
  assert.equal(hose.chat().brief.goal, hoseRequest);
});

test('the build that follows a yes knows the first request, the picture and the photos', async () => {
  const design = { ...ideas().options[0].design, name: 'Hose hook' };
  const hose = project({ answer: request => request.stage === 'options' ? ideas() : request.stage === 'review' ? { review: [], unlisted: [] } : request.stage === 'plan' ? { plan: 'A plate and a hook.', components: ['Plate'], checks: [], requirements: ['A hook'] } : { reply: 'Here it is.', design } });
  await hose.step({ step: 'options', input: { description: hoseRequest, images: [photo] } });
  const [idea] = hose.chat().messages.at(-1).options;
  const reply = await hose.step({ planning: {}, input: { description: 'Build “Wide hook”.' } }, { brief: { ...hose.chat().brief, approved: { ...idea, change: 'A little wider.' } } });
  assert.equal(hose.chat().versions.length, 1);
  assert.equal(reply.version, 0);
  assert.equal(hose.chat().messages.at(-2).text, 'Build “Wide hook”.');
  const built = hose.calls.slice(1);
  assert.deepEqual(built.map(call => call.stage), ['plan', 'build', 'review']);
  for (const call of built) {
    assert.deepEqual(call.images, [photo]);
    assert.equal(call.approved.title, 'Wide hook');
    assert.equal(call.approvedPicture, 'data:image/png;base64,' + Buffer.from('picture').toString('base64'));
    assert.match(turnInstructions(call), /approvedIdea is what the user chose/);
  }
  const prompt = JSON.parse(designPrompt(built[0]));
  assert.equal(prompt.firstRequest, hoseRequest);
  assert.equal(prompt.approvedIdea.change, 'A little wider.');
  assert.equal(prompt.approvedIdea.sketch.operations.length, design.operations.length);
  // A later change starts from the finished part. The picture is no longer the goal.
  await hose.step({ input: { description: 'Make it red.' } });
  assert.equal(hose.calls.at(-1).approved, undefined);
  assert.equal(hose.calls.at(-1).approvedPicture, undefined);
});

test('ideas that were turned down are mentioned the next time', async () => {
  const hose = project({ answer: ideas });
  await hose.step({ step: 'options', input: { description: hoseRequest } });
  await hose.step({ step: 'options', input: { description: 'None of these. It has to hold two hoses.' } });
  assert.deepEqual(hose.calls[1].earlierIdeas.map(idea => idea.title), ['Wide hook', 'Round saddle', 'Shelf clamp']);
  assert.equal(hose.chat().brief.goal, hoseRequest);
});

test('a sketch that cannot be drawn costs one more try, and then the good ones are shown', async () => {
  const bad = { status: 422, payload: { error: 'The shape would not form.', code: 'invalid_geometry' } };
  const one = project({ answer: ideas, compile: (_design, _options, count) => count === 2 ? bad : undefined });
  assert.equal((await one.step({ step: 'options', input: { description: hoseRequest } })).options.length, 2);
  assert.equal(one.calls.length, 1);
  const two = project({ answer: ideas, compile: (_design, _options, count) => [1, 2].includes(count) ? bad : undefined });
  assert.equal((await two.step({ step: 'options', input: { description: hoseRequest } })).options.length, 3);
  assert.equal(two.calls.length, 2);
  assert.equal(two.calls[1].sketchFaults.length, 2);
  const all = project({ answer: ideas, compile: () => bad });
  const reply = await all.step({ step: 'options', input: { description: hoseRequest } });
  assert.equal(all.calls.length, 2);
  assert.equal(reply.options, undefined);
  assert.match(reply.issues[0], /could not be drawn/);
});

test('a question gets an answer instead of pictures', async () => {
  const hose = project({ answer: () => readOptions({ reply: 'PLA gets soft in a hot garage. PETG does not.', options: [] }) });
  const reply = await hose.step({ step: 'options', input: { description: 'Which plastic is good for a garage?' } });
  assert.match(reply.text, /PETG/);
  assert.equal(reply.issues, undefined);
});

test('photos stay with the project until somebody takes them out', async () => {
  const hose = project({ answer: ideas });
  await hose.step({ step: 'options', input: { description: hoseRequest, images: [photo] } });
  await hose.step({ step: 'options', input: { description: 'Something else', images: [photo] } });
  const { photos } = hose.chat().brief;
  assert.equal(photos.length, 1);
  assert.equal([...hose.store.files.keys()].filter(path => path.startsWith('printlab/project-photos/chat/')).length, 1);
  assert.deepEqual(hose.calls[1].images, [photo]);
  assert.equal((await removePhotos(hose.store, 'chat')).brief.photos, undefined);
  assert.deepEqual(await loadPhotos(hose.store, photos), []);
});

test('only what is printed is weighed, not the wall it hangs on', () => {
  const cube = (size, offset) => {
    const corner = index => [index & 1, index >> 1 & 1, index >> 2 & 1].map(value => value * size + offset);
    const faces = [[0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6], [0, 1, 4], [1, 5, 4], [2, 6, 3], [3, 6, 7], [0, 4, 2], [2, 4, 6], [1, 3, 5], [3, 7, 5]];
    return faces.flat().flatMap(corner);
  };
  const positions = new Float32Array([...cube(10, 0), ...cube(100, 50)]);
  const found = measureSketch({ colors: [{ hex: '#ff0000' }, { hex: aroundColor }] }, { positions, regions: [{ color: 1, triangles: 12 }, { color: 2, triangles: 12 }] });
  assert.deepEqual(found.size, [10, 10, 10]);
  assert.equal(found.grams, 1);
});

test('print estimates are close to real prints on this printer', () => {
  // Real one-color prints: 50 g took 78 minutes, 98 g 155, 48 g 73.
  for (const [grams, minutes] of [[50, 78], [98, 155], [48, 73]]) {
    const guess = estimatePrint({ volume: grams / 1.24 * 1000, area: 1e9 });
    assert.equal(guess.grams, grams);
    assert.ok(Math.abs(guess.minutes - minutes) <= minutes * 0.15, `${guess.minutes} for ${minutes}`);
  }
  assert.equal(describeTime(50), '50 min');
  assert.equal(describeTime(155), '2 h 30 min');
  assert.equal(describeTime(118), '2 h');
});

test('sizes read like a tape measure', () => {
  assert.equal(inches(34.925), '1 3/8 in');
  assert.equal(inches(25.4), '1 in');
  assert.equal(inches(12.7), '1/2 in');
  assert.equal(bothUnits(76.2), '3 in (76.2 mm)');
});

test('the ideas turn has its own strict form', () => {
  const schema = turnSchema({ stage: 'options', advanced: true });
  assert.deepEqual(schema.required, ['reply', 'options']);
  assert.ok(JSON.stringify(schema).length < 60_000);
});
