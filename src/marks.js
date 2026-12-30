// Places the user pointed at on the model, each with what should change there.
// Coordinates are the design's own, so they line up with its operations.

import { placedOperations } from './import-spec.js';

export const maxMarks = 8;
export const maxNote = 240;
const axes = ['x', 'y', 'z'];
const facings = ['+x', '-x', '+y', '-y', '+z', '-z'];
const clean = (value, max) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '';
const round = value => Math.round(value * 10) / 10;

function readPoint(value) {
  if (!value || axes.some(axis => !Number.isFinite(value[axis]) || Math.abs(value[axis]) > 1000)) return null;
  return Object.fromEntries(axes.map(axis => [axis, round(value[axis])]));
}

/** Only well-formed marks with a note. photoCount bounds the photo numbers. */
export function readMarks(input, photoCount = 0) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, maxMarks).flatMap(mark => {
    const note = clean(mark?.note, maxNote);
    const at = readPoint(mark?.at);
    if (!note || !at) return [];
    const [min, max] = [readPoint(mark.area?.min), readPoint(mark.area?.max)];
    const near = (Array.isArray(mark.near) ? mark.near : []).map(label => clean(label, 70)).filter(Boolean).slice(0, 4);
    return [{
      note, at, near,
      ...(min && max && { area: { min, max } }),
      ...(facings.includes(mark.facing) && { facing: mark.facing }),
      ...(Number.isInteger(mark.part) && mark.part >= 1 && mark.part <= 12 && { part: mark.part }),
      ...(Number.isInteger(mark.photo) && mark.photo >= 1 && mark.photo <= photoCount && { photo: mark.photo }),
    }];
  });
}

const nameOf = mark => mark.near?.[0] ? ` (near “${mark.near[0]}”)` : '';
export const markLines = marks => marks.map((mark, index) => `${index + 1}. ${mark.note}${nameOf(mark)}`);
/** Each mark is checked on the finished model like any other request. */
export const markRequirements = marks => (marks ?? []).map((mark, index) => `Mark ${index + 1}${nameOf(mark)}: ${mark.note}`);

export const markGuidance = 'The user pointed at these places on the model in currentDesign. Coordinates are in that design’s own frame, in millimeters. at is the spot, or the middle of the area they drew, and area is the box around it. part is the number of the separately printed part it is on, and the coordinates are that part’s own. facing is the direction the surface looks. near names the closest operations, nearest first. Make the change each note asks for at that place and nowhere else. Words like this, it and here mean the marked place or the nearest operation. When photo is given, that reference photo is a close-up of this spot: copy the outline, count, spelling and orientation it shows. A note about something missing means it has to be added there, so make room for it without removing other details. A slot or holder has to fit its loose piece. When the note gives the size of the piece, make the opening 0.4 mm larger each way and widen what surrounds it if needed. Without a size, scale it from the photo against neighbors whose size is known, not from the space that happens to be free, and say in reply which size you assumed. Start from currentDesign exactly as it is. The user may have gone back to an earlier version, so do not bring back a later change it does not have.';

export const markPrompt = marks => marks?.length ? { guidance: markGuidance, spots: marks.map((mark, index) => ({ mark: index + 1, ...mark })) } : undefined;

// --- Finding the features around a mark ---------------------------------------------------

function turned({ x, y, z }, rotation = {}) {
  const [a, b, c] = axes.map(axis => (rotation[axis] ?? 0) * Math.PI / 180);
  [y, z] = [y * Math.cos(a) - z * Math.sin(a), y * Math.sin(a) + z * Math.cos(a)];
  [x, z] = [x * Math.cos(b) + z * Math.sin(b), -x * Math.sin(b) + z * Math.cos(b)];
  [x, y] = [x * Math.cos(c) - y * Math.sin(c), x * Math.sin(c) + y * Math.cos(c)];
  return { x, y, z };
}
const plus = (a, b, times = 1) => Object.fromEntries(axes.map(axis => [axis, (a[axis] ?? 0) + (b?.[axis] ?? 0) * times]));
const pathPoints = path => path?.start ? [path.start, ...(path.segments ?? []).flatMap(({ via, to }) => via ? [via, to] : [to])].map(({ x, y, z = 0 }) => ({ x, y, z })) : [];

