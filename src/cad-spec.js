import { maxColors, maxParts, partsInstructions, readParts, readUploadColors } from './parts.js';
import { importDefinitions, isImported, readImportOperation, wholeKinds } from './import-spec.js';

const number = { type: 'number' };
const text = { type: 'string' };
const vector = {
  type: 'object', additionalProperties: false, required: ['x', 'y', 'z'],
  properties: { x: number, y: number, z: number },
};
const flag = { type: 'boolean' };
const ref = name => ({ $ref: '#/$defs/' + name });
const object = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const point = object({ x: number, y: number });
const orNull = schema => ({ anyOf: [schema, { type: 'null' }] });
// Shared pieces keep the schema small. Paths are straight lines and arcs through a point.
const shared = {
  flatPoint: point,
  spacePoint: vector,
  outline: object({ start: ref('flatPoint'), segments: { type: 'array', items: object({ to: ref('flatPoint'), via: orNull(ref('flatPoint')) }) } }),
  flatPath: object({ closed: flag, start: ref('flatPoint'), segments: { type: 'array', items: object({ to: ref('flatPoint'), via: orNull(ref('flatPoint')) }) } }),
  spacePath: object({ closed: flag, start: ref('spacePoint'), segments: { type: 'array', items: object({ to: ref('spacePoint'), via: orNull(ref('spacePoint')) }) } }),
  loftSection: object({ shape: { type: 'string', enum: ['rectangle', 'ellipse'] }, width: number, depth: number, cornerRadius: number, x: number, y: number, z: number }),
};
const shapes = {
  extrude: { profile: ref('outline'), holes: { type: 'array', items: ref('outline') }, depth: number, cornerRadius: number, smooth: flag, follow: flag },
  revolve: { profile: ref('outline'), wall: number, angle: number, cornerRadius: number, smooth: flag },
  stroke: { path: ref('flatPath'), width: number, depth: number, cornerRadius: number, smooth: flag, follow: flag },
  pipe: { path: ref('spacePath'), radius: number, cornerRadius: number, smooth: flag },
  loft: { sections: { type: 'array', items: ref('loftSection') }, ruled: flag },
  torus: { ringRadius: number, tubeRadius: number },
  roundedBox: { size: vector, radius: number, edges: { type: 'string', enum: ['vertical', 'top', 'all'] } },
  box: { size: vector },
  gableRoof: { width: number, depth: number, rise: number },
  linearPattern: { size: vector, step: vector, count: number },
  cylinder: { radius: number, height: number },
  cone: { radius: number, tipRadius: number, height: number },
  sphere: { radius: number },
  thread: { rootRadius: number, crestHeight: number, pitch: number, length: number, leftHanded: { type: 'boolean' } },
  sweep: { radius: number, points: { type: 'array', items: vector } },
  text: { text, fontSize: number, depth: number, follow: flag },
};
function definition(kind, attributes) {
  const properties = {
    kind: { type: 'string', enum: [kind] },
    label: text, action: { type: 'string', enum: ['add', 'cut', 'paint'] },
    optional: { type: 'boolean' }, part: { type: 'integer' }, color: { type: 'integer' },
    position: vector, rotation: vector, ...attributes,
  };
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}
const memberKinds = Object.keys(shapes);
const assemblyMembers = { type: 'array', items: { anyOf: memberKinds.map(ref) } };
const containers = {
  repeat: { members: assemblyMembers, mode: { type: 'string', enum: ['linear', 'circular'] }, count: number, step: vector, rows: number, rowStep: vector, angle: number },
  assemblyPattern: { members: assemblyMembers, count: number, pitch: number, lengthScale: number },
};
export const cadDefinitions = {
  ...shared,
  ...Object.fromEntries(Object.entries({ ...shapes, ...containers, code: { sizes: { type: 'array', items: object({ name: text, label: text, value: number }) }, code: text } }).map(([kind, attributes]) => [kind, definition(kind, attributes)])),
};
const definitions = [...memberKinds, ...Object.keys(containers), 'code'].map(ref);
const onUploads = definitions.filter(entry => entry.$ref !== ref('code').$ref);
const colorList = { type: 'array', items: object({ name: text, hex: text }) };
const partList = { type: 'array', items: object({ name: text, color: { type: 'integer' } }) };
const properties = {
  engine: { type: 'string', enum: ['cadquery'] }, layout: { type: 'string', enum: ['single', 'plate'] }, name: text, summary: text, needsReview: { type: 'boolean' },
  assumptions: { type: 'array', items: text },
  colors: colorList, parts: partList,
  operations: { type: 'array', items: { anyOf: definitions } },
};
export const cadSchema = { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };

