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
  await run('unzip', ['-oq', join(folder, 'sliced.3mf'), 'Metadata/plate_1.gcode', '-d', folder]);
  const boxes = {}; const cells = new Map(); let [feature, x, y, z, layers] = ['', 0, 0, 0, 0];
  for (const line of (await readFile(join(folder, 'Metadata/plate_1.gcode'), 'utf8')).split('\n')) {
    if (line.startsWith('; FEATURE:')) feature = line.slice(10).trim();
    if (line.startsWith('; CHANGE_LAYER')) layers++;
    if (/^; (nozzle_temperature|hot_plate_temp|textured_plate_temp|brim_type|wall_generator|layer_height|brim_width|elefant_foot_compensation|sparse_infill_density|wall_loops|enable_prime_tower|textured_plate_temp_initial_layer) =/.test(line) && /01 Board|04 Board keys|14 /.test(name)) console.log('SET', line);
    if (!/^G[0123] /.test(line)) continue;
    const at = Object.fromEntries([...line.matchAll(/ ([XYZE])(-?[\d.]+)/g)].map(m => [m[1], Number(m[2])]));
    const [a, b] = [at.X ?? x, at.Y ?? y];
    if (at.E > 0 && ('X' in at || 'Y' in at)) { const box = boxes[feature] ??= [1e9, 1e9, -1e9, -1e9, 0]; for (const [p, q] of [[x, y], [a, b]]) { box[0] = Math.min(box[0], p); box[1] = Math.min(box[1], q); box[2] = Math.max(box[2], p); box[3] = Math.max(box[3], q); } box[4] += at.E; if (layers <= 1) for (let i = 0, n = Math.ceil(Math.hypot(a - x, b - y) / .4) || 1; i <= n; i++) { const k = Math.round((x + (a - x) * i / n) * 2) + ',' + Math.round((y + (b - y) * i / n) * 2); cells.set(k, (cells.get(k) || 0) | (feature === 'Brim' ? 1 : 2)); } }
    [x, y] = [a, b];
  }
  const seen = new Set(), islands = [];
  for (const start of cells.keys()) if (!seen.has(start)) { const todo = [start], box = [1e9, 1e9, -1e9, -1e9]; let brim = 0, piece = 0; seen.add(start); while (todo.length) { const at = todo.pop(), [i, j] = at.split(',').map(Number); if (cells.get(at) & 1) brim++; if (cells.get(at) & 2) piece++; box[0] = Math.min(box[0], i / 2); box[1] = Math.min(box[1], j / 2); box[2] = Math.max(box[2], i / 2); box[3] = Math.max(box[3], j / 2); for (let a = -1; a < 2; a++) for (let b = -1; b < 2; b++) { const k = (i + a) + ',' + (j + b); if (cells.has(k) && !seen.has(k)) { seen.add(k); todo.push(k); } } } islands.push(box.join(' ') + ' brim ' + brim + ' piece ' + piece); }
  const code = (await readFile(join(folder, 'Metadata/plate_1.gcode'), 'utf8')).split('\n');
  console.log('FLUSH', name, code.filter(line => /^; (flush_volumes_matrix|flush_multiplier|filament_map|filament_map_mode|nozzle_diameter|total filament change|filament used|flush_into)/i.test(line) || /total filament|model printing time/.test(line)).join(' | '), 'changes', code.filter(line => /^\s*(T\d+|M1020 S\d+)\b/.test(line)).length);
  { let [f, w, zz, x0, y0] = ['', 0, 0, 0, 0]; const rows = {};
    for (const line of code) {
      if (line.startsWith('; FEATURE:')) f = line.slice(10).trim(); if (line.startsWith('; LINE_WIDTH:')) w = Number(line.slice(13)); if (line.startsWith('; Z_HEIGHT:')) zz = Number(line.slice(11));
      const m = /^G([0123]) /.exec(line); if (!m) continue; const g = k => { const r = new RegExp(' ' + k + '(-?[\\d.]+)').exec(line); return r && Number(r[1]); };
      const [a, b, e, i, j] = [g('X') ?? x0, g('Y') ?? y0, g('E'), g('I'), g('J')];
      if (/Board (west|middle|east)/.test(name) && e > 0 && (a !== x0 || b !== y0) && [0.2, 1, 2.4, 2.6, 5].some(v => Math.abs(v - zz) < .01)) for (const [h, cx, cy] of [['first', 26.4, 26.4], ['mid', 128, 128], ['last', 229.6, 229.6]]) if (Math.hypot(a - cx, b - cy) < 7.2) (rows[name.slice(11, 13) + h + '@' + zz] ??= []).push([m[1], f.slice(0, 9).replace(/ /g, '_'), w, ...[x0 - cx, y0 - cy, a - cx, b - cy, i ?? 0, j ?? 0].map(v => v.toFixed(3))].join(','));
      [x0, y0] = [a, b]; }
    for (const [k, r] of Object.entries(rows)) for (let q = 0; q < r.length; q += 60) console.log('PATH', k, r.slice(q, q + 60).join(' ')); }
  console.log('USED', name, info.split('\n').filter(line => /<filament |warning/.test(line)).map(line => line.trim()).join(' '));
  console.log('ISLANDS', name, islands.length, islands.slice(0, 16).join(' | '));
  console.log('BOX', name, 'layers', layers, Object.entries(boxes).filter(([n]) => /Brim|tower|Support|Outer wall/i.test(n)).map(([n, b]) => n + ' ' + b.map(v => v.toFixed(1)).join(',')).join(' | '));
};
const files = (await readdir('e2e/once')).filter(f => f.endsWith('.3mf')).map(f => f.slice(0, -4));
const worker = async () => { while (files.length) { const file = files.shift(); await slice(file).catch(error => console.log('FAILED', file, error.message.slice(0, 1500))); } };
await Promise.all([worker(), worker(), worker(), worker()]);
