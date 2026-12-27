// Where Bambu Studio builds the tower of a multi-color print, so that it never stands on the model.
// Sizes follow estimate_wipe_tower_size in Bambu Studio's PartPlate.cpp. lay_out in subscription/build-cad.py keeps the same room free.

const bed = 256;
const edge = 15; // Bambu Studio moves a tower that is closer to the edge than this.
const secondNozzle = 21; // The second nozzle of the X2D cannot reach further left.
const clearance = 4;

/** A tower grows with the number of filaments and with the height of the print. brim is the thin rim around its foot. */
export function towerSize(filaments, height) {
  const steps = [[5, 5], [100, 20], [250, 40], [350, 60]];
  const next = steps.findIndex(([limit]) => height <= limit);
  const [low, high] = [steps[Math.max(0, next - 1)], steps[Math.max(0, next)]];
  const least = next < 1 ? high[1] : low[1] + (high[1] - low[1]) * (height - low[0]) / (high[0] - low[0]);
  const volume = 30 * filaments + 12.03 * Math.floor(filaments / 2);
  return { side: Math.max(least, Math.sqrt(volume / 0.2 * 1.5)) + 8 / Math.SQRT2, brim: Math.min(height, 100) * 0.08 };
}

/** The best free corner on one plate, as far back as possible. null when every place touches a part. */
function freeSpot(boxes, { side, brim }) {
  const around = brim + clearance;
  const [left, front, last] = [Math.max(edge, secondNozzle + brim), edge, bed - edge - side];
  const along = (axis, first) => [first, last, ...boxes.flatMap(box => [box.high[axis] + around, box.low[axis] - around - side])].filter(value => value >= first && value <= last);
  const spots = along(1, front).flatMap(y => along(0, left).map(x => ({ x, y })));
  const free = spots.filter(({ x, y }) => boxes.every(({ low, high }) => x + side + around <= low[0] + 1e-6 || x - around >= high[0] - 1e-6 || y + side + around <= low[1] + 1e-6 || y - around >= high[1] - 1e-6));
  return free.sort((a, b) => b.y - a.y || a.x - b.x)[0] ?? null;
}

/**
 * parts: [{ size, plate, bed: [x, y], colors: [number] }].
 * For each plate: where the tower goes, how far to move the parts to make room for it, and whether there is no room at all.
 */
export function placeTowers(parts) {
  return Array.from({ length: Math.max(0, ...parts.map(part => part.plate)) + 1 }, (_, plate) => {
    const mates = parts.filter(part => part.plate === plate);
    const filaments = new Set(mates.flatMap(part => part.colors)).size;
    const unused = { tower: { x: 28, y: 190 }, move: [0, 0], crowded: false };
    if (filaments < 2) return unused;
    const size = towerSize(filaments, Math.max(...mates.map(part => part.size[2])));
    const boxes = mates.map(({ size: [width, depth], bed: [x, y] }) => ({ low: [x - width / 2, y - depth / 2], high: [x + width / 2, y + depth / 2] }));
    const reach = [0, 1].map(axis => [clearance - Math.min(...boxes.map(box => box.low[axis])), bed - clearance - Math.max(...boxes.map(box => box.high[axis]))]);
    // The parts stay where they are when that works. Otherwise all of them move together, first to the right, where both nozzles reach.
    const moves = [[0, 0], [reach[0][1], 0], [reach[0][0], 0], [0, reach[1][0]], [0, reach[1][1]]].filter(([x, y]) => x >= reach[0][0] - 1e-6 && x <= reach[0][1] + 1e-6 && y >= reach[1][0] - 1e-6 && y <= reach[1][1] + 1e-6 || !x && !y);
    for (const move of moves) {
      const tower = freeSpot(boxes.map(({ low, high }) => ({ low: low.map((value, axis) => value + move[axis]), high: high.map((value, axis) => value + move[axis]) })), size);
      if (tower) return { tower, move, crowded: false };
    }
    return { ...unused, crowded: true };
  });
}

export const crowdedNote = 'With several colors, the printer needs about 60 mm of free bed next to the model, and this one leaves too little. Ask me to split it, make it smaller or use one color.';