const operationIndex = { type: 'integer' };
const nullableNumber = { anyOf: [number, { type: 'null' }] };
const editTypes = operation => [
  { action: { type: 'string', enum: ['append'] }, operation },
  { action: { type: 'string', enum: ['replace'] }, operationIndex, operation },
  { action: { type: 'string', enum: ['remove'] }, operationIndex },
  { action: { type: 'string', enum: ['setAssembly'] }, operationIndex,
    count: nullableNumber, pitch: nullableNumber, lengthScale: nullableNumber },
];
const patchProperties = allowed => ({
  engine: { type: 'string', enum: ['cad-patch'] },
  summary: text,
  layout: { anyOf: [{ type: 'null' }, { type: 'string', enum: ['single', 'plate'] }] },
  needsReview: { type: 'boolean' },
  assumptions: { type: 'array', items: text },
  outdatedAssumptions: { type: 'array', items: { type: 'integer' } },
  colors: orNull(colorList), parts: orNull(partList),
  edits: { type: 'array', items: { anyOf: editTypes({ anyOf: allowed }).map(properties => ({
    type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
  })) } },
});
const patchSchema = allowed => {
  const properties = patchProperties(allowed);
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
};
export const cadPatchSchema = patchSchema(definitions);
// An uploaded file can also be resized, turned, mirrored, stretched and split as a whole.
export const importPatchSchema = patchSchema([...onUploads, ...Object.keys(importDefinitions).map(ref)]);
const { code: _code, ...uploadDefinitions } = cadDefinitions;
export const importPatchDefinitions = { ...uploadDefinitions, ...importDefinitions };

export function applyCadPatch(base, patch, rejected) {
  if (base?.engine !== 'cadquery' || !Array.isArray(patch.edits) || !patch.edits.length && !patch.colors && !patch.parts ||
      !Array.isArray(patch.assumptions) || ![null, 'single', 'plate'].includes(patch.layout) ||
      typeof patch.needsReview !== 'boolean') throw new Error('The CAD revision did not contain usable edits.');
  const replacements = new Map();
  const appended = [];
  for (const edit of patch.edits) {
    const { action, operationIndex, operation, count, pitch, lengthScale } = edit;
    if (action === 'append' && operation) {
      appended.push(operation);
      continue;
    }
    try {
      const validTarget = Number.isInteger(operationIndex) && operationIndex > 0 &&
        operationIndex <= base.operations.length && !replacements.has(operationIndex);
      if (!validTarget || !(action === 'remove' || action === 'replace' && operation || action === 'setAssembly')) {
        throw new Error('The CAD revision has an invalid or duplicate operation number.');
      }
      if (operationIndex === 1 && isImported(base)) throw new Error('This is the uploaded file. It cannot be replaced or removed. Cut away what should go and add what should be new.');
      if (action === 'setAssembly') {
        const source = base.operations[operationIndex - 1];
        if (source.kind !== 'assemblyPattern' || [count, pitch, lengthScale].every(value => value == null)) {
          throw new Error('Choose a repeated assembly and provide at least one new parameter.');
        }
        replacements.set(operationIndex, {
          ...source, count: count ?? source.count, pitch: pitch ?? source.pitch, lengthScale: lengthScale ?? source.lengthScale,
        });
      } else replacements.set(operationIndex, action === 'remove' ? null : operation);
    } catch (error) {
      if (!rejected) throw error;
      rejected.push({ label: operation?.label ?? `${action} ${operationIndex}`, error: `Edit “${action}” of operation ${operationIndex}: ${error.message}` });
    }
  }
  const operations = base.operations.flatMap((operation, index) => {
    const replacement = replacements.get(index + 1);
    return replacement === null ? [] : [replacement ?? operation];
  });
  operations.push(...appended);
  // A note about something this change removed would mislead, and new notes matter more than old ones.
  const added = [...new Set(patch.assumptions)].slice(0, 10);
  const outdated = Array.isArray(patch.outdatedAssumptions) ? patch.outdatedAssumptions : [];
  const kept = base.assumptions.filter((note, index) => !outdated.includes(index + 1) && !added.includes(note));
  // The colors of an uploaded file can get another shade, but which surface has which comes from the file.
  const recolors = !isImported(base) || patch.colors?.length === base.colors?.length;
  return validateCadDesign({
    ...base, summary: patch.summary,
    layout: patch.layout ?? base.layout,
    colors: recolors && patch.colors || base.colors, parts: patch.parts ?? base.parts,
    needsReview: base.needsReview || patch.needsReview,
    assumptions: [...kept.slice(0, 10 - added.length), ...added],
    operations,
  }, rejected);
}

