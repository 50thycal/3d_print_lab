// Bring an existing 3D file into PrintLab: send it in parts, then describe what is in it.
import { accountHeader } from './account.js';
import { nameColors } from './parts.js';

const partSize = 4 * 1024 * 1024;
const largest = 100 * 1024 * 1024;
const readable = ['stl', '3mf', 'obj', 'step', 'stp', 'zip'];
const closest = {
  f3d: 'Fusion', blend: 'Blender', skp: 'SketchUp', scad: 'OpenSCAD', sldprt: 'SolidWorks', '3ds': '3DS', fbx: 'FBX', glb: 'glTF', gltf: 'glTF', gcode: 'sliced print', rar: 'RAR', '7z': '7z',
};

export function checkFile({ name, size }) {
  const extension = name.split('.').pop().toLowerCase();
  if (!readable.includes(extension)) {
    const kind = closest[extension];
    throw new Error(`${kind ? `PrintLab can’t open a ${kind} file.` : 'PrintLab can’t open this type of file.'} Download the STL, 3MF, OBJ or STEP version of the model.`);
  }
  if (!size) throw new Error('This file is empty. It may not have downloaded completely.');
  if (size > largest) throw new Error(`This file is ${Math.round(size / 1024 / 1024)} MB, and PrintLab takes up to 100 MB. Try the 3MF version, which is usually much smaller.`);
}

const hex = buffer => [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');

async function send(url, options, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    let response;
    try { response = await fetch(url, options); }
    catch (error) {
      if (options.signal?.aborted || attempt >= tries) throw options.signal?.aborted ? error : new Error('The connection dropped while sending the file. Try again.');
    }
    if (response) {
      const data = await response.json().catch(() => null);
      if (response.ok && data) return data;
      if (response.status < 500 || attempt >= tries) throw Object.assign(new Error(data?.error || 'The file could not be sent. Try again.'), { status: response.status, code: data?.code });
    }
    await new Promise(resolve => setTimeout(resolve, 600 * attempt));
  }
}

const describe = (id, name, parts, signal) => send('/api/source', { method: 'POST', signal, headers: { 'Content-Type': 'application/json', ...accountHeader() }, body: JSON.stringify({ id, name, parts }) }, 2);

/** Returns what is in the file. onProgress gets a share between 0 and 1, then null while the file is being read. */
export async function uploadModel(file, { onProgress = () => {}, signal } = {}) {
  checkFile(file);
  const bytes = await file.arrayBuffer();
  const id = hex(await crypto.subtle.digest('SHA-256', bytes));
  // A file that was uploaded before does not have to be sent again.
  const known = await describe(id, file.name, 0, signal).catch(error => { if (error.status === 404) return null; throw error; });
  if (known) return { ...known, id };
  const parts = Math.ceil(bytes.byteLength / partSize);
  let next = 0;
  let sent = 0;
  onProgress(0);
  await Promise.all(Array.from({ length: Math.min(3, parts) }, async () => {
    while (next < parts) {
      const part = next++;
      await send(`/api/source?id=${id}&part=${part}`, { method: 'POST', signal, headers: { 'Content-Type': 'application/octet-stream', ...accountHeader() }, body: bytes.slice(part * partSize, (part + 1) * partSize) });
      onProgress(++sent / parts);
    }
  }));
  onProgress(null);
  return { ...await describe(id, file.name, parts, signal), id };
}

