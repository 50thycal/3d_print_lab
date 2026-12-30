import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { birthdayMug, detailed, patterned, largeRevision, train, trainRevision, houseModel, houseWithRoofPattern, houseWithWindowTrim } from './detailed-fixtures.mjs';
import { handleWorkspace } from '../api/workspace.js';
import { processBuild } from '../subscription/workspace.js';
import { handleSubscriptionHttp } from '../api/subscription.js';
import { finishChatTurn, validateDesign } from '../src/spec.js';
import { applyCadPatch } from '../src/cad-spec.js';

const run = promisify(execFile);
const secret = 'printlab-e2e-local-owner-secret';
const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAABlBMVEUAAAD///+l2Z/dAAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==', 'base64');
const referenceFile = name => ({ name: name + '.png', mimeType: 'image/png', buffer: photo });
const vector = (x, y, z) => ({ x, y, z });
const atOrigin = { action: 'add', position: vector(0, 0, 0), rotation: vector(0, 0, 0) };
const part = {
  engine: 'cadquery', layout: 'single', name: 'Curved concept', summary: 'A curved token prototype.',
  needsReview: true, assumptions: ['Dimensions are provisional.'],
  operations: [{ ...atOrigin, kind: 'sweep', label: 'Curved body', radius: 3, points: [
    vector(-8, -1, 3), vector(-3, 2, 3), vector(4, 1, 3), vector(9, -1, 3),
  ] }],
};
const badCut = {
  ...atOrigin, action: 'cut', kind: 'box', label: 'Flatten underside',
  position: vector(0, 0, 3), size: vector(40, 20, 20),
};
const buriedEye = {
  ...atOrigin, optional: true, kind: 'sphere', label: 'Hidden eye',
  position: vector(-3, 2, 3), radius: 0.4,
};
const compiled = [];
const requests = [];
const reviews = [];
const records = new Map();
const dispatches = [];
const assets = new Map();
let cloud = false;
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
async function enqueue(id, phase, attempt = 0, step = 0, wait = 0) {
  if (!dispatches.some(task => task.id === id && task.phase === phase && task.step === step && task.wait === wait)) dispatches.push({ id, phase, attempt, step, wait });
}

