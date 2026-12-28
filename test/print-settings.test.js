import assert from 'node:assert/strict';
import test from 'node:test';
import { bambuFile, printer, zip } from '../src/bambu-file.js';
import { importDesign, partChoices, chosenSize } from '../src/model-upload.js';
import { uploadQuery } from '../src/import-spec.js';
import { copyProject, printLikeUpload, zipEntries } from '../subscription/print-copy.js';
import { describePrinting, readPrinting, readPrintSettings, sharedSettings } from '../subscription/print-settings.js';
import { inflateRawSync } from 'node:zlib';

const text = bytes => Object.fromEntries([...zipEntries(bytes)].map(([name, { data }]) => [name, inflateRawSync(data).toString()]));
const settings = {
  printer_settings_id: 'Bambu Lab X2D 0.4 nozzle', print_settings_id: '0.24mm Standard @BBL X2D', version: '02.09.02.65',
  filament_settings_id: ['Bambu PLA Basic @BBL X2D 0.4 nozzle', 'My blend'], inherits_group: ['', '', 'Bambu PETG HF @BBL X2D 0.4 nozzle', ''],
  different_settings_to_system: ['brim_type;brim_width;post_process', '', 'nozzle_temperature;filament_start_gcode', 'machine_start_gcode'],
  filament_colour: ['#FFFFFF', '#D93A3F'], filament_type: ['PLA', 'PETG'], filament_self_index: ['1', '2'], nozzle_temperature: ['220', '250'],
  brim_type: 'outer_only', brim_width: '3', enable_support: '0', sparse_infill_density: '25%', filament_map_mode: 'Manual', filament_map: ['1', '2'],
  flush_volumes_matrix: ['0', '111', '222', '0', '0', '111', '222', '0'], flush_multiplier: ['1', '1'], wipe_tower_x: ['30', '40'], wipe_tower_y: ['200', '210'],
};
const dangerous = {
  machine_start_gcode: 'M104 S999', machine_end_gcode: 'M112', change_filament_gcode: 'G28', layer_change_gcode: 'G1 Z0', filament_start_gcode: ['M42', 'M42'], filament_end_gcode: ['M42', 'M42'],
  post_process: ['/bin/sh -c evil'], filename_format: '../../evil', process_notes: 'https://evil.example', printer_notes: 'x', print_host: 'evil.example', bed_custom_model: '/etc/passwd',
  wall_loops: '3; M112', top_shell_layers: '-5', layer_height: 'NaN', outer_wall_speed: ['200', '1e999'], support_type: 'magic', nozzle_volume: '1', __proto__: { polluted: '1' }, constructor: '1',
};
const square = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const part = (id, about = {}, more = {}) => ({ id, subtype: 'normal_part', about, transform: [...square, 0, 0, 0], triangles: 12, ...more });
const raw = (extra = {}) => ({
  settings: { ...settings, ...extra },
  objects: [
    { about: { name: 'Base "A"', extruder: '1', brim_type: 'no_brim', wall_loops: '5', post_process: 'evil', source_file: '/home/me/secret.stl' }, parts: [part(1), part(2, { name: 'Logo', extruder: '2' }), part(3, { support_type: 'x' }, { subtype: 'support_blocker' })], layers: [0, 0.2, 5, 0.12] },
    { about: { name: 'Lid', extruder: '2' }, parts: [part(4, {}, { subtype: '<bad>' })], ranges: [{ low: 0, high: 2, about: { layer_height: '0.12', extruder: '1', layer_gcode: 'M112' } }] },
  ],
  items: [
    { object: 0, transform: [...square, 100, 120, 0], plate: 0, low: [90, 110, 0], high: [110, 130, 20] },
    { object: 1, transform: [...square, 427.2, 120, 0], plate: 1, low: [417.2, 110, 0], high: [437.2, 130, 5] },
    { object: 1, transform: [...square, 460, 120, 0], plate: 1, low: [450, 110, 0], high: [470, 130, 5] },
  ],
  plates: [{ plater_name: 'Bottom\n half', locked: 'true', filament_map_mode: 'Manual', filament_maps: '1 2', gcode_file: '../x' }, { plater_name: '', bed_type: 'Cool Plate', print_sequence: 'by object' }],
  changes: { 2: { mode: 'MultiAsSingle', layers: [{ top_z: '1.2', type: '1', extruder: '1', color: '' }, { top_z: '2', type: '4', extruder: '1', color: 'M112' }, { top_z: '3', type: '2', extruder: '2', color: '#D93A3F' }] } },
});
const shapes = () => zip([['3D/Objects/object_1.model', ['<one/>']], ['3D/Objects/object_2.model', ['<two/>']]]);