export const sizeText = size => size.map(value => Number(value.toFixed(value < 10 ? 2 : 1))).join(' × ') + ' mm';
const plural = (count, word) => `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;

export const units = [
  { name: 'Millimetres', scale: 1 }, { name: 'Inches', scale: 25.4 }, { name: 'Centimetres', scale: 10 }, { name: 'Metres', scale: 1000 },
];

/** Sizes to choose from, the likeliest first in "suggested". A file in inches or metres opens tiny when read as millimetres. */
export function scaleChoices(size) {
  const widest = Math.max(...size);
  const fits = scale => widest * scale >= 0.2 && widest * scale <= 500;
  const choices = units.filter(({ scale }) => fits(scale)).map(({ name, scale }) => ({ scale, label: `${name}: ${sizeText(size.map(value => value * scale))}` }));
  if (widest > 200) choices.push({ scale: 200 / widest, label: `Shrink to fit: ${sizeText(size.map(value => value * 200 / widest))}` });
  const suggested = widest > 500 ? 200 / widest : widest >= 5 ? 1 : (choices.find(({ scale }) => scale > 1 && widest * scale >= 10) ?? choices[0])?.scale;
  return { choices, suggested, unsure: widest < 5 || widest > 500 };
}

/** The parts of a file that can be opened. A zip holds alternatives, so it opens one at a time. */
export function partChoices({ objects, separate, size, printing }) {
  if (objects.length < 2) return { choices: [], unsure: false };
  const plates = printing?.plates ?? [];
  const each = objects.map((item, index) => ({ value: String(index), label: `${item.name}: ${sizeText(item.size)}` }));
  const together = Math.max(...size) <= 500;
  // A project with several plates opens one plate at a time, because the plates lie far apart.
  if (plates.length > 1) {
    return { unsure: true, choices: [
      ...plates.map((plate, index) => ({ value: `plate-${index}`, label: `Plate ${index + 1}${plate.name ? ` · ${plate.name}` : ''}: ${plural(plate.objects.length, 'part')}, ${sizeText(plate.size)}` })),
      ...(together ? [{ value: 'all', label: `All ${objects.length} parts together` }] : []), ...each] };
  }
  return { choices: separate ? each : [{ value: 'all', label: `All ${objects.length} parts together` }, ...each], unsure: separate || !together };
}

/** The size of what was chosen from partChoices. */
export const chosenSize = (info, part) => part.startsWith('plate-') ? info.printing.plates[Number(part.slice(6))].size : info.objects[Number(part)].size;

const cleanName = file => file.replace(/\.[^.]+$/, '').replace(/[_+]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Uploaded model';

export function importDesign(info, file, { part = 'all', scale = 1 } = {}) {
  const plate = part.startsWith('plate-') ? Number(part.slice(6)) : null;
  const chosen = part === 'all' ? null : plate === null ? [Number(part)] : info.printing.plates[plate].objects;
  const name = plate !== null ? `${cleanName(file).slice(0, 50)} plate ${plate + 1}` : chosen === null || !info.separate ? cleanName(file) : info.objects[chosen[0]].name;
  return {
    engine: 'cadquery', layout: 'single', name, summary: `Opened from ${file.slice(0, 200)}.`, needsReview: false, assumptions: [],
    operations: [{ kind: 'import', label: 'Uploaded model', source: info.id, format: info.format, file: file.slice(0, 120), scale, ...(chosen !== null && { objects: chosen }) }],
    ...(info.colors?.length > 1 && { colors: nameColors(info.colors) }),
  };
}

/** What the person reads after opening a file, with the detail one tap away. */
export function introduce(info, model, file) {
  const pieces = model.solidCount ?? 1;
  const solid = info.format === 'step';
  const repairs = {};
  for (const { repairs: found = {} } of info.objects) for (const [key, value] of Object.entries(found)) repairs[key] = key === 'largest' ? Math.max(repairs[key] ?? 0, value) : (repairs[key] ?? 0) + value;
  const mended = [
    repairs.holes && `closed ${plural(repairs.holes, 'gap')}`,
    repairs.flipped && `turned ${plural(repairs.flipped, 'triangle')} the right way round`,
    repairs.merged && `joined ${plural(repairs.merged, 'overlapping shell')}`,
    repairs.doubled && `removed ${plural(repairs.doubled, 'doubled triangle')}`,
  ].filter(Boolean);
  const large = repairs.largest > 0.08;
  return {
    role: 'assistant',
    text: `${cleanName(file)} is open. It’s ${sizeText(model.dimensions)}, in ${pieces === 1 ? 'one piece' : plural(pieces, 'piece')}.${large ? ' The file had a large opening that I closed, so check that side in Preview.' : ''}\n\nTell me what to change, and I’ll leave the rest as it is.`,
    choices: ['Add my name to the front', 'Make it 20% bigger', 'Add a 4 mm screw hole'],
    about: [
      solid ? 'This is a CAD file (STEP), so you can download the result as STEP or STL.' : `This is a surface file (${info.format.toUpperCase()}) with ${plural(info.triangles, 'triangle')}. You can download the result as STL.`,
      info.printing && 'The print settings in this file are kept. While you change nothing, the Bambu Studio file you download prints like the original. After a change, supports and the color tower are worked out again.',
      mended.length && `To make it printable I ${mended.join(', ')}.`,
      repairs.lightened && 'It’s a very detailed file, so I left out triangles too fine to print. No surface moved more than 0.01 mm.',
      'I can add, cut, move holes, add lettering, resize, stretch, mirror and split. I can’t re-pose a figure or resculpt a face.',
      info.colors?.length > 1 && `It keeps its ${info.colors.length} colors. Tap a color in Preview to change it. Anything I add gets the main color.`,
      info.format === '3mf' && (info.colors?.length > 1 ? 'Print settings in the 3MF aren’t kept.' : 'Print settings in the 3MF aren’t kept, and its colors only when they are set for each part.'),
    ].filter(Boolean),
  };
}
