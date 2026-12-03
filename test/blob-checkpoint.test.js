import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { privateStore, updateRecord } from '../subscription/private-store.js';

const require = createRequire(import.meta.resolve('@vercel/blob'));
const { getGlobalDispatcher, MockAgent, setGlobalDispatcher } = require('undici');

test('checkpoint updates request the original ETag instead of a compressed representation', async t => {
  const previousToken = process.env.BLOB_READ_WRITE_TOKEN;
  const previousDispatcher = getGlobalDispatcher();
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_test_token';
  t.after(async () => {
    setGlobalDispatcher(previousDispatcher);
    await agent.close();
    if (previousToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = previousToken;
  });

  const originalTag = '"stored-version"';
  const path = '/printlab/jobs/example.json';
  const origin = 'https://test.private.blob.vercel-storage.com';
  const record = { phase: 'build', plan: 'Cable layout and flange. '.repeat(100) };
  agent.get(origin).intercept({
    method: 'GET', path: path + '?cache=0', headers: { 'accept-encoding': 'identity' },
  }).reply(200, record, { headers: { etag: originalTag } });
  agent.get('https://vercel.com').intercept({
    method: 'PUT', path: value => value.startsWith('/api/blob/'), headers: { 'x-if-match': originalTag },
  }).reply(200, { url: origin + path, pathname: path.slice(1) });

  const updated = await updateRecord(privateStore, path.slice(1), previous => ({ ...previous, phase: 'compile' }));
  assert.equal(updated.phase, 'compile');
  agent.assertNoPendingInterceptors();
});
