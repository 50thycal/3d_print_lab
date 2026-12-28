// Opens every kind of 3D file, changes it with the real compiler and measures the result.
// PRINTLAB_PYTHON=... node e2e/imports.mjs [name of one check]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { localCad, memoryStore } from '../lab/local-cad.mjs';
import { validateDesign } from '../src/spec.js';
import { importDesign, partChoices, scaleChoices } from '../src/model-upload.js';
import { printingOf, uploadPath } from '../subscription/imported.js';
import { printLikeUpload, zipEntries } from '../subscription/print-copy.js';
import { uploadQuery } from '../src/import-spec.js';
import { bambuFile, readPartsFile } from '../src/bambu-file.js';
import { readPackedMesh } from '../src/cad-preview.js';

const run = promisify(execFile);
const folder = await mkdtemp(join(tmpdir(), 'printlab-imports-'));
await run(process.env.PRINTLAB_PYTHON ?? 'python3', ['e2e/import-fixtures.py', folder]);
const store = memoryStore();
const cad = await localCad(store);
const v = (x, y, z) => ({ x, y, z });
const op = (kind, label, position, fields, action = 'add', rotation = v(0, 0, 0)) => ({ kind, label, action, position, rotation, ...fields });
const near = (actual, expected, within = 0.05) => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);
const sizes = (actual, expected, within = 0.05) => expected.forEach((value, index) => near(actual[index], value, within));

const uploads = new Map();
async function send(name) {
  const bytes = await readFile(join(folder, name));
  const id = createHash('sha256').update(bytes).digest('hex');
  assert.equal((await cad.inspect({ id, name, parts: 0 })).status, 404);
  const half = Math.ceil(bytes.length / 2);
  await store.writeAsset(uploadPath(id, 'part-0'), bytes.subarray(0, half));
  assert.equal((await cad.inspect({ id, name, parts: 2 })).payload.code, 'incomplete_upload');
  await store.writeAsset(uploadPath(id, 'part-1'), bytes.subarray(half));
  const { status, payload } = await cad.inspect({ id, name, parts: 2 });
  assert.equal(store.assets.has(uploadPath(id, 'part-0')), false, 'The parts are removed once the file is stored.');
  if (status !== 200) return { error: payload.error, code: payload.code };
  assert.deepEqual((await cad.inspect({ id, name, parts: 0 })).payload, payload, 'A known file does not have to be sent again.');
  return { info: { ...payload, id } };
}
async function open(name, choice) {
  if (!uploads.has(name)) uploads.set(name, send(name));
  const { info, error, code } = await uploads.get(name);
  return error ? { error, code } : { info, design: validateDesign(importDesign(info, name, choice)) };
}
const change = (design, ...operations) => validateDesign({ ...design, operations: [...design.operations, ...operations] });
async function build(design, previous) {
  const result = await cad.compile(design, null, { tolerant: true, previous });
  assert.equal(result.status, 200, result.payload.error);
  return result.payload;
}
const facts = async asset => JSON.parse(await new Response((await store.asset(`printlab/assets/${asset}.facts.json`)).stream).text()).landmarks.join('\n');

