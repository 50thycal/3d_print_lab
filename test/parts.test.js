import assert from 'node:assert/strict';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { bambuFile, readPartsFile, readTriangles, singlePart, weld } from '../src/bambu-file.js';
import { applyCadPatch, validateCadDesign } from '../src/cad-spec.js';
import { colorOf, readPalette, shapeOnly, writePalette } from '../src/parts.js';
import { needsSupports } from '../src/overhangs.js';
import { placeTowers, towerSize } from '../src/plate-room.js';
import { colorDistance, purgeTable, purgeVolume } from '../src/purge.js';

const at = (x, y, z) => ({ x, y, z });
const box = (label, extra = {}) => ({ kind: 'box', action: 'add', label, optional: false, position: at(0, 0, 5), rotation: at(0, 0, 0), size: at(20, 20, 10), cornerRadius: 0, ...extra });
const plain = { engine: 'cadquery', layout: 'single', name: 'Block', summary: 'A block.', needsReview: false, assumptions: [], operations: [box('Body')] };
const red = { name: 'Red', hex: '#FF0000' };
const white = { name: 'White', hex: '#ffffff' };
const box3 = (width, depth, height) => {
  const corner = index => [index & 1 ? width : 0, index & 2 ? depth : 0, index & 4 ? height : 0];
  return new Float32Array([0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5].flatMap(corner));
};

function unzip(bytes) {
  const data = Buffer.from(bytes);
  const files = {};
  let at = data.readUInt32LE(data.length - 6);
  while (data.readUInt32LE(at) === 0x02014b50) {
    const size = data.readUInt32LE(at + 20);
    const title = data.readUInt16LE(at + 28);
    const start = data.readUInt32LE(at + 42) + 30 + title;
    files[data.toString('utf8', at + 46, at + 46 + title)] = inflateRawSync(data.subarray(start, start + size)).toString();
    at += 46 + title;
  }
  return files;
}

test('a design with one part and no colors is saved exactly as before', () => {
  assert.deepEqual(validateCadDesign({ ...plain, colors: [], parts: [{ name: 'Block', color: 1 }], operations: [box('Body', { part: 1, color: 0 })] }), validateCadDesign(plain));
  for (const key of ['colors', 'parts']) assert(!(key in validateCadDesign(plain)));
});

test('parts and colors keep only what is used, in a form that does not change again', () => {
  const design = validateCadDesign({
    ...plain, colors: [white, { name: 'Unused', hex: '#123456' }, red],
    parts: [{ name: 'Box', color: 1 }, { name: 'Empty', color: 2 }, { name: 'Lid', color: 3 }],
    operations: [box('Box', { part: 1, color: 0 }), box('Badge', { part: 1, color: 3 }), box('Lid', { part: 3, color: 3 })],
  });
  assert.deepEqual(design.colors, [white, { name: 'Red', hex: '#ff0000' }]);
  assert.deepEqual(design.parts, [{ name: 'Box', color: 1 }, { name: 'Lid', color: 2 }]);
  assert.deepEqual(design.operations.map(({ part, color }) => [part, color]), [[1, undefined], [1, 2], [2, undefined]]);
  assert.deepEqual(design.operations.map(operation => colorOf(design, operation)), [1, 2, 2]);
  assert.deepEqual(validateCadDesign(JSON.parse(JSON.stringify(design))), design);
});

test('an operation in a part or color that does not exist is refused', () => {
  const colored = { ...plain, colors: [white], parts: [{ name: 'Box', color: 1 }] };
  assert.throws(() => validateCadDesign({ ...colored, operations: [box('Body', { part: 2, color: 0 })] }));
  assert.throws(() => validateCadDesign({ ...colored, operations: [box('Body', { part: 1, color: 2 })] }));
  assert.throws(() => validateCadDesign({ ...colored, colors: [{ name: 'Blue', hex: 'blue' }], operations: [box('Body', { part: 1, color: 1 })] }));
});

