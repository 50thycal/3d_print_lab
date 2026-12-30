// Builds sample models, writes the Bambu Studio file of each one, and lets Bambu Studio itself open and slice it.
// PRINTLAB_PYTHON=/path/to/python BAMBU_STUDIO=/path/to/bambu-studio node e2e/bambu.mjs [output folder]
// Without BAMBU_STUDIO it only writes the files.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { bambuFile, printer, readPartsFile, readTriangles, singlePart, zip } from '../src/bambu-file.js';
import { copyProject, zipEntries } from '../subscription/print-copy.js';
import { readPrinting } from '../subscription/print-settings.js';
import { validateCadDesign } from '../src/cad-spec.js';
import { readPalette } from '../src/parts.js';
import { needsSupports } from '../src/overhangs.js';
import { placeTowers, towerSize } from '../src/plate-room.js';
import { purgeTable } from '../src/purge.js';
import { makeCodeShapes } from '../subscription/design-code.js';
import { runCodeHere } from './harness.mjs';
import { hoseFitDesign } from './guided-fixtures.mjs';
import { codeShapes, withCode } from './code-fixtures.mjs';

const run = promisify(execFile);

/**
 * The window of Bambu Studio finds presets by name and puts them together from what they inherit.
 * Its command line only reads finished ones, so make those from the same files, in the same order: parent, includes, own values.
 */
async function finishPresets(resources) {
  const folder = join(resources, 'profiles/BBL');
  const whole = async (kind, name) => {
    const { inherits, include = [], ...own } = JSON.parse(await readFile(join(folder, kind, name + '.json')));
    const base = [];
    for (const parent of [inherits, ...[include].flat()].filter(Boolean)) base.push(await whole(kind, parent));
    return Object.assign({}, ...base, own);
  };
  for (const [kind, name] of [['machine', printer.machine], ['machine', printer.name], ['process', printer.process], ['process', '0.24mm Standard @BBL X2D'], ['filament', printer.filament]]) {
    await mkdir(join(folder, kind + '_full'), { recursive: true });
    await writeFile(join(folder, kind + '_full', name + '.json'), JSON.stringify({ ...await whole(kind, name), inherits: '', from: 'system' }));
  }
}
const out = resolve(process.argv[2] ?? '/tmp/printlab-bambu');
const shapes = JSON.parse(await readFile(new URL('shapes.json', import.meta.url)));
Object.assign(shapes, { 'fit-test': { design: hoseFitDesign }, 'own-code': { design: withCode('gear', codeShapes.gear.code, codeShapes.gear.sizes) } });
const script = new URL('../subscription/build-cad.py', import.meta.url).pathname;
// gear stands for every model from before parts and colors existed.
const names = process.env.PRINTLAB_SAMPLES?.split(',') ?? ['color-sign', 'color-tag', 'color-box-and-lid', 'color-peg', 'color-wrapped', 'color-underside', 'color-board', 'color-board-wide', 'supports-board', 'supports-mixed', 'arch', 'parts-on-plates', 'gear', 'fit-test', 'own-code'];

