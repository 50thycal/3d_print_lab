import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { handleSubscription } from '../subscription/access.js';
import { bracket } from '../src/spec.js';

const secret = 'this-is-a-fake-owner-code-for-tests';
const sameOrigin = { host: 'printlab.test', origin: 'https://printlab.test', 'content-type': 'application/json' };
const get = (headers = {}) => ({ method: 'GET', headers });
const post = (body, headers = {}) => ({ method: 'POST', headers: { ...sameOrigin, ...headers }, body });

test('blocks guests, cross-origin actions and invalid codes before reaching the worker', async () => {
  const noWorker = () => assert.fail('request reached the worker');
  const options = { secret, call: noWorker };
  assert.deepEqual(await handleSubscription(get(), options), { status: 200, payload: { available: true, owner: false, signedIn: false } });
  assert.equal((await handleSubscription(post({ action: 'connect' }), options)).status, 401);
  assert.equal((await handleSubscription(post({ action: 'unlock', code: secret }, { origin: 'https://evil.test' }), options)).status, 403);
  assert.equal((await handleSubscription(post({ action: 'unlock', code: 'nope' }), options)).status, 401);
});

test('signed owner browser session gates status and generation and expires', async () => {
  const call = async (action, input) => {
    if (action === 'status') return { status: 200, payload: { connected: true, plan: 'plus' } };
    assert.equal(action, 'generate');
    assert.equal(input.description, 'A bracket');
    return { status: 200, payload: { design: bracket } };
  };
  const options = { secret, now: 1000, call };
  const unlock = await handleSubscription(post({ action: 'unlock', code: secret }), options);
  assert.match(unlock.setCookie[0], /Secure; HttpOnly; SameSite=Strict/);
  assert.match(unlock.setCookie[1], /^__Host-printlab-person=; Max-Age=0/);
  const cookie = unlock.setCookie[0].split(';')[0];
  const headers = { cookie };
  assert.equal((await handleSubscription(get(headers), options)).payload.plan, 'plus');
  assert.deepEqual((await handleSubscription(post({ action: 'generate', input: { description: 'A bracket' } }, headers), options)).payload.design, bracket);
  assert.equal((await handleSubscription(post({ action: 'generate', input: { image: 'https://example.com/photo' } }, headers), options)).status, 400);
  assert.equal((await handleSubscription(post({ action: 'connect' }, { cookie: cookie + 'x' }), options)).status, 401);
  assert.equal((await handleSubscription(post({ action: 'connect' }, headers), { ...options, now: 30 * 24 * 60 * 60 + 1001 })).status, 401);
  assert.match((await handleSubscription(post({ action: 'lock' }, headers), options)).setCookie[0], /Max-Age=0/);
});

