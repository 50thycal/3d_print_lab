// The steps before a part is built: ideas to choose from, sizes to measure, and a small print to check the fit.
// Written for someone who has never drawn anything in 3D. Shared by the page, the server and the AI worker.

import { cadDefinitions, cadInstructions, cadSchema, validateCadDesign } from './cad-spec.js';

const text = { type: 'string' };
const line = (value, max) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '';
const block = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const object = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });

export const guidedStages = ['options'];
export const isGuided = stage => guidedStages.includes(stage);

// --- What a print costs ---------------------------------------------------------------------

/**
 * A rough print time and weight from the shape alone, before anything is sliced.
 * Two walls, solid top and bottom, 15% infill in PLA. The time follows real one-color prints on an X2D: 24 g took 52 minutes, 50 g 78, 98 g 155.
 */
export function estimatePrint({ volume, area, pieces = 1, colors = 1 }) {
  if (!(volume > 0)) return null;
  const skin = Math.min(volume, (area > 0 ? area : 6 * volume ** (2 / 3)) * 0.84);
  const grams = (skin + (volume - skin) * 0.15) / 1000 * 1.24;
  const minutes = 11 + grams * 1.4 + Math.max(0, pieces - 1) * 1.5 + (colors > 1 ? 25 * (colors - 1) : 0);
  return { grams: Math.max(1, Math.round(grams)), minutes: Math.round(minutes / 5) * 5 || 5 };
}

