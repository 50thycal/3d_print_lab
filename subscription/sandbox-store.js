import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
import { Sandbox } from '@vercel/sandbox';

const etag = bytes => createHash('sha256').update(bytes).digest('hex');
const timeout = () => AbortSignal.timeout(20_000);

// Stage bytes in a separate file and compare and replace under a filesystem lock.
const commitFile = `
const fs = require('node:fs');
const crypto = require('node:crypto');
const [staged, target, expected] = process.argv.slice(1);
let previous;
try { previous = fs.readFileSync(target); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const current = previous && crypto.createHash('sha256').update(previous).digest('hex');
if (expected !== '*' && (expected || undefined) !== current) process.exitCode = 3;
else fs.renameSync(staged, target);
fs.rmSync(staged, { force: true });
`;

function filePath(sandbox, path) {
  if (typeof path !== 'string' || !/^printlab\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(path) ||
      path.split('/').some(part => part === '..' || part === '.')) throw new Error('Invalid workspace path.');
  return posix.join(sandbox.cwd, '.printlab-storage', path);
}

export function createSandboxStore(openSandbox) {
  async function write(path, bytes, expected) {
    const sandbox = await openSandbox();
    const target = filePath(sandbox, path);
    const dir = posix.dirname(target);
    const staged = posix.join(dir, '.' + randomUUID() + '.tmp');
    const signal = timeout();
    const mkdir = await sandbox.runCommand('mkdir', ['-m', '700', '-p', dir], { signal });
    if (mkdir.exitCode !== 0) throw new Error('Could not prepare workspace storage.');
    try {
      await sandbox.writeFiles([{ path: staged, content: bytes, mode: 0o600 }], { signal });
      const committed = await sandbox.runCommand('flock', ['-w', '5', target + '.lock', 'node', '-e', commitFile, staged, target, expected], { signal });
      if (committed.exitCode === 3) return null;
      if (committed.exitCode !== 0) throw new Error('Could not save workspace data.');
      return { etag: etag(bytes) };
    } catch (error) {
      await sandbox.runCommand('rm', ['-f', staged], { signal: AbortSignal.timeout(3000) }).catch(() => {});
      throw error;
    }
  }

  return {
    async read(path) {
      const sandbox = await openSandbox();
      const bytes = await sandbox.readFileToBuffer({ path: filePath(sandbox, path) }, { signal: timeout() });
      return bytes ? { data: JSON.parse(bytes.toString('utf8')), etag: etag(bytes) } : null;
    },
    write: (path, data, expected) => write(path, Buffer.from(JSON.stringify(data)), expected ?? ''),
    writeAsset: (path, bytes) => write(path, bytes, '*'),
    async asset(path) {
      const sandbox = await openSandbox();
      const stream = await sandbox.readFile({ path: filePath(sandbox, path) }, { signal: AbortSignal.timeout(60_000) });
      return stream ? { stream: Readable.toWeb(stream) } : null;
    },
    async remove(path) {
      const sandbox = await openSandbox();
      const target = filePath(sandbox, path);
      const result = await sandbox.runCommand('rm', ['-f', target], { signal: timeout() });
      if (result.exitCode !== 0) throw new Error('Could not remove temporary build data.');
    },
    async paths(prefix, cursor) {
      const sandbox = await openSandbox();
      const dir = filePath(sandbox, prefix.replace(/\/$/, ''));
      const result = await sandbox.runCommand({
        cmd: 'node', args: ['-e', `
const fs = require('node:fs');
const [dir, cursor] = process.argv.slice(1);
let files = [];
try { files = fs.readdirSync(dir); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const page = files.filter(name => /^[A-Za-z0-9_-]+\\.json$/.test(name) && name > cursor).sort().slice(0, 101);
console.log(JSON.stringify({ files: page.slice(0, 100), cursor: page.length > 100 ? page[99] : null }));
`, dir, cursor ?? ''], signal: timeout(),
      });
      if (result.exitCode !== 0) throw new Error('Could not list workspace chats.');
      const page = JSON.parse(await result.stdout({ signal: timeout() }));
      return { paths: page.files.map(name => prefix + name), cursor: page.cursor };
    },
  };
}

let opening;
let opened;
let openedAt = 0;
export const sandboxStore = createSandboxStore(async () => {
  // Looking the workspace up costs a round trip, so one answer serves the requests of the next minute.
  // The client wakes a workspace that stopped meanwhile.
  if (opened && Date.now() - openedAt < 60_000) return opened;
  opening ??= Sandbox.getOrCreate({
    name: process.env.PRINTLAB_WORKSPACE_SANDBOX || 'printlab-workspace' + (process.env.VERCEL_ENV === 'preview' ? '-preview' : ''),
    persistent: true, timeout: 5 * 60_000, resources: { vcpus: 1 },
    keepLastSnapshots: { count: 1 }, signal: timeout(),
  });
  try {
    opened = await opening;
    openedAt = Date.now();
    return opened;
  } finally { opening = undefined; }
});
