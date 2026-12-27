import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { printer } from '../src/bambu-file.js';
const run = promisify(execFile);
async function finishPresets(resources) {
  const folder = join(resources, 'profiles/BBL');
  const whole = async (kind, name) => {
    const { inherits, include = [], ...own } = JSON.parse(await readFile(join(folder, kind, name + '.json')));
    const base = [];
    for (const parent of [inherits, ...[include].flat()].filter(Boolean)) base.push(await whole(kind, parent));
    return Object.assign({}, ...base, own);
  };
  for (const [kind, name] of [['machine', printer.machine], ['machine', printer.name], ['process', printer.process], ['filament', printer.filament]]) {
    await mkdir(join(folder, kind + '_full'), { recursive: true });
    await writeFile(join(folder, kind + '_full', name + '.json'), JSON.stringify({ ...await whole(kind, name), inherits: '', from: 'system' }));
  }
}

await finishPresets(process.env.BAMBU_RESOURCES);
const out = resolve(process.argv[2]);
const sliced = await run(process.env.BAMBU_STUDIO, ['--debug', '2', '--uptodate', '--slice', '0', '--outputdir', out, '--export-3mf', 'sliced.3mf', resolve('e2e/once/jesse.3mf')], { maxBuffer: 1e8, timeout: 900_000 }).catch(error => ({ stdout: 'STOPPED ' + error.code + '\n' + error.stdout, stderr: error.stderr }));
console.log(sliced.stdout.slice(-4000), sliced.stderr.slice(-2000));
console.log((await run('unzip', ['-p', join(out, 'sliced.3mf'), 'Metadata/slice_info.config'])).stdout);
await run('unzip', ['-oq', join(out, 'sliced.3mf'), 'Metadata/plate_1.gcode', '-d', join(out, 's')]);
const boxes = {}; let [feature, x, y, layers] = ['', 0, 0, 0]; const swaps = {};
for (const line of (await readFile(join(out, 's/Metadata/plate_1.gcode'), 'utf8')).split('\n')) {
  if (line.startsWith('; FEATURE:')) feature = line.slice(10).trim();
  if (line.startsWith('; CHANGE_LAYER')) layers++;
  if (/^M620 S\d/.test(line)) swaps[line.trim()] = (swaps[line.trim()] ?? 0) + 1;
  if (!/^G[0123] /.test(line)) continue;
  const at = Object.fromEntries([...line.matchAll(/ ([XYE])(-?[\d.]+)/g)].map(m => [m[1], Number(m[2])]));
  const [a, b] = [at.X ?? x, at.Y ?? y];
  if (at.E > 0 && ('X' in at || 'Y' in at)) { const box = boxes[feature] ??= [1e9, 1e9, -1e9, -1e9, 0]; for (const [p, q] of [[x, y], [a, b]]) { box[0] = Math.min(box[0], p); box[1] = Math.min(box[1], q); box[2] = Math.max(box[2], p); box[3] = Math.max(box[3], q); } box[4] += at.E; }
  [x, y] = [a, b];
}
for (const [name, box] of Object.entries(boxes)) console.log('BOX', name, box.map(v => v.toFixed(1)).join(' '));
console.log('BOX layers', layers, JSON.stringify(swaps));
