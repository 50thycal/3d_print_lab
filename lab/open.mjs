// Times what a tap feels like on a phone: node lab/open.mjs <dist folder> <pictures folder>
// Every request waits as long as the live app does, and the processor is slowed to a phone's pace.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const run = promisify(execFile);
const root = resolve(process.argv[2] ?? '.');
const out = resolve(process.argv[3] ?? 'lab/pictures');
const load = path => import(pathToFileURL(join(root, path)));
const { handleWorkspace } = await load('api/workspace.js');
const { handleSubscriptionHttp } = await load('api/subscription.js');
const secret = 'printlab-lab-local-owner-secret';
const roundTrip = Number(process.env.PRINTLAB_LATENCY ?? 350);
const rebuildTime = Number(process.env.PRINTLAB_REBUILD ?? 8000);
await mkdir(out, { recursive: true });
const wait = time => new Promise(done => setTimeout(done, time));

const records = new Map();
const assets = new Map();
const store = {
  async read(path) { return structuredClone(records.get(path) ?? null); },
  async remove(path) { records.delete(path); },
  async write(path, data, etag) {
    if (records.get(path)?.etag !== etag) return null;
    records.set(path, { data: structuredClone(data), etag: crypto.randomUUID() });
    return true;
  },
  async paths(prefix) { return { paths: [...records.keys()].filter(path => path.startsWith(prefix)), cursor: null }; },
  async asset(path) { return assets.has(path) ? { stream: new Response(assets.get(path)).body } : null; },
};

// One real model built with the real kernel, so size and drawing cost are honest.
const work = await mkdtemp(join(tmpdir(), 'printlab-open-'));
const designFile = process.env.PRINTLAB_DESIGN ?? resolve('lab/chapel.json');
const design = JSON.parse(await readFile(designFile, 'utf8'));
await run(process.env.PRINTLAB_PYTHON ?? 'python3', ['subscription/build-cad.py', designFile, join(work, 'built.json')], { env: { ...process.env, PRINTLAB_CAD_FONT: resolve('subscription/fonts/DejaVuSans-Bold-Latin.ttf') } });
const compiled = JSON.parse(await readFile(join(work, 'built.json'), 'utf8'));
const hash = text => createHash('sha256').update(text).digest('hex');
let rebuilds = 0;
for (let index = 0; index < 20; index++) {
  const versions = [1, 2].map(number => {
    const own = { ...design, name: `${design.name} ${index}.${number}` };
    const ref = hash(JSON.stringify(own));
    records.set(`printlab/versions/${ref}.json`, { etag: 'v', data: own });
    return { ref, name: own.name, parent: number - 2, asset: hash(`file ${index}.${number}`) };
  });
  assets.set(`printlab/assets/${versions[1].asset}.preview.json`, JSON.stringify(compiled.payload));
  const messages = versions.map((_, version) => ({ role: 'assistant', text: `Here is version ${version + 1}.`, version }));
  records.set(`printlab/chats/p${index}.json`, { etag: 'c', data: { id: 'p' + index, title: `Project ${index}`, updated: 1_790_000_000_000 - index * 1000, selected: 1, versions, messages } });
}

const compile = async value => {
  rebuilds++;
  await wait(rebuildTime);
  const asset = hash('rebuilt' + value.name);
  assets.set(`printlab/assets/${asset}.preview.json`, JSON.stringify(compiled.payload));
  return { status: 200, payload: { ...compiled.payload, asset } };
};
const call = async () => { await wait(1500); return { status: 200, payload: { connected: true, models: [] } }; };
const [key, cert] = [join(work, 'key.pem'), join(work, 'cert.pem')];
await run('openssl', ['req', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048', '-subj', '/CN=localhost', '-keyout', key, '-out', cert]);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (request, response) => {
  const { pathname } = new URL(request.url, 'https://localhost');
  if (pathname.startsWith('/api/')) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (chunks.length) request.body = JSON.parse(Buffer.concat(chunks).toString());
    await wait(roundTrip);
    response.status = status => { response.statusCode = status; return response; };
    response.json = payload => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(payload)); return response; };
    return pathname === '/api/workspace' ? handleWorkspace(request, response, { secret, store, enqueue: async () => {} })
      : handleSubscriptionHttp(request, response, { secret, call, compile, cloud: true });
  }
  try { response.writeHead(200, { 'Content-Type': types[extname(pathname)] ?? (pathname === '/' ? 'text/html' : 'application/octet-stream') }).end(await readFile(join(root, 'dist', pathname === '/' ? 'index.html' : pathname))); }
  catch { response.writeHead(404).end(); }
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const site = 'https://127.0.0.1:' + server.address().port;

