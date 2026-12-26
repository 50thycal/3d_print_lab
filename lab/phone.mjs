// Walks the phone screen through every state of a background build and saves a picture of each one.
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
async function call(action, request) {
  if (action === 'status') return { status: 200, payload: { connected: true, models: [] } };
  const input = readDesignInput(request);
  if (scene === 'limit') return { status: 429, payload: { code: 'usage_limit', error: 'Your ChatGPT plan limit is reached. Try again after it resets.' } };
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
  const send = async text => { await page.locator('#description').fill(text); await page.locator('#generate').click(); await page.locator('#pending-reply').waitFor(); while (!queue.length) await page.waitForTimeout(50); };
  await send(cases['flight-board'].description);
  await snap('sent');
  const step = async () => { const task = queue.shift(); await processBuild(task, { store, enqueue, call, compile }); return task.phase; };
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
  console.log('Saved', shot, 'pictures in', out, problems.length ? 'Page errors: ' + problems.join('; ') : 'No page errors.');
} catch (error) {
  await snap('stuck');
  console.error(await page.locator('#form-status').textContent(), problems.join('; '));
  throw error;
} finally {
  await browser.close();
  server.close();
}