test('only known print settings with sound values come out of an upload', () => {
  const read = readPrintSettings(raw(dangerous).settings && raw(dangerous), printer);
  const kept = JSON.stringify(read);
  for (const word of ['M104', 'M112', 'M42', 'G28', '/bin', 'evil', 'passwd', 'gcode', 'post_process', '1e999', 'magic', 'NaN', 'polluted', 'constructor']) assert.ok(!kept.includes(word), word);
  assert.equal(read.process.wall_loops, undefined);
  assert.equal(read.process.top_shell_layers, undefined);
  assert.equal(read.process.brim_type, 'outer_only');
  assert.equal(read.process.sparse_infill_density, '25%');
  assert.equal(read.preset, '0.24mm Standard @BBL X2D');
  assert.deepEqual(read.filaments, ['Bambu PLA Basic @BBL X2D 0.4 nozzle', 'Bambu PETG HF @BBL X2D 0.4 nozzle'], 'A preset of their own becomes the one it is based on.');
  assert.deepEqual(read.altered, ['brim_type;brim_width', '', 'nozzle_temperature', '']);
  assert.equal(readPrintSettings({ settings: { filament_colour: ['#FFFFFF'] } }, printer), null, 'Colors alone say nothing about printing.');
});

test('a project for another printer only passes on what was changed on purpose', () => {
  const other = readPrinting({ ...raw({ printer_settings_id: 'Bambu Lab A1 0.4 nozzle', inherits_group: ['', '', '', ''], layer_height: '0.12' }) }, printer);
  assert.deepEqual(other, { settings: { ours: false, process: { brim_type: 'outer_only', brim_width: '3', layer_height: '0.12' } } });
});

