// A whole PrintLab on this computer: the real page and server code, the real CAD builder, a library in memory and a stand-in for ChatGPT.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { handlePeople } from '../api/people.js';
import { handleSubscriptionHttp } from '../api/subscription.js';
import { handleWorkspace } from '../api/workspace.js';
import { processBuild } from '../subscription/workspace.js';
import { accountStore } from '../subscription/people.js';
import { makeCodeShapes } from '../subscription/design-code.js';

const run = promisify(execFile);
export const secret = 'printlab-e2e-local-owner-secret';
const python = process.env.PRINTLAB_PYTHON || 'python3';

export function memoryStore() {
  const files = new Map();
  return {
    files,
    async read(path) { const found = files.get(path); return found?.etag ? { data: structuredClone(found.data), etag: found.etag } : null; },
    async write(path, data, etag) {
      if (files.get(path)?.etag !== etag) return null;
      files.set(path, { data: structuredClone(data), etag: crypto.randomUUID() });
      return true;
    },
    async remove(path) { files.delete(path); },
    async asset(path) { return files.get(path)?.bytes ? { stream: new Response(files.get(path).bytes).body } : null; },
    async writeAsset(path, bytes) { files.set(path, { bytes: Buffer.from(bytes) }); },
    async paths(prefix) { return { paths: [...files.keys()].filter(path => path.startsWith(prefix) && !path.slice(prefix.length).includes('/')), cursor: null }; },
  };
}

/** The same steps as subscription/cad.js, with the Python on this computer instead of the one in the cloud. */
/** Design code on this computer. Only for the shapes these checks bring along: the app runs it in a machine that is closed off. */
export async function runCodeHere(jobs) {
  const folder = await mkdtemp(join(tmpdir(), 'printlab-code-'));
  try {
    return await Promise.all(jobs.map(async (job, index) => {
      const target = join(folder, String(index));
      await writeFile(target + '.in', JSON.stringify(job));
      await run(python, ['subscription/run-code.py', target + '.in', target + '.out'], { timeout: 60_000 });
      const { error } = JSON.parse(await readFile(target + '.json', 'utf8'));
      return error ? { error } : { brep: await readFile(target + '.brep') };
    }));
  } finally { await rm(folder, { recursive: true, force: true }); }
}

export async function localCompile(store, design, selected, { tolerant = false, view } = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'printlab-cad-'));
  try {
    const [input, output] = [join(folder, 'design.json'), join(folder, 'result.json')];
    const code = await makeCodeShapes(design, { store, run: runCodeHere });
    for (const { name, content } of code.files) await writeFile(join(folder, name), content);
    await writeFile(input, JSON.stringify(code.design));
    await run(python, ['subscription/build-cad.py', input, output, selected == null ? '' : String(selected), ...(view ? ['sketch:' + view.join()] : tolerant ? ['tolerant'] : [])], { timeout: 180_000, env: { ...process.env, PRINTLAB_SHAPES: folder, PRINTLAB_CAD_FONT: resolve('subscription/fonts/DejaVuSans-Bold-Latin.ttf') } });
    const result = JSON.parse(await readFile(output, 'utf8'));
    if (result.status !== 200 || selected != null) return result;
    const asset = [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    for (const extension of ['step', 'stl', ...(design.parts ? ['mesh'] : [])]) await store.writeAsset(`printlab/assets/${asset}.${extension}`, await readFile(join(folder, 'result.' + extension)));
    result.payload.asset = asset;
    await store.writeAsset(`printlab/assets/${asset}.preview.json`, Buffer.from(JSON.stringify(result.payload)));
    if (tolerant || view) {
      const picture = await readFile(join(folder, 'result.png'));
      result.payload.render = 'data:image/png;base64,' + picture.toString('base64');
      result.payload.pictured = true;
      await store.writeAsset(`printlab/assets/${asset}.png`, picture);
    }
    return result;
  } finally { await rm(folder, { recursive: true, force: true }); }
}

const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.png': 'image/png' };

/** call answers for ChatGPT: (action, input, progress, { account }) => { status, payload }. */
export async function openLab({ call, compile = localCompile, pictures }) {
  const store = memoryStore();
  const temporary = await mkdtemp(join(tmpdir(), 'printlab-lab-'));
  const [key, cert] = ['key.pem', 'cert.pem'].map(name => join(temporary, name));
  await run('openssl', ['req', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048', '-subj', '/CN=localhost', '-keyout', key, '-out', cert]);
  const builds = [];
  const errors = [];
  const enqueue = async (id, phase, attempt = 0, step = 0, wait = 0, account = 'owner') => {
    // Like the queue: later, and each step once.
    builds.push(new Promise(done => setTimeout(done, 60)).then(() => processBuild({ id, phase, attempt, step, wait }, {
      store: accountStore(store, account), enqueue: (...next) => enqueue(...[...next, 0, 0, 0].slice(0, 5), account),
      call: (action, input, progress) => call(action, input, progress, { account }), compile: (design, selected, options) => compile(accountStore(store, account), design, selected, options),
    })).catch(error => { errors.push(error); console.error(error); }));
  };
  const dist = resolve('dist');
  async function serve(request, response) {
    const { pathname } = new URL(request.url, 'https://localhost');
    if (pathname.startsWith('/api/')) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      if (chunks.length) request.body = JSON.parse(Buffer.concat(chunks).toString());
      response.status = status => { response.statusCode = status; return response; };
      response.json = payload => { response.setHeader('Content-Type', 'application/json'); return response.end(JSON.stringify(payload)); };
      if (pathname === '/api/people') return handlePeople(request, response, { store, secret });
      if (pathname === '/api/workspace') return handleWorkspace(request, response, { store, secret, enqueue, legacyStore: null });
      return handleSubscriptionHttp(request, response, { store, secret, call, compile: (design, selected, options) => compile(accountStore(store, options.account), design, selected, options) });
    }
    const filename = resolve(dist, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!filename.startsWith(dist + sep)) return response.writeHead(404).end();
    try { response.writeHead(200, { 'Content-Type': mime[extname(filename)] ?? 'application/octet-stream' }).end(await readFile(filename)); }
    catch { response.writeHead(404).end(); }
  }
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => serve(request, response).catch(error => { console.error(error); response.writeHead(500).end(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'https://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ executablePath: process.env.PRINTLAB_CHROMIUM, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  if (pictures) await mkdir(pictures, { recursive: true });
  const sizes = { phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, computer: { viewport: { width: 1280, height: 850 } } };
  return {
    store, origin, errors,
    async device(size = 'phone') {
      const context = await browser.newContext({ ...sizes[size], ignoreHTTPSErrors: true });
      const page = await context.newPage();
      page.on('pageerror', error => { errors.push(error); console.error('PAGE ERROR', error); });
      return page;
    },
    /** One screen at phone and at computer size. */
    async picture(page, name) {
      if (!pictures) return;
      const before = page.viewportSize();
      for (const [size, { viewport }] of Object.entries(sizes)) {
        await page.setViewportSize(viewport);
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(pictures, `${name}-${size}.png`) });
      }
      await page.setViewportSize(before);
    },
    async ownerSignsIn(page) {
      await page.goto(origin);
      await page.locator('#open-settings').click();
      await page.locator('#use-owner-code').click();
      await page.locator('#owner-code').fill(secret);
      await page.getByRole('button', { name: 'Unlock this browser' }).click();
      await page.locator('#people').waitFor();
    },
    async close() {
      await browser.close();
      server.close();
      await rm(temporary, { recursive: true, force: true });
    },
  };
}
