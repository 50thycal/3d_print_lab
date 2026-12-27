import { axes } from './spec.js';

const tolerance = 0.25;
const display = value => Number(value.toFixed(2));

// Intersect an axis-parallel line with the final mesh, in design coordinates.
function intersections(positions, origin, point, axis) {
  const a = (axis + 1) % 3;
  const b = (axis + 2) % 3;
  const x = point[a] - origin[a];
  const y = point[b] - origin[b];
  const hits = [];
  for (let i = 0; i < positions.length; i += 9) {
    const x0 = positions[i + a], y0 = positions[i + b];
    const dx1 = positions[i + 3 + a] - x0, dy1 = positions[i + 3 + b] - y0;
    const dx2 = positions[i + 6 + a] - x0, dy2 = positions[i + 6 + b] - y0;
    const determinant = dx1 * dy2 - dy1 * dx2;
    if (Math.abs(determinant) < 1e-9) continue;
    const u = ((x - x0) * dy2 - (y - y0) * dx2) / determinant;
    const v = (dx1 * (y - y0) - dy1 * (x - x0)) / determinant;
    if (u < -1e-7 || v < -1e-7 || u + v > 1 + 1e-7) continue;
    const start = positions[i + axis];
    hits.push(start + origin[axis] + u * (positions[i + 3 + axis] - start) + v * (positions[i + 6 + axis] - start));
  }
  hits.sort((left, right) => left - right);
  return hits.filter((value, index) => index === 0 || value - hits[index - 1] > 1e-5);
}

function socketMeasurements(check, mesh, hasObstruction) {
  const direction = axes.indexOf(check.direction[1]);
  const sign = check.direction[0] === '+' ? 1 : -1;
  // Width is the horizontal transverse axis, or X for vertical sockets.
  const sides = axes.map((_, index) => index).filter(index => index !== direction);
  const mouth = axes.map(axis => check.mouth[axis]);
  const inside = [...mouth];
  inside[direction] -= sign * Math.min(1, check.depth / 2);
  const crossSections = sides.map(axis => {
    const hits = intersections(mesh.positions, mesh.origin, inside, axis);
    const lower = hits.findLast(hit => hit < inside[axis] - 1e-5);
    const upper = hits.find(hit => hit > inside[axis] + 1e-5);
    if (lower === undefined || upper === undefined) return null;
    return [lower, upper];
  });
  if (crossSections.some(section => !section)) return { error: 'Could not find a closed rectangular opening at the requested location.' };
  const lips = sides.flatMap((axis, index) => crossSections[index].map((edge, side) => {
    const rail = [...mouth];
    rail[axis] = edge + (side === 0 ? -0.1 : 0.1);
    const hits = intersections(mesh.positions, mesh.origin, rail, direction);
    return hits.find(hit => Math.abs(hit - mouth[direction]) <= tolerance);
  }));
  if (lips.some(hit => hit === undefined)) return { error: 'Could not verify the opening face and its four surrounding edges.' };
  const face = lips.reduce((sum, value) => sum + value, 0) / lips.length;
  const along = intersections(mesh.positions, mesh.origin, mouth, direction).map(hit => (hit - face) * sign);
  if (along.some(hit => hit > -1e-5)) return { error: 'The socket opening is blocked in the requested direction.' };
  const depth = -Math.max(...along);
  if (!Number.isFinite(depth)) return { error: 'Could not find a back wall for the blind socket.' };

  const lower = [...mouth];
  const upper = [...mouth];
  const back = face - sign * depth;
  lower[direction] = Math.min(face, back) + 0.01;
  upper[direction] = Math.max(face, back) - 0.01;
  sides.forEach((axis, index) => {
    lower[axis] = crossSections[index][0] + 0.01;
    upper[axis] = crossSections[index][1] - 0.01;
  });
  if (hasObstruction(lower, upper)) return { error: 'The measured opening narrows or is obstructed before the back wall.' };
  return { values: [...crossSections.map(([low, high]) => high - low), depth], face, crossSections };
}

/** The heading over the table. It says passed only when every measurement is. */
export function checksHeading(report) {
  const missed = report.filter(check => check.issue).length;
  return !missed ? 'Dimension checks passed' : report.length === 1 ? 'This size is not right yet' : `${missed} of ${report.length} sizes not right yet`;
}

export function checkDimensions(checks, mesh, hasObstruction) {
  const mouths = [];
  return checks.map(check => {
    const expected = check.kind === 'overall' ? [check.target] : [check.width, check.height, check.depth];
    const target = expected.map(display).join(' × ') + ' mm';
    const dimensions = check.kind === 'overall'
      ? { values: [(mesh.parts?.[(check.part ?? 1) - 1] ?? mesh).dimensions[axes.indexOf(check.axis)]] }
      : socketMeasurements(check, mesh, hasObstruction);
    const { values, face, error, crossSections } = dimensions;
    if (error) return { label: check.label, target, issue: error };
    const actual = values.map(display).join(' × ') + ' mm';
    if (check.kind === 'socket') {
      const duplicate = mouths.some(prior => prior.direction === check.direction && Math.abs(prior.face - face) <= tolerance &&
        crossSections.every((section, side) => section.every((edge, index) => Math.abs(prior.crossSections[side][index] - edge) < tolerance)));
      if (duplicate) return { label: check.label, target, actual, issue: 'This is the same opening as another socket check.' };
      mouths.push({ direction: check.direction, face, crossSections });
    }
    const issue = values.some((value, index) => Math.abs(value - expected[index]) > tolerance)
      ? 'Outside ±0.25 mm of the requested dimensions.' : null;
    return { label: check.label, target, actual, issue };
  });
}