test('an unchanged upload is written with its own plates, positions, shapes and settings', async () => {
  const record = readPrinting(raw(dangerous), printer);
  assert.deepEqual(describePrinting(record).plates.map(({ name, objects, size }) => [name, objects, size.map(value => Math.round(value))]), [['Bottom half', [0], [20, 20, 20]], ['', [1, 2], [53, 20, 5]]]);
  const files = text(await copyProject({ record, shapes: await shapes(), chosen: null, name: 'Box' }));
  assert.ok(!/M112|evil|passwd|secret|\/bin|M104/.test(JSON.stringify(files)));
  const project = JSON.parse(files['Metadata/project_settings.config']);
  assert.equal(project.version, '02.09.02.65');
  assert.deepEqual([project.brim_type, project.enable_support, project.print_settings_id, project.filament_map], ['outer_only', '0', '0.24mm Standard @BBL X2D', ['1', '2']]);
  assert.deepEqual([project.wipe_tower_x, project.wipe_tower_y, project.flush_volumes_matrix[1]], [['30', '40'], ['200', '210'], '111']);
  const config = files['Metadata/model_settings.config'];
  assert.match(config, /name" value="Base &quot;A&quot;"/);
  assert.match(config, /brim_type" value="no_brim"[\s\S]*wall_loops|wall_loops" value="5"[\s\S]*no_brim/);
  assert.match(config, /subtype="support_blocker"/);
  assert.match(config, /plater_name" value="Bottom half"[\s\S]*locked" value="true"[\s\S]*filament_maps" value="1 2"/);
  assert.match(config, /bed_type" value="Cool Plate"/);
  assert.equal(config.match(/instance_id" value="1"/g).length, 1, 'The second lid is a copy of the first.');
  assert.match(files['3D/3dmodel.model'], /transform="1 0 0 0 1 0 0 0 1 427.2 120 0"/);
  assert.equal(files['3D/Objects/object_2.model'], '<two/>');
  assert.equal(files['Metadata/layer_heights_profile.txt'], 'object_id=1|0;0.2;5;0.12\n');
  assert.match(files['Metadata/layer_config_ranges.xml'], /<object id="2">\s*<range min_z="0" max_z="2">\s*<option opt_key="extruder">1<\/option>\s*<option opt_key="layer_height">0.12/);
  assert.deepEqual([...files['Metadata/custom_gcode_per_layer.xml'].matchAll(/type="(\d)"[^>]*gcode="([^"]*)"/g)].map(match => match.slice(1)), [['1', ''], ['2', 'tool_change']]);
});

test('one plate of an upload can be written alone, and in other colors', async () => {
  const record = readPrinting(raw(), printer);
  const files = text(await copyProject({ record, shapes: await shapes(), chosen: [1, 2], name: 'Lids', recolor: new Map([['#d93a3f', '#00aa00']]) }));
  assert.match(files['3D/3dmodel.model'], /transform="1 0 0 0 1 0 0 0 1 120 120 0"/, 'It moves to the first plate.');
  assert.ok(!files['3D/Objects/object_1.model']);
  const project = JSON.parse(files['Metadata/project_settings.config']);
  assert.deepEqual([project.filament_colour, project.wipe_tower_x], [['#FFFFFF', '#00AA00'], ['40']]);
  assert.notEqual(project.flush_volumes_matrix[1], '111', 'Other colors need another amount of flushing.');
  assert.equal(await copyProject({ record, shapes: await shapes(), chosen: [7], name: 'None' }), null);
});

test('a changed upload keeps its settings, but gets supports and a tower for its new shape', async () => {
  const id = 'a'.repeat(64);
  const print = readPrinting(raw({ enable_support: '1' }), printer);
  const packed = await shapes();
  const store = {
    read: async path => path.endsWith(id + '.json') ? { data: { print, colors: ['#ffffff', '#d93a3f'] } } : null,
    asset: async () => ({ stream: new Response(packed).body }),
  };
  const corner = index => [index & 1 ? 20 : 0, index & 2 ? 20 : 0, index & 4 ? 20 : 0];
  const cube = Float32Array.from([0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5].flatMap(corner));
  const model = { name: 'Cube', colors: [{ name: 'White', hex: '#ffffff' }, { name: 'Red', hex: '#d93a3f' }], parts: [{ name: 'Cube', plate: 0, bed: [128, 128], regions: [{ color: 2, positions: cube }] }] };
  const project = async query => JSON.parse(text(await printLikeUpload(store, new URLSearchParams(query), model))['Metadata/project_settings.config']);
  const changed = await project(`source=${id}`);
  assert.deepEqual([changed.enable_support, changed.brim_type, changed.print_settings_id, changed.sparse_infill_density], ['0', 'outer_only', '0.24mm Standard @BBL X2D', '25%']);
  assert.deepEqual([changed.filament_settings_id, changed.filament_type, changed.nozzle_temperature, changed.filament_map, changed.filament_self_index], [['Bambu PETG HF @BBL X2D 0.4 nozzle'], ['PETG'], ['250'], ['2'], ['1']], 'Only the second filament is used.');
  assert.deepEqual(changed.different_settings_to_system, ['brim_type;brim_width', 'nozzle_temperature', '']);
  const plain = { ...model, colors: [{ name: 'Color', hex: '#bedb59' }], parts: [{ ...model.parts[0], regions: [{ color: 1, positions: cube }] }] };
  const alone = { ...store, read: async path => path.endsWith(id + '.json') ? { data: { print: { ...print, objects: [print.objects[1]], items: [{ ...print.items[1], object: 0 }] } } } : null };
  const shown = async query => JSON.parse(text(await printLikeUpload(alone, new URLSearchParams(query), plain))['Metadata/project_settings.config']);
  assert.deepEqual([(await shown(`source=${id}`)).filament_colour, (await shown(`source=${id}`)).filament_type], [['#D93A3F'], ['PETG']], 'It stays in the color and filament of the file.');
  assert.deepEqual((await shown(`source=${id}&painted=1`)).filament_colour, ['#BEDB59']);
  const same = await project(`source=${id}&unchanged=1`);
  assert.deepEqual([same.enable_support, same.filament_colour], ['1', ['#FFFFFF', '#D93A3F']], 'What the file says about supports wins while nothing changed.');
  assert.deepEqual(await project('source=nonsense&unchanged=1'), JSON.parse(text(await bambuFile(model))['Metadata/project_settings.config']));
  assert.deepEqual(sharedSettings(print, [1, 2]), {});
  assert.deepEqual(sharedSettings(print, [0]), { wall_loops: '5', brim_type: 'no_brim' });
});

test('a project with several plates opens one plate at a time', () => {
  const info = { id: 'b'.repeat(64), format: '3mf', separate: false, size: [900, 200, 20], printing: describePrinting(readPrinting(raw(), printer)), objects: [1, 2, 3].map(number => ({ name: 'Part ' + number, size: [20, 20, 5] })) };
  const { choices, unsure } = partChoices(info);
  assert.ok(unsure);
  assert.deepEqual(choices.slice(0, 2).map(({ value, label }) => [value, label]), [['plate-0', 'Plate 1 · Bottom half: 1 part, 20 × 20 × 20 mm'], ['plate-1', 'Plate 2: 2 parts, 52.8 × 20 × 5 mm']]);
  assert.deepEqual(chosenSize(info, 'plate-0'), [20, 20, 20]);
  const design = importDesign(info, 'box.3mf', { part: 'plate-1' });
  assert.deepEqual([design.name, design.operations[0].objects], ['box plate 2', [1, 2]]);
  assert.equal(uploadQuery(design, false), `&source=${info.id}&objects=1,2&unchanged=1`);
  assert.equal(uploadQuery({ ...design, operations: [{ ...design.operations[0], scale: 2 }] }, true), `&source=${info.id}&objects=1,2&painted=1`);
});
