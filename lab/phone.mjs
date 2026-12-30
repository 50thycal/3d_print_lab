// Walks the phone screen through every state of a background build and saves a picture of each one.
// Add PRINTLAB_SCENE=marks to walk only through pointing at the model.
// PRINTLAB_PYTHON=... PRINTLAB_CHROMIUM=... node lab/phone.mjs [output folder]   (after `vite build`)
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { handleSubscriptionHttp } from '../api/subscription.js';
import { handleWorkspace } from '../api/workspace.js';
import { processBuild } from '../subscription/workspace.js';
import * as spec from '../src/spec.js';
import { readDesignInput } from '../src/design-input.js';
import { cases } from './cases.mjs';

const run = promisify(execFile);
const out = resolve(process.argv[2] ?? '/tmp/printlab-phone');
await mkdir(out, { recursive: true });
const secret = 'printlab-lab-owner-secret-only-local';
const recorded = await Promise.all([1, 2, 3, 4, 5].map(async number => JSON.parse(await readFile(new URL(`recorded/flight-board-${number}.json`, import.meta.url)))));
const records = new Map();
const assets = new Map();
const store = {
  read: async path => structuredClone(records.get(path) ?? null),
  remove: async path => { records.delete(path); },
  write: async (path, data, etag) => {
    if (records.get(path)?.etag !== etag) return null;
    records.set(path, { data: structuredClone(data), etag: crypto.randomUUID() });
    return true;
  },
  paths: async prefix => ({ paths: [...records.keys()].filter(path => path.startsWith(prefix)), cursor: null }),
  asset: async path => assets.has(path) ? { stream: new Response(assets.get(path)).body } : null,
};
const queue = [];
const enqueue = async (id, phase, attempt = 0, step = 0, wait = 0) => { queue.push({ id, phase, attempt, step, wait }); };

const solids = new Map();
async function compile(design, selected, { tolerant = false } = {}) {
  const key = JSON.stringify([design, selected ?? null, tolerant]);
  if (!solids.has(key)) solids.set(key, (async () => {
    const folder = await mkdtemp(join(tmpdir(), 'printlab-phone-'));
    await writeFile(join(folder, 'in.json'), JSON.stringify(design));
    await run(process.env.PRINTLAB_PYTHON ?? 'python3', ['subscription/build-cad.py', join(folder, 'in.json'), join(folder, 'out.json'), selected == null ? '' : String(selected), ...(tolerant ? ['tolerant'] : [])]);
    const result = JSON.parse(await readFile(join(folder, 'out.json'), 'utf8'));
    if (result.status === 200 && tolerant) result.payload.render = 'data:image/png;base64,' + (await readFile(join(folder, 'out.png'))).toString('base64');
    if (result.status === 200 && selected == null) {
      const asset = String(solids.size).padStart(64, '0');
      result.payload.asset = asset;
      assets.set(`printlab/assets/${asset}.step`, await readFile(join(folder, 'out.step')));
      assets.set(`printlab/assets/${asset}.stl`, await readFile(join(folder, 'out.stl')));
      if (tolerant) { assets.set(`printlab/assets/${asset}.png`, await readFile(join(folder, 'out.png'))); result.payload.pictured = true; }
      assets.set(`printlab/assets/${asset}.preview.json`, JSON.stringify(result.payload));
    }
    return result;
  })());
  return structuredClone(await solids.get(key));
}

let scene = 'recorded';
let turn = 0;
const impossible = { kind: 'extrude', action: 'cut', label: 'Compass rose', optional: false, position: { x: 60, y: -30, z: 5 }, rotation: { x: 0, y: 0, z: 0 }, depth: 2, cornerRadius: 0, smooth: false, holes: [],
  profile: { closed: true, start: { x: 0, y: 0 }, segments: [[10, 10], [10, 0], [0, 10]].map(([x, y]) => ({ via: null, to: { x, y } })) } };