test('a change keeps the parts and colors it does not mention, and can recolor without touching the shape', () => {
  const design = validateCadDesign({ ...plain, colors: [white, red], parts: [{ name: 'Box', color: 1 }], operations: [box('Body', { part: 1, color: 0 }), box('Badge', { part: 1, color: 2 })] });
  const patch = { engine: 'cad-patch', summary: 'Changed.', layout: null, colors: null, parts: null, needsReview: false, assumptions: [], edits: [] };
  const recolored = applyCadPatch(design, { ...patch, colors: [white, { name: 'Blue', hex: '#0000ff' }] });
  assert.equal(recolored.colors[1].hex, '#0000ff');
  assert.deepEqual(recolored.operations, design.operations);
  assert.deepEqual(shapeOnly({ ...recolored, summary: '' }), shapeOnly({ ...design, summary: '' }));
});

test('the colors travel in a link and bad ones fall back to one plain color', () => {
  assert.deepEqual(readPalette(writePalette([white, { name: 'Red', hex: '#ff0000' }])), [white, { name: 'Red', hex: '#ff0000' }]);
  assert.equal(readPalette('nonsense').length, 1);
  assert.equal(readPalette('[["javascript:1","x"]]').length, 1);
});

test('the Bambu Studio file holds separate parts with a filament for each color', async () => {
  const files = unzip(await bambuFile({
    name: 'Box & lid', colors: [white, red, { name: 'Unused', hex: '#123456' }],
    parts: [
      { name: 'Box', plate: 0, bed: [100, 128], regions: [{ color: 1, positions: box3(20, 20, 10) }, { color: 2, positions: box3(5, 5, 1) }] },
      { name: 'Lid', plate: 1, bed: [128, 128], regions: [{ color: 2, positions: box3(20, 20, 2) }] },
    ],
  }));
  const model = files['3D/3dmodel.model'];
  assert.match(model, /<metadata name="Application">BambuStudio-/);
  assert.match(model, /<metadata name="Title">Box &amp; lid</);
  assert.equal(model.match(/<mesh>/g).length, 3);
  assert.equal(model.match(/<vertex /g).length, 24);
  assert.equal(model.match(/<triangle /g).length, 36);
  assert.deepEqual([...model.matchAll(/<item objectid="(\d+)" transform="1 0 0 0 1 0 0 0 1 (\S+) (\S+) 0"/g)].map(match => match.slice(1)), [['4', '100', '128'], ['5', '435.2', '128']]);
  const settings = files['Metadata/model_settings.config'];
  assert.deepEqual([...settings.matchAll(/<part id="(\d+)"[\s\S]*?key="extruder" value="(\d)"/g)].map(match => match.slice(1)), [['1', '1'], ['2', '2'], ['3', '2']]);
  assert.equal(settings.match(/<plate>/g).length, 2);
  const project = JSON.parse(files['Metadata/project_settings.config']);
  assert.deepEqual(project.filament_colour, ['#FFFFFF', '#FF0000']);
  for (const [key, value] of Object.entries(project)) if (/^filament_/.test(key)) assert.equal(value.length, 2, key);
  assert.equal(project.printer_settings_id, 'Bambu Lab X2D 0.4 nozzle');
});

test('a model from before parts existed goes on the plate as one piece', async () => {
  const triangles = box3(30, 10, 5);
  const stl = Buffer.alloc(84 + triangles.length / 9 * 50);
  stl.writeUInt32LE(triangles.length / 9, 80);
  triangles.forEach((value, index) => stl.writeFloatLE(value, 96 + Math.floor(index / 9) * 50 + index % 9 * 4));
  assert.deepEqual(readTriangles(stl), triangles);
  const [part] = singlePart('Old', readTriangles(stl));
  assert.deepEqual(part.size, [30, 10, 5]);
  assert.equal(Math.min(...part.regions[0].positions.filter((_, index) => index % 3 === 2)), 0);
  assert.throws(() => readTriangles(stl.subarray(0, 200)), /incomplete/);
  const files = unzip(await bambuFile({ name: 'Old', parts: [part], colors: readPalette('[]') }));
  assert.equal(files['3D/3dmodel.model'].match(/<mesh>/g).length, 1);
});