/** Rough balls that cover an operation: good enough to name it, not to measure it. */
function balls(op) {
  const place = ({ x, y, z, r }) => ({ ...plus(turned({ x, y, z }, op.rotation), op.position ?? op.center ?? {}), r });
  const middle = r => [{ x: 0, y: 0, z: 0, r }];
  const local = () => {
    if (op.kind === 'repeat') {
      const unit = op.members.flatMap(balls);
      if (op.mode === 'circular') {
        const step = op.angle / (Math.abs(op.angle) === 360 ? op.count : Math.max(1, op.count - 1));
        return Array.from({ length: op.count }, (_, index) => unit.map(ball => ({ ...turned(ball, { z: step * index }), r: ball.r }))).flat();
      }
      return Array.from({ length: op.rows ?? 1 }, (_, row) => Array.from({ length: op.count }, (_, column) =>
        unit.map(ball => ({ ...plus(plus(ball, op.step, column), op.rowStep, row), r: ball.r })))).flat(2);
    }
    if (op.kind === 'assemblyPattern') return op.members.flatMap(balls);
    if (op.kind === 'linearPattern') return Array.from({ length: op.count }, (_, index) => ({ ...plus({ x: 0, y: 0, z: 0 }, op.step, index), r: Math.max(op.size.x, op.size.y) / 2 }));
    if (op.kind === 'stroke' || op.kind === 'pipe') return pathPoints(op.path).map(point => ({ ...point, r: (op.width ?? op.radius * 2) }));
    if (op.kind === 'sweep') return op.points.map(point => ({ ...point, r: op.radius * 2 }));
    if (op.kind === 'extrude' || op.kind === 'revolve') {
      const points = pathPoints(op.profile);
      const sum = points.reduce((total, point) => plus(total, point), { x: 0, y: 0, z: 0 });
      const center = plus({ x: 0, y: 0, z: 0 }, sum, 1 / Math.max(1, points.length));
      return [{ ...center, r: Math.max(0, ...points.map(point => Math.hypot(point.x - center.x, point.y - center.y))) }];
    }
    if (op.kind === 'text') return middle(op.fontSize * Math.max(1, op.text.length * 0.6) / 2);
    // Only its sizes are known here, not its outline.
    if (op.kind === 'code') return middle(Math.max(10, ...op.sizes.map(size => size.value)) / 2);
    if (op.size) return middle(Math.max(op.size.x, op.size.y, op.size.z) / 2);
    return middle(op.radius ?? op.ringRadius ?? op.crestHeight ?? 1);
  };
  return local().map(place);
}

/** Names of the closest features, nearest first. A small one beats the body it sits on. */
export function featuresNear(design, at, area, part = 1) {
  const operations = placedOperations(design);
  const reach = area ? Math.hypot(...axes.map(axis => area.max[axis] - area.min[axis])) / 2 : 0;
  const ranked = operations.flatMap((op, index) => {
    if ((op.part ?? 1) !== part) return [];
    let score = Infinity;
    try {
      for (const { x, y, z, r } of balls(op)) {
        const gap = Math.max(0, Math.hypot(x - at.x, y - at.y, (z - at.z) / 3) - r - reach);
        score = Math.min(score, gap + r * 0.2);
      }
    } catch { /* An unusual operation is simply not named. */ }
    return Number.isFinite(score) ? [{ label: op.label, op, index, score }] : [];
  }).sort((a, b) => a.score - b.score);
  const limit = (ranked[0]?.score ?? 0) + 8;
  const found = [];
  for (const item of ranked) if (item.score <= limit && !found.some(other => other.label === item.label)) found.push(item);
  return found.slice(0, 4);
}

/** The middle of one feature, for marking it by name instead of by touch. */
export function middleOf(op) {
  const all = balls(op);
  const sum = all.reduce((total, ball) => plus(total, ball), { x: 0, y: 0, z: 0 });
  return readPoint(plus({ x: 0, y: 0, z: 0 }, sum, 1 / Math.max(1, all.length)));
}

/** Starters that fit what was tapped. One ending in a space waits for the rest of the sentence. The last one adds to a note. */
export const sizeStarter = 'It has to fit a piece of this size in mm: ';
export function noteStarters(nearest) {
  const starters = ['Missing here: ', 'Should look like: '];
  if (nearest?.kind === 'text') starters.push('Change the text to ');
  else if (nearest?.action === 'cut') starters.push('Make this deeper');
  return [...starters, 'Make this bigger', 'Move this ', 'Remove this', sizeStarter];
}
