const number = { type: 'number' };
const text = { type: 'string' };
const vector = {
  type: 'object', additionalProperties: false, required: ['x', 'y', 'z'],
  properties: { x: number, y: number, z: number },
};
const shapes = {
  box: { size: vector },
  gableRoof: { width: number, depth: number, rise: number },
  linearPattern: { size: vector, step: vector, count: number },
  cylinder: { radius: number, height: number },
  cone: { radius: number, tipRadius: number, height: number },
  sphere: { radius: number },
  thread: { rootRadius: number, crestHeight: number, pitch: number, length: number, leftHanded: { type: 'boolean' } },
  sweep: { radius: number, points: { type: 'array', items: vector } },
  text: { text, fontSize: number, depth: number },
};
function definition(kind, attributes) {
  const properties = {
    kind: { type: 'string', enum: [kind] },
    label: text, action: { type: 'string', enum: ['add', 'cut'] },
    optional: { type: 'boolean' },
    position: vector, rotation: vector, ...attributes,
  };
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}
const memberDefinitions = Object.entries(shapes).map(([kind, attributes]) => definition(kind, attributes));
const assemblyMembers = { type: 'array', items: { anyOf: memberDefinitions } };
const definitions = [...memberDefinitions, definition('assemblyPattern', {
  members: assemblyMembers, count: number, pitch: number, lengthScale: number,
})];
const properties = {
  engine: { type: 'string', enum: ['cadquery'] }, layout: { type: 'string', enum: ['single', 'plate'] }, name: text, summary: text, needsReview: { type: 'boolean' },
  assumptions: { type: 'array', items: text },
  operations: { type: 'array', items: { anyOf: definitions } },
};
export const cadSchema = { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };

const editFields = {
  operationIndex: { type: 'integer' },
  operation: { anyOf: definitions },
};
const nullableNumber = { anyOf: [number, { type: 'null' }] };
const editTypes = [
  { action: { type: 'string', enum: ['append'] }, operation: editFields.operation },
  { action: { type: 'string', enum: ['replace'] }, ...editFields },
  { action: { type: 'string', enum: ['remove'] }, operationIndex: editFields.operationIndex },
  { action: { type: 'string', enum: ['setAssembly'] }, operationIndex: editFields.operationIndex,
    count: nullableNumber, pitch: nullableNumber, lengthScale: nullableNumber },
];
const patchProperties = {
  engine: { type: 'string', enum: ['cad-patch'] },
  summary: text,
  layout: { anyOf: [{ type: 'null' }, { type: 'string', enum: ['single', 'plate'] }] },
  needsReview: { type: 'boolean' },
  assumptions: { type: 'array', items: text },
  edits: { type: 'array', items: { anyOf: editTypes.map(properties => ({
    type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
  })) } },
};
export const cadPatchSchema = {
  type: 'object', additionalProperties: false, required: Object.keys(patchProperties), properties: patchProperties,
};

export function applyCadPatch(base, patch) {
  if (base?.engine !== 'cadquery' || !Array.isArray(patch.edits) || !patch.edits.length ||
      !Array.isArray(patch.assumptions) || ![null, 'single', 'plate'].includes(patch.layout) ||
      typeof patch.needsReview !== 'boolean') throw new Error('The CAD revision did not contain usable edits.');
  const replacements = new Map();
  const appended = [];
  for (const { action, operationIndex, operation, count, pitch, lengthScale } of patch.edits) {
    if (action === 'append' && operation) {
      appended.push(operation);
      continue;
    }
    const validTarget = Number.isInteger(operationIndex) && operationIndex > 0 &&
      operationIndex <= base.operations.length && !replacements.has(operationIndex);
    if (!validTarget || !(action === 'remove' || action === 'replace' && operation || action === 'setAssembly')) {
      throw new Error('The CAD revision has an invalid or duplicate operation number.');
    }
    if (action === 'setAssembly') {
      const source = base.operations[operationIndex - 1];
      if (source.kind !== 'assemblyPattern' || [count, pitch, lengthScale].every(value => value == null)) {
        throw new Error('Choose a repeated assembly and provide at least one new parameter.');
      }
      replacements.set(operationIndex, {
        ...source, count: count ?? source.count, pitch: pitch ?? source.pitch, lengthScale: lengthScale ?? source.lengthScale,
      });
    } else replacements.set(operationIndex, action === 'remove' ? null : operation);
  }
  const operations = base.operations.flatMap((operation, index) => {
    const replacement = replacements.get(index + 1);
    return replacement === null ? [] : [replacement ?? operation];
  });
  operations.push(...appended);
  return validateCadDesign({
    ...base, summary: patch.summary,
    layout: patch.layout ?? base.layout,
    needsReview: base.needsReview || patch.needsReview,
    assumptions: [...new Set([...base.assumptions, ...patch.assumptions])].slice(0, 10),
    operations,
  });
}