async function compile(design, selected, { tolerant = false } = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'printlab-e2e-cad-'));
  try {
    const input = join(folder, 'input.json');
    const output = join(folder, 'output.json');
    await writeFile(input, JSON.stringify(design));
    const script = 'subscription/build-cad.py';
    const forceDense = design.summary === 'Test the export-only path.';
    // Use the real CAD kernel with a smaller preview budget for a deterministic overflow.
    const command = forceDense
      ? ['-c', 'import runpy,sys; main=runpy.run_path(sys.argv[1])["main"]; main.__globals__["PREVIEW_BUDGET"]=100; main(*sys.argv[2:])', script]
      : [script];
    await run(process.env.PRINTLAB_PYTHON || 'python3', [
      ...command, input, output, selected == null ? '' : String(selected), ...(tolerant ? ['tolerant'] : []),
    ], { timeout: 90_000 });
    const result = JSON.parse(await readFile(output, 'utf8'));
    if (result.status === 200 && tolerant) {
      result.payload.render = 'data:image/png;base64,' + (await readFile(join(folder, 'output.png'))).toString('base64');
    }
    if (result.status === 200 && selected == null) {
      const step = await readFile(join(folder, 'output.step'));
      if (cloud) {
        const asset = String(requests.length).padStart(64, '0');
        result.payload.asset = asset;
        assets.set(`printlab/assets/${asset}.step`, step);
        assets.set(`printlab/assets/${asset}.stl`, await readFile(join(folder, 'output.stl')));
        assets.set(`printlab/assets/${asset}.preview.json`, JSON.stringify(result.payload));
      } else result.payload.step = step.toString('base64');
    }
    compiled.push({ status: result.status, code: result.payload.code, count: result.payload.solidCount, ...(!design.concept && { operations: design.operations.length, volume: result.payload.volume }) });
    return result;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function fakeModel(action, input, progress) {
  if (input?.stage === 'review') {
    reviews.push(input);
    assert.match(input.render, /^data:image\/png;base64,/);
    assert.ok(input.built.dimensions.every(value => value > 0));
    return { status: 200, payload: { review: [{ requirement: 'The requested part', status: 'met', evidence: 'It is visible.', fix: '' }] } };
  }
  if (cloud && input?.description === 'Build the house with paired window trim.') {
    assert.equal(input.images.length, 4);
    progress('photoReceived');
    if (input.stage === 'plan') return { status: 200, payload: { plan: 'Build a gable roof and front trim.', components: ['Roof', 'Window trim'] } };
    return { status: 200, payload: finishChatTurn({ reply: 'House ready.', design: houseWithWindowTrim }, input) };
  }
  if (cloud && ['Background base', 'Background revision', 'Background dense', 'Background reconnect'].includes(input?.description)) {
    requests.push(input);
    if (input.description === 'Background base') {
      assert.equal(input.images.length, 3);
      assert.ok(input.images.every(photo => /^data:image\/jpeg;base64,/.test(photo)));
    }
    progress('model', 'test-background');
    if (input.images?.length) progress('photoReceived');
    if (input.stage === 'plan') return { status: 200, payload: { plan: 'Preserve the base and add engraved details.', components: ['Body', 'Tail'], model: 'test-planner' } };
    let design = patterned;
    if (input.description === 'Background revision') {
      assert.equal(input.previous.name, patterned.name);
      const existing = new Set(patterned.operations.slice(1).map(op => op.position.y));
      design = { engine: 'cad-patch', summary: 'Expanded patterned model.', layout: null, needsReview: false, assumptions: [],
        edits: [
          { action: 'replace', operationIndex: 1, operation: largeRevision.operations[0] },
          ...largeRevision.operations.slice(1).filter(op => !existing.has(op.position.y)).map(operation => ({ action: 'append', operation })),
        ] };
    }
    if (input.description === 'Background dense') {
      design = { engine: 'cad-patch', summary: 'Test the export-only path.', layout: null, needsReview: false, assumptions: [],
        edits: [{ action: 'append', operation: {
          kind: 'box', action: 'add', label: 'Center block', position: vector(0, 0, 6.25), rotation: vector(0, 0, 0), size: vector(1, 1, 1),
        } }] };
    }
    return { status: 200, payload: { ...finishChatTurn({ reply: 'Background model ready.', design }, input), model: 'test-background' } };
  }
  if (action === 'status') return { status: 200, payload: { connected: true, models: [] } };
  assert.equal(action, 'generate');
  if (input.stage === 'discuss') return { status: 200, payload: { reply: 'Discussion reply.', design: null } };
  const longDesign = input.description === detailed.name ? detailed : input.description === patterned.name ? patterned : null;
  if (!longDesign && !input.description.startsWith('Retry ')) {
    assert.equal(input.prototype, true);
    assert.equal(input.photoGridMm, 12.7);
    assert.equal(input.images.length, 2);
    assert.ok(input.images.every(photo => /^data:image\/jpeg;base64,/.test(photo)));
  }
  requests.push(input);
  const model = input.stage === 'plan' ? 'test-planner' : 'test-builder';
  progress('model', model);
  if (input.stage === 'plan') return { status: 200, payload: { model, plan: 'Create a curved body.', components: ['Body', 'Tail'] } };
  const recovery = input.description === 'Retry timeout' || input.description === 'Retry invalid pattern';
  if (recovery) {
    if (!input.repair && input.description === 'Retry timeout') {
      return { status: 504, payload: { model, code: 'model_timeout', error: 'ChatGPT timed out while preparing the design.' } };
    }
    if (!input.repair) {
      const invalid = structuredClone(patterned);
      invalid.operations[1].step.x = 0;
      return { status: 200, payload: { model, reply: 'Pattern.', design: invalid } };
    }
    assert.equal(input.repair.candidate, null);
    assert.match(input.repair.issues[0], input.description === 'Retry timeout' ? /timed out/ : /Operation 2.*Pattern step/);
    const design = { ...part, name: 'Recovered: ' + input.description };
    return { status: 200, payload: { ...finishChatTurn({ reply: 'Recovered concept.', design }, input), model } };
  }
  if (longDesign) return {
    status: 200, payload: { ...finishChatTurn({ reply: 'Detail built.', design: longDesign }, input), model },
  };
  const operations = !input.repair || input.description.startsWith('Fail')
    ? [...part.operations, badCut] : [...part.operations, buriedEye];
  if (input.repair) assert.match(input.repair.issues[0], /Flatten underside.*removed the entire part/);
  return {
    status: 200,
    payload: { ...finishChatTurn({ reply: 'Here is the concept.', design: { ...part, operations } }, input), model },
  };
}

const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
const dist = resolve('dist');
async function serve(request, response) {
  const pathname = new URL(request.url, 'https://localhost').pathname;
  if (['/api/subscription', '/api/workspace'].includes(pathname)) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (chunks.length) request.body = JSON.parse(Buffer.concat(chunks).toString());
    response.status = status => { response.statusCode = status; return response; };
    response.json = payload => {
      response.setHeader('Content-Type', 'application/json');
      return response.end(JSON.stringify(payload));
    };
    if (pathname === '/api/workspace') return handleWorkspace(request, response, { secret, store, enqueue });
    return handleSubscriptionHttp(request, response, { secret, call: fakeModel, compile, cloud });
  }
  const filename = resolve(dist, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!filename.startsWith(dist + sep)) return response.writeHead(404).end();
  try {
    const file = await readFile(filename);
    response.writeHead(200, { 'Content-Type': mime[extname(filename)] ?? 'application/octet-stream' }).end(file);
  } catch {
    response.writeHead(404).end();
  }
}