test('the parts file of the CAD worker reads back piece by piece', () => {
  const header = Buffer.from(JSON.stringify({ version: 1, parts: [{ name: 'Box', plate: 0, bed: [128, 128], regions: [{ color: 1, triangles: 12 }, { color: 2, triangles: 12 }] }] }));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  const [first, second] = [box3(1, 2, 3), box3(4, 5, 6)];
  const [part] = readPartsFile(new Uint8Array(Buffer.concat([length, header, Buffer.from(first.buffer), Buffer.from(second.buffer)])));
  assert.deepEqual(part.regions, [{ color: 1, positions: first }, { color: 2, positions: second }]);
});

test('triangles that meet share their corners', () => {
  const { grid, indices } = weld(box3(10, 10, 10));
  assert.equal(grid.length / 3, 8);
  assert.equal(indices.length / 3, 12);
});

test('an uploaded file stays one part, in one color or in the colors it came with', () => {
  const upload = { kind: 'import', action: 'add', label: 'Uploaded model', source: 'a'.repeat(64), format: 'stl', file: 'hook.stl', scale: 1 };
  const design = validateCadDesign({ ...plain, colors: [white, red], parts: [{ name: 'Hook', color: 1 }, { name: 'Lid', color: 2 }], operations: [upload, box('Pad', { part: 2, color: 2 })] });
  assert.deepEqual([design.colors.map(({ hex }) => hex), design.parts.length], [['#ffffff', '#ff0000'], 1]);
  const single = validateCadDesign({ ...plain, colors: [], parts: [], operations: [upload] });
  assert(!('parts' in single) && !('colors' in single));
  const patch = colors => ({ edits: [], colors, parts: null, layout: null, summary: 'Another shade.', needsReview: false, assumptions: [] });
  assert.equal(applyCadPatch(design, patch([white, { name: 'Blue', hex: '#0000ff' }])).colors[1].hex, '#0000ff');
  assert.deepEqual(applyCadPatch(design, patch([red])).colors, design.colors);
  assert(!('colors' in applyCadPatch(single, patch([white, red]))));
  assert(design.operations.every(operation => !('part' in operation) && !('color' in operation)));
});

test('painting needs a color to paint with, and a part to paint on', () => {
  const colored = { ...plain, colors: [white, red], parts: [{ name: 'Box', color: 1 }] };
  const design = validateCadDesign({ ...colored, operations: [box('Body', { part: 1, color: 0 }), box('Badge', { action: 'paint', part: 1, color: 2 })] });
  assert.deepEqual([design.operations[1].action, design.operations[1].color], ['paint', 2]);
  assert.throws(() => validateCadDesign({ ...plain, operations: [box('Body'), box('Badge', { action: 'paint' })] }), /list of colors/);
  assert.throws(() => validateCadDesign({ ...colored, operations: [box('Badge', { action: 'paint', part: 1, color: 2 })] }));
});

test('the tower of a multi-color print never stands on the model', async () => {
  const board = { size: [175.3, 244.2, 8], plate: 0, bed: [128, 128], colors: [1, 2, 3, 4] };
  const [{ tower, move }] = placeTowers([board]);
  assert(tower.x + towerSize(4, 8).side < 128 + move[0] - board.size[0] / 2, 'It stands beside the board, which moves over');
  assert(128 + move[0] + board.size[0] / 2 < 256);
  assert.equal(placeTowers([{ ...board, colors: [1] }])[0].crowded, false, 'One color needs no tower');
  assert.equal(placeTowers([{ ...board, size: [230, 230, 8] }])[0].crowded, true);
  const piece = color => ({ color, positions: box3(230, 230, 5) });
  await assert.rejects(bambuFile({ name: 'Big', colors: [white, red], parts: [{ name: 'Big', plate: 0, bed: [128, 128], regions: [piece(1), piece(2)] }] }), /60 mm of free bed/);
});