/** The tower as it is really printed must stand where the app left room, clear of every part. */
async function checkTower(name, folder, parts) {
  const measured = [];
  for (const [index, { tower, move, crowded }] of placeTowers(parts.map(part => ({ ...part, colors: part.regions.map(region => region.color) }))).entries()) {
    const mates = parts.filter(part => part.plate === index);
    const filaments = new Set(mates.flatMap(part => part.regions.map(region => region.color))).size;
    const { stdout: code } = await run('unzip', ['-p', join(folder, 'sliced.3mf'), `Metadata/plate_${index + 1}.gcode`], { maxBuffer: 1e9 });
    const low = [Infinity, Infinity];
    const high = [-Infinity, -Infinity];
    const { side, brim } = towerSize(Math.max(2, filaments), Math.max(...mates.map(part => part.size[2])));
    const away = [];
    let [inside, support, at] = [false, false, [0, 0]];
    const supported = [];
    const lines = code.split('\n');
    for (const [number, line] of lines.entries()) {
      if (line.startsWith('; FEATURE:')) [inside, support] = [line.includes('Prime tower'), line.includes('Support')];
      const step = /^G[123] /.test(line) && [/ X(-?[\d.]+)/, / Y(-?[\d.]+)/].map(axis => line.match(axis)?.[1]);
      if (!step) continue;
      const next = step.map((value, axis) => value === undefined ? at[axis] : Number(value));
      // Filament that comes out without a move only fills the nozzle again, over the next part.
      if (inside && step.some(Boolean) && / E\d*\.?\d*[1-9]/.test(line)) {
        for (const point of [at, next]) point.forEach((value, axis) => { low[axis] = Math.min(low[axis], value); high[axis] = Math.max(high[axis], value); });
        if (next.some((value, axis) => Math.abs(value - [tower?.x, tower?.y][axis] - side / 2) > side / 2 + brim + 1)) away.push(lines.slice(Math.max(0, number - 8), number + 2).join(' | '));
      }
      if (support && step.some(Boolean) && / E\d*\.?\d*[1-9]/.test(line)) supported.push(next);
      at = next;
    }
    assert(!crowded, name + ' has no room for the tower');
    const hanging = mates.filter(part => needsSupports(part.regions));
    assert.equal(supported.length > 0, hanging.length > 0, `${name}: plate ${index + 1} has ${supported.length} moves for supports and ${hanging.length} parts that need them`);
    const box = part => [0, 1].map(axis => [part.bed[axis] + move[axis] - part.size[axis] / 2, part.bed[axis] + move[axis] + part.size[axis] / 2]);
    const within = ([x, y], [[left, right], [front, back]]) => x > left && x < right && y > front && y < back;
    for (const part of mates.filter(part => !hanging.includes(part))) assert(!supported.some(point => within(point, box(part))), `${name}: supports of another part run into ${part.name}`);
    if (hanging.length) measured.push(`supports for ${hanging.map(part => part.name)}, x ${supported.reduce((least, point) => Math.min(least, point[0]), 256).toFixed(1)} to ${supported.reduce((most, point) => Math.max(most, point[0]), 0).toFixed(1)}`);
    if (filaments < 2) { assert.equal(low[0], Infinity, name + ' has a tower it does not need'); continue; }
    measured.push(`plate ${index + 1}: x ${low[0].toFixed(1)} to ${high[0].toFixed(1)}, y ${low[1].toFixed(1)} to ${high[1].toFixed(1)}, expected ${[tower.x, tower.x + side, tower.y, tower.y + side].map(value => value.toFixed(1))} and a rim of ${brim.toFixed(1)}`);
    assert(low[0] < Infinity, name + ' has no tower');
    for (const axis of [0, 1]) {
      const start = [tower.x, tower.y][axis] - brim;
      assert(low[axis] > start - 1 && high[axis] < start + side + 2 * brim + 1, `${name}: the tower is not where the app left room. ${measured.at(-1)}. ${away.length} moves away from it: ${away.slice(0, 2).join(' || ')}`);
    }
    assert(!supported.some(point => within(point, [[low[0], high[0]], [low[1], high[1]]])), name + ': the supports run into the tower. ' + measured.join('; '));
    for (const part of mates) {
      const apart = [0, 1].some(axis => { const middle = part.bed[axis] + move[axis]; return high[axis] < middle - part.size[axis] / 2 || low[axis] > middle + part.size[axis] / 2; });
      assert(apart, `${name}: the tower stands on ${part.name}. ${measured.at(-1)}`);
    }
  }
  return measured.join('; ');
}

