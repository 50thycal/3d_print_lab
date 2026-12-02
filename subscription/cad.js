import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Sandbox } from '@vercel/sandbox';

const install = `set -eu
umask 077
if [ ! -f "$1/ready" ]; then
  sudo -n dnf -q install -y libglvnd-glx libX11
  uv pip install --only-binary :all: --target "$1/packages" 'cadquery==2.7.0'
  PYTHONPATH="$1/packages" python -c 'import cadquery'
  touch "$1/ready"
fi
`;

export async function compileCad(design, selected) {
  const [sandbox, compiler] = await Promise.all([
    Sandbox.getOrCreate({
      name: 'printlab-cadquery', persistent: true, runtime: 'python3.13',
      resources: { vcpus: 2 }, timeout: 10 * 60_000, keepLastSnapshots: { count: 1 },
    }),
    readFile(join(process.cwd(), 'subscription/build-cad.py')),
  ]);
  if (sandbox.expiresAt && sandbox.expiresAt.getTime() - Date.now() < 90_000) {
    await sandbox.extendTimeout(120_000).catch(() => {});
  }
  const root = posix.join(sandbox.cwd, '.printlab-cadquery');
  const task = posix.join(root, randomUUID());
  const setup = await sandbox.runCommand('mkdir', ['-p', task]);
  if (setup.exitCode !== 0) throw new Error('Could not prepare the CAD worker.');
  const script = posix.join(task, 'build-cad.py');
  const input = posix.join(task, 'design.json');
  const output = posix.join(task, 'result.json');
  try {
    await sandbox.writeFiles([
      { path: script, content: compiler },
      { path: input, content: Buffer.from(JSON.stringify(design)) },
    ]);
    const ready = await sandbox.runCommand('flock', [posix.join(root, 'setup.lock'), 'bash', '-c', install, 'printlab', root]);
    if (ready.exitCode !== 0) throw new Error('Could not install the CAD worker.');
    const run = await sandbox.runCommand({
      cmd: 'timeout', args: ['65', 'python', script, input, output, selected === null || selected === undefined ? '' : String(selected)],
      env: { PYTHONPATH: posix.join(root, 'packages') },
    });
    if (run.exitCode === 124) return { status: 422, payload: { error: 'The CAD build took too long. Simplify the design.', code: 'compile_timeout' } };
    if (run.exitCode !== 0) throw new Error('The CAD worker could not build this design.');
    const result = await sandbox.readFileToBuffer({ path: output });
    return JSON.parse(result.toString('utf8'));
  } finally {
    await sandbox.runCommand('rm', ['-rf', task]).catch(() => {});
  }
}
