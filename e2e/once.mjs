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
for (const [kind, name] of [['machine', 'Bambu Lab X2D'], ...['0.2', '0.4'].map(size => ['machine', `Bambu Lab X2D ${size} nozzle`]), ['process', '0.20mm Standard @BBL X2D'], ['process', '0.10mm Standard @BBL X2D 0.2 nozzle'], ['process', '0.12mm Balanced Quality @BBL X2D 0.2 nozzle'], ...['0.2', '0.4'].map(size => ['filament', `Bambu PLA Basic @BBL X2D ${size} nozzle`])]) {
  await mkdir(join(folder, kind + '_full'), { recursive: true });
  await writeFile(join(folder, kind + '_full', name + '.json'), JSON.stringify({ ...await whole(kind, name), inherits: '', from: 'system' }));
}
{ const p = await whole('process', '0.10mm Standard @BBL X2D 0.2 nozzle'); console.log('PRESET', JSON.stringify(Object.fromEntries(Object.entries(p).filter(([k]) => /speed|accel|wall_loops|print_extruder|gap|sequence|top_surface|ironing|precise|jerk|resolution|flow/.test(k))))); }
const out = resolve(process.argv[2]);
const middle = async file => { const text = (await run('unzip', ['-p', file, '3D/3dmodel.model'], { maxBuffer: 1e8 })).stdout; const t = /<item [^>]*transform="([^"]+)"/.exec(text)[1].split(' '); console.log('PLACE', file, t.join(' ')); return [t[9], t[10]]; };
const slice = async name => {
  const to = join(out, name);
  await mkdir(to, { recursive: true });
  const done = await run(process.env.BAMBU_STUDIO, ['--debug', '2', '--uptodate', '--slice', '0', '--outputdir', to, '--export-3mf', 'sliced.3mf', resolve('e2e/once', name + '.3mf')], { maxBuffer: 1e8, timeout: 600_000 }).catch(error => ({ stdout: 'STOPPED ' + error.code + '\n' + error.stdout, stderr: error.stderr }));
  await writeFile(join(to, 'log.txt'), done.stdout + done.stderr);
  console.log('FILE', name, done.stdout.slice(-1200), done.stderr.slice(-600));
  const info = (await run('unzip', ['-p', join(to, 'sliced.3mf'), 'Metadata/slice_info.config'])).stdout;
  console.log('INFO', name, info.split('\n').filter(line => /prediction|weight|diameters|filament_maps|<filament |<nozzle |warning|support_used|layer_filament/.test(line)).join('\n'));
  await run('unzip', ['-oq', join(to, 'sliced.3mf'), 'Metadata/plate_1.gcode', '-d', to]);
  const file = join(to, 'Metadata/plate_1.gcode');
  const code = (await readFile(file, 'utf8')).split('\n');
  const sum = {}; let [feature, tool, changes] = ['', 0, 0];
  for (const line of code) {
    if (line.startsWith('; FEATURE:')) feature = line.slice(10).trim();
    const next = /^\s*(?:T|M1020 S)(\d+)\b/.exec(line); if (next && Number(next[1]) < 4 && Number(next[1]) !== tool) { tool = Number(next[1]); changes++; }
    const push = /^G[123] .* E(\d*\.?\d+)/.exec(line); if (push) sum[tool + ' ' + feature] = (sum[tool + ' ' + feature] ?? 0) + Number(push[1]);
  }
  console.log('CODE', name, 'changes', changes, JSON.stringify(Object.fromEntries(Object.entries(sum).map(([key, value]) => [key, Math.round(value)]))));
  console.log('SET', name, code.filter(line => /^; (nozzle_diameter|filament_map|filament_map_mode|layer_height|wall_generator|line_width|brim_type|brim_width|support_type|flush_volumes_matrix|physical_extruder_map|extruder_type|total filament change|estimated|model printing|enable_support|printer_settings_id|total layer)/i.test(line) && !/LAYER_HEIGHT|LINE_WIDTH/.test(line)).join(' | '));
  const boxes = {}; { let [f, x, y] = ['', 0, 0];
    for (const line of code) {
      if (line.startsWith('; FEATURE:')) f = line.slice(10).trim();
      if (!/^G[0123] /.test(line)) continue;
      const a = Number(/ X(-?[\d.]+)/.exec(line)?.[1] ?? x), b = Number(/ Y(-?[\d.]+)/.exec(line)?.[1] ?? y);
      if (/ E\d*\.?\d*[1-9]/.test(line) && (a !== x || b !== y)) { const box = boxes[f] ??= [1e9, 1e9, -1e9, -1e9]; for (const [p, q] of [[x, y], [a, b]]) { box[0] = Math.min(box[0], p); box[1] = Math.min(box[1], q); box[2] = Math.max(box[2], p); box[3] = Math.max(box[3], q); } }
      [x, y] = [a, b];
    } }
  console.log('BOX', name, Object.entries(boxes).map(([f, b]) => f + ' ' + b.map(v => v.toFixed(1)).join(',')).join(' | '));
  for (const [part, box] of [['logo', [-34, -22, -6, 6]], ['all', [-39, 39, -8, 8]]]) {
    await run('python3', ['e2e/see.py', file, join(to, part + '.ppm'), ...box.map(String), ...(await middle(join('e2e/once', name + '.3mf')))], { maxBuffer: 1e8 });
    const { stdout } = await run('convert', [join(to, part + '.ppm'), '-resize', part === 'all' ? '1500x' : '520x', '-quality', '70', join(to, part + '.jpg')]);
    console.log('PICTURE', name, part, (await readFile(join(to, part + '.jpg'))).toString('base64').match(/.{1,4000}/g).map(row => '\nROW ' + row).join(''), '\nEND');
  }
};
await Promise.all((await readdir('e2e/once')).filter(file => file.endsWith('.3mf')).map(file => slice(file.slice(0, -4)).catch(error => console.log('FAILED', file, error.message.slice(0, 1500)))));
