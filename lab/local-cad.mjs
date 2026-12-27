// The CAD worker on this computer, for tests. The server code for uploaded models runs unchanged on top of it.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { compileImported, inspectUpload } from '../subscription/imported.js';

const python = process.env.PRINTLAB_PYTHON ?? 'python3';

export function memoryStore() {
  const records = new Map();
  const assets = new Map();
  return {
    records, assets,
    read: async path => structuredClone(records.get(path) ?? null),
    remove: async path => { records.delete(path); assets.delete(path); },
    write: async (path, data, etag) => {
      if (records.get(path)?.etag !== etag) return null;
      records.set(path, { data: structuredClone(data), etag: randomUUID() });
      return true;
    },
    paths: async prefix => ({ paths: [...records.keys()].filter(path => path.startsWith(prefix)), cursor: null }),
    asset: async path => assets.has(path) ? { stream: new Response(assets.get(path)).body } : null,
    writeAsset: async (path, bytes) => { assets.set(path, Buffer.from(bytes)); },
  };
}

const sandbox = {
  runCommand(command, args) {
    const { cmd, args: list = [], env = {} } = typeof command === 'string' ? { cmd: command, args } : command;
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, list, { env: { ...process.env, ...env, PATH: (python.includes('/') ? dirname(python) + delimiter : '') + process.env.PATH } });
      let output = '';
      let errors = '';
      child.stdout.on('data', data => { output += data; });
      child.stderr.on('data', data => { errors += data; });
      child.on('error', reject);
      child.on('close', exitCode => {
        if (exitCode && cmd !== 'test') console.error(`${cmd} ${list.slice(0, 3).join(' ')}: exit ${exitCode}\n${errors.slice(-3000)}`);
        resolve({ exitCode, stdout: async () => output });
      });
    });
  },
  writeFiles: files => Promise.all(files.map(({ path, content }) => writeFile(path, content))),
  readFileToBuffer: ({ path }) => readFile(path).catch(() => null),
};

export async function localCad(store) {
  const root = await mkdtemp(join(tmpdir(), 'printlab-local-cad-'));
  await mkdir(join(root, 'packages'));
  await writeFile(join(root, 'triangles-ready'), '');
  const openCad = async () => ({ sandbox, root });
  return {
    root, openCad,
    compile: (design, selected, options = {}) => compileImported(design, selected, { ...options, openCad, task: randomUUID(), store }),
    inspect: details => inspectUpload(details, { openCad, task: randomUUID(), store }),
  };
}
