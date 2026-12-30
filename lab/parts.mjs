// Opens a project with parts and colors, and an older one without, and saves pictures of what the owner sees.
// PRINTLAB_PYTHON=... PRINTLAB_CHROMIUM=... node lab/parts.mjs [output folder]   (after `vite build`)
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { handleSubscriptionHttp } from '../api/subscription.js';
import { handleWorkspace } from '../api/workspace.js';
import { validateCadDesign } from '../src/cad-spec.js';

const run = promisify(execFile);
const out = resolve(process.argv[2] ?? '/tmp/printlab-parts');
await mkdir(out, { recursive: true });
const secret = 'printlab-lab-owner-secret-only-local';
const shapes = JSON.parse(await readFile(new URL('../e2e/shapes.json', import.meta.url)));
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
let compiled = 0;
async function compile(design, selected) {
  compiled++;
  const folder = await mkdtemp(join(tmpdir(), 'printlab-parts-'));
  await writeFile(join(folder, 'in.json'), JSON.stringify(design));
  await run(process.env.PRINTLAB_PYTHON ?? 'python3', ['subscription/build-cad.py', join(folder, 'in.json'), join(folder, 'out.json'), selected == null ? '' : String(selected)], { maxBuffer: 1e8 });
  const result = JSON.parse(await readFile(join(folder, 'out.json'), 'utf8'));
  if (result.status !== 200 || selected != null) return result;
  const asset = String(compiled).padStart(64, '0');
  result.payload.asset = asset;
  for (const extension of ['step', 'stl', ...(design.parts ? ['mesh'] : [])]) assets.set(`printlab/assets/${asset}.${extension}`, await readFile(join(folder, 'out.' + extension)));
  assets.set(`printlab/assets/${asset}.preview.json`, JSON.stringify(result.payload));
  return result;
}
const projects = [['sign', 'Desk sign', 'color-sign'], ['plates', 'Big parts', 'parts-on-plates'], ['tee', 'Wrapped tee', 'color-wrapped'], ['lid', 'Screw box', 'color-underside'], ['old', 'Old gear', 'gear']];
for (const [id, title, shape] of projects) {
  const design = { ...validateCadDesign(shapes[shape].design), needsReview: false };
  const { payload } = await compile(design);
  records.set(`printlab/chats/${id}.json`, { etag: '1', data: { id, title, updated: Date.now(), selected: 0, versions: [{ design, parent: -1, asset: payload.asset }], messages: [{ role: 'user', text: 'Make it.' }, { role: 'assistant', text: 'Here it is.', version: 0, model: 'builder' }] } });
}

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
const temporary = await mkdtemp(join(tmpdir(), 'printlab-parts-tls-'));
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
    return pathname === '/api/workspace' ? handleWorkspace(request, response, { secret, store, enqueue: async () => {} })
      : handleSubscriptionHttp(request, response, { secret, call: async () => ({ status: 200, payload: { connected: true, models: [] } }), compile, cloud: true });
  }
  try { response.writeHead(200, { 'Content-Type': types[extname(pathname)] ?? (pathname === '/' ? 'text/html' : 'application/octet-stream') }).end(await readFile(join('dist', pathname === '/' ? 'index.html' : pathname))); }
  catch { response.writeHead(404).end(); }
}).listen(0, '127.0.0.1');
await once(server, 'listening');

const browser = await chromium.launch({ executablePath: process.env.PRINTLAB_CHROMIUM, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const problems = [];
async function walk(label, options) {
  const page = await browser.newPage({ ...options, ignoreHTTPSErrors: true });
  page.setDefaultTimeout(20_000);
  page.on('pageerror', error => problems.push(label + ': ' + error));
  const snap = async name => { await page.waitForTimeout(500); await page.screenshot({ path: join(out, `${label}-${name}.png`) }); };
  const view = async name => { const link = page.locator(`[data-page-link="${name}"]`).first(); if (await link.isVisible()) await link.click(); };
  const open = async title => {
    await view('library');
    await page.locator('#project-list').getByText(title).first().click();
    await page.waitForFunction(name => document.getElementById('preview-project').textContent.includes(name) && document.getElementById('model-dimensions').textContent !== '—', title, { timeout: 60_000 });
    await view('preview');
    await page.waitForTimeout(800);
  };
  const save = async (button, name) => {
    const pending = page.waitForEvent('download');
    await page.locator(button).click();
    const path = join(out, `${label}-${name}`);
    await (await pending).saveAs(path);
    return path;
  };
  const inside = (path, file) => execFileSync('unzip', ['-p', path, file], { maxBuffer: 1e8 }).toString();

  await page.goto('https://127.0.0.1:' + server.address().port);
  await page.locator('#open-settings').click();
  await page.locator('#use-owner-code').click();
  await page.locator('#owner-code').fill(secret);
  await page.getByRole('button', { name: 'Unlock this browser' }).click();
  await page.waitForFunction(() => document.getElementById('open-settings').classList.contains('connected'));
  await page.locator('button[data-close="settings"]').click();

  await open('Desk sign');
  await snap('sign');
  assert.equal(await page.locator('#piece-summary').textContent(), '2 parts · 4 colors');
  assert.equal(await page.locator('#model-color-field').isVisible(), false);
  await page.locator('#pieces summary').click();
  assert.equal(await page.locator('#part-list li').count(), 2);
  await page.locator('#pieces').scrollIntoViewIfNeeded();
  await snap('sign-pieces');
  const before = compiled;
  await page.getByLabel('Color of Red').fill('#7b2ff2');
  await page.getByLabel('Color of Red').dispatchEvent('change');
  await page.waitForTimeout(500);
  assert.equal(compiled, before, 'A new color rebuilt the shape.');
  await page.locator('#viewport').scrollIntoViewIfNeeded();
  await snap('sign-recolored');
  const sign = await save('#export-3mf', 'sign.3mf');
  const colors = JSON.parse(inside(sign, 'Metadata/project_settings.config')).filament_colour;
  assert(colors.includes('#7B2FF2') && !colors.includes('#D81E2C'), 'The file has the colors ' + colors);
  assert.equal(inside(sign, '3D/3dmodel.model').match(/<item /g).length, 2);

  await open('Wrapped tee');
  await snap('wrapped');

  await open('Screw box');
  await snap('lid');
  await page.locator('#turn-over').click();
  await snap('lid-turned-over');
  await page.locator('#turn-over').click();

  await open('Big parts');
  await snap('plates');
  assert.equal(await page.locator('#piece-summary').textContent(), '3 parts');
  assert.match(await page.locator('#model-check').textContent(), /2 plates/);

  await open('Old gear');
  await snap('old');
  assert.equal(await page.locator('#pieces').isVisible(), false);
  assert.equal(await page.locator('#model-color-field').isVisible(), true);
  assert.equal(inside(await save('#export-3mf', 'old.3mf'), '3D/3dmodel.model').match(/<item /g).length, 1);
  await page.locator('.other-files summary').click();
  await snap('old-other-files');
  const asset = [...assets.keys()].filter(path => path.endsWith('.stl')).at(projects.findIndex(([id]) => id === 'old'));
  assert.deepEqual(await readFile(await save('#export-stl', 'old.stl')), assets.get(asset), 'The STL of an older project changed.');
  await page.close();
  console.log('PASS:', label);
}
try {
  await walk('phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await walk('desktop', { viewport: { width: 1360, height: 900 } });
  assert.deepEqual(problems, []);
} finally {
  await browser.close();
  server.close();
}
