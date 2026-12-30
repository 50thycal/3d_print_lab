import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { handlePeople } from '../api/people.js';
import { handleWorkspace } from '../api/workspace.js';
import { handleSource } from '../api/source.js';
import { handleSubscriptionHttp } from '../api/subscription.js';
import { accountStore, accountSuffix } from '../subscription/people.js';
import { bracket } from '../src/spec.js';

const secret = 'this-is-a-fake-owner-code-for-tests';
const start = 1_800_000_000;

function memoryStore() {
  const files = new Map();
  let revision = 0;
  return {
    files,
    async read(path) { const found = files.get(path); return found ? { data: structuredClone(found.data), etag: found.etag } : null; },
    async write(path, data, etag) {
      if (files.get(path)?.etag !== etag) return null;
      files.set(path, { data: structuredClone(data), etag: String(++revision) });
      return true;
    },
    async remove(path) { files.delete(path); },
    async asset(path) { return files.has(path) ? { stream: new Response(files.get(path).bytes).body } : null; },
    async writeAsset(path, bytes) { files.set(path, { bytes }); },
    async paths(prefix) { return { paths: [...files.keys()].filter(path => path.startsWith(prefix) && !path.slice(prefix.length).includes('/')), cursor: null }; },
  };
}

function reply() {
  const headers = {};
  return {
    headers, setHeader(name, value) { headers[name] = value; },
    status(code) { this.code = code; return this; }, json(payload) { this.payload = payload; return this; },
  };
}

/** A small PrintLab with one library in memory. Each browser keeps its own cookies. */
function lab(options = {}) {
  const store = memoryStore();
  let now = start;
  const calls = [];
  const queued = [];
  const browser = () => {
    const jar = new Map();
    let account;
    const send = async (handler, { method = 'POST', url = '/', body, headers = {}, claim = account } = {}, extra = {}) => {
      const response = reply();
      await handler({ method, url, body, headers: {
        host: 'lab.test', origin: 'https://lab.test', 'content-type': 'application/json',
        cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '), ...(claim && { 'x-printlab-account': claim }), ...headers,
      } }, response, { store, secret, ...extra });
      for (const line of [response.headers['Set-Cookie'] ?? []].flat()) {
        const [name, value] = line.split(';')[0].split(/=(.*)/s);
        if (/Max-Age=0/.test(line)) jar.delete(name); else jar.set(name, value);
      }
      if (response.payload?.signedIn) account = response.payload.person?.id ?? 'owner';
      return response;
    };
    return {
      jar,
      people: body => send(handlePeople, { body }, { now }),
      workspace: (body, request) => send(handleWorkspace, { body, ...request }, { enqueue: async (...task) => { queued.push(task); }, legacyStore: options.legacyStore ?? null }),
      get: (url, request) => send(handleWorkspace, { method: 'GET', url, ...request }, { legacyStore: options.legacyStore ?? null }),
      ai: body => send(handleSubscriptionHttp, { body }, { call: async (action, input, progress, details) => { calls.push({ action, ...details }); return { status: 200, payload: { connected: false } }; }, compile: async (design, selected, details) => { calls.push({ action: 'compile', ...details }); return { status: 200, payload: {} }; } }),
      who: () => send(handleSubscriptionHttp, { method: 'GET', url: '/api/subscription?owner' }),
      upload: headers => send(handleSource, { url: `/api/source?id=${'a'.repeat(64)}&part=0`, body: Buffer.alloc(4), headers: { 'content-type': 'application/octet-stream', ...headers } }),
    };
  };
  return { store, calls, queued, browser, later: seconds => { now += seconds; } };
}

const chat = (id, extra = {}) => ({ id, updated: 5, messages: [{ role: 'user', text: 'Hello ' + id }], versions: [], selected: -1, ...extra });
const password = 'a long enough password';

async function withSam() {
  mock.timers.enable({ apis: ['Date'], now: start * 1000 });
  const place = lab();
  const owner = place.browser();
  assert.equal((await owner.ai({ action: 'unlock', code: secret })).code, 200);
  const { payload } = await owner.people({ action: 'invite', name: ' Sam ' });
  const sam = place.browser();
  assert.deepEqual((await sam.people({ action: 'invited', token: payload.token })).payload, { name: 'Sam' });
  const joined = await sam.people({ action: 'join', token: payload.token, password });
  assert.equal(joined.code, 200);
  assert.equal(joined.payload.owner, false);
  assert.equal(joined.payload.person.name, 'Sam');
  return { ...place, owner, sam, token: payload.token, id: payload.person.id };
}
test.afterEach(() => mock.timers.reset());