test('the Bambu Studio file turns supports on for the parts that hang in the air', async () => {
  const slab = (x, y, z, width, depth, height) => box3(width, depth, height).map((value, index) => value + [x, y, z][index % 3]);
  const part = (name, ...solids) => ({ name, plate: 0, bed: [128, 128], regions: solids.map(positions => ({ color: 1, positions: Float32Array.from(positions) })) });
  const settings = async parts => {
    const files = unzip(await bambuFile({ name: 'Test', colors: [white], parts }));
    return [JSON.parse(files['Metadata/project_settings.config']).enable_support, files['Metadata/model_settings.config'].match(/enable_support" value="0/g)?.length ?? 0];
  };
  const post = slab(0, 0, 0, 5, 20, 20);
  const table = part('Table', post, slab(-10, 0, 20, 25, 20, 3));
  const tile = part('Tile', slab(0, 0, 0, 40, 40, 4), slab(5, 5, 4, 10, 10, 1));
  assert.deepEqual(await settings([table]), ['1', 0]);
  assert.deepEqual(await settings([tile]), ['0', 0], 'Two colors on top of each other are no gap');
  assert.deepEqual(await settings([table, tile]), ['1', 1], 'Only the tile goes without');
  assert.equal(needsSupports(part('Doorway', post, slab(20, 0, 0, 5, 20, 20), slab(0, 0, 20, 25, 20, 3)).regions), false, 'Filament spans 15 mm between two sides');
  assert.equal(needsSupports(part('Rim', slab(0, 0, 0, 20, 20, 20), slab(-2, -2, 20, 24, 24, 3)).regions), false, 'A small rim holds');
  assert.equal(needsSupports(part('Loose', slab(0, 0, 0, 20, 20, 2), slab(5, 5, 10, 4, 4, 2)).regions), true);
});

test('the Bambu Studio file says how much to flush between colors', async () => {
  // What Bambu Studio 2.9.2 worked out itself for these three colors.
  assert.deepEqual(purgeTable(['#FFFFFF', '#1B1B1B', '#935E3C']), [0, 163, 201, 609, 0, 386, 520, 167, 0]);
  assert.equal(purgeVolume('#000000', '#FFFFFF'), 900); // measured by Bambu Lab
  assert.equal(purgeVolume('#010101', '#fffffe'), 900); // looks the same
  assert.equal(purgeVolume('#935E3C', '#000000'), 177);
  assert(Math.abs(colorDistance('#FFFFFF', '#000000') - 100) < 0.1);
  const spots = ['#FFFFFF', '#000000', '#FF0000', '#00FF00', '#0000FF', '#808080', '#FFFF00', '#123456', '#C8A27A'];
  const table = purgeTable(spots);
  for (const [index, volume] of table.entries()) assert(index % (spots.length + 1) === 0 ? volume === 0 : volume >= 60 && volume <= 900, `${index}: ${volume}`);
  const colors = [{ name: 'White', hex: '#ffffff' }, { name: 'Black', hex: '#1b1b1b' }, { name: 'Brown', hex: '#935e3c' }];
  const parts = colors.map((_, index) => ({ name: `Block ${index}`, plate: 0, bed: [60 + index * 40, 100], regions: [{ color: index + 1, positions: box3(20, 20, 10) }] }));
  const project = JSON.parse(unzip(await bambuFile({ name: 'Test', colors, parts }))['Metadata/project_settings.config']);
  assert.deepEqual(project.flush_volumes_matrix, ['0', '163', '201', '609', '0', '386', '520', '167', '0', '0', '163', '201', '609', '0', '386', '520', '167', '0']);
  assert.deepEqual(project.flush_multiplier, ['1', '1']);
});