test('Codex device sign-in and photo turn use the documented private protocol', async () => {
  const root = await mkdtemp(join(tmpdir(), 'printlab-codex-test-'));
  let codex;
  try {
    await copyFile(new URL('../subscription/codex.mjs', import.meta.url), join(root, 'codex.mjs'));
    await copyFile(new URL('../src/spec.js', import.meta.url), join(root, 'spec.mjs'));
    await copyFile(new URL('../src/cad-spec.js', import.meta.url), join(root, 'cad-spec.js'));
    await copyFile(new URL('../src/parts.js', import.meta.url), join(root, 'parts.js'));
    await copyFile(new URL('../src/import-spec.js', import.meta.url), join(root, 'import-spec.js'));
    await copyFile(new URL('../src/marks.js', import.meta.url), join(root, 'marks.js'));
    await copyFile(new URL('../src/guided.js', import.meta.url), join(root, 'guided.js'));
    await copyFile(new URL('../src/guided.js', import.meta.url), join(root, 'guided.mjs'));
    const binary = join(root, 'mock-codex');
    const source = `#!${process.execPath}
const { createInterface } = require('node:readline');
const { existsSync, readFileSync } = require('node:fs');
let connected = false;
const reply = (id, result) => console.log(JSON.stringify({ id, result }));
const event = (method, params) => console.log(JSON.stringify({ method, params }));
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case 'initialize': return reply(id, {});
    case 'initialized': return;
    case 'account/read': return reply(id, { account: connected ? { type: 'chatgpt', planType: 'plus' } : null });
    case 'account/login/start':
      if (params.type !== 'chatgptDeviceCode') process.exit(1);
      setTimeout(() => {
        connected = true;
        event('account/login/completed', { loginId: 'login', success: true });
      }, 50);
      return reply(id, { type: 'chatgptDeviceCode', loginId: 'login', userCode: 'EXAMPLE-CODE', verificationUrl: 'https://auth.openai.com/codex/device' });
    case 'model/list':
      return reply(id, { data: [
        { model: 'photo-model', displayName: 'Photo Model', inputModalities: ['text', 'image'], defaultReasoningEffort: 'medium' },
        { model: 'text-model', displayName: 'Text Model', inputModalities: ['text'] },
      ] });
    case 'thread/start':
      if (!params.ephemeral || params.approvalPolicy !== 'never' || params.sandbox !== 'read-only') process.exit(1);
      return reply(id, { thread: { id: 'design' }, model: params.model || 'automatic-model' });
    case 'turn/start':
      if (!params.outputSchema.properties.reply) process.exit(1);
      const input = JSON.parse(params.input[0].text);
      if (input.conversation.length) {
        const photos = params.input.slice(1);
        if (input.referencePhotoCount !== 2 || photos.length !== 2 ||
            photos.some(photo => photo.type !== 'localImage' || !existsSync(photo.path)) ||
            photos.map(photo => readFileSync(photo.path, 'utf8')).join(',') !== 'image,angle') process.exit(1);
      }
      if (input.conversation.length && (params.effort !== 'medium' || input.referenceGrid?.squareSizeMm !== 25.4)) process.exit(1);
      event('model/rerouted', { threadId: 'different-thread', turnId: 'turn', toModel: 'unrelated-model' });
      if (input.conversation.length) event('model/rerouted', { threadId: 'design', turnId: 'turn', toModel: 'alternate-model' });
      event('item/started', { threadId: 'different-thread', item: { type: 'reasoning' } });
      event('item/started', { threadId: 'design', item: { type: 'reasoning' } });
      event('item/started', { threadId: 'design', item: { type: 'agentMessage', phase: 'final_answer' } });
      event('item/completed', { threadId: 'design', turnId: 'turn', item: {
        type: 'agentMessage', phase: 'final_answer', text: input.conversation.length ? ${JSON.stringify(JSON.stringify({ reply: 'I made the bracket.', design: bracket }))} : JSON.stringify({ reply: 'What does the bracket need to fit?', design: null }),
      } });
      event('turn/completed', { threadId: 'design', turn: { id: 'turn', status: 'completed', items: [] } });
      return reply(id, { turn: { id: 'turn' } });
    case 'account/logout': connected = false; return reply(id, {});
    case 'thread/unsubscribe': return reply(id, {});
    default: process.exit(1);
  }
});`;
    await writeFile(binary, source);
    await chmod(binary, 0o700);
    const { Codex } = await import(pathToFileURL(join(root, 'codex.mjs')).href);
    codex = new Codex(root, binary);
    const loggedIn = new Promise(resolve => codex.events.once('account/login/completed', resolve));
    assert.equal((await codex.connect()).login.code, 'EXAMPLE-CODE');
    await loggedIn;
    assert.deepEqual(await codex.status(), { connected: true, plan: 'plus' });
    const clarification = await codex.design({ description: 'A shelf bracket', measurement: '', image: null });
    assert.equal(clarification[0], 200);
    assert.equal(clarification[1].reply, 'What does the bracket need to fit?');
    assert.equal(clarification[1].design, null);
    assert.equal(clarification[1].model, 'automatic-model');
    assert.equal(clarification[1].choices.length, 3);
    const catalog = (await codex.status({ includeModels: true })).models;
    assert.deepEqual(catalog.map(model => [model.id, model.acceptsPhoto]), [['photo-model', true], ['text-model', false]]);
    const rejected = await codex.design({ model: 'text-model', image: 'data:image/png;base64,aW1hZ2U=' });
    assert.equal(rejected[0], 422);
    assert.match(rejected[1].error, /does not accept photos/);
    const phases = [];
    const result = await codex.design({
      description: 'A bracket 64 mm wide', measurement: '', model: 'photo-model',
      images: ['data:image/png;base64,aW1hZ2U=', 'data:image/png;base64,YW5nbGU='], previous: null, photoGrid: true,
      conversation: [{ role: 'user', text: 'A shelf bracket' }, { role: 'assistant', text: clarification[1].reply }],
    }, (phase, model) => phases.push(model ?? phase));
    assert.deepEqual(phases, ['photo-model', 'alternate-model', 'reasoning', 'replying', 'photoReceived']);
    assert.equal(result[0], 200);
    assert.equal(result[1].reply, 'I made the bracket.');
    assert.equal(result[1].model, 'alternate-model');
    assert.deepEqual(result[1].design.features, bracket.features);
    assert.equal(result[1].design.needsReview, true);
    assert.deepEqual(await codex.disconnect(), { connected: false });
  } finally {
    codex?.stop();
    await rm(root, { force: true, recursive: true });
  }
});
