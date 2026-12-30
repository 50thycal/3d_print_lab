import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Writable } from 'node:stream';
import test from 'node:test';
import { handleSubscriptionHttp } from '../api/subscription.js';
import { handleWorkspace } from '../api/workspace.js';
import { finishedBuild } from '../subscription/cad.js';

const secret = 'printlab-open-project-test-secret';
const record = '4102444800.' + 'a'.repeat(22);
const cookie = `__Host-printlab-owner=${record}.${createHmac('sha256', secret).update('printlab-owner:' + record).digest('base64url')}`;
const asset = 'b'.repeat(64);

function reply() {
  const chunks = [];
  const response = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
  const headers = {};
  Object.assign(response, {
    headers, setHeader: (name, value) => { headers[name] = value; },
    status(code) { response.code = code; return response; },
    json(payload) { response.payload = payload; return response; },
    text: () => Buffer.concat(chunks).toString(),
  });
  return response;
}
function storeWith(records, assets = {}) {
  return {
    async read(path) { if (records[path] instanceof Error) throw records[path]; return records[path] ? { data: records[path], etag: '1' } : null; },
    async write() { return true; },
    async paths(prefix) { return { paths: Object.keys(records).filter(path => path.startsWith(prefix)), cursor: null }; },
    async asset(path) { return assets[path] ? { stream: new Response(assets[path]).body } : null; },
  };
}
const get = async (url, store) => {
  const response = reply();
  await handleWorkspace({ method: 'GET', url, headers: { cookie, 'x-printlab-versions': 'refs' } }, response, { store, enqueue: async () => {}, legacyStore: null, secret });
  return response;
};

test('the whole library arrives in one request, and one unreadable chat does not hide the rest', async () => {
  const chat = id => ({ id, updated: 1, messages: [], versions: [], selected: -1 });
  const records = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`printlab/chats/c${index}.json`, chat('c' + index)]));
  records['printlab/chats/c7.json'] = new Error('unreadable');
  const { payload } = await get('/api/workspace?chats', storeWith(records));
  assert.equal(payload.chats.length, 29);
  assert.equal(payload.unavailable, 1);
  assert.equal(payload.cursor, null);
});

test('model files may stay in the browser, but failures and chats may not', async () => {
  const path = `printlab/assets/${asset}.preview.json`;
  const found = await get(`/api/workspace?asset=${asset}&format=preview.json`, storeWith({}, { [path]: '{"stl":"x"}' }));
  assert.match(found.headers['Cache-Control'], /private.*immutable/);
  assert.equal(found.text(), '{"stl":"x"}');
  const missing = await get(`/api/workspace?asset=${asset}&format=preview.json`, storeWith({}));
  assert.equal(missing.code, 404);
  assert.equal(missing.headers['Cache-Control'], 'private, no-store');
  assert.equal((await get('/api/workspace?chats', storeWith({}))).headers['Cache-Control'], 'private, no-store');
});

test('whose browser this is answers without waking ChatGPT', async () => {
  const call = async () => assert.fail('The ChatGPT worker was started.');
  const ask = async headers => {
    const response = reply();
    await handleSubscriptionHttp({ method: 'GET', url: '/api/subscription?owner', headers }, response, { secret, call, cloud: true });
    return response.payload;
  };
  assert.deepEqual(await ask({ cookie }), { available: true, owner: true, signedIn: true, cloud: true });
  assert.deepEqual(await ask({}), { available: true, owner: false, signedIn: false });
});

test('a finished build is reused, except one that dropped or moved something', async () => {
  const path = `printlab/assets/${asset}.preview.json`;
  const saved = value => finishedBuild(storeWith({}, { [path]: JSON.stringify(value) }), asset);
  assert.deepEqual(await saved({ stl: 'x', dimensions: [1, 2, 3] }), { status: 200, payload: { stl: 'x', dimensions: [1, 2, 3], asset } });
  assert.equal(await saved({ stl: 'x', failures: [{ index: 1 }] }), null);
  assert.equal(await saved({ stl: 'x', adjusted: [{ index: 1 }] }), null);
  assert.equal(await finishedBuild(storeWith({}), asset), null);
  assert.equal(await finishedBuild(null, asset), null);
});