export const cadInstructions = `Build with the CAD design variant (engine cadquery). Its operations run in order. Each one is created around its own local origin, then rotated by Euler degrees about X, Y and Z, then moved to position.

CHOOSE THE OPERATION THAT MATCHES THE SHAPE. Do not imitate a curve with many boxes or cylinders.
- Any flat outline with thickness (arch, bracket, wedge, letter-like shape, gear tooth, badge, silhouette, frame): extrude.
- Anything turned round an axis (cup, bowl, vase, bottle, dome, wheel, knob, funnel, cone with a hole): revolve.
- Any drawing, icon outline, line, tick mark, border, slot or groove on a face: stroke. This is the only right choice for line art. Never use sweep or pipe to draw on a surface.
- Any bent rod, tube, handle, hook or rail: pipe.
- A shape that changes section along its height (square to round, tapered or twisted housing): loft.
- A ring or rounded rim: torus. A box with rounded edges: roundedBox. A slot for a slider: stroke with two points.
- The same thing many times: repeat, with mode linear for rows and grids, or circular for spokes, teeth, vents and bolt circles.
- box, cylinder, cone, sphere, gableRoof, thread and text for exactly those shapes.
- Anything these cannot make well: code. That is a shape you program yourself, such as a flowing or organic body, a surface through sections along a curve, a snap or spring arm, a gear, a honeycomb, a shape from a formula, or a part that needs exact fillets, chamfers or an even shell. Do not force such a shape out of dozens of simple operations, and do not write code for what one simple operation already does.

PATHS. A path has a start and ordered segments. Each segment goes to a point. Set via to null for a straight line. To make an arc, set via to any point the arc passes through between its ends, such as the top of an arch. A full circle is two arcs. List an outline in order around the shape so it never crosses itself. The last point joins the first by itself. cornerRadius rounds every corner between two straight sides, use 0 for sharp. smooth true replaces the segments with one smooth curve through all the points (via is then ignored), for organic outlines. Otherwise use smooth false.
- extrude: profile and holes lie in local XY and extrude from z=0 to depth along +Z. To stand a profile upright facing the front, use rotation (90, 0, 0): local X stays X, local Y becomes up, and the depth runs from y=0 toward -Y. For a side profile whose width runs along X, such as a stand, a wave or a gusset, use rotation (90, 0, 90): local X becomes Y, local Y becomes up, and the depth runs along +X. Holes stay inside the outline. Use follow false for a normal solid. To put a filled shape such as a logo, badge or emblem on a curved surface, use follow true with a depth of 0.4 to 1.2 and place it in front of the surface, exactly as for a stroke. Example, a round arch 80 wide, 70 tall with 12 mm legs: profile start (-40,0), segments to (-40,30); to (40,30) via (0,70); to (40,0); to (28,0); to (28,30); to (-28,30) via (0,58); to (-28,0).
- revolve: the profile is a half section. x is the distance from the axis and y is the height, which becomes Z. Keep every x at 0 or more. angle is 360 for a full turn. For a hollow vessel open at the top (cup, vase, bowl, pot), draw only the solid outside shape, from the axis at the bottom, up the outside, to the axis at the top, and set wall to the wall thickness, for example start (0,0), to (30,0), to (38,80), to (0,80), wall 3. The app hollows it evenly. With wall set, smooth true gives a flowing side and keeps the foot and rim flat, so a curvy vase needs only a few points. Set wall 0 for a solid part, or when you draw the wall yourself.
- stroke: a line of constant width with round ends, drawn on local XY and extruded from z=0 to depth. Use follow false on a flat face. On a curved surface such as a mug, vase or dome, use follow true: put the drawing plane outside the part with its local +Z pointing away from the part, and the lines drop straight onto the surface. They are then cut in, or raised, by exactly depth. To draw on the front of an upright round body, use rotation (90, 0, 0) and a position in front of it, for example y = -(radius + 5). The drawing must fall wholly on the part and stay within about 60 degrees of the side that faces it. closed joins the end to the start. For engraving, action cut, width 0.8 or more, depth 0.8 to 1.2. Place z so that it starts below the face and ends above it: on a face at height H for a cut E deep use depth E+0.5 and position z = H-E. For raised lines, action add, z = H-0.4. Draw an icon as several strokes, each with its own label, such as cup body, cup handle and steam.
- pipe: points in XYZ, radius is the tube radius. For anything that should feel round in the hand or flow, such as a mug handle, hook or carrying loop, set smooth true and give 4 to 7 points along the curve (via and cornerRadius are then ignored), or draw it with arcs. Straight legs with small rounded corners look bent and knuckled. An S has exactly two bends that turn opposite ways. A scroll is an S or C whose end curls inward in a spiral of at least one full turn, so give the curl 5 or more points that close in on its middle, with more than two tube radii between turns. Use smooth false with a cornerRadius only for real straight runs such as a rail or a square bracket. Then cornerRadius bends the corners and must be larger than the tube radius, or 0 for ball joints. Run each end at least 1 mm into the part it joins.
- loft: 2 to 8 sections in increasing z. width runs along X and depth along Y. A circle is an ellipse of equal width and depth. ruled true gives straight sides.
- torus lies flat, centered at the origin. roundedBox is centered like a box. edges vertical rounds the four upright edges and keeps top and bottom flat. top rounds the edges around the top face only. all rounds everything.
- repeat: members are built once as a unit, starting with an added member. The first copy sits exactly where the members say, relative to the repeat's own position. For linear mode, count copies move by step, and rows copies of that row move by rowStep. Use rows 1 and rowStep 0 for one row. For circular mode, put the members at their radius, for example a hole at x=20, and copies turn about local Z through angle. Set fields the mode does not use to count, step 0, rows 1, rowStep 0 or angle 360. The whole repeat is one add or one cut, so to cut a row of slots give the repeat the action cut and the members the action add.
- box is centered in XYZ. Cylinders and cones are centered on XY and start at Z=0. A sphere is centered. gableRoof has a triangular section spanning width along X, rising from Z=0 to rise, with the ridge along Y for depth.
- assemblyPattern repeats separated units along X with a pitch and a lengthScale. Pitch must exceed the unit's scaled length. For a connected train, add a spine first. setAssembly updates count, pitch or lengthScale. linearPattern repeats one box by a step vector.
- thread starts at Z=0 and is only the ridge, so add a cylinder of rootRadius first. sweep is an older spline tube. Prefer pipe.
- text: one operation per line, centered in local XY, extruded from z=0 to depth. Keep the spelling and capitals as asked. fontSize 5 to 12 mm for labels and more for signs. A normal nozzle blurs letters smaller than 5 mm, so make room for bigger ones where you can, and say so in the reply when you cannot. Capitals are about 0.75 x fontSize tall, and a line is about 0.65 x fontSize wide per character, so check that it fits. At least 0.3 mm of overlap into the face. On a curved surface use follow true and place the word in front of it, exactly as for a stroke. Use follow false on a flat face. Never mark requested text optional.
- code: Python that builds one solid with CadQuery 2.7. It is placed, joined, cut, colored and numbered like every other operation, and it can also be a whole part by itself.
  - cq, math and random are there. Import nothing else, and never read or write files. Units are millimeters. The code has to finish within a minute.
  - Assign the finished body to result, as a Workplane, Solid or Compound. It has to be one connected closed solid. Build it around its own origin with its underside at z=0, and use position and rotation to place it.
  - sizes lists up to 16 numbers somebody may want to change, each with a short lower case name, a plain label such as Inside width, and its value. They are there in the code under their names, so never set them again in the code. Work every other measure out from them, so the shape stays right when one is changed. Always include the sizes that decide the fit, and give the room to fit a size of its own.
  - Write short, direct code: sketches with polyline, spline, threePointArc and close, then extrude, revolve, loft, sweep or shell, then union and cut. Give joined bodies 0.4 mm or more of overlap. Make fillets and chamfers last, pick their edges with exact selectors, and keep them under half of the thinnest wall next to them. For many repeated holes or ribs make them in one call with pushPoints, rarray or polarArray.
  - When a repair issue names a line, that line of your code failed. Fix the cause there, or build that detail in a simpler way.

JOINING. Work out the height of the face before placing anything on it, from the operations that made it. Every added feature must overlap the body by at least 0.4 mm. Every cut must reach real material. A cut that should go through must pass both faces by 0.5 mm. Never let two surfaces only just touch. Build the main body first, then large features, then cuts, then surface details, then text. Keep the underside flat at one height so the part can sit on the bed. Avoid walls under 1.2 mm and raised or engraved lines under 0.8 mm wide. Model the part the way it should be printed, on its largest flat face, and say so in reply if that is not how it is used. When a revision touches an area where existing features already collide, such as a title buried in a rail, move them apart as part of the change.

A slider that must move is a separate part: leave 0.3 to 0.4 mm of clearance on each side between it and its slot. Give each operation a short, distinct label that names the real feature. Mark only small decorative additions nobody asked for as optional. Everything requested is optional false.

${partsInstructions}`;

