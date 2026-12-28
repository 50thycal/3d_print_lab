// The print settings of an uploaded Bambu Studio project. Nothing in an upload is trusted: only settings that are known by
// name go through, and only with a number, a switch or a choice that Bambu Studio allows for them (print-options.js).
// Machine code, scripts, paths, links and notes have no rule here, so they always stay behind.

import options from './print-options.js';

const plain = /^-?\d{1,9}(\.\d{1,20})?(e[+-]?\d{1,2})?$/i;
const text = value => typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
const inside = (value, { min = -1e6, max = 1e6 }) => Number(value) >= min && Number(value) <= max;
const kinds = {
  number: (value, rule) => plain.test(value) && inside(value, rule),
  whole: (value, rule) => /^-?\d{1,9}$/.test(value) && inside(value, rule),
  percent: value => plain.test(value.replace(/%$/, '')) && inside(value.replace(/%$/, ''), { min: -1000, max: 1000 }),
  either: (value, rule) => value.endsWith('%') ? kinds.percent(value) : kinds.number(value, rule),
  switch: value => value === '0' || value === '1',
  choice: (value, { values }) => values.includes(value),
};
const variant = /^(Direct Drive|Bowden) (Standard|High Flow|E3D High Flow|TPU High Flow|Hybrid)$/;
// Settings that are neither a number nor a choice, with everything they may hold.
const special = {
  filament_type: /^[A-Za-z0-9][A-Za-z0-9 +-]{0,19}$/, filament_ids: /^[A-Za-z0-9]{1,16}$/, filament_self_index: /^\d{1,2}$/, filament_extruder_variant: variant,
  print_extruder_variant: variant, nozzle_volume_type: /^(Standard|High Flow|E3D High Flow|TPU High Flow|Hybrid)$/, volumetric_speed_coefficients: /^[\d .e+-]{1,120}$/i,
};
// Their other half is free text, which stays behind.
const partial = /^filament_(is_)?mixed/;
const rules = { process: options.process, filament: options.filament, project: options.project };

function passes(key, value, rule) {
  if (typeof value !== 'string' || value.length > 200) return false;
  if (special[key]) return special[key].test(value);
  return value === 'nil' && options.filament[key] ? true : Boolean(rule && kinds[rule.kind](value, rule));
}

/** The settings of one kind that may stay, with their values as the text Bambu Studio writes. */
function known(source, table, extra = []) {
  const kept = {};
  for (const key of [...Object.keys(table), ...extra]) {
    if (!Object.hasOwn(source ?? {}, key) || partial.test(key)) continue;
    const value = Array.isArray(source[key]) ? source[key].map(text) : text(source[key]);
    if (Array.isArray(value) ? value.length <= 1024 && value.every(item => passes(key, item, table[key])) : passes(key, value, table[key])) kept[key] = value;
  }
  return kept;
}

const line = (value, most = 80) => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, most) : '';
const list = value => Array.isArray(value) ? value : value === undefined ? [] : [value];
const hex = value => /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value ?? '') ? value.toUpperCase() : null;
const whole = value => /^\d{1,6}( \d{1,6})*$/.test(value ?? '') ? value : null;
const finite = values => Array.isArray(values) && values.every(Number.isFinite);
const subtypes = ['normal_part', 'negative_part', 'modifier_part', 'support_blocker', 'support_enforcer'];

function plateSettings(about = {}) {
  const kept = {};
  const add = (key, value) => { if (value) kept[key] = value; };
  for (const key of ['locked', 'spiral_mode']) if (['true', 'false'].includes(about[key])) kept[key] = about[key];
  for (const key of ['filament_maps', 'filament_volume_maps', 'first_layer_print_sequence', 'other_layers_print_sequence', 'other_layers_print_sequence_nums']) add(key, whole(about[key]));
  add('filament_map_mode', options.project.filament_map_mode.values.includes(about.filament_map_mode) && about.filament_map_mode);
  add('bed_type', options.project.curr_bed_type.values.includes(about.bed_type) && about.bed_type);
  add('print_sequence', options.process.print_sequence.values.includes(about.print_sequence) && about.print_sequence);
  return { name: line(about.plater_name), about: kept };
}

/** One object or shape in the file: its name, its filament and the settings that only count for it. */
const own = (about = {}) => ({ name: line(about.name), ...(/^\d{1,2}$/.test(about.extruder ?? '') && { filament: Number(about.extruder) }), settings: known(about, options.process) });

/**
 * Reads what print_copy.py found in an upload. printer is the printer PrintLab makes files for.
 * Returns null when nothing in it says how to print. ours is false for a project made for another printer: then only the
 * settings that somebody changed on purpose are worth keeping.
 */