const temporary = await mkdtemp(join(tmpdir(), 'printlab-e2e-tls-'));
let server;
let browser;
try {
  const key = join(temporary, 'key.pem');
  const cert = join(temporary, 'cert.pem');
  await run('openssl', ['req', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048', '-subj', '/CN=localhost', '-keyout', key, '-out', cert]);
  server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
    serve(req, res).catch(error => {
      console.error(error);
      res.writeHead(500).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'https://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({
    executablePath: process.env.PRINTLAB_CHROMIUM,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
  const view = (tab, name) => tab.locator(`[data-page-link="${name}"]`).click();
  await page.goto(origin);
  await page.locator('#open-settings').click();
  await page.locator('#use-owner-code').click();
  await page.locator('#owner-code').fill(secret);
  await page.getByRole('button', { name: 'Unlock this browser' }).click();
  await page.waitForFunction(() => document.getElementById('open-settings').classList.contains('connected'));
  await page.locator('button[data-close="settings"]').click();
  await page.locator('#attach-tools').click();
  await page.locator('#photo').setInputFiles(['front', 'unused', 'side'].map(referenceFile));
  await page.getByRole('button', { name: 'Remove photo 3' }).waitFor();
  await page.getByRole('button', { name: 'Remove photo 2' }).click();
  assert.equal(await page.locator('#photo-preview img').count(), 2);
  await page.locator('#attachment-dialog [data-close]').click();
  assert.equal(await page.locator('#design-form button[type=submit]').count(), 1);
  assert.equal(await page.locator('#latest-message').count(), 0);
  const concept = async on => {
    await page.getByRole('button', { name: 'Chat tools' }).click();
    await page.getByRole('switch', { name: 'Concept' }).setChecked(on);
    await page.locator('#suggestion-dialog [data-close]').click();
  };
  await concept(true);
  assert.equal(await page.getByRole('button', { name: 'Build concept' }).count(), 1);
  await page.locator('#measure-tools').click();
  await page.locator('#photo-on-grid').check();
  await page.locator('#grid-unit').selectOption('in');
  await page.locator('#grid-size').fill('0.5');
  await page.locator('#measurement-dialog [data-close]').click();

  await page.locator('#description').fill('Repair my curved prototype.');
  await page.locator('#generate').click();
  await page.getByText(/leaves out these optional details.*Hidden eye/i).waitFor({ timeout: 60_000 });
  assert.equal(await page.locator('#preview-name').textContent(), part.name);
  assert.equal(await page.locator('#export-stl').isDisabled(), true);
  assert.equal(await page.locator('#viewport canvas').count(), 1);
  assert.deepEqual(compiled, [
    { status: 200, code: undefined, count: 1 },
    { status: 200, code: undefined, count: 1 },
  ]);

  await page.locator('#description').fill('Fail every attempt at one detail.');
  await page.locator('#generate').click();
  await page.getByText('See what’s missing and why').waitFor({ timeout: 60_000 });
  await page.getByText(/“Flatten underside” isn’t right yet\./).waitFor();
  assert.equal(await page.getByText('It would have removed the whole part.').isVisible(), false);
  await page.getByText('See what’s missing and why').click();
  assert.equal(await page.getByText('It would have removed the whole part.').isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Keep going' }).isVisible(), true);
  assert.equal(await page.locator('#preview-name').textContent(), part.name);
  assert.equal(requests.filter(input => input.repair).length, 4);
  await page.reload();
  await page.waitForFunction(name => document.getElementById('preview-name').textContent === name, part.name);
  assert.equal(await page.locator('#export-stl').isDisabled(), true);
  await concept(false);
  assert.equal(await page.getByRole('button', { name: 'Build model' }).count(), 1);
  for (const design of [detailed, patterned]) {
    await page.locator('#description').fill(design.name);
    await page.locator('#generate').click();
    await page.waitForFunction(name => document.getElementById('preview-name').textContent === name, design.name, { timeout: 75_000 });
    assert.equal(await page.locator('#feature-count').textContent(), String(design.operations.length));
    assert.equal(await page.locator('#export-stl').isEnabled(), true);
  }
  const [literal, pattern] = compiled.slice(-2);
  assert.equal(literal.operations, 121);
  assert.equal(literal.count, 1);
  assert.equal(pattern.count, 1);
  assert.ok(Math.abs(literal.volume - pattern.volume) < 0.001);

  for (const description of ['Retry timeout', 'Retry invalid pattern']) {
    await page.locator('#description').fill(description);
    await page.locator('#generate').click();
    await page.waitForFunction(name => document.getElementById('preview-name').textContent === name, 'Recovered: ' + description, { timeout: 60_000 });
    assert.equal(requests.filter(input => input.description === description && input.repair).length, 1);
  }
  await page.route('**/api/subscription', async route => {
    const request = route.request();
    if (request.method() === 'POST' && request.postDataJSON().input?.description === 'Connection test') return route.abort('failed');
    return route.continue();
  });
  await page.locator('#description').fill('Connection test');
  await page.locator('#generate').click();
  await page.getByText(/connection to PrintLab dropped/).waitFor();
  assert.equal(await page.locator('#description').inputValue(), 'Connection test');
  console.log('PASS: timeout recovery, rejected-pattern repair, and connection-loss draft retention.');

  await page.locator('#description').fill('Discuss this design.');
  await page.getByRole('button', { name: 'Chat tools' }).click();
  await page.getByRole('button', { name: 'Discuss only' }).click();
  await page.getByText('Discussion reply.', { exact: true }).waitFor();

  cloud = true;
  async function openCleanInstall() {
    const session = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
    const tab = await session.newPage();
    await tab.goto(origin);
    const denied = await tab.request.get(origin + '/api/workspace');
    assert.equal(denied.status(), 401);
    await tab.locator('#open-settings').click();
    await tab.locator('#use-owner-code').click();
  await tab.locator('#owner-code').fill(secret);
    await tab.getByRole('button', { name: 'Unlock this browser' }).click();
    await tab.waitForFunction(() => document.getElementById('open-settings').classList.contains('connected'));
    await tab.locator('button[data-close="settings"]').click();
    await tab.getByText(/Chats and model versions sync/).waitFor({state:'attached'});
    await tab.waitForFunction(() => document.getElementById('save-status').textContent.includes('Chats and model versions sync'));
    return { session, tab };
  }
  async function finishQueuedBuild() {
    const phases = [];
    for (let index = 0; index < dispatches.length; index++) {
      const task = dispatches[index];
      phases.push(task.phase);
      await processBuild(task, { store, enqueue, call: fakeModel, compile });
    }
    dispatches.length = 0;
    assert.deepEqual(phases, ['plan', 'build', 'compile', 'review']);
  }
  async function queueAndClose(installation, prompt) {
    await view(installation.tab, 'chat');
    // These checks are about the build itself. e2e/guided.mjs goes through the steps before it.
    if (await installation.tab.locator('#ideas-toggle').isVisible()) await installation.tab.locator('#ideas-first').uncheck();
    await installation.tab.locator('#description').fill(prompt);
    await installation.tab.locator('#generate').click();
    const sent = installation.tab.locator('#chat-messages .user p').filter({ hasText: prompt });
    await sent.waitFor();
    assert.equal(await sent.count(), 1);
    assert.equal(await installation.tab.locator('#description').inputValue(), '');
    await installation.tab.locator('#pending-reply').waitFor();
    await installation.tab.locator('#chat-build-details').click();
    await installation.tab.getByText('Build runs in the background', { exact: true }).waitFor();
    await installation.session.close();
    await finishQueuedBuild();
  }
  const first = await openCleanInstall();
  await first.tab.locator('#attach-tools').click();
  await first.tab.locator('#photo').setInputFiles(['front', 'side'].map(referenceFile));
  await first.tab.getByRole('button', { name: 'Remove photo 2' }).waitFor();
  await first.tab.locator('#photo').setInputFiles(referenceFile('back'));
  await first.tab.getByRole('button', { name: 'Remove photo 3' }).waitFor();
  await first.tab.locator('#attachment-dialog [data-close]').click();
  // Without ideas a new part is built right away, as before.
  await first.tab.getByRole('switch', { name: 'Ideas first' }).uncheck();
  await queueAndClose(first, 'Background base');
  assert.equal([...records.keys()].some(key => key.startsWith('printlab/job-photos/')), false);
  console.log('PASS: three photos survived a closed tab through planning and build, then were cleaned up.');
  const second = await openCleanInstall();
  assert.equal(await second.tab.locator('#chat-messages .user p').filter({ hasText: 'Background base' }).count(), 1);
  await second.tab.waitForFunction(name => document.getElementById('preview-name').textContent === name, patterned.name);
  await second.tab.getByText('3 photos received by the builder', { exact: true }).waitFor();
  assert.equal(await second.tab.locator('#chat-project').textContent(), 'Patterned Plaque');
  await view(second.tab, 'preview');
  const beforeColor = await second.tab.locator('#viewport canvas').screenshot();
  await second.tab.getByLabel('Preview color').fill('#105af0');
  const afterColor = await second.tab.locator('#viewport canvas').screenshot();
  assert.notDeepEqual(afterColor, beforeColor, 'The color picker must repaint the actual model.');
  await second.tab.getByText('Saved to your PrintLab workspace.').waitFor({ state: 'attached' });
  await second.tab.waitForFunction(() => document.getElementById('save-status').textContent === 'Saved to your PrintLab workspace.');

  await queueAndClose(second, 'Background revision');
  const third = await openCleanInstall();
  await view(third.tab, 'preview');
  await third.tab.waitForFunction(() => document.getElementById('version-select').value === '1');
  assert.equal(await third.tab.getByLabel('Preview color').inputValue(), '#105af0');
  await third.tab.waitForFunction(() => document.getElementById('model-summary').textContent === 'Expanded patterned model.');
  if (await third.tab.locator('#confirm-dimensions').isVisible()) await third.tab.locator('#confirm-dimensions').check();
  const revisionDownload = third.tab.waitForEvent('download');
  await third.tab.locator('.other-files summary').click();
  await third.tab.locator('#export-step').click();
  const revisionFile = await readFile(await (await revisionDownload).path());
  assert.ok(revisionFile.length > 2_650_000, 'STEP should exceed the former combined preview budget.');
  await third.tab.locator('#version-select').selectOption('0');
  await third.tab.waitForFunction(() => document.getElementById('version-select').value === '0');
  // The version changes at once and its model follows. Ticking the box before then would tick it for the old model.
  await third.tab.waitForFunction(() => document.getElementById('model-summary').textContent !== 'Expanded patterned model.');
  if (await third.tab.locator('#confirm-dimensions').isVisible()) await third.tab.locator('#confirm-dimensions').check();
  const downloadPending = third.tab.waitForEvent('download');
  await third.tab.locator('#export-step').click();
  const download = await downloadPending;
  assert.match(download.suggestedFilename(), /\.step$/);
  assert.match((await readFile(await download.path(), 'utf8')).slice(0, 40), /ISO-10303-21/);
  await queueAndClose(third, 'Background dense');
  const fourth = await openCleanInstall();
  await view(fourth.tab, 'preview');
  await fourth.tab.getByText('This model is saved. Its mesh is too detailed for the interactive preview.').waitFor();
  if (await fourth.tab.locator('#confirm-dimensions').isVisible()) await fourth.tab.locator('#confirm-dimensions').check();
  const stlDownload = fourth.tab.waitForEvent('download');
  await fourth.tab.locator('.other-files summary').click();
  await fourth.tab.locator('#export-stl').click();
  assert.ok((await readFile(await (await stlDownload).path())).length > 100);
  await view(fourth.tab, 'library');
  await fourth.tab.locator('#export-chats').click();
  await fourth.tab.getByText(/Backup ready for/).waitFor();
  const archive = fourth.tab.waitForEvent('download');
  await fourth.tab.locator('#download-archive').click();
  const backup = JSON.parse(await readFile(await (await archive).path(), 'utf8'));
  assert.equal(backup.chats[0].versions[2].design.operations.at(-1).label, 'Center block');
  assert.equal(backup.chats[0].folder, '');
  const chat = [...records.values()].map(row => row.data).find(item => item.versions);
  assert.equal(chat.versions.length, 3);
  assert.ok(chat.versions.every(version => version.ref && !version.design));
  assert.equal(chat.messages.length, 6);
  // A previous installation had no folder field.
  await view(fourth.tab, 'chat');
  await fourth.session.grantPermissions(['clipboard-read', 'clipboard-write']);
  const message = fourth.tab.locator('.chat-message').first();
  await message.locator('.chat-copy').click();
  assert.equal(await fourth.tab.evaluate(() => navigator.clipboard.readText()), await message.locator('p').textContent());
  await fourth.tab.getByRole('button', { name: 'Chat tools' }).click();
  await fourth.tab.getByRole('button', { name: 'Copy chat' }).click();
  assert.match(await fourth.tab.evaluate(() => navigator.clipboard.readText()), /You:\nBackground base/);
  await fourth.tab.locator('[data-close=suggestion-dialog]').click();
  const legacy = structuredClone(backup);
  const legacyChat = legacy.chats[0];
  legacyChat.id = 'legacy-mobile-fixture';
  legacyChat.updated = 100;
  delete legacyChat.folder;
  await view(fourth.tab, 'library');
  await fourth.tab.locator('#chat-backup').setInputFiles({
    name: 'legacy.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(legacy)),
  });
  await fourth.tab.getByText('Chat backup imported.').waitFor();
  await fourth.tab.locator('[data-folder="folder:test"]').click();
  await fourth.tab.locator('[data-project="legacy-mobile-fixture"]').waitFor();
  await fourth.tab.locator('#folder-back').click();
  await fourth.tab.locator('#new-folder').click();
  await fourth.tab.locator('#folder-name').fill('Workshop');
  await fourth.tab.getByRole('button', { name: 'Create', exact: true }).click();
  await fourth.tab.locator('#folder-back').click();
  await fourth.tab.locator('[data-manage="legacy-mobile-fixture"]').click();
  await fourth.tab.locator('#project-title').fill('Restored model');
  await fourth.tab.locator('#move-folder').selectOption('Workshop');
  await fourth.tab.getByRole('button', { name: 'Save', exact: true }).click();
  const nextInstall = await openCleanInstall();
  await view(nextInstall.tab, 'library');
  await nextInstall.tab.locator('[data-folder="folder:Workshop"]').click();
  await nextInstall.tab.getByRole('button', { name: /Restored model/ }).first().click();
  await nextInstall.tab.waitForFunction(() => document.getElementById('version-select').options.length === 3);
  await nextInstall.session.close();
  await fourth.tab.locator(`[data-project="${chat.id}"]`).click();
  await fourth.tab.waitForFunction(() => document.getElementById('preview-name').textContent !== 'Mounting bracket · Sample');
  console.log('PASS: old backups enter test, folders and all versions sync to a fresh install, and clipboard copy works.');
  await fourth.tab.locator('#description').fill('Make a small bean.');
  await fourth.tab.locator('#generate').click();
  await fourth.tab.locator('#chat-build-details').click();
  await fourth.tab.getByRole('button', { name: 'Cancel build' }).click();
  await fourth.tab.getByText('Build stopped. Your draft is ready to retry.').waitFor();
  await fourth.tab.locator('[data-close=build-dialog]').click();
  assert.equal(await fourth.tab.locator('#description').inputValue(), 'Make a small bean.');
  assert.equal(await fourth.tab.locator('#generate').isEnabled(), true);
  console.log('PASS: Cancel build restores the draft and unlocks the build button.');
  dispatches.length = 0;
  await view(fourth.tab, 'preview');
  await fourth.tab.locator('#compare-version').selectOption('1');
  await view(fourth.tab, 'chat');
  await fourth.tab.locator('#description').fill('Background reconnect');
  await fourth.tab.locator('#generate').click();
  await fourth.tab.locator('#chat-build-details').click();
  await fourth.tab.getByText('Build runs in the background', { exact: true }).waitFor();
  assert.equal(await fourth.tab.locator('#build-progress-bar').getAttribute('value'), '0');
  await fourth.tab.locator('[data-close=build-dialog]').click();
  await fourth.tab.evaluate(() => {
    window.scrollTo(0, document.getElementById('chat-thread').offsetTop);
    document.getElementById('chat-thread').scrollTop = 14;
  });
  const position = () => fourth.tab.evaluate(() => [window.scrollY, document.getElementById('chat-thread').scrollTop]);
  const before = await position();
  assert.equal(before[1], 14);
  const [planning] = dispatches;
  await processBuild(planning, { store, enqueue, call: fakeModel, compile });
  await view(fourth.tab, 'library');
  await fourth.tab.locator('#project-search').fill('Background');
  await view(fourth.tab, 'preview');
  await fourth.tab.locator('#preview-build-details').click();
  await fourth.tab.getByText('Planned parts · Body · Tail').waitFor({ timeout: 20_000 });
  assert.equal(await fourth.tab.getByText('Build runs in the background', { exact: true }).count(), 1);
  assert.doesNotMatch(await fourth.tab.locator('#build-status').textContent(), /background|leave this screen/i);
  assert.equal(await fourth.tab.locator('#build-progress-bar').getAttribute('value'), '25');
  await fourth.tab.locator('[data-close=build-dialog]').click();
  await view(fourth.tab, 'chat');
  assert.deepEqual(await position(), before, 'Planning and model changes should keep the page and chat at the same scroll positions.');
  dispatches.shift();
  await fourth.session.setOffline(true);
  for (let index = 0; index < dispatches.length; index++) {
    await processBuild(dispatches[index], { store, enqueue, call: fakeModel, compile });
  }
  dispatches.length = 0;
  await fourth.session.setOffline(false);
  await fourth.tab.waitForFunction(() => document.getElementById('version-select').options.length === 4, null, { timeout: 30_000 });
  assert.equal(await fourth.tab.locator('#version-select').inputValue(), '2');
  assert.equal(await fourth.tab.locator('#compare-version').inputValue(), '1');
  assert.deepEqual(await position(), before, 'A finished build should not scroll the page or chat.');
  assert.equal(await fourth.tab.locator('#build-progress').isVisible(), false);
  await view(fourth.tab, 'preview');
  await fourth.tab.getByRole('button', { name: 'View latest' }).click();
  await fourth.tab.waitForFunction(() => document.getElementById('version-select').value === '3');
  await view(fourth.tab, 'chat');
  assert.equal(requests.filter(input => input.description === 'Background reconnect' && input.stage === 'build').length, 1);
  console.log('PASS: a completed model reappears after reconnecting, with exactly one model build.');
  console.log('PASS: CAD patch, independent versions, portable backup, and valid export without a browser preview.');
  assert.equal([...records.values()].some(row => row.data.phase === 'finished' && row.data.input), false);
  console.log('PASS: background builds finished with the browser closed, a clean install restored both model versions, and STEP downloaded separately.');

  const originalTrain = await compile(train);
  assert.equal(originalTrain.status, 200, originalTrain.payload.error);
  assert.equal(originalTrain.payload.solidCount, 1);
  const longerTrain = await compile(applyCadPatch(train, trainRevision));
  assert.equal(longerTrain.status, 200, longerTrain.payload.error);
  assert.equal(longerTrain.payload.solidCount, 1);
  assert.ok(Math.abs(originalTrain.payload.dimensions[0] - 196) < 0.01);
  assert.ok(Math.abs(longerTrain.payload.dimensions[0] - 227.2) < 0.01);
  const overlappingTrain = await compile(applyCadPatch(train, {
    ...trainRevision, edits: [{ ...trainRevision.edits[0], pitch: 40 }],
  }));
  assert.equal(overlappingTrain.status, 422);
  assert.match(overlappingTrain.payload.error, /gap/i);
  console.log('PASS: all five complex cars lengthen together, stay connected and reject overlapping copies.');
  const assemblyBrowser = await openCleanInstall();
  await assemblyBrowser.tab.locator('#new-design').click();
  await assemblyBrowser.tab.locator('#attach-tools').click();
  await assemblyBrowser.tab.locator('#model-file').setInputFiles({
    name: 'train.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(train)),
  });
  await assemblyBrowser.tab.waitForFunction(() => document.getElementById('preview-name').textContent === 'Test train');
  await assemblyBrowser.tab.locator('#features > summary').click();
  await assemblyBrowser.tab.getByText('Cars', { exact: true }).click();
  await assemblyBrowser.tab.getByLabel('Pitch (mm)', { exact: true }).fill('46');
  await assemblyBrowser.tab.getByLabel('Length scale', { exact: true }).fill('1.2');
  await assemblyBrowser.tab.getByRole('button', { name: 'Apply to all copies' }).click();
  await assemblyBrowser.tab.waitForFunction(() => document.getElementById('version-select').value === '1');
  assert.equal(await assemblyBrowser.tab.locator('#version-select option').count(), 2);
  console.log('PASS: editing a shared assembly in the mobile preview creates a separate model version.');


  const oldHouse = await compile(houseWithRoofPattern);
  assert.equal(oldHouse.status, 422);
  assert.match(oldHouse.payload.error, /Operation 3.*Main gable roof.*gap.*gable roof solid/i);
  const roofPatch = applyCadPatch(houseWithRoofPattern, {
    engine: 'cad-patch', layout: null, summary: houseModel.summary, needsReview: false, assumptions: [],
    edits: [{ action: 'replace', operationIndex: 3, operation: houseModel.operations[2] }],
  });
  assert.deepEqual(roofPatch.operations.slice(0, 2), houseModel.operations.slice(0, 2));
  const house = await compile(roofPatch);
  assert.equal(house.status, 200, house.payload.error);
  assert.equal(house.payload.solidCount, 1);
  assert.deepEqual(house.payload.dimensions.map(value => Number(value.toFixed(2))), [44, 36, 37.5]);
  const rotatedHouse = structuredClone(roofPatch);
  rotatedHouse.operations[2].rotation.z = 90;
  const rotated = await compile(rotatedHouse);
  assert.equal(rotated.status, 200, rotated.payload.error);
  assert.deepEqual(rotated.payload.dimensions.map(value => Number(value.toFixed(2))), [40, 44, 37.5]);
  console.log('PASS: an overlapping roof pattern can be replaced with one solid gable, preserving walls and detail.');
  const trimmedHouse = await compile(validateDesign(houseWithWindowTrim));
  assert.equal(trimmedHouse.status, 200, trimmedHouse.payload.error);
  assert.equal(trimmedHouse.payload.solidCount, 1);
  assert.ok(Math.abs(trimmedHouse.payload.volume - house.payload.volume - 297) < 0.001);

  const diagonal = structuredClone(houseWithWindowTrim);
  const diagonalTrim = diagonal.operations.at(-1);
  diagonalTrim.step = vector(-10, 0, 3);
  diagonalTrim.action = 'cut';
  const diagonalCut = await compile(validateDesign(diagonal));
  assert.equal(diagonalCut.status, 200, diagonalCut.payload.error);
  assert.equal(diagonalCut.payload.solidCount, 1);
  assert.ok(Math.abs(house.payload.volume - diagonalCut.payload.volume - 102) < 0.001);
  console.log('PASS: overlapping window trim and diagonal cuts preserve their intended dimensions and a single house solid.');
  await view(assemblyBrowser.tab, 'chat');
  await assemblyBrowser.tab.locator('#new-design').click();
  await assemblyBrowser.tab.locator('#attach-tools').click();
  await assemblyBrowser.tab.locator('#photo').setInputFiles(['front', 'back', 'left', 'right'].map(referenceFile));
  await assemblyBrowser.tab.getByRole('button', { name: 'Remove photo 4' }).waitFor();
  await assemblyBrowser.tab.locator('#attachment-dialog [data-close]').click();
  await queueAndClose(assemblyBrowser, 'Build the house with paired window trim.');
  const finishedHouse = await openCleanInstall();
  await finishedHouse.tab.getByText('4 photos received by the builder', { exact: true }).waitFor();
  await finishedHouse.tab.locator('#chat-messages .chat-version-link').last().click();
  assert.equal(await finishedHouse.tab.locator('#preview-name').textContent(), houseModel.name);
  assert.match(await finishedHouse.tab.locator('#model-check').textContent(), /One connected solid/);
  console.log('PASS: a four-photo house build with the overlapping trim completes through the background worker.');



  const lettering = await compile(birthdayMug);
  assert.equal(lettering.status, 200);
  assert.equal(lettering.payload.solidCount, 1);
  assert.deepEqual(lettering.payload.omittedOperations, []);
  const misplaced = structuredClone(birthdayMug);
  misplaced.operations.at(-1).position.x += 22;
  const invalidLettering = await compile(misplaced);
  assert.equal(invalidLettering.status, 422);
  assert.match(invalidLettering.payload.error, /every letter to overlap/);
  console.log('PASS: birthday text compiles on a single solid and a misplaced line is rejected.');

  console.log('PASS: 121 explicit CAD operations and their patterned equivalent reached the mobile preview.');
  console.log('PASS: mobile owner sign-in, photo and scale, planning, real CadQuery compile, one repair, visible preview, failed-repair fallback, and reload.');
} finally {
  await browser?.close();
  server?.close();
  await rm(temporary, { recursive: true, force: true });
}