const invalid = () => { throw new Error('The CAD design contains unsupported operations or dimensions.'); };
const bounded = (value, min, max, field) => {
  // A wall or groove just under the minimum is a rounding matter, not a failed design.
  if (min === 0.2 && value > 0 && value < min) return min;
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${field} must be a number between ${min} and ${max}.`);
  }
  return value;
};
const words = (value, max) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) invalid();
  return value.trim();
};
const coordinates = (value, min, max, field) => Object.fromEntries(
  ['x', 'y', 'z'].map(axis => [axis, bounded(value?.[axis], min, max, field + '.' + axis)]),
);

function readPathFields(value, axes, closed) {
  if (!value || !Array.isArray(value.segments) || !value.segments.length || value.segments.length > 120) {
    throw new Error('A path needs a start and 1–120 segments.');
  }
  const at = (candidate, field) => Object.fromEntries(axes.map(axis => [axis, bounded(candidate?.[axis], -500, 500, field + '.' + axis)]));
  const path = {
    ...(closed && { closed: value.closed === true }), start: at(value.start, 'start'),
    segments: value.segments.map(segment => ({ to: at(segment?.to, 'to'), via: segment?.via == null ? null : at(segment.via, 'via') })),
  };
  if (!closed && path.segments.length < 2 && !path.segments[0].via) throw new Error('An outline needs at least two straight segments, or one arc.');
  return path;
}

function readCurvedShape(kind, operation, result) {
  const flat = ['x', 'y'];
  if (Object.hasOwn(shapes[kind], 'cornerRadius')) result.cornerRadius = bounded(operation.cornerRadius ?? 0, 0, 250, 'cornerRadius');
  if (Object.hasOwn(shapes[kind], 'smooth')) result.smooth = operation.smooth === true;
  if (kind === 'extrude' || kind === 'revolve') result.profile = readPathFields(operation.profile, flat, false);
  if (kind === 'extrude') {
    if (!Array.isArray(operation.holes ?? []) || operation.holes?.length > 60) throw new Error('Use up to 60 holes.');
    result.holes = (operation.holes ?? []).map(hole => readPathFields(hole, flat, false));
    if (operation.follow === true) result.follow = true;
  }
  if (kind === 'revolve') {
    result.angle = bounded(operation.angle, 1, 360, 'angle');
    result.wall = operation.wall ? bounded(operation.wall, 0.4, 50, 'wall') : 0;
    if (result.wall && result.angle !== 360) throw new Error('A wall thickness needs a full 360 degree turn.');
  }
  if (kind === 'stroke') {
    result.path = readPathFields(operation.path, flat, true);
    if (operation.follow === true) result.follow = true;
  }
  if (kind === 'pipe') result.path = readPathFields(operation.path, ['x', 'y', 'z'], true);
  if (kind === 'torus' && result.tubeRadius >= result.ringRadius) throw new Error('The ring radius must be larger than the tube radius.');
  if (kind === 'roundedBox') {
    result.size = coordinates(operation.size, 0.2, 500, 'size');
    if (!shapes.roundedBox.edges.enum.includes(operation.edges)) invalid();
    result.edges = operation.edges;
  }
  if (kind === 'loft') {
    if (!Array.isArray(operation.sections) || operation.sections.length < 2 || operation.sections.length > 8) throw new Error('A loft needs 2–8 sections.');
    result.ruled = operation.ruled === true;
    result.sections = operation.sections.map(section => {
      if (!['rectangle', 'ellipse'].includes(section?.shape)) invalid();
      return {
        shape: section.shape, width: bounded(section.width, 0.2, 500, 'width'), depth: bounded(section.depth, 0.2, 500, 'depth'),
        cornerRadius: bounded(section.cornerRadius ?? 0, 0, 250, 'cornerRadius'),
        ...coordinates(section, -500, 500, 'section'),
      };
    });
  }
}

const reserved = new Set(['cq', 'math', 'random', 'result', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield', 'print', 'range', 'len', 'min', 'max', 'sum', 'abs', 'int', 'float', 'list', 'str']);
/** Code with the sizes it is made from. The sizes have names, so one can be changed without writing the code again. */
function readCode(operation, result) {
  if (typeof operation.code !== 'string' || !operation.code.trim() || operation.code.length > 14_000) throw new Error('The code has to be between 1 and 14,000 characters.');
  if (!Array.isArray(operation.sizes) || operation.sizes.length > 16) throw new Error('Use up to 16 named sizes.');
  const taken = new Set();
  result.sizes = operation.sizes.map(({ name, label, value }) => {
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(name) || reserved.has(name) || taken.has(name)) throw new Error(`“${String(name).slice(0, 40)}” cannot be the name of a size. Use a different short lower case name for each one.`);
    taken.add(name);
    return { name, label: words(label, 60), value: bounded(value, -1000, 1000, name) };
  });
  result.code = operation.code.replace(/\r\n?/g, '\n').trimEnd();
}

// Pass a list as rejected to keep the usable operations and collect the rest.
export function validateCadDesign(value, rejected) {
  if (rejected && value) {
    // Long notes are not a reason to throw away the geometry.
    const short = (note, max) => typeof note === 'string' ? note.trim().slice(0, max) : note;
    value = { ...value, name: short(value.name, 80), summary: short(value.summary, 650),
      assumptions: Array.isArray(value.assumptions) ? value.assumptions.filter(note => typeof note === 'string' && note.trim()).slice(0, 10).map(note => short(note, 240)) : value.assumptions };
  }
  const layout = value?.layout ?? 'single';
  if (!['single', 'plate'].includes(layout)) invalid();
  if (value?.engine !== 'cadquery' || !Array.isArray(value.operations) || !value.operations.length ||
      !Array.isArray(value.assumptions) ||
      value.assumptions.length > 10 || typeof value.needsReview !== 'boolean') invalid();
  let characterCount = 0;
  let repeatedWork = 0;
  function validateOperation(operation, index, allowAssembly) {
    const { kind, action } = operation ?? {};
    try {
      const assembly = kind === 'assemblyPattern' && allowAssembly;
      const written = kind === 'code' && allowAssembly && action !== 'paint' && !isImported(value);
      if ((!assembly && !written && !(kind === 'repeat' && allowAssembly) && !Object.hasOwn(shapes, kind)) || !['add', 'cut', ...(allowAssembly ? ['paint'] : [])].includes(action) || (!index && action !== 'add')) invalid();
      const repeated = kind === 'repeat' && allowAssembly;
      const result = {
        kind, action, label: words(operation.label, 70),
        position: coordinates(operation.position, -500, 500, 'position'),
        rotation: coordinates(operation.rotation, -360, 360, 'rotation'),
        ...(index > 0 && action === 'add' && operation.optional === true && { optional: true }),
      };
      if (written) {
        readCode(operation, result);
        return result;
      }
      if (assembly) {
        if (action !== 'add' || !Array.isArray(operation.members) || operation.members.length < 1 || operation.members.length > 24) {
          throw new Error('An assembly needs 1–24 member operations and must be added.');
        }
        result.count = bounded(operation.count, 2, 12, 'count');
        result.pitch = bounded(operation.pitch, 0.2, 500, 'pitch');
        result.lengthScale = bounded(operation.lengthScale, 0.25, 4, 'lengthScale');
        if (!Number.isInteger(result.count) || result.pitch * (result.count - 1) >= 500) {
          throw new Error('Use a whole number of copies and keep their spacing within the 500 mm envelope.');
        }
        delete result.optional;
        const charactersBefore = characterCount;
        result.members = operation.members.map((member, memberIndex) => validateOperation(member, memberIndex, false));
        characterCount += (characterCount - charactersBefore) * (result.count - 1);
        repeatedWork += result.count * result.members.reduce((sum, member) => sum + (member.kind === 'linearPattern' ? member.count : 1), 0);
        if (repeatedWork > 600 || characterCount > 400) throw new Error('Reduce the total number of repeated features or letters.');
        return result;
      }
      if (repeated) {
        if (!Array.isArray(operation.members) || !operation.members.length || operation.members.length > 24) throw new Error('A repeat needs 1–24 members.');
        if (!['linear', 'circular'].includes(operation.mode)) invalid();
        const whole = (field, min, max) => {
          const amount = bounded(operation[field], min, max, field);
          if (!Number.isInteger(amount)) throw new Error(`${field} must be a whole number.`);
          return amount;
        };
        Object.assign(result, { mode: operation.mode, count: whole('count', 1, 120), rows: operation.mode === 'circular' ? 1 : whole('rows', 1, 60),
          step: coordinates(operation.step, -500, 500, 'step'), rowStep: coordinates(operation.rowStep, -500, 500, 'rowStep'),
          angle: bounded(operation.angle, -360, 360, 'angle') });
        const still = vector => !vector.x && !vector.y && !vector.z;
        if (result.mode === 'linear' && (result.count > 1 && still(result.step) || result.rows > 1 && still(result.rowStep))) throw new Error('A repeat with several copies needs a step that moves them.');
        if (result.mode === 'circular' && (result.count < 2 || !result.angle)) throw new Error('A circular repeat needs at least two copies and an angle.');
        const charactersBefore = characterCount;
        result.members = operation.members.map((member, memberIndex) => validateOperation(member, memberIndex, false));
        const copies = result.count * result.rows;
        characterCount += (characterCount - charactersBefore) * (copies - 1);
        repeatedWork += copies * result.members.length;
        if (repeatedWork > 600 || characterCount > 400) throw new Error('Reduce the total number of repeated features or letters.');
        return result;
      }
      for (const [key, schema] of Object.entries(shapes[kind])) {
        if (key === 'angle' || key === 'cornerRadius' || key === 'wall') continue;
        if (schema.type === 'number') result[key] = bounded(operation[key], key === 'tipRadius' ? 0 : 0.2, 500, key);
      }
      readCurvedShape(kind, operation, result);
      if (kind === 'box' || kind === 'linearPattern') result.size = coordinates(operation.size, 0.2, 500, 'size');
      if (kind === 'linearPattern') {
        if (!Number.isInteger(result.count) || result.count < 2) throw new Error('Pattern count must be a whole number of at least two.');
        result.step = coordinates(operation.step, -500, 500, 'step');
        const axes = ['x', 'y', 'z'];
        if (!axes.some(axis => result.step[axis] !== 0)) {
          throw new Error('Pattern step must move the copies on at least one axis.');
        }
        if (axes.some(axis => Math.abs(result.step[axis]) * (result.count - 1) + result.size[axis] > 500)) {
          throw new Error('The pattern spans more than 500 mm.');
        }
      }
      if (kind === 'cone' && result.radius === result.tipRadius) invalid();
      if (kind === 'thread') {
        if (typeof operation.leftHanded !== 'boolean' || result.length / result.pitch > 20 ||
            result.crestHeight > result.pitch * 2 || result.crestHeight > result.rootRadius * 2) invalid();
        result.leftHanded = operation.leftHanded;
      }
      if (kind === 'text') {
        result.text = words(operation.text, 48).normalize('NFC');
        if (!/^[ -~¡-ÿ–—‘’“”…]+$/u.test(result.text) || !/[\p{L}\p{N}]/u.test(result.text)) {
          throw new Error('Use one line of Latin letters, numbers, and common punctuation.');
        }
        result.fontSize = bounded(operation.fontSize, 3, 40, 'fontSize');
        result.depth = bounded(operation.depth, 0.4, 10, 'depth');
        if (operation.follow === true) result.follow = true;
        delete result.optional;
        characterCount += result.text.length;
        if (characterCount > 400) throw new Error('Keep the lettering to at most 400 characters in total.');
      }
      if (kind === 'sweep') {
        if (!Array.isArray(operation.points) || operation.points.length < 2 || operation.points.length > 12) invalid();
        result.points = operation.points.map(point => coordinates(point, -500, 500, 'point'));
      }
      return result;
    } catch (error) {
      const label = typeof operation?.label === 'string' ? operation.label.trim().slice(0, 70) : '';
      throw new Error(`Operation ${index + 1}${label ? ' “' + label + '”' : ''} (${kind === 'code' || Object.hasOwn(containers, kind) || Object.hasOwn(shapes, kind) ? kind : 'unsupported type'}): ${error.message}`);
    }
  }
  const operations = [];
  const imported = isImported(value);
  // An uploaded file stays one part, in its own colors or in the one picked in the preview.
  const [partTotal, colorTotal] = [value.parts, value.colors].map(list => Array.isArray(list) && !imported ? list.length : 0);
  if (partTotal > maxParts || colorTotal > maxColors) throw new Error(`Use up to ${maxParts} parts and ${maxColors} colors.`);
  const begun = new Set();
  /** The part and color of an operation. Both are left out of a design that has neither. */
  function assigned(operation, result, index) {
    if (result.action === 'paint' && !colorTotal) throw new Error(`Operation ${index + 1} “${result.label}” (${result.kind}): ${imported ? 'an uploaded model keeps the colors it came with, so nothing on it can be painted' : 'painting needs a list of colors'}.`);
    if (partTotal < 2 && !colorTotal) return result;
    const [part, color] = [operation.part ?? 1, operation.color ?? 0];
    const fault = !Number.isInteger(part) || part < 1 || part > Math.max(1, partTotal) ? `part ${part} is not in the list of parts`
      : !Number.isInteger(color) || color < 0 || color > colorTotal ? `color ${color} is not in the list of colors`
        : !begun.has(part) && result.action !== 'add' ? 'a part has to start with an added shape' : null;
    if (fault) throw new Error(`Operation ${index + 1} “${result.label}” (${result.kind}): ${fault}.`);
    if (!begun.has(part)) delete result.optional;
    begun.add(part);
    return { ...result, part, color };
  }
  for (const [index, operation] of value.operations.entries()) {
    const counts = [characterCount, repeatedWork];
    try { operations.push(imported && (operation?.kind === 'import' || wholeKinds.includes(operation?.kind)) ? readImportOperation(operation, index) : assigned(operation, validateOperation(operation, index, true), index)); }
    catch (error) {
      if (!rejected || !index) throw error;
      [characterCount, repeatedWork] = counts;
      rejected.push({ label: typeof operation?.label === 'string' ? operation.label.trim().slice(0, 70) : `Operation ${index + 1}`, error: error.message });
    }
  }
  const assumptions = value.assumptions.map(item => words(item, 240));
  const split = imported ? readUploadColors(value) : readParts(value, operations);
  // Parts are placed by the app, so a design with several has no plate of its own.
  if (split?.parts.length > 1 && value.layout) value = { ...value, layout: 'single' };
  return {
    engine: 'cadquery', ...(value.layout && { layout: value.layout }), name: words(value.name, 80), summary: words(value.summary, 650),
    needsReview: value.needsReview || assumptions.length > 0, assumptions, ...(split && { colors: split.colors, parts: split.parts }), operations: split?.operations ?? operations.map(({ part, color, ...operation }) => operation),
    ...(value.concept === true && { concept: true }),
  };
}
