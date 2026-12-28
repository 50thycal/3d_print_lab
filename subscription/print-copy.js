// Writes an uploaded Bambu Studio project again: the same shapes, plates, positions and settings, so it prints like the original.
// print_copy.py and print-settings.js set these aside when the file is uploaded.

import { appVersion, bambuFile, contentTypes, plateStep, printer, relationships, short, xml, zip } from '../src/bambu-file.js';
import { placeTowers } from '../src/plate-room.js';
import { purgeTable } from '../src/purge.js';
import { uploadedProject } from './imported.js';
import { sharedSettings } from './print-settings.js';

const meta = (key, value) => `<metadata key="${key}" value="${xml(value)}"/>`;
const exact = value => String(Number(value.toPrecision(12)));
const columnsOf = count => Math.ceil(Math.sqrt(count));
const corner = (plate, count) => [plate % columnsOf(count) * plateStep, -Math.floor(plate / columnsOf(count)) * plateStep];

/** The compressed files in a zip, by name. */
export function zipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = new Map();
  let at = view.getUint32(bytes.length - 6, true);
  for (let left = view.getUint16(bytes.length - 12, true); left; left--) {
    const [crc, packed, size] = [16, 20, 24].map(offset => view.getUint32(at + offset, true));
    const [title, extra, note] = [28, 30, 32].map(offset => view.getUint16(at + offset, true));
    const start = view.getUint32(at + 42, true);
    const data = start + 30 + view.getUint16(start + 26, true) + view.getUint16(start + 28, true);
    found.set(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + title)), { data: bytes.subarray(data, data + packed), size, crc });
    at += 46 + title + extra + note;
  }
  return found;
}

const configs = (settings, space) => Object.entries(settings).map(([key, value]) => `${space}${meta(key, value)}\n`).join('');

