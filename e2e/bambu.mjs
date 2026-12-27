// Builds sample models, writes the Bambu Studio file of each one, and lets Bambu Studio itself open and slice it.
// PRINTLAB_PYTHON=/path/to/python BAMBU_STUDIO=/path/to/bambu-studio node e2e/bambu.mjs [output folder]
// Without BAMBU_STUDIO it only writes the files.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { bambuFile, printer, readPartsFile, readTriangles, singlePart } from '../src/bambu-file.js';
import { validateCadDesign } from '../src/cad-spec.js';
import { readPalette } from '../src/parts.js';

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
  for (const [kind, name] of [['machine', printer.machine], ['machine', printer.name], ['process', printer.process], ['filament', printer.filament]]) {
    await mkdir(join(folder, kind + '_full'), { recursive: true });
    await writeFile(join(folder, kind + '_full', name + '.json'), JSON.stringify({ ...await whole(kind, name), inherits: '', from: 'system' }));
  }
}
const out = resolve(process.argv[2] ?? '/tmp/printlab-bambu');
const shapes = JSON.parse(await readFile(new URL('shapes.json', import.meta.url)));
const script = new URL('../subscription/build-cad.py', import.meta.url).pathname;
// gear stands for every model from before parts and colors existed.
const names = ['color-sign', 'color-tag', 'color-box-and-lid', 'color-peg', 'color-wrapped', 'color-underside', 'parts-on-plates', 'gear'];

async function check(name) {
  const folder = join(out, name);
  await mkdir(folder, { recursive: true });
  const design = validateCadDesign(shapes[name].design);
  await writeFile(join(folder, 'in.json'), JSON.stringify(design));
  await run(process.env.PRINTLAB_PYTHON || 'python3', [script, join(folder, 'in.json'), join(folder, 'out.json')], { maxBuffer: 1e8 });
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
  console.log('PASS:', name, JSON.stringify(Object.fromEntries(used)), [...info.matchAll(/key="(printer_model_id|nozzle_diameters|prediction|weight)" value="([^"]*)"/g)].map(match => match[1] + '=' + match[2]).join(' '));
}

if (process.env.BAMBU_RESOURCES) await finishPresets(process.env.BAMBU_RESOURCES);
const problems = [];
for (const name of names) await check(name).catch(error => { problems.push(error.message); console.error('FAIL:', error.message); });
process.exitCode = problems.length ? 1 : 0;
