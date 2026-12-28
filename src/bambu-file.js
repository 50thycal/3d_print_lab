// Writes a Bambu Studio project (3MF): separate parts on the plate, and the right filament on each color.
// The layout follows Bambu Studio's own reader and writer, src/libslic3r/Format/bbs_3mf.cpp.
// Works in Node and in the browser. A 3MF is a ZIP with XML and JSON files in it.

import { needsSupports } from './overhangs.js';
import { crowdedNote, placeTowers } from './plate-room.js';
import { purgeTable } from './purge.js';

/** The printer the file is set up for. Everything else comes from the presets inside Bambu Studio, found by these names. */
export const printer = {
  name: 'Bambu Lab X2D', nozzle: '0.4', bed: 256, height: 256,
  machine: 'Bambu Lab X2D 0.4 nozzle', process: '0.20mm Standard @BBL X2D',
  filament: 'Bambu PLA Basic @BBL X2D 0.4 nozzle', filamentType: 'PLA', filamentId: 'GFA00',
  nozzles: ['0.4', '0.4'], extruders: ['Direct Drive', 'Bowden'], variant: 'Direct Drive Standard',
  plate: 'Textured PEI Plate', printableHeight: '261',
};
export const plateStep = printer.bed * 1.2; // Bambu Studio leaves a fifth of a plate between two plates.
export const appVersion = '02.05.00.00'; // The project format this follows. Newer versions of Bambu Studio open it without a warning.
const encoder = new TextEncoder();

export const xml = text => String(text).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
export const short = value => String(Math.round(value * 1e4) / 1e4);

// --- Meshes ------------------------------------------------------------------------------

/** Loose triangles become shared corners, so the slicer sees one closed surface. Collapsed triangles are dropped. */
export function weld(positions) {
  const corners = positions.length / 3;
  let size = 1024;
  while (size < corners * 2) size *= 2;
  const table = new Int32Array(size).fill(-1);
  const grid = new Int32Array(corners * 3);
  const indices = new Uint32Array(corners);
  let count = 0;
  let used = 0;
  const face = [0, 0, 0];
  for (let corner = 0; corner < corners; corner++) {
    const x = Math.round(positions[corner * 3] * 1e4);
    const y = Math.round(positions[corner * 3 + 1] * 1e4);
    const z = Math.round(positions[corner * 3 + 2] * 1e4);
    let slot = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & (size - 1);
    let found;
    while ((found = table[slot]) >= 0 && (grid[found * 3] !== x || grid[found * 3 + 1] !== y || grid[found * 3 + 2] !== z)) slot = (slot + 1) & (size - 1);
    if (found < 0) {
      found = table[slot] = count++;
      grid.set([x, y, z], found * 3);
    }
    face[corner % 3] = found;
    if (corner % 3 === 2 && face[0] !== face[1] && face[1] !== face[2] && face[2] !== face[0]) {
      indices.set(face, used);
      used += 3;
    }
  }
  return { grid: grid.subarray(0, count * 3), indices: indices.subarray(0, used) };
}

function* meshText(positions) {
  const { grid, indices } = weld(positions);
  if (!indices.length) throw new Error('A part of this model has no surface to print.');
  let text = '   <mesh>\n    <vertices>\n';
  for (let index = 0; index < grid.length; index += 3) {
    text += `     <vertex x="${grid[index] / 1e4}" y="${grid[index + 1] / 1e4}" z="${grid[index + 2] / 1e4}"/>\n`;
    if (text.length > 60_000) { yield text; text = ''; }
  }
  text += '    </vertices>\n    <triangles>\n';
  for (let index = 0; index < indices.length; index += 3) {
    text += `     <triangle v1="${indices[index]}" v2="${indices[index + 1]}" v3="${indices[index + 2]}"/>\n`;
    if (text.length > 60_000) { yield text; text = ''; }
  }
  yield text + '    </triangles>\n   </mesh>\n';
}

/** The triangles of a binary STL file, without its normals. */
export function readTriangles(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  if (bytes.byteLength < 84 + count * 50) throw new Error('The model file is incomplete.');
  const positions = new Float32Array(count * 9);
  for (let index = 0; index < count; index++) for (let value = 0; value < 9; value++) positions[index * 9 + value] = view.getFloat32(96 + index * 50 + value * 4, true);
  return positions;
}

