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

import { readdir } from 'node:fs/promises';
await finishPresets(process.env.BAMBU_RESOURCES);
const out = resolve(process.argv[2]);
const slice = async name => {
  const folder = join(out, name); await mkdir(folder, { recursive: true });
  const sliced = await run(process.env.BAMBU_STUDIO, ['--debug', '2', '--uptodate', '--slice', '0', '--outputdir', folder, '--export-3mf', 'sliced.3mf', resolve('e2e/once', name + '.3mf')], { maxBuffer: 1e8, timeout: 1_000_000 }).catch(error => ({ stdout: 'STOPPED ' + error.code + '\n' + error.stdout, stderr: error.stderr }));
  console.log('FILE', name, sliced.stdout.slice(-1500), sliced.stderr.slice(-800));
  const info = (await run('unzip', ['-p', join(folder, 'sliced.3mf'), 'Metadata/slice_info.config'])).stdout;
  for (const plate of info.split('<plate>').slice(1)) {
    const value = key => plate.match(new RegExp(`key="${key}" value="([^"]*)"`))?.[1];
    console.log('PLATE', name, value('index'), 'seconds', value('prediction'), 'grams', value('weight'), 'supports', value('support_used'), [...plate.matchAll(/<filament [^>]*color="(#\w+)"[^>]*used_g="([\d.]+)"/g)].map(m => m[1] + '=' + m[2]).join(' '), [...plate.matchAll(/<warning [^>]*msg="([^"]*)"/g)].map(m => m[1]).join(' ; '), 'objects', [...plate.matchAll(/<object /g)].length);
  }
};
for (const file of (await readdir('e2e/once')).filter(f => f.endsWith('.3mf'))) await slice(file.slice(0, -4)).catch(error => console.log('FAILED', file, error.message.slice(0, 1500)));
