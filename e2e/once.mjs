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
  for (const [kind, name] of [['machine', printer.machine], ['machine', printer.name], ['process', '0.20mm Standard @BBL X2D'], ['process', '0.24mm Standard @BBL X2D'], ['filament', printer.filament]]) {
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
  const plates = info.split('<plate>').length - 1;
  for (let plate = 1; plate <= plates; plate++) {
    await run('unzip', ['-oq', join(folder, 'sliced.3mf'), `Metadata/plate_${plate}.gcode`, '-d', folder]);
    const kinds = {}; let [feature, x, y, layers, width] = ['', 0, 0, 0, '']; const widths = {};
    for (const line of (await readFile(join(folder, `Metadata/plate_${plate}.gcode`), 'utf8')).split('\n')) {
      if (line.startsWith('; FEATURE:')) feature = line.slice(10).trim();
      if (line.startsWith('; LINE_WIDTH:')) width = Number(line.slice(13)).toFixed(1);
      if (line.startsWith('; CHANGE_LAYER')) layers++;
      if (/^; (wall_generator|brim_type|layer_height|bottom_shell_layers|top_shell_layers|wall_loops|enable_prime_tower|filament_map|enable_support|sparse_infill_density|total filament change) [=:]/.test(line) && plate === 1) console.log('SET', name, line);
      if (!/^G[0123] /.test(line)) continue;
      const at = Object.fromEntries([...line.matchAll(/ ([XYZE])(-?[\d.]+)/g)].map(m => [m[1], Number(m[2])]));
      const [a, b] = [at.X ?? x, at.Y ?? y];
      if (at.E > 0 && ('X' in at || 'Y' in at)) { const box = kinds[feature] ??= [1e9, 1e9, -1e9, -1e9, 0]; box[0] = Math.min(box[0], x, a); box[1] = Math.min(box[1], y, b); box[2] = Math.max(box[2], x, a); box[3] = Math.max(box[3], y, b); box[4] += at.E; const k = feature + ' ' + width; widths[k] = (widths[k] || 0) + at.E; }
      [x, y] = [a, b];
    }
    console.log('BOX', name, 'plate', plate, 'layers', layers, Object.entries(kinds).map(([n, b]) => n + ' ' + b.map(v => v.toFixed(0)).join(',')).join(' | '));
    console.log('WIDTHS', name, plate, Object.entries(widths).filter(([, v]) => v > 80).map(([n, v]) => n + ':' + v.toFixed(0)).join(' | '));
  }
};
const files = (await readdir('e2e/once')).filter(f => f.endsWith('.3mf')).map(f => f.slice(0, -4));
const worker = async () => { while (files.length) { const file = files.shift(); await slice(file).catch(error => console.log('FAILED', file, error.message.slice(0, 1500))); } };
await Promise.all([worker(), worker(), worker(), worker()]);
