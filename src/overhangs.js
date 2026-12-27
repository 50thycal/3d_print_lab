// Finds out whether a part needs supports to print: does any surface hang in the air with nothing below it?
// Works in Node and in the browser, on the triangles that go into the Bambu Studio file.

const cell = 0.5; // mm between the columns that are looked at
const steep = Math.tan(30 * Math.PI / 180); // Bambu Studio supports a surface flatter than 30 degrees
const reach = 3; // mm that a surface may stick out from what holds it
const bridge = 20; // mm that filament may span between two sides
const thin = 0.25; // mm, about one layer: a lower surface rests on the bed and a smaller gap is no gap
const enough = 2; // mm² of hanging surface before supports are worth it
const ways = [[1, 0], [0, 1], [1, 1], [1, -1]];

/** For every column of the part: from where to where it is solid, as [bottom, top, bottom, top, ...], from low to high. */
function columnsOf(regions) {
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity];
  for (const { positions } of regions) for (let index = 0; index < positions.length; index++) {
    const axis = index % 3;
    if (positions[index] < low[axis]) low[axis] = positions[index];
    if (axis < 2 && positions[index] > high[axis]) high[axis] = positions[index];
  }
  // The columns stand a little off the round numbers, so they do not run along the edges of the model.
  const start = [low[0] - 0.4871, low[1] - 0.4793];
  const width = Math.max(1, Math.ceil((high[0] - start[0]) / cell) + 1);
  const depth = Math.max(1, Math.ceil((high[1] - start[1]) / cell) + 1);
  const crossings = new Array(width * depth);
  for (const { positions: p } of regions) for (let at = 0; at < p.length; at += 9) {
    const [ax, ay] = [(p[at] - start[0]) / cell, (p[at + 1] - start[1]) / cell];
    const [bx, by] = [(p[at + 3] - start[0]) / cell, (p[at + 4] - start[1]) / cell];
    const [cx, cy] = [(p[at + 6] - start[0]) / cell, (p[at + 7] - start[1]) / cell];
    const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
    if (Math.abs(area) < 1e-9) continue;
    const right = Math.min(width - 1, Math.floor(Math.max(ax, bx, cx)));
    const back = Math.min(depth - 1, Math.floor(Math.max(ay, by, cy)));
    for (let y = Math.max(0, Math.ceil(Math.min(ay, by, cy))); y <= back; y++) for (let x = Math.max(0, Math.ceil(Math.min(ax, bx, cx))); x <= right; x++) {
      const b = ((x - ax) * (cy - ay) - (cx - ax) * (y - ay)) / area;
      const c = ((bx - ax) * (y - ay) - (x - ax) * (by - ay)) / area;
      if (b < 0 || c < 0 || b + c > 1) continue;
      const z = p[at + 2] + b * (p[at + 5] - p[at + 2]) + c * (p[at + 8] - p[at + 2]) - low[2];
      // A surface that faces down starts solid material, one that faces up ends it.
      (crossings[y * width + x] ??= []).push([z, area < 0 ? 1 : -1]);
    }
  }
  for (let index = 0; index < crossings.length; index++) {
    const found = crossings[index];
    if (!found) continue;
    found.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const solid = [];
    let inside = 0;
    for (const [z, turn] of found) {
      const before = inside;
      inside += turn;
      if (before <= 0 && inside > 0) {
        // Two colors that touch are one piece of material.
        if (solid.length && z - solid[solid.length - 1] < thin) solid.pop();
        else solid.push(z);
      } else if (before > 0 && inside <= 0) solid.push(z);
    }
    if (solid.length % 2) solid.pop();
    crossings[index] = solid;
  }
  return { width, depth, columns: crossings };
}

/** The area in mm² that hangs in the air: too far out from what holds it, and too wide to span. */
export function hangingArea(regions) {
  const { width, depth, columns } = columnsOf(regions);
  const none = [];
  const at = (x, y) => x < 0 || y < 0 || x >= width || y >= depth ? none : columns[y * width + x] ?? none;
  const near = [-2, -1, 0, 1, 2].flatMap(x => [-2, -1, 0, 1, 2].map(y => [x, y, Math.hypot(x, y) * cell])).filter(([,, far]) => far && far < 1.2);
  // Bottoms that nothing right beside them holds, per column.
  const loose = new Map();
  for (let y = 0; y < depth; y++) for (let x = 0; x < width; x++) {
    const solid = at(x, y);
    for (let index = 0; index < solid.length; index += 2) {
      const bottom = solid[index];
      if (bottom < thin) continue;
      const held = near.some(([right, back, far]) => {
        const other = at(x + right, y + back);
        for (let side = 0; side < other.length; side += 2) if (other[side] <= Math.max(bottom - far * steep, 0.05) && other[side + 1] >= bottom - 0.05) return true;
        return false;
      });
      if (!held) (loose.get(y * width + x) ?? loose.set(y * width + x, []).get(y * width + x)).push(bottom);
    }
  }
  /** How far it is in one direction, along the surface, to material that stands on something. */
  const distance = (x, y, bottom, right, back) => {
    const step = Math.hypot(right, back) * cell;
    for (let far = step; far <= bridge; far += step) {
      x += right;
      y += back;
      const other = at(x, y);
      let next = null;
      for (let index = 0; index < other.length; index += 2) if (other[index] <= bottom + 0.6 && other[index + 1] >= bottom - 0.05) next = other[index];
      if (next === null) return Infinity;
      if (!loose.get(y * width + x)?.includes(next)) return next <= bottom + 0.05 ? far : Infinity;
      bottom = next;
    }
    return Infinity;
  };
  let count = 0;
  for (const [index, bottoms] of loose) for (const bottom of bottoms) {
    const [x, y] = [index % width, Math.floor(index / width)];
    const held = ways.some(([right, back]) => {
      const [one, other] = [distance(x, y, bottom, right, back), distance(x, y, bottom, -right, -back)];
      return Math.min(one, other) <= reach || one + other <= bridge;
    });
    if (!held) count++;
  }
  return count * cell * cell;
}

export const needsSupports = regions => hangingArea(regions) >= enough;