/** The parts file of the CAD worker: a small description, then the triangles of every colored piece. */
export function readPartsFile(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(0, true);
  const { parts } = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
  let at = 4 + length;
  return parts.map(part => ({ ...part, regions: part.regions.map(({ color, triangles }) => {
    const positions = new Float32Array(bytes.slice(at, at + triangles * 36).buffer);
    at += triangles * 36;
    return { color, positions };
  }) }));
}

const sizeOf = ({ regions }) => [0, 1, 2].map(axis => {
  let [low, high] = [Infinity, -Infinity];
  for (const { positions } of regions) for (let index = axis; index < positions.length; index += 3) [low, high] = [Math.min(low, positions[index]), Math.max(high, positions[index])];
  return high - low;
});

/** One plain part, seated in the middle of the plate. */
export function singlePart(name, positions) {
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  for (let index = 0; index < positions.length; index++) {
    low[index % 3] = Math.min(low[index % 3], positions[index]);
    high[index % 3] = Math.max(high[index % 3], positions[index]);
  }
  const seated = positions.map((value, index) => value - (index % 3 === 2 ? low[2] : (low[index % 3] + high[index % 3]) / 2));
  return [{ name, size: high.map((value, axis) => value - low[axis]), plate: 0, bed: [printer.bed / 2, printer.bed / 2], regions: [{ color: 1, positions: seated }] }];
}

// --- The files inside --------------------------------------------------------------------

/** The settings an uploaded project came with, for a model that was changed since: everything that does not depend on its shape. */
function fromUpload(print, used, colors) {
  if (!print) return {};
  const process = { ...print.process };
  // Decided again for the new shape: supports, the tower and what is flushed.
  delete process.enable_support;
  if (!print.ours) return { ...process, altered: [Object.keys(process).join(';')] };
  // The filament of the upload that each color comes from.
  const rows = used.map(number => Math.max(0, print.colors.findIndex(color => color.slice(0, 7).toLowerCase() === colors[number - 1]?.toLowerCase())));
  const owners = print.filament.filament_self_index ?? print.colors.map((_, index) => String(index + 1));
  const filament = {};
  for (const [key, value] of Object.entries(print.filament)) {
    if (key === 'filament_self_index' || !Array.isArray(value)) continue;
    if (value.length === owners.length) filament[key] = rows.flatMap(row => value.filter((_, index) => owners[index] === String(row + 1)));
    else if (value.length === print.colors.length) filament[key] = rows.map(row => value[row]);
  }
  filament.filament_self_index = rows.flatMap((row, index) => owners.filter(owner => owner === String(row + 1)).map(() => String(index + 1)));
  const { curr_bed_type, filament_map: map, filament_map_mode: mode, nozzle_volume_type } = print.project;
  return {
    ...process, ...filament, printer_settings_id: print.printer, printer_variant: print.nozzle, nozzle_diameter: print.nozzles, print_settings_id: print.preset,
    filament_settings_id: rows.map(row => print.filaments[row]), ...(curr_bed_type && { curr_bed_type }), ...(nozzle_volume_type && { nozzle_volume_type }),
    ...(mode === 'Manual' && map?.length === print.colors.length && { filament_map_mode: mode, filament_map: rows.map(row => map[row]) }),
    altered: [print.altered[0], ...rows.map(row => print.altered[row + 1])],
  };
}

function projectSettings(filaments, towers, supports, { altered = [], ...upload } = {}) {
  const purge = purgeTable(filaments.map(({ hex }) => hex.toUpperCase())).map(String);
  const each = value => filaments.map(() => value);
  return JSON.stringify({
    from: 'project', name: 'project_settings', version: appVersion,
    printer_settings_id: printer.machine, printer_model: printer.name, printer_variant: printer.nozzle,
    print_settings_id: printer.process,
    filament_settings_id: each(printer.filament), filament_colour: filaments.map(({ hex }) => hex.toUpperCase()),
    filament_type: each(printer.filamentType), filament_ids: each(printer.filamentId), filament_diameter: each('1.75'),
    filament_self_index: filaments.map((_, index) => String(index + 1)), filament_extruder_variant: each(printer.variant),
    nozzle_diameter: printer.nozzles, extruder_type: printer.extruders,
    printable_area: [`0x0`, `${printer.bed}x0`, `${printer.bed}x${printer.bed}`, `0x${printer.bed}`], printable_height: printer.printableHeight,
    curr_bed_type: printer.plate,
    inherits_group: ['', ...each(''), ''], different_settings_to_system: [[...new Set([...(altered[0] ?? '').split(';').filter(key => key && key !== 'enable_support'), ...(supports ? ['enable_support'] : [])])].join(';'), ...filaments.map((_, index) => altered[index + 1] ?? ''), ''],
    ...upload,
    // Automatic tree supports, the kind that this process uses. Parts that stand without them are left out, see modelSettings.
    enable_support: supports ? '1' : '0',
    // What is flushed out at a change of color, once for each nozzle.
    flush_volumes_matrix: printer.nozzles.flatMap(() => purge), flush_multiplier: printer.nozzles.map(() => '1'),
    // Where the tower stands on each plate, for changing filament.
    wipe_tower_x: towers.map(({ x }) => short(x)), wipe_tower_y: towers.map(({ y }) => short(y)),
  }, null, 1);
}

