// Shapes that the AI writes as code of its own. That code is never trusted.
// It runs in a machine made only for it: a copy of an image with nothing but Python and CadQuery, without a network, keys,
// projects or anybody's ChatGPT sign-in. All that comes back is the solid, and then the machine is gone.
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Sandbox } from '@vercel/sandbox';
import { updateRecord } from './private-store.js';
import { workspaceStore } from './workspace-store.js';

const imagePath = 'printlab/code-image.json';
const imageVersion = 1;
const imageDays = 25;
const tools = '/vercel/sandbox/tools';
const maxShape = 12_000_000;
export const codeRunner = () => readFile(join(process.cwd(), 'subscription/run-code.py'));

const install = `set -eu
sudo -n dnf -q install -y libglvnd-glx libX11
uv pip install --only-binary :all: --target "$1" 'cadquery==2.7.0'
PYTHONPATH="$1" python -c 'import cadquery'
`;

async function makeImage(store) {
  const sandbox = await Sandbox.create({ runtime: 'python3.13', resources: { vcpus: 2 }, timeout: 5 * 60_000, persistent: false });
  try {
    const ready = await sandbox.runCommand('bash', ['-c', install, 'printlab', tools]);
    if (ready.exitCode !== 0) throw new Error('Could not prepare the machine for design code.');
    const { snapshotId } = await sandbox.snapshot({ expiration: (imageDays + 5) * 86_400_000 });
    const image = { version: imageVersion, snapshotId, made: Date.now() };
    await updateRecord(store, imagePath, () => image).catch(() => {});
    return image;
  } catch (error) {
    await sandbox.stop().catch(() => {});
    throw error;
  }
}

/** A fresh machine that can reach nothing and that nothing is on. */
async function openMachine(store, onPrepare) {
  const start = ({ snapshotId }) => Sandbox.create({
    source: { type: 'snapshot', snapshotId }, networkPolicy: 'deny-all', resources: { vcpus: 2 }, timeout: 150_000, persistent: false,
  });
  const image = (await store.read(imagePath))?.data;
  if (image?.version === imageVersion && Date.now() - image.made < imageDays * 86_400_000) {
    try { return await start(image); }
    catch (error) { console.warn(JSON.stringify({ event: 'printlab.code.image_gone', kind: error?.name, status: error?.response?.status })); }
  }
  onPrepare();
  return start(await makeImage(store));
}

// The policy says there is no network. This is what the machine itself finds, and one that gets through is not used.
const reach = `import socket
for place in (("1.1.1.1", 443), ("vercel.com", 443)):
    try: socket.create_connection(place, 1.5).close()
    except OSError: continue
    raise SystemExit(7)
`;

/** Runs each piece of code in the machine. Gives { brep } or { error } for every one. */
async function runInMachine(jobs, { store = workspaceStore, onPrepare = () => {} } = {}) {
  if (!store) throw new Error('Design code needs the PrintLab workspace.');
  const machine = await openMachine(store, onPrepare);
  try {
    if (machine.networkPolicy !== 'deny-all') throw new Error('The machine for design code is not closed off.');
    const folder = posix.join(machine.cwd, randomUUID());
    const [probe] = await Promise.all([
      machine.runCommand('timeout', ['8', 'python', '-c', reach]),
      machine.runCommand('mkdir', ['-p', folder]).then(async () => machine.writeFiles([
        { path: posix.join(folder, 'run-code.py'), content: await codeRunner() },
        ...jobs.map((job, index) => ({ path: posix.join(folder, `${index}.in`), content: Buffer.from(JSON.stringify(job)) })),
      ])),
    ]);
    if (![0, 124].includes(probe.exitCode)) throw new Error('The machine for design code can reach the network.');
    console.info(JSON.stringify({ event: 'printlab.code.machine', jobs: jobs.length, network: 'closed' }));
    return await Promise.all(jobs.map(async (_, index) => {
      const run = await machine.runCommand({
        cmd: 'timeout', args: ['-k', '5', '60', 'python', '-I', '-c', `import sys, runpy; sys.path.insert(0, ${JSON.stringify(tools)}); sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name="__main__")`,
          posix.join(folder, 'run-code.py'), posix.join(folder, `${index}.in`), posix.join(folder, `${index}.out`)],
      });
      const found = await machine.readFileToBuffer({ path: posix.join(folder, `${index}.json`) }).catch(() => null);
      if (!found) return { error: run.exitCode === 124 || run.exitCode === 137 ? 'The code took longer than a minute. Use fewer or simpler shapes.' : 'The code stopped without making a shape. Use fewer or simpler shapes.' };
      const { error } = readAnswer(found);
      if (error) return { error };
      const brep = await machine.readFileToBuffer({ path: posix.join(folder, `${index}.brep`) }).catch(() => null);
      return brep ? { brep } : { error: 'The code did not leave a shape.' };
    }));
  } finally {
    await machine.stop().catch(() => {});
  }
}

/** What the machine says is text from outside, so only a short plain line of it is used. */
export function readAnswer(bytes) {
  try {
    const { error } = JSON.parse(bytes.toString('utf8').slice(0, 5000));
    return error ? { error: String(error).replace(/[\p{Cc}\s]+/gu, ' ').slice(0, 400) } : {};
  } catch { return { error: 'The code did not finish properly.' }; }
}

export const usesCode = design => Boolean(design?.operations?.some(operation => operation.kind === 'code'));

/**
 * Makes every shape that is written as code. Gives the design with a file name or a fault on each of them, and the files.
 * The same code with the same sizes always gives the same shape, so a finished one is kept with the account.
 */
export async function makeCodeShapes(design, { store, run = runInMachine }) {
  const runner = await codeRunner();
  const jobs = new Map();
  for (const { kind, code, sizes } of design.operations) {
    if (kind !== 'code') continue;
    const job = { code, sizes: sizes.map(({ name, value }) => ({ name, value })) };
    jobs.set(createHash('sha256').update(runner).update(JSON.stringify(job)).digest('hex'), job);
  }
  const made = new Map();
  await Promise.all([...jobs.keys()].map(async key => {
    const kept = await store?.asset(`printlab/assets/${key}.brep`).catch(() => null);
    if (kept?.stream) made.set(key, { brep: Buffer.from(await new Response(kept.stream).arrayBuffer()) });
  }));
  const missing = [...jobs].filter(([key]) => !made.has(key));
  let prepared = false;
  if (missing.length) {
    const results = await run(missing.map(([, job]) => job), { onPrepare: () => { prepared = true; } });
    await Promise.all(missing.map(async ([key], index) => {
      let result = results[index];
      if (result.brep?.length > maxShape) result = { error: 'The shape has too much detail to use. Make it simpler.' };
      made.set(key, result);
      if (result.brep) await store?.writeAsset(`printlab/assets/${key}.brep`, result.brep, 'application/octet-stream').catch(() => {});
    }));
  }
  const operations = design.operations.map(operation => {
    if (operation.kind !== 'code') return operation;
    const key = createHash('sha256').update(runner).update(JSON.stringify({ code: operation.code, sizes: operation.sizes.map(({ name, value }) => ({ name, value })) })).digest('hex');
    const { brep, error } = made.get(key);
    const { code: _code, ...rest } = operation;
    return { ...rest, ...(brep ? { file: key + '.brep' } : { fault: error }) };
  });
  return { design: { ...design, operations }, files: [...made].filter(([, { brep }]) => brep).map(([key, { brep }]) => ({ name: key + '.brep', content: brep })), prepared };
}