const profile = join(work, 'profile');
const context = await chromium.launchPersistentContext(profile, { executablePath: process.env.PRINTLAB_CHROMIUM, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
const page = context.pages()[0] ?? await context.newPage();
page.setDefaultTimeout(60_000);
const problems = [];
page.on('pageerror', error => problems.push(String(error)));
const slow = await context.newCDPSession(page);
const results = {};
const measure = async (name, condition, argument) => {
  const from = Date.now();
  await page.waitForFunction(condition, argument, { polling: 'raf' });
  results[name] = Date.now() - from;
};
const snap = name => page.screenshot({ path: join(out, name + '.png') });
const view = name => page.locator(`[data-page-link="${name}"]`).tap();
const project = number => page.locator('.project-open').filter({ hasText: new RegExp(`^Project ${number}(?!\\d)`) });
// The part of the screen the person can see changed.
const watch = () => page.evaluate(() => { window.before = document.elementsFromPoint(195, 300)[0].closest('[data-page]').dataset.page + document.querySelectorAll('.opening').length; });
const reacted = () => { const visible = [...document.querySelectorAll('[data-page]')].find(node => !node.hidden).dataset.page + document.querySelectorAll('.opening').length; return visible !== window.before; };
const shown = () => /\d/.test(document.getElementById('model-dimensions').textContent) && document.getElementById('viewer-message').hidden;
const titled = name => document.getElementById('chat-project').textContent === name && !document.querySelector('[data-page="chat"]').hidden;

try {
  await page.goto(site);
  await page.locator('#open-settings').click();
  await page.locator('#use-owner-code').click();
  await page.locator('#owner-code').fill(secret);
  await page.getByRole('button', { name: 'Unlock this browser' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.project-open').length === 20);
  await page.waitForTimeout(4000);
  await slow.send('Emulation.setCPUThrottlingRate', { rate: 4 });

  await page.goto(site + '/#library');
  await page.reload();
  await measure('Open the app: projects listed', () => document.querySelectorAll('.project-open').length === 20);
  await page.waitForTimeout(6000);

  await watch();
  await project(3).tap();
  await measure('Tap a project: first response', reacted);
  await snap('project-tapped');
  await measure('Tap a project: conversation shown', titled, 'Project 3');
  await view('preview');
  await measure('Tap a project: model on screen', shown);
  await snap('project-model');

  await view('chat');
  await page.waitForTimeout(500);
  await watch();
  await page.getByRole('button', { name: 'Open Version 1' }).tap();
  await measure('Tap an old version whose file is gone: first response', reacted);
  await page.waitForTimeout(2000);
  await snap('version-loading');
  await view('library');
  await watch();
  await project(5).tap();
  await measure('Tap another project meanwhile: conversation shown', titled, 'Project 5');
  await page.waitForTimeout(rebuildTime + 2000);

  // Come back later, in a fresh page.
  await page.goto(site + '/?again#library');
  await page.waitForFunction(() => document.querySelectorAll('.project-open').length === 20);
  await page.waitForTimeout(6000);
  const before = rebuilds;
  const again = Date.now();
  if (!await page.evaluate(name => document.getElementById('chat-project').textContent === name, 'Project 3')) await project(3).tap();
  await page.waitForFunction(name => document.getElementById('chat-project').textContent === name, 'Project 3');
  await view('preview');
  if (await page.locator('#version-select').inputValue() !== '0') await page.locator('#version-select').selectOption('0');
  await page.waitForFunction(() => document.getElementById('preview-name').textContent.includes('3.1'));
  await page.waitForFunction(shown);
  results['Open that old version on the next visit: model on screen'] = Date.now() - again;
  results['Rebuilds on the next visit'] = rebuilds - before;
  await snap('version-again');
  console.log(JSON.stringify(results, null, 1), problems.length ? 'Page errors: ' + problems.join('; ') : 'No page errors.');
} catch (error) {
  await snap('stuck');
  console.log(JSON.stringify(results, null, 1));
  console.error(error, problems.join('; '));
  process.exitCode = 1;
} finally {
  await context.close();
  server.close();
  await rm(work, { recursive: true, force: true });
}