async function check(name) {
  const folder = join(out, name);
  await mkdir(folder, { recursive: true });
  const design = validateCadDesign(shapes[name].design);
  const code = await makeCodeShapes(design, { run: runCodeHere });
  for (const { name: made, content } of code.files) await writeFile(join(folder, made), content);
  await writeFile(join(folder, 'in.json'), JSON.stringify(code.design));
  await run(process.env.PRINTLAB_PYTHON || 'python3', [script, join(folder, 'in.json'), join(folder, 'out.json')], { maxBuffer: 1e8, env: { ...process.env, PRINTLAB_SHAPES: folder } });
  const colors = design.colors?.length ? design.colors : readPalette('[]');
  const parts = design.parts ? readPartsFile(new Uint8Array(await readFile(join(folder, 'out.mesh')))) : singlePart(design.name, readTriangles(await readFile(join(folder, 'out.stl'))));
  const file = join(out, name + '.3mf');
  await writeFile(file, await bambuFile({ name: design.name, colors, parts }));
  if (!process.env.BAMBU_STUDIO) return console.log('WROTE:', file);

  const sliced = await run(process.env.BAMBU_STUDIO, ['--debug', '2', '--uptodate', '--slice', '0', '--outputdir', folder, '--export-3mf', 'sliced.3mf', file], { maxBuffer: 1e8, timeout: 240_000 })
    .catch(error => { throw new Error(`${name}: Bambu Studio stopped with ${error.code ?? error.signal}\n${error.stdout?.slice(-3000)}\n${error.stderr?.slice(-3000)}`); });
  await writeFile(join(folder, 'log.txt'), sliced.stdout + sliced.stderr);
  const { stdout: info } = await run('unzip', ['-p', join(folder, 'sliced.3mf'), 'Metadata/slice_info.config']);
  await writeFile(join(folder, 'slice_info.config'), info);
  const plates = info.split('<plate>').slice(1);
  assert.equal(plates.length, Math.max(...parts.map(part => part.plate)) + 1, name + ' has another number of plates');
  const objects = plates.flatMap(plate => [...plate.matchAll(/<object [^>]*name="([^"]*)"/g)].map(match => match[1]));
  assert.deepEqual(objects.sort(), parts.map(part => part.name).sort(), name + ' has other objects');
  const used = new Map(plates.flatMap(plate => [...plate.matchAll(/<filament [^>]*color="(#\w+)"[^>]*used_g="([\d.]+)"/g)]).map(([, color, grams]) => [color.slice(0, 7).toLowerCase(), Number(grams)]));
  const wanted = [...new Set(parts.flatMap(part => part.regions.map(region => colors[region.color - 1].hex.toLowerCase())))];
  assert.deepEqual([...used.keys()].sort(), wanted.sort(), name + ' is sliced in other colors');
  assert([...used.values()].every(grams => grams > 0));
  assert.match(info, /printer_model_id" value="\w+/, name + ' has no printer');
  assert.doesNotMatch(info + sliced.stdout + sliced.stderr, /enable support generation|floating (regions|cantilever)/, name + ' needs supports according to Bambu Studio');
  const tower = await checkTower(name, folder, parts);
  console.log('PASS:', name, tower && 'Tower on ' + tower, JSON.stringify(Object.fromEntries(used)), [...info.matchAll(/key="(printer_model_id|nozzle_diameters|prediction|weight)" value="([^"]*)"/g)].map(match => match[1] + '=' + match[2]).join(' '));
}

/** Bambu Studio works out the flushing itself when a file leaves it out on the command line. The app must come to the same numbers. */
async function checkPurge() {
  const folder = join(out, 'purge');
  await mkdir(join(folder, 'Metadata'), { recursive: true });
  const hexes = ['#000000', '#FFFFFF', '#1B1B1B', '#935E3C', '#FF0000', '#F4EE2A', '#123456', '#C8A27A', '#00AE42', '#808080', '#0000FF', '#F7E6DE'];
  const corner = index => [index & 1 ? 8 : -8, index & 2 ? 8 : -8, index & 4 ? 4 : 0];
  const positions = new Float32Array([0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5].flatMap(corner));
  const parts = hexes.map((_, index) => ({ name: `Block ${index}`, plate: 0, bed: [40 + index % 6 * 30, 40 + Math.floor(index / 6) * 30], regions: [{ color: index + 1, positions }] }));
  const file = join(folder, 'purge.3mf');
  await writeFile(file, await bambuFile({ name: 'Purge', colors: hexes.map(hex => ({ name: hex, hex })), parts }));
  if (!process.env.BAMBU_STUDIO) return console.log('WROTE:', file);
  const settings = 'Metadata/project_settings.config';
  const { flush_volumes_matrix: ours, flush_multiplier, ...rest } = JSON.parse((await run('unzip', ['-p', file, settings])).stdout);
  await writeFile(join(folder, settings), JSON.stringify(rest));
  await run('zip', ['-q', 'purge.3mf', settings], { cwd: folder });
  await run(process.env.BAMBU_STUDIO, ['--debug', '1', '--uptodate', '--slice', '0', '--outputdir', folder, '--export-3mf', 'sliced.3mf', file], { maxBuffer: 1e8, timeout: 240_000 });
  const theirs = JSON.parse((await run('unzip', ['-p', join(folder, 'sliced.3mf'), settings], { maxBuffer: 1e8 })).stdout).flush_volumes_matrix.map(Number);
  const apart = theirs.map((value, index) => [index, value, Number(ours[index])]).filter(([, value, own]) => value !== own);
  assert.equal(theirs.length, 2 * hexes.length ** 2);
  assert.deepEqual(purgeTable(hexes).map(String), ours.slice(0, hexes.length ** 2));
  assert.equal(apart.length, 0, 'flushing differs from Bambu Studio: ' + apart.slice(0, 12).map(([index, value, own]) => `${hexes[Math.floor(index % hexes.length ** 2 / hexes.length)]} to ${hexes[index % hexes.length]}: ${value}, not ${own}`).join('; '));
  console.log('PASS: flushing between', hexes.length, 'colors is what Bambu Studio works out itself');
}

/** An uploaded project that is downloaded unchanged has to print like the file that came in. */
async function checkUpload() {
  const folder = join(out, 'upload');
  await mkdir(folder, { recursive: true });
  const box = (width, depth, height, x = 0, y = 0, z = 0) => [0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5]
    .flatMap(corner => [x + (corner & 1 ? width : 0) - width / 2, y + (corner & 2 ? depth : 0) - depth / 2, z + (corner & 4 ? height : 0)]);
  const piece = (color, ...solids) => ({ color, positions: Float32Array.from(solids.flat()) });
  const made = zipEntries(await bambuFile({ name: 'Upload', colors: [{ name: 'White', hex: '#ffffff' }, { name: 'Red', hex: '#d02020' }], parts: [
    { name: 'Table', plate: 0, bed: [90, 90], regions: [piece(1, box(10, 10, 15), box(40, 40, 3, 0, 0, 15))] },
    { name: 'Tile', plate: 1, bed: [128, 100], regions: [piece(1, box(50, 50, 2)), piece(2, box(30, 30, 1, 0, 0, 2))] },
  ] }));
  const texts = Object.fromEntries([...made].map(([name, { data }]) => [name, inflateRawSync(data).toString()]));
  // What somebody could have set in Bambu Studio, and machine code that must not come back.
  Object.assign(texts, {
    'Metadata/project_settings.config': JSON.stringify({ ...JSON.parse(texts['Metadata/project_settings.config']), print_settings_id: '0.24mm Standard @BBL X2D', enable_support: '0', brim_type: 'outer_only', brim_width: '4',
      sparse_infill_density: '30%', different_settings_to_system: ['brim_type;brim_width;sparse_infill_density', '', '', ''], machine_start_gcode: 'M112 ; not from here' }),
    'Metadata/model_settings.config': texts['Metadata/model_settings.config'].replace('<metadata key="name" value="Tile"/>', '$&\n    <metadata key="wall_loops" value="6"/>').replace(/ *<metadata key="enable_support"[^>]*>\n/g, ''),
    '3D/3dmodel.model': texts['3D/3dmodel.model'].replace(/(<triangle v1="\d+" v2="\d+" v3="\d+")\/>/, '$1 paint_color="8"/>'),
  });
  const original = join(out, 'upload-original.3mf');
  await writeFile(original, await zip(Object.entries(texts).map(([name, text]) => [name, [text]])));
  await run(process.env.PRINTLAB_PYTHON || 'python3', [new URL('../subscription/print_copy.py', import.meta.url).pathname, original, folder], { maxBuffer: 1e8 });
  const record = readPrinting(JSON.parse(await readFile(join(folder, 'print.json'))), printer);
  const copy = join(out, 'upload-copy.3mf');
  const file = await copyProject({ record, shapes: new Uint8Array(await readFile(join(folder, 'shapes.zip'))), chosen: null, name: 'Upload' });
  await writeFile(copy, file);
  const inside = [...zipEntries(file)].map(([, { data }]) => inflateRawSync(data).toString()).join('\n');
  assert.doesNotMatch(inside, /M112/);
  assert.match(inside, /paint_color="8"/);
  if (!process.env.BAMBU_STUDIO) return console.log('WROTE:', copy);
  const results = [];
  for (const [name, path] of [['original', original], ['copy', copy]]) {
    const place = join(folder, name);
    await mkdir(place, { recursive: true });
    await run(process.env.BAMBU_STUDIO, ['--debug', '2', '--uptodate', '--slice', '0', '--outputdir', place, '--export-3mf', 'sliced.3mf', path], { maxBuffer: 1e8, timeout: 240_000 });
    const read = async entry => (await run('unzip', ['-p', join(place, 'sliced.3mf'), entry], { maxBuffer: 1e9 })).stdout;
    const info = await read('Metadata/slice_info.config');
    const codes = await Promise.all([1, 2].map(plate => read(`Metadata/plate_${plate}.gcode`)));
    results.push({
      seconds: [...info.matchAll(/key="prediction" value="(\d+)"/g)].map(match => Number(match[1])), grams: [...info.matchAll(/used_g="([\d.]+)"/g)].map(match => Number(match[1])),
      kinds: codes.map(code => [...new Set(code.match(/^; FEATURE: .*$/gm))].sort()), layers: codes.map(code => code.match(/^; CHANGE_LAYER$/gm).length),
      settings: codes.map(code => ['layer_height', 'brim_type', 'brim_width', 'enable_support', 'sparse_infill_density', 'wall_loops'].map(key => code.match(new RegExp(`^; ${key} = (.*)$`, 'm'))?.[1])),
    });
  }
  const [before, after] = results;
  assert.deepEqual({ ...after, seconds: 0, grams: 0 }, { ...before, seconds: 0, grams: 0 }, 'The copy is sliced in another way');
  assert.deepEqual(before.settings[0], ['0.24', 'outer_only', '4', '0', '30%', '2'], 'The test itself has other settings than meant');
  // Bambu Studio itself differs by a few seconds from run to run.
  before.seconds.forEach((value, plate) => assert(Math.abs(value - after.seconds[plate]) <= Math.max(20, value * 0.01), `Plate ${plate + 1} takes ${after.seconds[plate]} s instead of ${value} s`));
  before.grams.forEach((value, index) => assert(Math.abs(value - after.grams[index]) <= 0.05, 'Another amount of filament'));
  console.log('PASS: upload', JSON.stringify(after));
}

if (process.env.BAMBU_RESOURCES) await finishPresets(process.env.BAMBU_RESOURCES);
const problems = [];
await checkPurge().catch(error => { problems.push(error.message); console.error('FAIL: flushing,', error.message, error.stderr?.slice?.(-1500) ?? ''); });
for (const name of names) await check(name).catch(error => { problems.push(error.message); console.error('FAIL:', error.message); });
await checkUpload().catch(error => { problems.push(error.message); console.error('FAIL: upload:', error.message); });
process.exitCode = problems.length ? 1 : 0;