test('someone who was let in picks a password once, and can sign in again with their name', async () => {
  const { browser, token, owner } = await withSam();
  const late = browser();
  assert.equal((await late.people({ action: 'join', token, password: 'another long password' })).code, 410);
  assert.equal((await late.people({ action: 'sign-in', name: 'Sam', password: 'wrong password' })).code, 401);
  assert.equal((await late.people({ action: 'sign-in', name: 'Nobody', password })).code, 401);
  assert.equal((await late.people({ action: 'sign-in', name: 'sam', password })).code, 200);
  assert.equal((await late.who()).payload.person.name, 'Sam');
  assert.deepEqual((await owner.people({ action: 'list' })).payload.people.map(({ name, state }) => [name, state]), [['Sam', 'joined']]);
  assert.equal((await owner.people({ action: 'invite', name: 'SAM' })).code, 409);
});

test('no password, code or link is kept in readable form', async () => {
  const { store, token } = await withSam();
  const saved = JSON.stringify([...store.files]);
  for (const hidden of [password, token.split('.')[1], secret]) assert.equal(saved.includes(hidden), false);
});

test('guests and other people cannot let anyone in or see who is there', async () => {
  const { sam, browser, id } = await withSam();
  for (const action of ['list', 'invite', 'renew', 'pause', 'resume']) {
    assert.equal((await sam.people({ action, name: 'Eve', id })).code, 403);
    assert.equal((await browser().people({ action, name: 'Eve', id })).code, 401);
  }
});

test('guessing passwords is slowed down, and a new link always works', async () => {
  const { owner, browser, later, id } = await withSam();
  const guess = browser();
  for (let count = 0; count < 8; count++) assert.equal((await guess.people({ action: 'sign-in', name: 'Sam', password: 'guess number ' + count })).code, 401);
  assert.equal((await guess.people({ action: 'sign-in', name: 'Sam', password })).code, 429);
  const renewed = await owner.people({ action: 'renew', id });
  assert.equal((await guess.people({ action: 'join', token: renewed.payload.token, password: 'a brand new password' })).code, 200);
  later(1);
  assert.equal((await browser().people({ action: 'sign-in', name: 'Sam', password: 'a brand new password' })).code, 200);
  assert.equal((await browser().people({ action: 'sign-in', name: 'Sam', password })).code, 401);
});

test('a link runs out after a week', async () => {
  mock.timers.enable({ apis: ['Date'], now: start * 1000 });
  const { browser, later } = lab();
  const owner = browser();
  await owner.ai({ action: 'unlock', code: secret });
  const { payload } = await owner.people({ action: 'invite', name: 'Sam' });
  later(7 * 24 * 60 * 60 + 1);
  assert.equal((await browser().people({ action: 'join', token: payload.token, password })).code, 410);
});

test('each person sees and changes only their own library', async () => {
  const { store, owner, sam, id, queued } = await withSam();
  await owner.workspace({ action: 'save', chat: chat('mine', { versions: [{ design: bracket, parent: -1 }], selected: 0 }) });
  const ownerFiles = JSON.stringify([...store.files].filter(([path]) => !path.startsWith('printlab/people/') && !path.startsWith('printlab/members/')));
  assert.deepEqual((await sam.get('/api/workspace?chats')).payload.chats, []);
  assert.equal((await sam.get('/api/workspace?id=mine')).payload.chat, null);
  const [version] = [...store.files.keys()].filter(path => path.startsWith('printlab/versions/')).map(path => path.slice(18, -5));
  assert.equal((await sam.get('/api/workspace?version=' + version)).code, 404);
  store.files.set(`printlab/assets/${'b'.repeat(64)}.stl`, { bytes: 'solid' });
  assert.equal((await sam.get(`/api/workspace?asset=${'b'.repeat(64)}&format=stl`)).code, 404);
  store.files.delete(`printlab/assets/${'b'.repeat(64)}.stl`);
  // The same id in two libraries is two projects.
  await sam.workspace({ action: 'save', chat: chat('mine', { title: 'Of Sam' }) });
  await sam.workspace({ action: 'folder', name: 'Garage' });
  await sam.upload();
  assert.equal((await owner.get('/api/workspace?id=mine')).payload.chat.title, undefined);
  assert.equal((await owner.get('/api/workspace?folders')).payload.folders.includes('Garage'), false);
  assert.equal(JSON.stringify([...store.files].filter(([path]) => !path.startsWith('printlab/people/') && !path.startsWith('printlab/members/'))), ownerFiles);
  assert.deepEqual((await owner.get('/api/workspace?chats')).payload.chats.map(item => item.id), ['mine']);
  // Builds carry the name of the person who started them.
  const started = await sam.workspace({ action: 'start', id: 'job', chat: chat('new'), input: { description: 'A hook' } });
  assert.equal(started.code, 202);
  assert.deepEqual(queued, [['job', 'build', 0, 0, 0, id]]);
  assert.ok(store.files.has(`printlab/people/${id}/jobs/job.json`));
  assert.equal(store.files.has('printlab/jobs/job.json'), false);
});