export function describeTime(minutes) {
  if (minutes < 60) return `${minutes} min`;
  const [hours, rest] = [Math.floor(minutes / 60), Math.round(minutes % 60 / 15) * 15];
  if (rest === 60) return `${hours + 1} h`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

// --- Inches and millimeters -----------------------------------------------------------------

/** 34.9 becomes 1 3/8 in, the way a tape measure reads. */
export function inches(mm) {
  const sixteenths = Math.round(mm / 25.4 * 16);
  const [whole, rest] = [Math.floor(sixteenths / 16), sixteenths % 16];
  if (!sixteenths) return `${Math.round(mm / 25.4 * 1000) / 1000} in`;
  let [top, bottom] = [rest, 16];
  while (top && top % 2 === 0) [top, bottom] = [top / 2, bottom / 2];
  return [whole || null, top && `${top}/${bottom}`].filter(Boolean).join(' ') + ' in';
}
export const bothUnits = mm => `${inches(mm)} (${Math.round(mm * 10) / 10} mm)`;

// --- Three ideas ----------------------------------------------------------------------------

export const views = {
  'front right': [0.75, -1, 0.8], 'front left': [-0.75, -1, 0.8], 'back right': [0.75, 1, 0.8], 'back left': [-0.75, 1, 0.8],
  'below right': [0.75, -1, -0.7], 'below left': [-0.75, -1, -0.7],
};
export const aroundColor = '#dfe4dc';
const isAround = color => color?.hex === aroundColor;

const option = object({ title: text, how: text, better: text, cost: text, view: { type: 'string', enum: Object.keys(views) }, design: cadSchema });
export const optionsSchema = { ...object({ reply: text, options: { type: 'array', items: option } }), $defs: cadDefinitions };

export const optionsInstructions = `You help someone who has never used CAD decide what to 3D print. Before anything is designed in detail, they choose between ideas from pictures. You supply the ideas and a quick 3D sketch of each. The app draws the pictures from your sketches.
WHAT TO RETURN
- Normally return exactly three options that work in clearly different ways: another way to hold, hang, attach, open, slide or put together. The same idea in another size, color or style is not another option. Put the one you would pick first.
- When the message already describes one exact design, return only that one, so they can see how you understood it.
- When the message asks a question and nothing should be made yet, or when it is not about something to print, return no options and answer in reply.
- When earlierIdeas is there, they looked at those and want something else. Use what they say about them. Keep an earlier idea only if they liked it, and change it the way they asked.
- title is two to four everyday words. how says in one sentence what it is and how it is used. better says in one short sentence what it does better than the other two. cost says in one short sentence what they give up with it. Write for a neighbor, not an engineer: no words like cantilever, fillet, chamfer, tolerance or extrude. Give sizes in inches, with mm behind them.
- reply is one or two short sentences: which one you would pick and why. Do not describe all three again. If a size was guessed that decides whether it fits, name it.
CHOOSING IDEAS
- Work from the job, not from the first shape that comes to mind. Think of how it sits, what loads it, how it goes in and out, what must not happen, and what is in the way.
- Prefer less material, fewer pieces and printing without supports. Every piece must fit a 256 x 256 x 256 mm printer.
- Use the sizes they gave exactly. Where one is missing, estimate it from the photo and everyday objects and list it in assumptions.
- One color unless they ask for more, and never more than four.
THE SKETCHES
- design is a quick sketch at true size, 4 to 20 operations, enough to understand the idea at a glance and right in its proportions. Leave out small rounding and lettering.
- Draw it in the way it is used, not the way it is printed: standing, hanging or mounted, in one shared coordinate frame. Use layout "plate", so that separate pieces may stay apart, and leave parts empty. Z is up.
- Also draw a little of what it goes with, so they see where it sits: a stretch of the shelf, wall, door, pipe or drawer, and one of the things it holds. Cut these surroundings off close around the part, and leave them out where they would hide it. Give the first color to the thing you would print. Add one more color named "Around it" with hex ${aroundColor} and use it for all surroundings and for nothing else. Put the surroundings last, and let them touch or stay 0.5 mm away from the print instead of running through it.
- view is the side they should look from, so that the main idea shows and the surroundings are not in front of it.
${cadInstructions}`;

/** Ideas that can be drawn. A sketch that cannot be read is reported, so it can be asked for once more. */
export function readOptions(value) {
  const options = [];
  const faults = [];
  for (const [index, item] of (Array.isArray(value?.options) ? value.options : []).slice(0, 3).entries()) {
    const title = line(item?.title, 60) || `Idea ${index + 1}`;
    try {
      const rejected = [];
      const design = validateCadDesign({ ...item.design, layout: 'plate' }, rejected);
      options.push({ title, how: line(item.how, 320), better: line(item.better, 220), cost: line(item.cost, 220), view: Object.hasOwn(views, item.view) ? item.view : 'front right', design });
    } catch (error) { faults.push({ title, issue: line(error.message, 500) }); }
  }
  return { reply: block(value?.reply, 1200) || 'Here are the ideas.', options, faults };
}

/** What one drawn idea weighs, takes and measures, without what stands around it. */
export function measureSketch(design, { positions, regions = [], dimensions, volume }) {
  const kept = regions.length ? [] : [[0, positions.length]];
  let at = 0;
  for (const { color, triangles } of regions) {
    if (!isAround(design.colors?.[color - 1])) kept.push([at, at + triangles * 9]);
    at += triangles * 9;
  }
  const [low, high] = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  let [amount, area] = [0, 0];
  for (const [from, to] of kept) {
    for (let index = from; index < to; index += 9) {
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = positions.subarray(index, index + 9);
      amount += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
      area += Math.hypot((by - ay) * (cz - az) - (bz - az) * (cy - ay), (bz - az) * (cx - ax) - (bx - ax) * (cz - az), (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) / 2;
    }
    for (let index = from; index < to; index++) {
      low[index % 3] = Math.min(low[index % 3], positions[index]);
      high[index % 3] = Math.max(high[index % 3], positions[index]);
    }
  }
  const used = kept.length && Number.isFinite(low[0]);
  const colors = (design.colors ?? []).filter(color => !isAround(color)).length || 1;
  return {
    size: (used ? high.map((value, axis) => value - low[axis]) : dimensions).map(value => Math.round(value * 10) / 10),
    ...estimatePrint({ volume: used && Math.abs(amount) > 1 ? Math.abs(amount) : volume, area, colors }),
  };
}

const id = /^[a-f0-9]{64}$/;
const size = value => Array.isArray(value) && value.length === 3 && value.every(item => Number.isFinite(item) && item >= 0 && item < 5000) ? value : null;

/** Ideas as they are kept with a message. */
export function readShownOptions(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 3).flatMap(item => {
    const title = line(item?.title, 60);
    if (!title || !id.test(item.asset) || !id.test(item.ref)) return [];
    return [{
      title, how: line(item.how, 320), better: line(item.better, 220), cost: line(item.cost, 220), asset: item.asset, ref: item.ref,
      ...(size(item.size) && { size: item.size }), ...(Number.isFinite(item.grams) && Number.isFinite(item.minutes) && { grams: item.grams, minutes: item.minutes }),
      ...(Array.isArray(item.guesses) && item.guesses.length && { guesses: item.guesses.slice(0, 10).map(note => line(note, 240)).filter(Boolean) }),
    }];
  });
}

/** The idea somebody said yes to, as it travels with every later step of the project. */
export function readApproved(value) {
  const [idea] = readShownOptions([value]);
  if (!idea) return null;
  const { size: _size, grams: _grams, minutes: _minutes, ...kept } = idea;
  return { ...kept, ...(block(value.change, 600) && { change: block(value.change, 600) }) };
}

export const approvedNote = 'approvedIdea is what the user chose from pictures. The last image shows it. Build that idea, not another one: the same way of working, the same pieces and about the same proportions. sketch is the rough drawing behind the picture, in the position it is used in and at true size. It is not a finished design. Everything in the color “Around it” only shows where it goes and must never be built. Work out the real part properly: exact sizes, room to fit, walls strong enough for the job, comfortable edges, and lying the way it prints best. If approvedIdea has a change, make that change to the idea.';

/** What the AI gets to read about the steps before this one. */
export function guidedPrompt({ goal, approved, approvedSketch, earlierIdeas, sketchFaults }) {
  return {
    ...(goal && { firstRequest: goal }),
    ...(approved && { approvedIdea: { title: approved.title, how: approved.how, ...(approved.change && { change: approved.change }), ...(approved.guesses && { guesses: approved.guesses }), sketch: approvedSketch ?? undefined } }),
    ...(earlierIdeas?.length && { earlierIdeas }),
    ...(sketchFaults?.length && { problemsWithYourLastSketches: { guidance: 'These sketches could not be drawn. Return all options again, with these ones built from simpler, overlapping shapes.', sketches: sketchFaults } }),
  };
}

/** The project's own notes: what was decided so far. Kept with the chat. */
export function readBrief(value) {
  if (!value || typeof value !== 'object') return null;
  const photos = (Array.isArray(value.photos) ? value.photos : []).filter(name => /^[\w-]{1,120}$/.test(name)).slice(0, 5);
  const approved = readApproved(value.approved);
  const goal = block(value.goal, 4000);
  if (!photos.length && !approved && !goal) return null;
  return { ...(goal && { goal }), ...(photos.length && { photos }), ...(approved && { approved }) };
}