export const cadInstructions = `For patterns, a real helix, or a smoothly curved hook, use the CAD design variant (engine cadquery). You may combine its operations in order. Position and Euler rotation apply to each operation after creation. A box is centered in XYZ. For a continuous pitched roof or a triangular prism, use gableRoof. Its triangular cross-section spans width along local X and rises from Z=0 to rise. The ridge runs along local Y for depth, and the footprint is centered on local X and Y. Rotate it as needed. Size and place a roof so its base overlaps the walls by a small positive amount. Model intersecting roof sections as individual gableRoof additions. If a roof pattern fails its spacing check, replace the continuous roof with a gableRoof operation and preserve the envelope and roof height. Use assemblyPattern only to repeat an entire multi-feature unit, such as a train car. List its local additions and cuts once in members, with an added base first. Units repeat along local X starting at zero. Pitch is their center-to-center distance in millimeters and must exceed the scaled unit's X span by at least 0.01 mm. This pattern is for separated copies. A lengthScale of 1 is unchanged; change it to scale geometry along local X across every copy. For a connected train, add a spine or connecting geometry before the assembly and ensure each unit overlaps it; adjust it separately when needed. Use setAssembly to update count, pitch or lengthScale without rewriting members; set unrelated fields to null. Use linearPattern for repeated box-shaped ribs, treads, teeth along a rack, or rectangular cuts. Supply the box size, the count, and a step vector in local millimeters. The row starts at the origin before placement. Use a nonzero step. Copies may overlap or share a face to make continuous trim or a continuous cut. Place each connected addition so it joins the part. Use separate rows for separate sides. Prefer a pattern over listing many identical shapes. Cylinders and cones are centered on XY and start at Z=0. A sphere is centered at the origin. A thread starts at Z=0, runs along +Z, and adds a continuous helical ridge only (no core); add a cylinder of rootRadius first, with enough axial length to cover the thread, and overlap it with the ridge. The compiler determines the ridge profile from pitch. A sweep follows 2–12 XYZ points through a smooth spline with a circular section of the specified radius. Add an overlap where the sweep meets the rest of the part. Supply complete operations with stable labels across revisions. On engraved or raised lettering, use one text operation per line with the requested spelling and capitalization. Text uses a bold Latin font, is centered in local XY, and extrudes from z=0 to depth along local +Z before rotation and placement. Use fontSize 4–12 mm for typical printed labels and depth with at least 0.3 mm of overlap into the part. For a curved body, add an integrated flat plaque that overlaps the body and supports every glyph; use the plaque’s flat face for the inscription. Do not make separate strokes or flyaway glyphs and do not mark requested text optional. Say that the letters are on a flat plaque when applicable. Use layout "plate" only when the user explicitly wants multiple separate pieces, up to eight. Place individual pieces side by side with gaps and their bottoms on the same plane. Each raised detail must overlap its own base by a visible amount and protrude beyond its surface. Each cut must cross material and leave some of the body intact. For a flat underside, start the body on that plane where practical. If a trimming box is needed, put the entire box below the desired plane with its top face at that plane. Avoid repeating a previous cut. Prefer a few bold details per piece for a first pass. Avoid exact tangency. For rounded organic bodies, put decorative eyes or bumps well into a stable rounded head, away from joins, sweep end caps, or seams. In a digital prototype, mark only small, nonessential decorative additions as optional (for example eyes or texture). Mark all bases, structural features, mounting details, cuts, and features explicitly requested by the user as optional false. The CAD compiler may leave out an optional feature that cannot join the body. Use distinct operation labels and build each piece with its own base operations first. Use the standard design variant for elementary shapes. Preserve the current engine on revisions unless geometry requires an upgrade.`;

const invalid = () => { throw new Error('The CAD design contains unsupported operations or dimensions.'); };
const bounded = (value, min, max, field) => {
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

export function validateCadDesign(value) {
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
      if ((!assembly && !Object.hasOwn(shapes, kind)) || !['add', 'cut'].includes(action) || (!index && action !== 'add')) invalid();
      const result = {
        kind, action, label: words(operation.label, 70),
        position: coordinates(operation.position, -500, 500, 'position'),
        rotation: coordinates(operation.rotation, -360, 360, 'rotation'),
        ...(index > 0 && action === 'add' && operation.optional === true && { optional: true }),
      };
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
        if (repeatedWork > 600 || characterCount > 120) throw new Error('Reduce the total number of repeated features or letters.');
        return result;
      }
      for (const [key, schema] of Object.entries(shapes[kind])) {
        if (schema.type === 'number') result[key] = bounded(operation[key], key === 'tipRadius' ? 0 : 0.2, 500, key);
      }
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
        delete result.optional;
        characterCount += result.text.length;
        if (characterCount > 120) throw new Error('Keep the lettering to at most 120 characters in total.');
      }
      if (kind === 'sweep') {
        if (!Array.isArray(operation.points) || operation.points.length < 2 || operation.points.length > 12) invalid();
        result.points = operation.points.map(point => coordinates(point, -500, 500, 'point'));
      }
      return result;
    } catch (error) {
      const label = typeof operation?.label === 'string' ? operation.label.trim().slice(0, 70) : '';
      throw new Error(`Operation ${index + 1}${label ? ' “' + label + '”' : ''} (${kind === 'assemblyPattern' || Object.hasOwn(shapes, kind) ? kind : 'unsupported type'}): ${error.message}`);
    }
  }
  const operations = value.operations.map((operation, index) => validateOperation(operation, index, true));
  const assumptions = value.assumptions.map(item => words(item, 240));
  return {
    engine: 'cadquery', ...(value.layout && { layout }), name: words(value.name, 80), summary: words(value.summary, 650),
    needsReview: value.needsReview || assumptions.length > 0, assumptions, operations,
    ...(value.concept === true && { concept: true }),
  };
}