function modelSettings(objects, plates, items) {
  const object = ({ id, name, filament, settings, parts }) => `  <object id="${id}">
    ${meta('name', name || 'Part')}
    ${meta('extruder', filament ?? 1)}
${configs(settings, '    ')}${parts.map(part => {
    const [a, b, c, d, e, f, g, h, i, x, y, z] = part.transform.map(exact);
    return `    <part id="${part.id}" subtype="${part.subtype}">
      ${meta('name', part.name || name || 'Part')}
      ${meta('matrix', [a, d, g, x, b, e, h, y, c, f, i, z, 0, 0, 0, 1].join(' '))}
${part.filament === undefined ? '' : `      ${meta('extruder', part.filament)}\n`}${configs(part.settings, '      ')}      <mesh_stat edges_fixed="0" degenerate_facets="0" facets_removed="0" facets_reversed="0" backwards_edges="0"/>
    </part>
`;
  }).join('')}  </object>
`;
  const plate = ({ name, about }, index) => `  <plate>
    ${meta('plater_id', index + 1)}
    ${meta('plater_name', name)}
${about.locked ? '' : `    ${meta('locked', 'false')}\n`}${configs(about, '    ')}${items.filter(item => item.plate === index).map(item => `    <model_instance>
      ${meta('object_id', item.id)}
      ${meta('instance_id', item.turn)}
      ${meta('identify_id', item.number)}
    </model_instance>
`).join('')}  </plate>
`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${objects.map(object).join('')}${plates.map(plate).join('')}</config>\n`;
}

/** Extra files that hold settings by height, for the objects and plates that have any. */
function byHeight(objects, plates) {
  const files = [];
  const lines = (key, join) => objects.map((object, index) => object[key] ? `object_id=${index + 1}|${object[key].map(short).join(join)}\n` : '').join('');
  const layers = lines('layers', ';');
  const ears = lines('ears', ' ');
  if (layers) files.push(['Metadata/layer_heights_profile.txt', [layers]]);
  if (ears) files.push(['Metadata/brim_ear_points.txt', [`brim_points_format_version=0\n${ears}`]]);
  if (objects.some(object => object.ranges?.length)) {
    files.push(['Metadata/layer_config_ranges.xml', [`<?xml version="1.0" encoding="utf-8"?>\n<objects>\n${objects.map((object, index) => object.ranges?.length ? ` <object id="${index + 1}">\n${object.ranges.map(({ low, high, filament, settings }) =>
      `  <range min_z="${short(low)}" max_z="${short(high)}">\n${Object.entries({ ...(filament !== undefined && { extruder: filament }), ...settings }).map(([key, value]) => `   <option opt_key="${key}">${xml(value)}</option>\n`).join('')}  </range>\n`).join('')} </object>\n` : '').join('')}</objects>\n`]]);
  }
  if (plates.some(plate => plate.changes)) {
    files.push(['Metadata/custom_gcode_per_layer.xml', [`<?xml version="1.0" encoding="utf-8"?>\n<custom_gcodes_per_layer>\n${plates.map(({ changes }, index) => changes ? `<plate>\n<plate_info id="${index + 1}"/>\n${changes.layers.map(({ height, type, filament, color }) =>
      `<layer top_z="${height}" type="${type}" extruder="${filament}" color="${color}" extra="" gcode="${type === '2' ? 'tool_change' : ''}"/>\n`).join('')}<mode value="${changes.mode}"/>\n</plate>\n` : '').join('')}</custom_gcodes_per_layer>\n`]]);
  }
  return files;
}

/** What is flushed at a change of color, when the file does not say or its colors were changed. */
function flushing(colors, nozzles, project) {
  const table = purgeTable(colors.map(color => color.slice(0, 7))).map(String);
  return { flush_volumes_matrix: nozzles.flatMap(() => table), flush_multiplier: project.flush_multiplier?.length === nozzles.length ? project.flush_multiplier : nozzles.map(() => '1') };
}

function projectSettings({ settings, colors, recolored, towers, chosen, plateCount }) {
  const { project, process, filament } = settings;
  const each = value => colors.map(() => value);
  const { wipe_tower_x: x, wipe_tower_y: y } = project;
  const place = x?.length >= plateCount && y?.length === x.length ? { wipe_tower_x: chosen.map(plate => x[plate]), wipe_tower_y: chosen.map(plate => y[plate]) } : towers;
  const complete = project.flush_volumes_matrix?.length === colors.length ** 2 * settings.nozzles.length;
  return JSON.stringify({
    from: 'project', name: 'project_settings', version: settings.version ?? appVersion,
    printer_settings_id: settings.printer, printer_model: printer.name, printer_variant: settings.nozzle, print_settings_id: settings.preset,
    filament_settings_id: settings.filaments, filament_colour: colors,
    filament_type: each(printer.filamentType), filament_ids: each(printer.filamentId), filament_diameter: each('1.75'),
    filament_self_index: colors.map((_, index) => String(index + 1)), filament_extruder_variant: each(printer.variant),
    nozzle_diameter: settings.nozzles, extruder_type: printer.extruders,
    printable_area: ['0x0', `${printer.bed}x0`, `${printer.bed}x${printer.bed}`, `0x${printer.bed}`], printable_height: printer.printableHeight,
    curr_bed_type: printer.plate,
    ...process, ...filament, ...project, ...(colors.length > 1 && (recolored || !complete) ? flushing(colors, settings.nozzles, project) : {}), ...place,
    inherits_group: ['', ...each(''), ''], different_settings_to_system: settings.altered,
  }, null, 1);
}

/**
 * record: { settings, plates, objects, items }. shapes: the zip with one file for each object. chosen: the items to write, or null for all.
 * recolor: Map from a color in the file to the color it has now, both as #rrggbb.
 * Returns null when these items can't be written like they were.
 */
export async function copyProject({ record, shapes, chosen, name, recolor = new Map() }) {
  const wanted = chosen ? chosen.map(index => record.items[index]) : record.items;
  if (!record.settings?.ours || !record.items || wanted.some(item => !item)) return null;
  const plates = chosen ? [...new Set(wanted.map(item => item.plate))].sort((a, b) => a - b) : record.plates.map((_, index) => index);
  const originals = [...new Set(wanted.map(item => item.object))].sort((a, b) => a - b);
  let last = Math.max(...record.objects.flatMap(object => object.parts.map(part => part.id)));
  const objects = originals.map(index => ({ ...record.objects[index], id: ++last, path: `3D/Objects/object_${index + 1}.model` }));
  const turns = new Map();
  const items = wanted.map((item, index) => {
    const object = objects[originals.indexOf(item.object)];
    const plate = plates.indexOf(item.plate);
    const [from, to] = [corner(item.plate, record.plates.length), corner(plate, plates.length)];
    const turn = turns.get(object.id) ?? 0;
    turns.set(object.id, turn + 1);
    return { id: object.id, turn, plate, number: 100 + index, transform: item.transform.map((value, at) => at === 9 || at === 10 ? value - from[at - 9] + to[at - 9] : value) };
  });
  const colors = record.settings.colors.map(color => recolor.get(color.slice(0, 7).toLowerCase())?.toUpperCase() ?? color);
  const recolored = colors.some((color, index) => color.slice(0, 7) !== record.settings.colors[index].slice(0, 7));
  const inUse = object => [...new Set(object.parts.filter(part => part.subtype === 'normal_part').map(part => part.filament ?? object.filament ?? 1))];
  const towers = placeTowers(wanted.map((item, index) => {
    const from = corner(item.plate, record.plates.length);
    return { plate: items[index].plate, size: item.high.map((value, axis) => value - item.low[axis]), bed: [0, 1].map(axis => (item.low[axis] + item.high[axis]) / 2 - from[axis]), colors: inUse(record.objects[item.object]) };
  })).map(({ tower, move, crowded }) => crowded || move.some(Boolean) ? null : tower);
  const entries = zipEntries(shapes);
  if (objects.some(object => !entries.has(object.path))) return null;
  const changed = plates.map(index => record.plates[index]).map(plate => plate.changes && recolored ? { ...plate, changes: { ...plate.changes, layers: plate.changes.layers.map(item => ({ ...item, color: item.type === '2' ? colors[Number(item.filament) - 1] ?? item.color : item.color })) } } : plate);

  const model = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">
 <metadata name="Application">BambuStudio-${record.settings.version ?? appVersion}</metadata>
 <metadata name="BambuStudio:3mfVersion">1</metadata>
 <metadata name="Title">${xml(name)}</metadata>
 <resources>
${objects.map(object => `  <object id="${object.id}" type="model" name="${xml(object.name || 'Part')}">\n   <components>\n${object.parts.map(part => `    <component p:path="/${object.path}" objectid="${part.id}" transform="${part.transform.map(exact).join(' ')}"/>\n`).join('')}   </components>\n  </object>\n`).join('')} </resources>
 <build>
${items.map(item => `  <item objectid="${item.id}" transform="${item.transform.map(exact).join(' ')}" printable="1"/>\n`).join('')} </build>
</model>
`;
  const links = `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n${objects.map(({ path }, index) => ` <Relationship Target="/${path}" Id="rel-${index + 1}" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n`).join('')}</Relationships>`;
  return zip([
    ['[Content_Types].xml', [contentTypes]],
    ['_rels/.rels', [relationships]],
    ['3D/3dmodel.model', [model]],
    ['3D/_rels/3dmodel.model.rels', [links]],
    ...objects.map(({ path }) => [path, entries.get(path)]),
    ['Metadata/model_settings.config', [modelSettings(objects, changed, items)]],
    ['Metadata/project_settings.config', [projectSettings({
      settings: record.settings, colors, recolored, plateCount: record.plates.length, chosen: plates,
      towers: towers.every(Boolean) ? { wipe_tower_x: towers.map(({ x }) => short(x)), wipe_tower_y: towers.map(({ y }) => short(y)) } : {},
    })]],
    ...byHeight(objects, changed),
  ]);
}