export function readPrintSettings(raw, printer) {
  const source = raw?.settings;
  if (!source || typeof source !== 'object') return null;
  const parents = list(source.inherits_group);
  const preset = (table, name, parent) => [name, parent].find(item => typeof item === 'string' && Object.hasOwn(table, item)) ?? null;
  const named = Object.fromEntries(['processes', 'filaments'].map(kind => [kind, Object.fromEntries(options[kind].map(name => [name, true]))]));
  const machine = preset(options.printers, source.printer_settings_id, parents.at(-1));
  const altered = list(source.different_settings_to_system).map(entry => typeof entry === 'string' ? entry.split(';') : []);
  const process = known(source, options.process, ['print_extruder_variant']);
  const listed = (entry = [], table) => entry.filter(key => Object.hasOwn(table, key) && !partial.test(key));
  if (!machine) {
    const wanted = Object.fromEntries(listed(altered[0], options.process).filter(key => typeof process[key] === 'string').map(key => [key, process[key]]));
    if (process.layer_height && process.layer_height !== '0.2') wanted.layer_height = process.layer_height;
    return Object.keys(wanted).length ? { ours: false, process: wanted } : null;
  }
  const colors = list(source.filament_colour ?? source.filament_color).map(hex);
  if (!colors.length || colors.length > 32 || colors.some(color => !color)) return null;
  const filament = known(source, options.filament, ['filament_type', 'filament_ids', 'filament_self_index', 'filament_extruder_variant', 'volumetric_speed_coefficients']);
  const size = options.printers[machine];
  const types = list(filament.filament_type);
  const filaments = colors.map((_, index) => preset(named.filaments, list(source.filament_settings_id)[index], parents[index + 1])
    ?? options.filaments.find(name => name === `Generic ${types[index]} @BBL X2D ${size} nozzle`) ?? options.filaments.find(name => name === `Generic ${types[index]} @BBL X2D`) ?? printer.filament);
  const nozzles = list(source.nozzle_diameter).map(text);
  const names = options.processes.filter(name => size === '0.4' ? !/nozzle$/.test(name) : name.endsWith(` ${size} nozzle`));
  const chosen = preset(named.processes, source.print_settings_id, parents[0])
    ?? names.find(name => parseFloat(name) === Number(process.layer_height) && name.includes('Standard')) ?? names.find(name => parseFloat(name) === Number(process.layer_height)) ?? names.find(name => name.includes('Standard')) ?? printer.process;
  return {
    ours: true, version: /^\d{2}(\.\d{2}){3}$/.test(source.version ?? '') ? source.version : null, printer: machine, nozzle: size, nozzles: nozzles.length === 2 && nozzles.every(value => Object.values(options.printers).includes(value)) ? nozzles : [size, size],
    preset: chosen, filaments, colors, process, filament, project: known(source, options.project, ['nozzle_volume_type']),
    altered: [listed(altered[0], options.process), ...colors.map((_, index) => listed(altered[index + 1], options.filament)), []].map(keys => keys.join(';')),
  };
}

/** What an upload says about printing, checked and ready to be stored. */
export function readPrinting(raw, printer) {
  const settings = readPrintSettings(raw, printer);
  return settings && { settings, ...(settings.ours && readPlates(raw)) };
}

/** The part of it that the browser needs: which parts of the file lie on which plate, and how big that is. */
export function describePrinting(record) {
  if (!record?.items) return record ? { plates: [] } : null;
  return { plates: record.plates.map(({ name }, plate) => {
    const objects = record.items.flatMap((item, index) => item.plate === plate ? [index] : []);
    const size = [0, 1, 2].map(axis => Math.max(...objects.map(index => record.items[index].high[axis])) - Math.min(...objects.map(index => record.items[index].low[axis])));
    return { name, objects, size };
  }).filter(plate => plate.objects.length) };
}

/** The settings that the chosen parts of an upload have in common, for a model that was made from them. */
export function sharedSettings(record, chosen) {
  const objects = (chosen ?? record.items?.map((_, index) => index) ?? []).map(index => record.objects?.[record.items[index]?.object]?.settings ?? {});
  if (!objects.length) return {};
  // Supports are decided again for the new shape.
  return Object.fromEntries(Object.entries(objects[0]).filter(([key, value]) => key !== 'enable_support' && objects.every(settings => settings[key] === value)));
}

/** Everything about the plates of an upload that is needed to write it again. Returns null when it can't be told. */
export function readPlates(raw) {
  const { objects, items } = raw ?? {};
  const plates = list(raw?.plates).slice(0, 100).map(plateSettings);
  if (!Array.isArray(objects) || !Array.isArray(items) || !plates.length || objects.length > 5000 || items.length > 5000) return null;
  const placed = items.every(({ object, transform, plate, low, high }) => objects[object] && finite(transform) && transform.length === 12 && Number.isInteger(plate) && plates[plate] && finite(low) && finite(high));
  if (!placed) return null;
  return {
    plates: plates.map((plate, index) => {
      const { mode, layers } = raw.changes?.[String(index + 1)] ?? {};
      // 0 changes color, 1 pauses and 2 changes filament at a height. Anything else is machine code.
      const changes = list(layers).filter(item => plain.test(item?.top_z ?? '') && ['0', '1', '2'].includes(item.type) && /^\d{1,2}$/.test(item.extruder ?? '')).slice(0, 2000)
        .map(item => ({ height: item.top_z, type: item.type, filament: item.extruder, color: hex(item.color) ?? '' }));
      return { ...plate, ...(changes.length && { changes: { mode: ['SingleExtruder', 'MultiAsSingle', 'MultiExtruder'].includes(mode) ? mode : 'MultiAsSingle', layers: changes } }) };
    }),
    objects: objects.map(item => ({
      ...own(item.about),
      parts: item.parts.map(part => ({ id: part.id, subtype: subtypes.includes(part.subtype) ? part.subtype : 'normal_part', transform: finite(part.transform) && part.transform.length === 12 ? part.transform : [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], ...own(part.about) })),
      ...(finite(item.layers) && item.layers.length >= 4 && item.layers.length % 2 === 0 && { layers: item.layers }),
      ...(finite(item.ears) && item.ears.length && item.ears.length % 5 === 0 && { ears: item.ears }),
      ...(Array.isArray(item.ranges) && { ranges: item.ranges.filter(range => finite([range.low, range.high])).map(range => ({ low: range.low, high: range.high, ...own(range.about) })) }),
    })),
    items: items.map(({ object, transform, plate, low, high }) => ({ object, transform, plate, low, high })),
  };
}