function modelSettings(objects, plateCount, upload) {
  const meta = (key, value) => `<metadata key="${key}" value="${xml(value)}"/>`;
  const object = ({ id, name, pieces, supports }, _, all) => `  <object id="${id}">
    ${meta('name', name)}
    ${meta('extruder', pieces[0].filament)}
${Object.entries(upload).map(([key, value]) => `    ${meta(key, value)}\n`).join('')}${!supports && all.some(other => other.supports) ? `    ${meta('enable_support', 0)}\n` : ''}${pieces.map(piece => `    <part id="${piece.id}" subtype="normal_part">
      ${meta('name', piece.name)}
      ${meta('matrix', '1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1')}
      ${meta('extruder', piece.filament)}
      <mesh_stat edges_fixed="0" degenerate_facets="0" facets_removed="0" facets_reversed="0" backwards_edges="0"/>
    </part>
`).join('')}  </object>
`;
  const plate = (_, index) => `  <plate>
    ${meta('plater_id', index + 1)}
    ${meta('plater_name', '')}
    ${meta('locked', 'false')}
${objects.filter(item => item.plate === index).map(item => `    <model_instance>
      ${meta('object_id', item.id)}
      ${meta('instance_id', 0)}
      ${meta('identify_id', 100 + item.id)}
    </model_instance>
`).join('')}  </plate>
`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${objects.map(object).join('')}${Array.from({ length: plateCount }, plate).join('')}</config>\n`;
}

export const contentTypes = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
 <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
 <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
 <Default Extension="config" ContentType="application/octet-stream"/>
</Types>`;
export const relationships = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>`;

/**
 * parts: [{ name, plate, bed: [x, y], regions: [{ color, positions }] }], with positions around the middle of the part.
 * colors: [{ name, hex }], where a region's color counts from 1.
 * print: the settings of the upload that this model was made from, see subscription/print-settings.js. original: the colors it had there.
 */
export async function bambuFile({ name, parts: given, colors, print, original = colors, about = {} }) {
  const plates = placeTowers(given.map(part => ({ plate: part.plate, bed: part.bed, size: part.size ?? sizeOf(part), colors: part.regions.map(region => region.color) })));
  if (plates.some(plate => plate.crowded)) throw Object.assign(new Error(crowdedNote), { code: 'no_room_for_tower' });
  const parts = given.map(part => ({ ...part, supports: needsSupports(part.regions), bed: part.bed.map((value, axis) => value + plates[part.plate].move[axis]) }));
  const used = [...new Set(parts.flatMap(part => part.regions.map(region => region.color)))].sort((a, b) => a - b);
  const filaments = used.map(number => colors[number - 1] ?? colors[0]);
  const plateCount = Math.max(...parts.map(part => part.plate)) + 1;
  // Bambu Studio puts its plates in a square grid, filled row by row.
  const columns = Math.ceil(Math.sqrt(plateCount));
  let id = 0;
  const objects = parts.map(part => ({ ...part, pieces: part.regions.map(region => ({
    id: ++id, filament: used.indexOf(region.color) + 1, positions: region.positions,
    name: part.regions.length > 1 ? `${part.name} · ${filaments[used.indexOf(region.color)].name}` : part.name,
  })) })).map(object => ({ ...object, id: ++id }));
  const materials = id + 1;

  function* model() {
    yield `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">
 <metadata name="Application">BambuStudio-${appVersion}</metadata>
 <metadata name="BambuStudio:3mfVersion">1</metadata>
 <metadata name="Title">${xml(name)}</metadata>
 <metadata name="Description">Made with PrintLab AI</metadata>
 <resources>
  <basematerials id="${materials}">
${filaments.map(({ name: label, hex }) => `   <base name="${xml(label)}" displaycolor="${hex.toUpperCase()}"/>\n`).join('')}  </basematerials>
`;
    for (const object of objects) {
      for (const piece of object.pieces) {
        yield `  <object id="${piece.id}" type="model" name="${xml(piece.name)}" pid="${materials}" pindex="${piece.filament - 1}">\n`;
        yield* meshText(piece.positions);
        yield '  </object>\n';
      }
      yield `  <object id="${object.id}" type="model" name="${xml(object.name)}">\n   <components>\n${object.pieces.map(piece => `    <component objectid="${piece.id}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n`).join('')}   </components>\n  </object>\n`;
    }
    yield ' </resources>\n <build>\n';
    for (const { id: object, plate, bed } of objects) {
      const x = bed[0] + plate % columns * plateStep;
      const y = bed[1] - Math.floor(plate / columns) * plateStep;
      yield `  <item objectid="${object}" transform="1 0 0 0 1 0 0 0 1 ${short(x)} ${short(y)} 0" printable="1"/>\n`;
    }
    yield ' </build>\n</model>\n';
  }

  return zip([
    ['[Content_Types].xml', [contentTypes]],
    ['_rels/.rels', [relationships]],
    ['3D/3dmodel.model', model()],
    ['Metadata/model_settings.config', [modelSettings(objects, plateCount, about)]],
    ['Metadata/project_settings.config', [projectSettings(filaments, plates.map(plate => plate.tower), parts.some(part => part.supports), fromUpload(print, used, original.map(color => color?.hex ?? color)))]],
  ]);
}

// --- ZIP ---------------------------------------------------------------------------------

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
  return value;
});

async function packed(texts) {
  let crc = 0xffffffff;
  let size = 0;
  const source = new ReadableStream({
    pull(controller) {
      try {
        const { value, done } = iterator.next();
        if (done) return controller.close();
        const bytes = encoder.encode(value);
        for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ crc >>> 8;
        size += bytes.length;
        controller.enqueue(bytes);
      } catch (error) { controller.error(error); }
    },
  });
  const iterator = texts[Symbol.iterator]();
  const data = new Uint8Array(await new Response(source.pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  return { data, size, crc: (crc ^ 0xffffffff) >>> 0 };
}

/** files: [name, texts], or [name, { data, size, crc }] for content that is compressed already. */
export async function zip(files) {
  const pieces = [];
  const directory = [];
  let offset = 0;
  const fields = (length, values) => {
    const view = new DataView(new ArrayBuffer(length));
    for (const [at, bytes, value] of values) bytes === 2 ? view.setUint16(at, value, true) : view.setUint32(at, value, true);
    return new Uint8Array(view.buffer);
  };
  for (const [name, texts] of files) {
    const title = encoder.encode(name);
    const { data, size, crc } = texts.data ? texts : await packed(texts);
    if (size > 0xffffffff) throw new Error('This model is too large for one file.');
    const common = at => [[at, 2, 20], [at + 2, 2, 0x800], [at + 4, 2, 8], [at + 6, 2, 0], [at + 8, 2, 0x5a21], [at + 10, 4, crc], [at + 14, 4, data.length], [at + 18, 4, size], [at + 22, 2, title.length]];
    pieces.push(fields(30, [[0, 4, 0x04034b50], ...common(4)]), title, data);
    directory.push(fields(46, [[0, 4, 0x02014b50], [4, 2, 20], ...common(6), [42, 4, offset]]), title);
    offset += 30 + title.length + data.length;
  }
  const listing = directory.reduce((sum, piece) => sum + piece.length, 0);
  const end = fields(22, [[0, 4, 0x06054b50], [8, 2, files.length], [10, 2, files.length], [12, 4, listing], [16, 4, offset]]);
  const all = [...pieces, ...directory, end];
  const result = new Uint8Array(offset + listing + 22);
  let at = 0;
  for (const piece of all) { result.set(piece, at); at += piece.length; }
  return result;
}