/**
 * The Bambu Studio file of a model. One that is still exactly an upload is written like that upload. One that was changed gets
 * the settings of the upload, with supports, tower and flushing worked out again. Everything else gets PrintLab's own settings.
 */
export async function printLikeUpload(store, params, model) {
  const source = params.get('source');
  const found = /^[a-f0-9]{64}$/.test(source ?? '') && await uploadedProject(store, source);
  if (!found) return bambuFile(model);
  const { print, colors: original = [] } = found;
  const list = params.get('objects');
  const chosen = /^\d{1,4}(,\d{1,4}){0,499}$/.test(list ?? '') ? list.split(',').map(Number) : null;
  const there = print.items && (!list || chosen?.every(index => print.items[index]));
  const used = there ? [...new Set((chosen ?? [...print.items.keys()]).flatMap(index => { const object = print.objects[print.items[index].object]; return object.parts.map(part => part.filament ?? object.filament ?? 1); }))] : [];
  // A model shown in one color only takes a new one when the file has no others to lose.
  const before = original.length ? original : used.length === 1 ? [print.settings.colors[used[0] - 1]?.slice(0, 7).toLowerCase()].filter(Boolean) : [];
  const painted = params.has('painted');
  if (params.has('unchanged') && there) {
    const recolor = new Map();
    if (painted && before.length === model.colors.length) before.forEach((color, index) => recolor.set(color, model.colors[index].hex.toLowerCase()));
    const shapes = await found.shapes();
    const file = shapes && await copyProject({ record: print, shapes, chosen, name: model.name, recolor });
    if (file) return file;
  }
  // Nobody chose a color for it, so it stays in the one of the file.
  const colors = !painted && before.length === 1 && model.colors.length === 1 ? [{ ...model.colors[0], hex: before[0] }] : model.colors;
  return bambuFile({ ...model, colors, print: print.settings, ...(before.length === colors.length && { original: before }), about: sharedSettings(print, chosen) });
}