const cupSlot = { ...impossible, label: 'Cup slot', profile: { closed: true, start: { x: -5, y: -5 }, segments: [[5, -5], [5, 5], [-5, 5]].map(([x, y]) => ({ via: null, to: { x, y } })) } };
const asked = [];
let marksRound = 0;
async function call(action, request) {
  if (action === 'status') return { status: 200, payload: { connected: true, models: [] } };
  const input = readDesignInput(request);
  if (scene === 'limit') return { status: 429, payload: { code: 'usage_limit', error: 'Your ChatGPT plan limit is reached. Try again after it resets.' } };
  if (scene === 'marks') {
    asked.push(input);
    if (input.stage === 'plan') return { status: 200, payload: { plan: 'Cut the slots.', components: ['Slots'], checks: [], requirements: ['The existing features are kept'], model: 'planner' } };
    if (input.stage === 'review') {
      const items = input.requirements.map(requirement => ({ requirement, status: 'met', evidence: 'It is there.', fix: '' }));
      const unlisted = ++marksRound === 1 ? [{ detail: 'A small warning triangle under the tilt slot', where: 'x 0, y -20', wanted: true }] : [{ detail: 'A curved arrow around the dial', where: 'x 20, y 10', wanted: true }, { detail: 'Two screw heads in the corners', where: 'x 50, y 40', wanted: false }];
      return { status: 200, payload: { review: items, unlisted, model: 'planner' } };
    }
    const operation = { ...cupSlot, label: input.repair ? 'Warning triangle' : 'Cup slot', position: { ...(input.marks?.[0]?.at ?? { x: 0, y: 0 }), z: 6, ...(input.repair && { x: 0, y: -20 }) } };
    return { status: 200, payload: { ...spec.finishChatTurn({ reply: 'I cut the slots you marked.', choices: [], checks: [], design: { engine: 'cad-patch', summary: 'Cuts the slots.', layout: null, needsReview: false, assumptions: [], edits: [{ action: 'append', operation }] } }, input, { salvage: true }), model: 'builder' } };
  }
  if (input.stage === 'plan') return { status: 200, payload: { ...recorded[0], components: spec.readPlanComponents(recorded[0].components), checks: [], requirements: spec.readRequirements(recorded[0].requirements), model: 'planner' } };
  if (scene === 'recorded') {
    const raw = structuredClone(recorded[++turn]);
    if (input.stage === 'review') return { status: 200, payload: { review: spec.readReview(raw), model: 'planner' } };
    return { status: 200, payload: { ...spec.finishChatTurn(raw, input, { salvage: true }), model: 'builder' } };
  }
  if (input.stage === 'review') return { status: 200, payload: { review: [], model: 'planner' } };
  const edit = { action: input.repair ? 'replace' : 'append', operation: impossible, ...(input.repair && { operationIndex: input.repair.candidate.operations.length }) };
  return { status: 200, payload: { ...spec.finishChatTurn({ reply: 'I added a compass rose beside the sliders.', choices: [], checks: [], design: { engine: 'cad-patch', summary: 'Adds a compass rose.', layout: null, needsReview: false, assumptions: [], edits: [edit] } }, input, { salvage: true }), model: 'builder' } };
}

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const temporary = await mkdtemp(join(tmpdir(), 'printlab-phone-tls-'));
const [key, cert] = [join(temporary, 'key.pem'), join(temporary, 'cert.pem')];
await run('openssl', ['req', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048', '-subj', '/CN=localhost', '-keyout', key, '-out', cert]);
const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (request, response) => {
  const { pathname } = new URL(request.url, 'https://localhost');
  if (pathname.startsWith('/api/')) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (chunks.length) request.body = JSON.parse(Buffer.concat(chunks).toString());
    response.status = status => { response.statusCode = status; return response; };
    response.json = payload => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(payload)); return response; };
    return pathname === '/api/workspace' ? handleWorkspace(request, response, { secret, store, enqueue })
      : handleSubscriptionHttp(request, response, { secret, call, compile, cloud: true });
  }
  try { response.writeHead(200, { 'Content-Type': types[extname(pathname)] ?? (pathname === '/' ? 'text/html' : 'application/octet-stream') }).end(await readFile(join('dist', pathname === '/' ? 'index.html' : pathname))); }
  catch { response.writeHead(404).end(); }
}).listen(0, '127.0.0.1');
await once(server, 'listening');

