import assert from 'node:assert/strict';
import test from 'node:test';
import { processBuild, readWorkspaceChat, removePhotos, startBuild } from '../subscription/workspace.js';
import { loadPhotos } from '../subscription/guided-steps.js';
import { aroundColor, bothUnits, knownSizes, nextFitTest, readFitTest, readLength, readMeasures, sizeLines, standOut, describeTime, estimatePrint, inches, measureSketch, readOptions } from '../src/guided.js';
import { designPrompt, turnInstructions, turnSchema } from '../src/spec.js';
import { hoseIdeas, hoseMeasures, hoseRequest } from '../e2e/guided-fixtures.mjs';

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
  const looks = [];
  const compiled = [];
  let count = 0;
  let current = { id: 'chat', updated: 1, selected: -1, versions: [], messages: [], ...chat };
  return {
    store, calls, looks, compiled, chat: () => current,
    async step(body, change = {}) {
      const queue = [];
      const enqueue = async (id, phase, attempt, step, wait) => { queue.push({ id, phase, attempt, step, wait }); };
      await startBuild(store, enqueue, { id: 'job' + ++count, chat: { ...current, ...change }, ...body, input: { description: 'x', ...body.input } });
      while (queue.length) {
        await processBuild(queue.shift(), {
          store, enqueue,
          call: async (_action, request) => { (request.stage === 'measure' ? looks : calls).push(request); const payload = answer(request, calls.length); return typeof payload.status === 'number' ? payload : { status: 200, payload }; },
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
const ideas = request => request?.stage === 'measure' ? { reply: 'A hose hook.', measures: [] } : readOptions(hoseIdeas);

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
  const hose = project({ answer: request => ['measure', 'options'].includes(request.stage) ? ideas(request) : request.stage === 'review' ? { review: [], unlisted: [] } : request.stage === 'plan' ? { plan: 'A plate and a hook.', components: ['Plate'], checks: [], requirements: ['A hook'] } : { reply: 'Here it is.', design } });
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

test('a part that was chosen from pictures is described in plain words, and nothing is left to set for printing', () => {
  const idea = { title: 'Wide hook', how: 'It hangs.', better: '', cost: '', ref: 'a'.repeat(64), asset: 'b'.repeat(64) };
  for (const input of [{ approved: idea }, { sizes: [{ name: 'Shelf', mm: 16 }] }, { fitResult: { room: 0.2 } }]) assert.match(turnInstructions({ advanced: true, stage: 'build', ...input }), /WORDS FOR THE USER/);
  assert.doesNotMatch(turnInstructions({ advanced: true, stage: 'build' }), /WORDS FOR THE USER/);
  assert.match(turnInstructions({ stage: 'plan', approved: idea }), /no requirements unless the user asked/);
});

test('ideas that were turned down are mentioned the next time', async () => {
  const hose = project({ answer: ideas });
  await hose.step({ step: 'options', input: { description: hoseRequest } });
  await hose.step({ step: 'options', input: { description: 'None of these. It has to hold two hoses.' } });
  assert.deepEqual(hose.calls[1].earlierIdeas.map(idea => idea.title), ['Wide hook', 'Round saddle', 'Shelf clamp']);
  assert.equal(hose.chat().brief.goal, hoseRequest);
});

test('an idea that cannot be drawn is asked for once more, and the good ones stay', async () => {
  const bad = { status: 422, payload: { error: 'The shape would not form.', code: 'invalid_geometry' } };
  const favorite = request => request.drawnIdeas ? readOptions({ reply: 'I would still pick Wide hook.', options: hoseIdeas.options.slice(0, 1) }) : { ...ideas(request), reply: 'I would pick Wide hook.' };
  const one = project({ answer: favorite, compile: (_design, _options, count) => count === 1 ? bad : undefined });
  const mended = await one.step({ step: 'options', input: { description: hoseRequest } });
  assert.deepEqual(mended.options.map(idea => idea.title).sort(), ['Round saddle', 'Shelf clamp', 'Wide hook']);
  assert.equal(mended.text, 'I would still pick Wide hook.');
  assert.equal(one.compiled.length, 4);
  assert.deepEqual(one.calls[1].drawnIdeas.map(idea => idea.title), ['Round saddle', 'Shelf clamp']);
  assert.deepEqual(one.calls[1].sketchFaults.map(fault => fault.title), ['Wide hook']);
  const asked = JSON.parse(designPrompt(one.calls[1])).problemsWithYourLastSketches;
  assert.match(asked.guidance, /only these again/);
  assert.equal(asked.alreadyDrawn.length, 2);
  // It fails again, or the second question does: the two good ones are shown, and nothing is said about the third.
  for (const again of [favorite, request => request.drawnIdeas ? { status: 504, payload: { error: 'Too long.', code: 'model_timeout' } } : favorite(request)]) {
    const two = project({ answer: again, compile: (_design, _options, count) => [1, 4].includes(count) ? bad : undefined });
    const reply = await two.step({ step: 'options', input: { description: hoseRequest } });
    assert.deepEqual(reply.options.map(idea => idea.title), ['Round saddle', 'Shelf clamp']);
    assert.doesNotMatch(reply.text, /Wide hook/);
    assert.equal(reply.issues, undefined);
    assert.equal(two.calls.length, 2);
  }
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
  // One-color parts as Bambu Studio slices them for this printer: grams, height in mm, minutes.
  for (const [grams, height, minutes] of [[50, 16, 78], [98, 117.4, 155], [48, 16, 73], [10.5, 88, 41], [11.4, 70, 40], [7.6, 9.2, 22]]) {
    const guess = estimatePrint({ volume: grams / 1.24 * 1000, area: 1e9, height });
    assert.equal(guess.grams, Math.round(grams));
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

test('the sizes that matter are asked for once, before the ideas, and go along with every later step', async () => {
  const hose = project({ answer: request => request.stage === 'measure' ? { reply: 'Two sizes first.', measures: readMeasures(hoseMeasures, 1) } : ideas() });
  const ruled = ['data:image/jpeg;base64,cnVsZWQ='];
  const asked = await hose.step({ step: 'options', input: { description: hoseRequest, images: [photo], ruled } });
  assert.equal(asked.text, 'Two sizes first.');
  assert.equal(asked.measuring, true);
  assert.equal(hose.calls.length, 0, 'No ideas are drawn before the sizes are known.');
  assert.deepEqual(hose.looks[0].ruled, ruled);
  assert.equal([...hose.store.files.keys()].some(path => path.startsWith('printlab/job-photos/')), false);
  const measures = hose.chat().brief.measures;
  assert.equal(measures.length, 3);
  assert.deepEqual(measures[0].from, { x: 20, y: 30 });
  measures[0].mm = 76.2;
  measures[1].skipped = true;
  measures[2].skipped = true;
  const reply = await hose.step({ step: 'options', input: { description: 'Here are the sizes.' } }, { brief: { ...hose.chat().brief, measures } });
  assert.equal(reply.options.length, 3);
  assert.equal(hose.looks.length, 1, 'It never asks twice.');
  const prompt = JSON.parse(designPrompt(hose.calls[0]));
  assert.equal(prompt.firstRequest, hoseRequest);
  assert.deepEqual(prompt.sizes.items.map(item => [item.name, item.mm, item.from, item.mustFit]), [['Stud width', 76.2, 'measured by the user', true], ['Coil size', 260, 'estimated', undefined], ['Hose thickness', 19, 'estimated', undefined]]);
});

test('what people write after looking at a tape measure is understood', () => {
  for (const [typed, unit, mm] of [['3 1/2', 'in', 88.9], ['3-1/2"', 'mm', 88.9], ['3½', 'in', 88.9], ['3.5 in', 'mm', 88.9], ['3,5', 'cm', 35], ['89', 'mm', 89], ['1/2', 'in', 12.7], ['2\' 4', 'in', 711.2], ['1 ft', 'in', 304.8], ['19mm', 'in', 19], ['.75', 'in', 19.05], ['5 3/8 inches', 'mm', 136.53]]) assert.equal(readLength(typed, unit), mm, typed);
  for (const typed of ['', 'about 3', '0', '1/0', '3 1', '-2', '9000 in', 'abc']) assert.equal(readLength(typed), null, typed);
});

test('a line on the photo is shown only where the AI is sure of it', () => {
  const [seen, outside, short] = readMeasures([
    { name: 'A', ask: 'How wide?', photo: 1, sure: true, from: { x: -5, y: 10 }, to: { x: 120, y: 10 }, guessMm: 40 },
    { name: 'B', ask: 'How tall?', photo: 4, sure: true, from: { x: 1, y: 1 }, to: { x: 9, y: 9 }, guessMm: -1 },
    { name: 'C', ask: 'How deep?', photo: 1, sure: true, from: { x: 1, y: 1 }, to: { x: 1, y: 1 }, guessMm: 1 },
  ], 2);
  assert.deepEqual([seen.from, seen.to], [{ x: 0, y: 10 }, { x: 100, y: 10 }]);
  assert.equal(outside.photo, 0);
  assert.equal(outside.from, undefined);
  assert.equal(outside.guessMm, null);
  assert.equal(short.from, undefined);
  assert.deepEqual(sizeLines([{ ...seen, mm: 50.8 }, { ...seen, skipped: true }]), ['A: 2 in (50.8 mm)', 'A: not measured, about 1 9/16 in (40 mm)']);
  assert.equal(knownSizes([outside]).length, 0);
});

const joint = { engine: 'cadquery', ...ideas().options[0].design, name: 'Hose hook fit test' };
const fitTest = { check: 'Push each one onto the stud.', variants: [{ number: 1, name: 'Tight', roomMm: 0.1 }, { number: 2, name: 'Middle', roomMm: 0.25 }, { number: 3, name: 'Loose', roomMm: 0.4 }] };
/** An approved project whose AI makes a fit test when asked, and a full part otherwise. */
async function approvedProject(test = fitTest) {
  const full = { ...joint, name: 'Hose hook' };
  const hose = project({ answer: request => ({
    measure: ideas, options: ideas,
    plan: () => ({ plan: 'A plate and a hook.', components: ['Plate'], checks: [], requirements: ['A hook'] }),
    build: () => request.fitting && !test ? { reply: 'Nothing has to fit closely here.', design: null, fitTest: null }
      : { reply: request.fitting ? 'Print this small test first.' : 'Here is the hook.', design: request.fitting ? { ...joint, summary: 'Test ' + hose.calls.length } : full, ...(request.fitting && !request.previous && { fitTest: test }) },
    review: () => ({ review: [], unlisted: [] }),
  }[request.stage](request)) });
  await hose.step({ step: 'options', input: { description: hoseRequest } });
  const idea = hose.chat().messages.at(-1).options[0];
  hose.approve = () => hose.step({ step: 'fit', input: { description: 'Yes' }, planning: { model: null, effort: null } }, { brief: { ...hose.chat().brief, approved: idea } });
  return hose;
}

test('after a yes comes a small test of the joint, and the full part gets the room that fits', async () => {
  const hose = await approvedProject();
  const shown = await hose.approve();
  assert.equal(shown.text, 'Print this small test first.');
  assert.deepEqual(shown.fit.variants.map(item => item.room), [0.1, 0.25, 0.4]);
  assert.ok(shown.print.minutes > 0);
  assert.equal(hose.chat().versions[0].test, true);
  assert.equal(hose.store.files.get(`printlab/versions/${hose.chat().versions[0].ref}.json`).data.needsReview, false, 'It can be downloaded right away.');
  const [build, review] = hose.calls.slice(1);
  assert.deepEqual([build.stage, review.stage], ['build', 'review'], 'A test needs no plan.');
  assert.match(turnInstructions(build), /small fit test first/);
  assert.ok(turnSchema(build).properties.fitTest);
  assert.match(turnInstructions(review), /not the full part/);
  assert.equal(review.requirements.length, 3);

  const part = await hose.step({ step: 'fitted', fit: { pick: 2, note: 'Holds well.' }, input: { description: 'Number 2 fits.' }, planning: { model: null, effort: null } });
  assert.equal(part.text, 'Here is the hook.');
  assert.equal(part.fit, undefined);
  const [plan, make] = hose.calls.slice(3);
  assert.deepEqual([plan.stage, make.stage], ['plan', 'build']);
  assert.equal(make.previous, null, 'The full part is not a change to the test.');
  assert.equal(turnSchema(make).properties.fitTest, undefined);
  const { fitResult } = JSON.parse(designPrompt(make));
  assert.deepEqual([fitResult.roomMm, fitResult.testedAs, fitResult.whatTheySaid], [0.25, 'Middle', 'Holds well.']);
  assert.deepEqual(hose.chat().versions.map(version => [version.test, version.parent]), [[true, -1], [undefined, -1]]);

  // A later change starts from the full part and still knows the room that fits.
  await hose.step({ input: { description: 'Make the hook wider.' } });
  const change = hose.calls.findLast(call => call.stage === 'build');
  assert.equal(change.previous.name, 'Hose hook');
  assert.equal(change.fitResult.room, 0.25);
  assert.equal(change.fitting, undefined);
});

test('a test where nothing fits is followed by one that goes on from there', async () => {
  const hose = await approvedProject();
  await hose.approve();
  const second = await hose.step({ step: 'fitted', fit: { pick: 'tight' }, input: { description: 'All too tight.' } });
  assert.deepEqual(second.fit.variants.map(item => item.room), [0.55, 0.7, 0.85]);
  assert.equal(second.fit.round, 2);
  const again = hose.calls.findLast(call => call.stage === 'build');
  assert.equal(again.previous.name, 'Hose hook fit test');
  assert.deepEqual(JSON.parse(designPrompt(again)).fitTest.variants[0], { number: 1, name: 'Tight', roomMm: 0.55 });
  assert.equal(hose.chat().versions.at(-1).test, true);
  await assert.rejects(hose.step({ step: 'fitted', fit: { pick: 7 }, input: { description: 'Seven.' } }), /which number/);
  await hose.step({ step: 'full', input: { description: 'Skip it.' } });
  assert.equal(hose.chat().versions.at(-1).test, undefined);
  assert.equal(hose.calls.findLast(call => call.stage === 'build').fitResult, undefined);
});

test('a part that has nothing to fit is built straight away', async () => {
  const hose = await approvedProject(null);
  const part = await hose.approve();
  assert.equal(part.text, 'Here is the hook.');
  assert.deepEqual(hose.calls.slice(1).map(call => [call.stage, Boolean(call.fitting)]), [['build', true], ['plan', false], ['build', false], ['review', false]]);
  assert.equal(hose.chat().versions[0].test, undefined);
  assert.equal(hose.chat().brief.fit, undefined);
});

test('the numbers of a test print run from tight to loose or are not used', () => {
  assert.equal(readFitTest(fitTest).round, 1);
  assert.equal(readFitTest({ ...fitTest, variants: [...fitTest.variants].reverse() }), null);
  assert.equal(readFitTest({ ...fitTest, variants: fitTest.variants.slice(0, 1) }), null);
  assert.equal(readFitTest({ ...fitTest, variants: fitTest.variants.map(item => ({ ...item, roomMm: 0.2 })) }), null);
  assert.deepEqual(nextFitTest(readFitTest(fitTest), 'loose').variants.map(item => item.room), [-0.35, -0.2, -0.05]);
});

test('the picture of an idea tells the part from what is around it', () => {
  const around = { name: 'Around it', hex: aroundColor };
  const hexes = colors => standOut({ colors }).colors?.map(({ hex }) => hex);
  assert.deepEqual(hexes([{ name: 'White', hex: '#ececec' }, around]), ['#e07b39', aroundColor]);
  assert.deepEqual(hexes([{ name: 'Blue', hex: '#1f5fd0' }, around]), ['#1f5fd0', aroundColor]);
  assert.deepEqual(hexes([{ name: 'White', hex: '#ffffff' }, { name: 'Black', hex: '#111111' }, around]), ['#ffffff', '#111111', aroundColor]);
  assert.equal(hexes(undefined), undefined);
});
