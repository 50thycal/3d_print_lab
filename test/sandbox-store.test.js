import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { createSandboxStore } from '../subscription/sandbox-store.js';

const run = promisify(execFile);

test('the backup store is atomic across workers and can reopen private assets', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'printlab-workspace-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  async function optional(action) {
    try { return await action(); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  const open = async () => ({
    cwd,
    readFileToBuffer: ({ path }) => optional(() => readFile(path)),
    readFile: ({ path }) => optional(async () => { await stat(path); return createReadStream(path); }),
    writeFiles: files => Promise.all(files.map(file => writeFile(file.path, file.content, { mode: file.mode }))),
    async runCommand(command, args) {
      try {
        const result = await run(command.cmd ?? command, command.args ?? args, { cwd });
        return { exitCode: 0, stdout: async () => result.stdout };
      } catch (error) {
        if (typeof error.code !== 'number') throw error;
        return { exitCode: error.code };
      }
    },
  });
  const first = createSandboxStore(open);
  const second = createSandboxStore(open);
  const record = 'printlab/chats/photo.json';
  assert.equal(await first.read(record), null);
  const initial = await first.write(record, { stage: 'build' });
  const writes = await Promise.all([
    first.write(record, { stage: 'compile' }, initial.etag),
    second.write(record, { stage: 'repair' }, initial.etag),
  ]);
  assert.equal(writes.filter(Boolean).length, 1);
  assert.equal(await second.write(record, { stage: 'replace' }), null);
  assert.deepEqual((await second.paths('printlab/chats/')).paths, [record]);
  assert.ok(['compile', 'repair'].includes((await second.read(record)).data.stage));
  const photo = 'printlab/job-photos/sample.json';
  const data = 'A'.repeat(400_000);
  await first.write(photo, { image: data });
  assert.equal((await second.read(photo)).data.image.length, data.length);
  await first.remove(photo);
  assert.equal(await first.read(photo), null);
  const asset = 'printlab/assets/example.stl';
  await first.writeAsset(asset, Buffer.from([0, 255, 2]));
  assert.deepEqual([...new Uint8Array(await new Response((await second.asset(asset)).stream).arrayBuffer())], [0, 255, 2]);
  await assert.rejects(() => first.read('printlab/../../test'), /Invalid workspace path/);
});
