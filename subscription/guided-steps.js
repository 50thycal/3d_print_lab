// The server side of the steps before a build: photos that stay with the project, and drawing the ideas.

import { createHash } from 'node:crypto';
import { measureSketch, standOut, views } from '../src/guided.js';
import { readCadMesh, readPackedMesh } from '../src/cad-preview.js';
import { readVersionDesign, saveVersion } from './version-store.js';

const photoFolder = chatId => `printlab/project-photos/${chatId}/`;
const photoPath = name => 'printlab/project-photos/' + name.replace(/^([\w-]{1,80})-([a-f0-9]{24})$/, '$1/$2') + '.json';

/** Photos are named by project and content. Sending one again does not store it twice. */
export async function keepPhotos(store, chatId, images) {
  return Promise.all(images.map(async image => {
    const name = `${chatId}-${createHash('sha256').update(image).digest('hex').slice(0, 24)}`;
    if (!await store.read(photoPath(name), { immutable: true })) await store.write(photoPath(name), { image });
    return name;
  }));
}

export async function loadPhotos(store, names) {
  const found = await Promise.all(names.map(name => store.read(photoPath(name), { immutable: true }).catch(() => null)));
  return found.flatMap(record => record?.data.image ? [record.data.image] : []);
}

export async function forgetPhotos(store, chatId) {
  let cursor;
  do {
    const page = await store.paths(photoFolder(chatId), cursor);
    await Promise.all(page.paths.map(path => store.remove(path)));
    cursor = page.cursor;
  } while (cursor);
}

export async function loadPicture(store, asset) {
  const found = await store.asset?.(`printlab/assets/${asset}.png`).catch(() => null);
  return found?.stream ? 'data:image/png;base64,' + Buffer.from(await new Response(found.stream).arrayBuffer()).toString('base64') : null;
}

/** What the next step has to know about the ones before it. */
export async function guidedInput(store, chat, step) {
  if (step === 'measure') return {};
  const { approved, goal, measures, fit } = chat.brief;
  const fitting = fit?.variants.find(item => item.number === fit.result?.number);
  const fitResult = fitting && { ...fitting, note: fit.result.note };
  if (step === 'options') {
    const shown = chat.messages.flatMap(message => message.options ?? []).slice(-6);
    return { goal, measures, ...(shown.length && { earlierIdeas: shown.map(({ title, how }) => ({ title, how })) }) };
  }
  // A change to a finished part starts from that part. The picture has done its work by then.
  const selected = chat.versions[chat.selected];
  if (selected && !selected.test) return { measures, fitResult };
  if (!approved) return { goal, measures };
  return { goal, measures, fitResult, approved, approvedSketch: await readVersionDesign(store, approved.ref).catch(() => null) };
}

/** About how long it prints and what it weighs, or nothing when that cannot be told. */
export function printCost(design, payload) {
  try {
    const mesh = payload.previewUnavailable ? { positions: new Float32Array(0) } : payload.packed ? readPackedMesh(payload.packed) : readCadMesh(payload.stl);
    const { grams, minutes } = measureSketch(design, { lying: true, ...mesh, regions: payload.regions, dimensions: payload.dimensions, volume: payload.volume });
    return grams && minutes ? { grams, minutes } : null;
  } catch { return null; }
}

/** Draw every idea at the same time. One that cannot be drawn does not cost the others. */
export async function drawIdeas(store, sketches, compile) {
  const faults = [];
  const drawn = await Promise.all(sketches.map(async ({ design, view, ...idea }) => {
    try {
      const { status, payload } = await compile(standOut(design), null, { tolerant: true, lastPass: true, view: views[view] });
      if (status !== 200) throw new Error(payload.error ?? 'It took too long to draw.');
      if (!payload.asset || !payload.pictured) throw new Error('No picture could be made.');
      // A missing detail is fine in a sketch. A missing main shape is not.
      const lost = (payload.failures ?? []).filter(failure => failure.code !== 'color');
      if (lost.length > design.operations.length / 3) throw new Error(lost.slice(0, 4).map(failure => failure.error).join(' '));
      const mesh = payload.previewUnavailable ? { positions: new Float32Array(0) } : payload.packed ? readPackedMesh(payload.packed) : readCadMesh(payload.stl);
      const { ref } = await saveVersion(store, { design });
      return { ...idea, asset: payload.asset, ref, ...measureSketch(design, { ...mesh, regions: payload.regions, dimensions: payload.dimensions, volume: payload.volume }), ...(design.assumptions.length && { guesses: design.assumptions }) };
    } catch (error) {
      faults.push({ title: idea.title, issue: String(error.message).slice(0, 600) });
      return null;
    }
  }));
  return { options: drawn.filter(Boolean), faults };
}

/** What was said about the ideas, unless it speaks of one that has no picture. */
export const withoutMissing = (said, missing = []) => missing.some(title => said.toLowerCase().includes(title.toLowerCase()))
  ? 'Tap a picture to see how it works, what it does better and what you give up.' : said;
