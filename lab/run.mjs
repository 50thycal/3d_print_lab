import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { cases } from './cases.mjs';

const run = promisify(execFile);
const [name, folder = `/tmp/printlab-lab/${name}`] = process.argv.slice(2);
const root = resolve(process.env.PRINTLAB_ROOT ?? new URL('..', import.meta.url).pathname);
const load = path => import(pathToFileURL(join(root, path)).href);
const spec = await load('src/spec.js');
const { readDesignInput } = await load('src/design-input.js');
const { startBuild, processBuild } = await load('subscription/workspace.js');
const current = existsSync(join(root, 'src/build-loop.js'));
await mkdir(folder, { recursive: true });

const files = new Map();
const store = {
  read: async path => structuredClone(files.get(path) ?? null),
  remove: async path => { files.delete(path); },
  write: async (path, data, etag) => {
    if (files.get(path)?.etag !== etag) return null;
    files.set(path, { data: structuredClone(data), etag: crypto.randomUUID() });
    return true;
  },
};
const queue = [];
const enqueue = async (id, phase, attempt = 0, step = 0, wait = 0) => { queue.push({ id, phase, attempt, step, wait }); };
const log = [];
const note = entry => { log.push(entry); console.log(JSON.stringify(entry)); };

let turn = 0;
async function call(_action, request) {
  const input = readDesignInput(request);
  const number = String(++turn).padStart(2, '0');
  const images = [];
  for (const [index, image] of [...(input.stage === 'review' ? [input.render] : []), ...spec.referencePhotos(input)].entries()) {
    const path = join(folder, `${number}.image-${index + 1}.png`);
    await writeFile(path, Buffer.from(image.split(',')[1], 'base64'));
    images.push(path);
  }
  const schema = spec.turnSchema ? spec.turnSchema(input) : input.stage === 'plan' ? spec.planSchema : spec.cadPatchBase(input) ? spec.patchChatSchema : spec.cadBuildChatSchema;
  const instructions = input.stage === 'plan' ? spec.planningInstructions : spec.turnInstructions(input);
  const prompt = JSON.parse(spec.designPrompt(input));
  await writeFile(join(folder, `${number}.tmp`), JSON.stringify({ turn: number, stage: input.stage, repair: Boolean(input.repair), images, instructions, prompt, answerSchema: schema }, null, 1));
  await rename(join(folder, `${number}.tmp`), join(folder, `${number}.prompt.json`));
  note({ turn: number, asks: input.repair ? 'repair' : input.stage, issues: input.repair?.issues });
  const answer = join(folder, `${number}.answer.json`);
  while (!existsSync(answer)) await delay(500);
  await delay(300);
  let raw;
  try { raw = JSON.parse(await readFile(answer, 'utf8')); }
  catch { return { status: 502, payload: { code: 'invalid_design_output', error: 'ChatGPT returned incomplete CAD data. Try a smaller group of parts.' } }; }
  const model = 'stand-in';
  if (input.stage === 'plan') return { status: 200, payload: { plan: String(raw.plan).slice(0, 2000), components: spec.readPlanComponents(raw.components), checks: spec.readDimensionChecks(raw.checks), requirements: spec.readRequirements?.(raw.requirements), model } };
  if (input.stage === 'review') return { status: 200, payload: { review: spec.readReview(raw), model } };
  try { return { status: 200, payload: { ...spec.finishChatTurn(raw, input, { salvage: true }), model } }; }
  catch (error) { return { status: 422, payload: { error: String(error.message).slice(0, 300), code: 'invalid_design_output', model } }; }
}

let compiles = 0;
async function compile(design, _selected, { tolerant = false } = {}) {
  const base = join(folder, `cad-${String(++compiles).padStart(2, '0')}`);
  await writeFile(base + '.design.json', JSON.stringify(design));
  const began = Date.now();
  await run(process.env.PRINTLAB_PYTHON ?? 'python3', [join(root, 'subscription/build-cad.py'), base + '.design.json', base + '.json', '', ...(tolerant ? ['tolerant'] : [])], { timeout: 145_000 });
  const result = JSON.parse(await readFile(base + '.json', 'utf8'));
  if (tolerant && result.status === 200) result.payload.render = 'data:image/png;base64,' + (await readFile(base + '.png')).toString('base64');
  result.payload.asset = 'a'.repeat(64);
  note({ compile: compiles, seconds: (Date.now() - began) / 1000, status: result.status, error: result.payload.error, failures: result.payload.failures?.map(failure => failure.error), adjusted: result.payload.adjusted?.length, operations: design.operations.length });
  return result;
}

const { photo, previous, ...input } = cases[name];
if (photo) input.images = ['data:image/png;base64,' + (await readFile(new URL(photo, import.meta.url))).toString('base64')];
console.info = () => {};
const chat = { id: 'chat', updated: 1, selected: previous ? 0 : -1, versions: previous ? [{ design: previous, parent: -1 }] : [], messages: [] };
await startBuild(store, enqueue, { id: 'job', chat, input, planning: {} });
while (queue.length) await processBuild(queue.shift(), { store, enqueue, call, compile });
const saved = (await store.read('printlab/chats/chat.json')).data;
const reply = saved.messages.at(-1);
const result = { name, version: current ? 'new' : 'old', delivered: Number.isInteger(reply.version), missing: reply.check?.missing, turns: turn, compiles, reply };
await writeFile(join(folder, 'done.json'), JSON.stringify(result, null, 1));
await writeFile(join(folder, 'log.json'), JSON.stringify(log, null, 1));
console.log('DONE', JSON.stringify(result));