test('ChatGPT and the CAD worker are always asked for by account', async () => {
  const { owner, sam, calls, id } = await withSam();
  await sam.ai({ action: 'connect' });
  await sam.ai({ action: 'generate', input: { description: 'A hook' } });
  await owner.ai({ action: 'connect' });
  assert.deepEqual(calls, [{ action: 'connect', account: id }, { action: 'generate', account: id }, { action: 'connect', account: 'owner' }]);
  assert.equal(accountSuffix('owner'), '');
  assert.equal(accountSuffix(id), '-' + id);
  for (const nobody of [undefined, null, '', 'p', 'P' + id, '../owner']) {
    assert.throws(() => accountSuffix(nobody));
    assert.throws(() => accountStore(memoryStore(), nobody));
  }
});

test('no path leads out of a person’s folder', async () => {
  const own = accountStore(memoryStore(), 'pabcdefghijkl');
  for (const path of ['printlab/../chats/x.json', 'secrets/x', '/printlab/x', undefined]) await assert.rejects(async () => own.read(path));
});

test('a pause signs someone out everywhere, and keeps their work', async () => {
  const { owner, sam, later, store, id } = await withSam();
  await sam.workspace({ action: 'save', chat: chat('hook') });
  assert.equal((await owner.people({ action: 'pause', id })).payload.person.state, 'paused');
  later(20);
  assert.equal((await sam.who()).payload.signedIn, false);
  assert.equal((await sam.get('/api/workspace?chats')).code, 401);
  assert.equal((await sam.people({ action: 'sign-in', name: 'Sam', password })).code, 403);
  await owner.people({ action: 'resume', id });
  assert.equal((await sam.people({ action: 'sign-in', name: 'Sam', password })).code, 200);
  assert.deepEqual((await sam.get('/api/workspace?chats')).payload.chats.map(item => item.id), ['hook']);
  assert.ok(store.files.has(`printlab/people/${id}/chats/hook.json`));
});

test('an open page of one person cannot save into the library of the next one on the same browser', async () => {
  const { owner, store, id } = await withSam();
  const before = store.files.size;
  assert.equal((await owner.people({ action: 'sign-in', name: 'Sam', password })).payload.person.id, id);
  assert.equal(owner.jar.has('__Host-printlab-owner'), false);
  assert.equal((await owner.workspace({ action: 'save', chat: chat('mine') }, { claim: 'owner' })).code, 409);
  assert.equal((await owner.workspace({ action: 'save', chat: chat('mine') }, { claim: '' })).code, 409);
  assert.equal((await owner.get('/api/workspace?chats', { claim: 'owner' })).code, 409);
  assert.equal((await owner.upload({ 'x-printlab-account': 'owner' })).code, 409);
  assert.equal(store.files.size, before);
});

test('a changed or borrowed cookie is worth nothing', async () => {
  const { sam, browser, id } = await withSam();
  const cookie = sam.jar.get('__Host-printlab-person');
  const thief = browser();
  for (const value of [cookie.replace(id, 'p' + 'a'.repeat(12)), cookie.slice(0, -1) + (cookie.endsWith('A') ? 'B' : 'A'), cookie.replace(/^(p\w+)\.1\./, '$1.2.')]) {
    thief.jar.set('__Host-printlab-person', value);
    assert.equal((await thief.who()).payload.signedIn, false);
  }
  thief.jar.set('__Host-printlab-owner', cookie);
  thief.jar.delete('__Host-printlab-person');
  assert.equal((await thief.who()).payload.owner, false);
});
