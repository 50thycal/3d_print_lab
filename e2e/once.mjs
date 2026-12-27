// Slices the sample pegs in e2e/once with Bambu Studio and says which nozzle prints each color. Never merge.
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
const run = promisify(execFile);
const folder = join(process.env.BAMBU_RESOURCES, 'profiles/BBL');
const whole = async (kind, name) => {
  const { inherits, include = [], ...own } = JSON.parse(await readFile(join(folder, kind, name + '.json')));
  const base = [];
  for (const parent of [inherits, ...[include].flat()].filter(Boolean)) base.push(await whole(kind, parent));
  return Object.assign({}, ...base, own);
};
for (const [kind, name] of [['machine', 'Bambu Lab X2D'], ...['0.2', '0.4'].map(size => ['machine', `Bambu Lab X2D ${size} nozzle`]), ['process', '0.20mm Standard @BBL X2D'], ['process', '0.10mm Standard @BBL X2D 0.2 nozzle'], ...['0.2', '0.4'].map(size => ['filament', `Bambu PLA Basic @BBL X2D ${size} nozzle`])]) {
  await mkdir(join(folder, kind + '_full'), { recursive: true });
  await writeFile(join(folder, kind + '_full', name + '.json'), JSON.stringify({ ...await whole(kind, name), inherits: '', from: 'system' }));
}
const out = resolve(process.argv[2]);
const slice = async name => {
  const to = join(out, name);
  await mkdir(to, { recursive: true });
  const done = await run(process.env.BAMBU_STUDIO, ['--debug', '2', '--uptodate', '--slice', '0', '--outputdir', to, '--export-3mf', 'sliced.3mf', resolve('e2e/once', name + '.3mf')], { maxBuffer: 1e8, timeout: 600_000 }).catch(error => ({ stdout: 'STOPPED ' + error.code + '\n' + error.stdout, stderr: error.stderr }));
  await writeFile(join(to, 'log.txt'), done.stdout + done.stderr);
  console.log('FILE', name, done.stdout.slice(-1200), done.stderr.slice(-600));
  const info = (await run('unzip', ['-p', join(to, 'sliced.3mf'), 'Metadata/slice_info.config'])).stdout;
  console.log('INFO', name, info);
};
await Promise.all((await readdir('e2e/once')).filter(file => file.endsWith('.3mf')).map(file => slice(file.slice(0, -4)).catch(error => console.log('FAILED', file, error.message.slice(0, 1500)))));