records.set('printlab/chats/flight.json', { etag: '1', data: { id: 'flight', title: 'Flight Board', updated: Date.now(), selected: 0, versions: [{ design: cases['flight-board'].previous, parent: -1 }],
  messages: [{ role: 'user', text: 'Make me a flight board with four gauges and three dice.' }, { role: 'assistant', text: 'Here is your flight board with four gauges, a throttle and three dice.', version: 0, model: 'builder' }] } });

const browser = await chromium.launch({ executablePath: process.env.PRINTLAB_CHROMIUM, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
page.setDefaultTimeout(15_000);
const problems = [];
page.on('pageerror', error => problems.push(String(error)));
let shot = 0;
const snap = async name => { await page.waitForTimeout(350); await page.screenshot({ path: join(out, `${String(++shot).padStart(2, '0')}-${name}.png`) }); };
const view = name => page.locator(`[data-page-link="${name}"]`).click();
const settle = async () => { await page.reload(); await page.waitForFunction(() => document.getElementById('open-settings').classList.contains('connected')); await view('chat'); await page.waitForTimeout(500); };

try {
  await page.goto('https://127.0.0.1:' + server.address().port);
  await page.locator('#open-settings').click();
  await snap('sign-in');
  await page.locator('#use-owner-code').click();
  await page.locator('#owner-code').fill(secret);
  await page.getByRole('button', { name: 'Unlock this browser' }).click();
  await page.waitForFunction(() => document.getElementById('open-settings').classList.contains('connected'));
  await snap('signed-in');
  await page.locator('button[data-close="settings"]').click();
  await view('library');
  await page.locator('#project-list').getByText('Flight Board').first().click();
  await snap('opening');
  await page.waitForFunction(() => document.getElementById('chat-project').textContent.includes('Flight Board'), null, { timeout: 60_000 });
  await view('chat');
  await snap('before');
  const step = async () => { const task = queue.shift(); await processBuild(task, { store, enqueue, call, compile }); return task.phase; };
  const markScene = async () => {
    scene = 'marks';
    await view('preview');
    await page.waitForFunction(() => !document.getElementById('mark-bar').hidden, null, { timeout: 60_000 });
    await page.waitForTimeout(1500);
    await page.locator('#mark-start').click();
    await snap('mark-start');
    const box = await page.locator('#viewport').boundingBox();
    const at = (x, y) => [box.x + box.width * x, box.y + box.height * y];
    const touch = await page.context().newCDPSession(page);
    const drag = async (...paths) => {
      const points = index => paths.map((path, id) => ({ id, x: path[index][0], y: path[index][1] }));
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(0) });
      for (let index = 1; index < paths[0].length; index++) await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(index) });
    };
    const lift = () => touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.touchscreen.tap(...at(0.02, 0.03));
    if (await page.locator('#mark-dialog').isVisible()) throw new Error('A tap beside the model opened a note.');
    await page.touchscreen.tap(...at(0.5, 0.5));
    await page.locator('#mark-dialog').waitFor();
    await snap('mark-tap');
    if (await page.locator('#mark-note').inputValue()) throw new Error('The tap on the model also pressed a button in the note.');
    await page.locator('#mark-starters button').first().click();
    await page.keyboard.type('a slot shaped like a cup, handle on the right');
    const photo = await page.evaluate(() => { const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = 300; canvas.getContext('2d').fillRect(50, 50, 200, 200); return canvas.toDataURL('image/png').split(',')[1]; });
    await page.getByRole('button', { name: 'Must fit a piece…' }).click();
    await page.keyboard.type('13 x 12');
    if (await page.locator('#mark-note').inputValue() !== 'Missing here: a slot shaped like a cup, handle on the right. It has to fit a piece of this size in mm: 13 x 12') throw new Error('The size did not join the note.');
    await page.locator('#mark-photo').setInputFiles({ name: 'close-up.png', mimeType: 'image/png', buffer: Buffer.from(photo, 'base64') });
    await page.locator('#mark-photo-preview').waitFor();
    await snap('mark-note');
    await page.getByRole('button', { name: 'Save', exact: true }).last().click();
    await drag([at(0.3, 0.55), at(0.35, 0.6), at(0.45, 0.68)]);
    await snap('mark-area-drawing');
    await lift();
    await page.locator('#mark-dialog').waitFor();
    await page.locator('#mark-note').fill('Make this area deeper');
    await page.getByRole('button', { name: 'Save', exact: true }).last().click();
    await snap('mark-list');
    const pin = () => page.locator('.mark-pin').first().getAttribute('style');
    const before = await pin();
    await drag([at(0.3, 0.6), at(0.3, 0.5), at(0.3, 0.4)], [at(0.7, 0.6), at(0.7, 0.5), at(0.7, 0.4)]);
    await lift();
    if (await page.locator('#mark-dialog').isVisible()) throw new Error('Turning with two fingers opened a note.');
    if (await pin() === before) throw new Error('Two fingers did not turn the model.');
    await snap('mark-turned');
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('.mark-pin').length === 2, null, { timeout: 60_000 });
    await view('chat');
    await snap('mark-chat');
    await view('preview');
    await page.locator('#mark-send').click();
    await page.locator('#pending-reply').waitFor();
    while (!queue.length) await page.waitForTimeout(50);
    await snap('mark-sent');
    while (queue.length) await step();
    await settle();
    await snap('mark-done');
    await page.locator('.check-details summary').last().click();
    await snap('mark-done-details');
    await view('preview');
    await page.waitForTimeout(1500);
    if (await page.locator('.mark-pin').count()) throw new Error('Finished marks are still showing.');
    await page.locator('#features summary').first().click();
    await page.locator('#feature-list summary').nth(1).click();
    await page.locator('.feature-change').nth(1).click();
    await snap('mark-by-name');
    await page.locator('[data-close="mark-dialog"]').click();
    const [plan] = asked;
    console.log(JSON.stringify({ marks: plan.marks, photos: plan.images.length, stages: asked.map(input => input.stage), requirements: asked.at(-1).requirements }, null, 1));
  };
  if (process.env.PRINTLAB_SCENE === 'marks') {
    await markScene();
  } else {
  const send = async text => { await page.evaluate(() => { document.getElementById('ideas-first').checked = false; }); await page.locator('#description').fill(text); await page.locator('#generate').click(); await page.locator('#pending-reply').waitFor(); while (!queue.length) await page.waitForTimeout(50); };
  await send(cases['flight-board'].description);
  await snap('sent');
  let round = 1;
  let last;
  while (queue.length) {
    const upcoming = queue[0].phase;
    if (upcoming === last) { await step(); continue; } // A repeated delivery is ignored.
    last = upcoming;
    if (upcoming === 'repair') round += 1;
    await settle();
    await snap(`round-${round}-${upcoming}`);
    if (upcoming === 'repair') {
      await page.locator('#chat-build-details').click();
      await snap(`round-${round}-status`);
      await page.locator('[data-close="build-dialog"]').click();
    }
    await step();
  }
  await settle();
  await snap('finished');
  await page.locator('.check-details summary').last().click();
  await page.locator('.check-details').last().scrollIntoViewIfNeeded();
  await snap('finished-details');
  await view('preview');
  await page.waitForTimeout(2500);
  await snap('finished-preview');

  scene = 'partial';
  await view('chat');
  await send('Add a compass rose next to the sliders.');
  while (queue.length) await step();
  await settle();
  await snap('partial');
  await page.locator('.check-details summary').last().click();
  await snap('partial-details');
  await page.getByRole('button', { name: 'Keep going' }).click();
  await page.locator('#pending-reply').waitFor();
  await snap('keep-going');
  while (!queue.length) await page.waitForTimeout(50);
  await step(); await step(); await step();
  await settle();
  await page.locator('#chat-build-details').click();
  await snap('stop-dialog');
  await page.locator('#stop-build').click();
  await page.waitForTimeout(800);
  await snap('stopped');
  queue.length = 0;

  scene = 'limit';
  await settle();
  await send('Make the board 20 mm wider.');
  while (queue.length) await step();
  await settle();
  await snap('limit');
  await markScene();
  }
  console.log('Saved', shot, 'pictures in', out, problems.length ? 'Page errors: ' + problems.join('; ') : 'No page errors.');
} catch (error) {
  await snap('stuck');
  console.error(await page.locator('#form-status').textContent(), problems.join('; '));
  throw error;
} finally {
  await browser.close();
  server.close();
}