/** Volume of each color in the parts file, and a check that every piece is closed. */
function piecesOf(asset) {
  const [part] = readPartsFile(new Uint8Array(store.assets.get(`printlab/assets/${asset}.mesh`)));
  const volumes = {};
  for (const { color, positions } of part.regions) {
    const edges = new Map();
    const key = at => [0, 1, 2].map(axis => Math.round(positions[at + axis] * 1e3)).join();
    for (let face = 0; face < positions.length; face += 9) {
      const [a, b, c] = [face, face + 3, face + 6].map(at => positions.slice(at, at + 3));
      volumes[color] = (volumes[color] ?? 0) + (a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
      for (const [from, to] of [[0, 3], [3, 6], [6, 0]]) {
        const [one, two] = [key(face + from), key(face + to)];
        edges.set(one + ' ' + two, (edges.get(one + ' ' + two) ?? 0) + 1);
        edges.set(two + ' ' + one, (edges.get(two + ' ' + one) ?? 0) - 1);
      }
    }
    assert.ok([...edges.values()].every(value => value === 0), `color ${color} has open edges`);
  }
  return { part, volumes };
}

const checks = {
  async 'a Bambu Studio project keeps its print settings, and an older upload is read once more'() {
    const cube = [0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5].flatMap(corner => [corner & 1 ? 20 : 0, corner & 2 ? 20 : 0, corner & 4 ? 20 : 0]);
    const part = (name, plate, x) => ({ name, plate, bed: [x, 100], regions: [{ color: 1, positions: Float32Array.from(cube) }] });
    await writeFile(join(folder, 'project.3mf'), await bambuFile({ name: 'Project', colors: [{ name: 'Grey', hex: '#b9c2c9' }], parts: [part('One', 0, 60), part('Two', 0, 120), part('Three', 1, 100)] }));
    const { info } = await open('project.3mf');
    assert.equal(info.print, undefined, 'The settings themselves stay on the server.');
    assert.deepEqual(info.printing.plates.map(plate => plate.objects), [[0, 1], [2]]);
    sizes(info.printing.plates[0].size, [80, 20, 20]);
    const plate = validateDesign(importDesign(info, 'project.3mf', { part: 'plate-0' }));
    assert.equal(await printingOf(store, plate), 'same');
    assert.equal(await printingOf(store, change(plate, { kind: 'mirror', label: 'Mirror', axis: 'x' })), 'settings');
    assert.equal(await printingOf(store, (await open('bracket.stl')).design), null);
    const built = await build(plate);
    assert.equal(built.solidCount, 2);
    const copy = await printLikeUpload(store, new URLSearchParams(uploadQuery(plate, false)), { name: 'Plate', colors: [{ name: 'Color', hex: '#bedb59' }], parts: [] });
    const files = Object.fromEntries([...zipEntries(copy)].map(([name, { data }]) => [name, inflateRawSync(data).toString()]));
    assert.equal(files['3D/3dmodel.model'].match(/<item /g).length, 2);
    assert.match(files['3D/3dmodel.model'], /1 60 100 0" printable/);
    assert.deepEqual(JSON.parse(files['Metadata/project_settings.config']).filament_colour, ['#B9C2C9'], 'Nobody chose another color.');
    // As it was stored before print settings were kept.
    const path = uploadPath(info.id, 'json');
    delete store.records.get(path).data.print;
    assert.equal((await cad.inspect({ id: info.id, name: 'project.3mf', parts: 0 })).status, 404);
    await store.writeAsset(uploadPath(info.id, 'part-0'), await readFile(join(folder, 'project.3mf')));
    assert.deepEqual((await cad.inspect({ id: info.id, name: 'project.3mf', parts: 1 })).payload.printing, info.printing);
    assert.ok(store.records.get(path).data.print.items);
  },
  async 'the colors of a 3MF are kept, also after a change'() {
    const { info, design } = await open('three-colors.3mf');
    assert.deepEqual(info.colors, ['#ffffff', '#ff0000', '#1060c0']);
    assert.deepEqual(design.colors, [{ name: 'White', hex: '#ffffff' }, { name: 'Red', hex: '#ff0000' }, { name: 'Blue', hex: '#1060c0' }]);
    const built = await build(design, design);
    sizes(built.dimensions, [20, 20, 35]);
    let { part, volumes } = piecesOf(built.asset);
    near(volumes[1], 8000 - 500, 1);
    near(volumes[2], 1000, 1);
    near(volumes[3], 1000, 1);
    const shown = readPackedMesh(built.packed);
    assert.equal(built.regions.reduce((sum, region) => sum + region.triangles, 0), shown.triangles);
    assert.equal(shown.positions.length, shown.triangles * 9);
    const file = await bambuFile({ name: 'Tower', colors: design.colors, parts: [part] });
    assert.ok(file.length > 1000);
    // Red loses its corner, blue stays, and the new peg is white like most of the model. Then everything doubles.
    const changed = change(design, op('box', 'Notch', v(-10, -10, 35), { size: v(10, 10, 10) }, 'cut'), op('cylinder', 'Peg', v(5, 5, 24), { radius: 2, height: 6 }), { kind: 'resize', label: 'Double', factor: v(2, 2, 2) });
    const later = await build(changed, design);
    ({ part, volumes } = piecesOf(later.asset));
    near(volumes[2] / 8, 1000 - 5 * 5 * 5, 2);
    near(volumes[3] / 8, 1000, 2);
    near(volumes[1] / 8, 7500 + Math.PI * 4 * 5, 2);
    near(Object.values(volumes).reduce((sum, value) => sum + value), later.volume, 2);
    // Another shade is the same model.
    const shade = structuredClone(design);
    shade.colors[1].hex = '#00ff00';
    assert.equal((await build(validateDesign(shade))).asset, built.asset);
  },
  async 'plain 3MF materials count as colors, and one color stays as it was'() {
    const { info, design } = await open('materials.3mf');
    assert.deepEqual(info.colors, ['#ffffff', '#101010']);
    const { volumes } = piecesOf((await build(design)).asset);
    near(volumes[1], 8000, 1);
    near(volumes[2], 1000, 1);
    const plain = await open('two-parts.3mf');
    assert.equal(plain.info.colors, undefined);
    assert.equal(plain.design.colors, undefined);
    const built = await build(plain.design);
    assert.ok(built.stl && !built.packed && !built.parts);
  },
  async 'a plain STL keeps its shape and is described well enough to aim at'() {
    const { info, design } = await open('bracket.stl');
    sizes(info.size, [60, 40, 20]);
    const built = await build(design, design);
    sizes(built.dimensions, [60, 40, 20]);
    near(built.keptSurface, 1, 1e-6);
    const seen = await facts(built.asset);
    assert.match(seen, /Round hole, diameter 4, axis along Z, center x 24, y 14, z 0 to 6, open at both ends/);
    assert.match(seen, /Round hole, diameter 8, axis along Z, center x 0, y 0, z 0 to 20, open at both ends/);
    assert.match(seen, /Round outside, diameter 20, axis along Z/);
    assert.match(seen, /Flat face facing \+Z at z = 6, x -30 to 30, y -20 to 20/);
    assert.deepEqual(built.exact, false);
  },
  async 'one change leaves everything else as it was'() {
    const { design } = await open('bracket.stl');
    const first = change(design, op('cylinder', 'Wider bore', v(0, 0, -1), { radius: 6, height: 30 }, 'cut'));
    const built = await build(first, design);
    assert.deepEqual(built.failures, []);
    near(built.volume, 60 * 40 * 6 + Math.PI * (100 - 36) * 14 - Math.PI * (4 * 4 * 6 + 36 * 6), 12);
    assert.match(built.change[0], /removed since the version before: \S+ mm3 in 1 place/);
    assert.match(built.change[1], /added since the version before: none/);
    assert.ok(built.keptSurface > 0.9);
    assert.match(built.render, /^data:image\/png/);
    // The next change is compared with this one, not with the file.
    const second = change(first, op('text', 'Tag', v(0, -15, 5.6), { text: 'CAL', fontSize: 7, depth: 1.4, follow: false }));
    const lettered = await build(second, first);
    assert.match(lettered.change[0], /removed since the version before: none/);
    assert.match(lettered.change[1], /in 3 place\(s\)/);
  },
  async 'a word laid on the round post follows it'() {
    const { design } = await open('bracket.stl');
    const built = await build(change(design, op('text', 'Name', v(0, -18, 13), { text: 'AB', fontSize: 6, depth: 0.8, follow: true }, 'add', v(90, 0, 0))), design);
    assert.deepEqual(built.failures, []);
    assert.equal(built.solidCount, 1);
    assert.match(built.change[1], /in 2 place\(s\)/);
  },
  async 'a miss is measured, and a near miss is moved into place'() {
    const { design } = await open('bracket.stl');
    const built = await build(change(design, op('box', 'Far block', v(0, 0, 60), { size: v(5, 5, 5) }), op('box', 'Close block', v(25, 0, 9.2), { size: v(6, 6, 6) }), op('box', 'Hidden block', v(20, 0, 3), { size: v(2, 2, 2) })), design);
    assert.deepEqual(built.failures.map(({ index, code }) => [index, code]), [[1, 'misplaced'], [3, 'misplaced']]);
    assert.match(built.failures[0].error, /does not touch the model.*spans x -30 to 30/);
    assert.match(built.failures[1].error, /hidden inside/);
    assert.deepEqual(built.adjusted.map(item => item.index), [2]);
    assert.equal(built.solidCount, 1);
  },
  async 'stretching keeps the holes round and moves them apart'() {
    const { design } = await open('bracket.stl');
    const built = await build(change(design, { kind: 'stretch', label: 'Longer', axis: 'x', at: 15, amount: 20 }), design);
    sizes(built.dimensions, [80, 40, 20]);
    const seen = await facts(built.asset);
    assert.match(seen, /diameter 4, axis along Z, center x 44, y 14/);
    assert.match(seen, /diameter 4, axis along Z, center x -24, y 14/);
    const shorter = await build(change(design, { kind: 'stretch', label: 'Shorter', axis: 'y', at: -11, amount: -1.5 }, { kind: 'stretch', label: 'Lower post', axis: 'z', at: 10, amount: -5 }), design);
    sizes(shorter.dimensions, [60, 38.5, 15]);
  },
  async 'resize, turn, mirror and split work on the whole model'() {
    const { design } = await open('bracket.stl');
    const built = await build(change(design, { kind: 'resize', label: 'Half size', factor: v(0.5, 0.5, 0.5) }, { kind: 'turn', label: 'Stand up', rotation: v(90, 0, 0) }, { kind: 'mirror', label: 'Mirror', axis: 'x' }), design);
    sizes(built.dimensions, [30, 10, 20]);
    const halves = await build(change(design, { kind: 'split', label: 'Two halves', axis: 'x', at: 18, amount: 10 }), design);
    assert.equal(halves.solidCount, 2);
    sizes(halves.dimensions, [70, 40, 20]);
    assert.deepEqual(halves.failures, []);
    const upper = await build(change(design, { kind: 'split', label: 'Base and post', axis: 'z', at: 10, amount: 8 }), design);
    assert.equal(upper.solidCount, 2);
    near(upper.dimensions[2], 10, 0.01);
  },
  async 'a damaged STL is repaired'() {
    const { info, design } = await open('bracket-damaged.stl');
    assert.ok(info.objects[0].repairs.holes >= 3 && info.objects[0].repairs.flipped > 0, JSON.stringify(info.objects[0].repairs));
    const sound = await build((await open('bracket.stl')).design);
    near((await build(design)).volume, sound.volume, 2);
  },
  async 'files that cannot be used say why'() {
    assert.match((await open('sheet.stl')).error, /open surface with no inside/);
    assert.match((await open('cut-short.stl')).error, /no triangles/);
    assert.equal((await open('sheet.stl')).code, 'unreadable_model');
  },
  async 'text STL, OBJ and zip files open'() {
    for (const name of ['cube-text.stl', 'cube.obj']) sizes((await build((await open(name)).design)).dimensions, [20, 20, 20]);
    const { info } = await open('download.zip');
    assert.deepEqual(info.objects.map(item => item.name).sort(), ['bracket', 'cube']);
    assert.equal(partChoices(info).unsure, true);
    const cube = String(info.objects.findIndex(item => item.name === 'cube'));
    sizes((await build((await open('download.zip', { part: cube })).design)).dimensions, [20, 20, 20]);
  },
  async 'a file in inches offers the right size'() {
    const { info } = await open('bracket-inches.stl');
    const sizing = scaleChoices(info.size);
    assert.equal(sizing.unsure, true);
    assert.equal(sizing.suggested, 25.4);
    sizes((await build((await open('bracket-inches.stl', { part: 'all', scale: 25.4 })).design)).dimensions, [60, 40, 20]);
  },
  async '3MF parts, units and slicer holes are read'() {
    const { info, design } = await open('two-parts.3mf');
    assert.deepEqual(info.objects.map(item => item.name), ['Lid', 'Knob']);
    const both = await build(design);
    assert.equal(both.solidCount, 2);
    sizes(both.dimensions, [50, 20, 20]);
    sizes((await build((await open('two-parts.3mf', { part: '1' })).design)).dimensions, [10, 10, 10]);
    const cut = await open('negative-part.3mf');
    assert.equal(cut.info.objects[0].name, 'Box');
    near((await build(cut.design)).volume, 8000 - 10 * 10 * 5, 1);
  },
  async 'a STEP file comes back as STEP'() {
    const { info, design } = await open('one-inside.zip');
    assert.equal(info.format, 'step');
    const built = await build(change(design, { kind: 'stretch', label: 'Longer', axis: 'x', at: 15, amount: 20 }, op('cylinder', 'Wider bore', v(0, 0, -1), { radius: 6, height: 30 }, 'cut')), design);
    assert.equal(built.exact, true);
    const step = store.assets.get(`printlab/assets/${built.asset}.step`);
    assert.match(step.toString('latin1', 0, 40), /ISO-10303-21/);
  },
  async 'one feature can be highlighted, and a missing file asks for it again'() {
    const { design } = await open('bracket.stl');
    const changed = change(design, op('box', 'Tab', v(32, 0, 3), { size: v(10, 10, 6) }), { kind: 'mirror', label: 'Mirror', axis: 'y' });
    const tab = await cad.compile(changed, 1, {});
    assert.equal(tab.status, 200, tab.payload.error);
    near(tab.payload.volume, 7 * 10 * 6, 1);
    for (const index of [0, 2]) assert.equal((await cad.compile(changed, index, {})).status, 200);
    const lost = structuredClone(design);
    lost.operations[0].source = 'f'.repeat(64);
    assert.equal((await cad.compile(lost, null, {})).payload.code, 'missing_upload');
  },
};

let failed = 0;
const wanted = Object.entries(checks).filter(([name]) => !process.argv[2] || name.includes(process.argv[2]));
const queue = [...wanted];
await Promise.all([1, 2, 3].map(async () => {
  while (queue.length) {
    const [name, check] = queue.shift();
    const began = Date.now();
    try { await check(); console.log(`✓ ${name} (${((Date.now() - began) / 1000).toFixed(1)} s)`); }
    catch (error) { failed++; console.log(`✕ ${name}\n${error.stack}`); }
  }
}));
await Promise.all([folder, cad.root].map(path => rm(path, { recursive: true, force: true })));
console.log(failed ? `${failed} of ${wanted.length} failed` : `All ${wanted.length} passed`);
process.exitCode = failed ? 1 : 0;
