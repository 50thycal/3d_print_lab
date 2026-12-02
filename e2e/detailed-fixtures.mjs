const vector = (x, y, z) => ({ x, y, z });
const atOrigin = { action: 'add', position: vector(0, 0, 0), rotation: vector(0, 0, 0) };
const base = {
  ...atOrigin, kind: 'box', label: 'Base', size: vector(60, 45, 6), position: vector(0, 0, 3),
};
const ribs = Array.from({ length: 10 }, (_, row) => ({
  ...atOrigin, kind: 'linearPattern', label: 'Rib row ' + (row + 1),
  position: vector(-27.5, -18 + 4 * row, 6.25), size: vector(2, 2, 1.5), step: vector(5, 0, 0), count: 12,
}));
const common = {
  engine: 'cadquery', layout: 'single', summary: 'A detailed one-piece test plaque.',
  needsReview: false, assumptions: [],
};
export const patterned = { ...common, name: 'Patterned plaque', operations: [base, ...ribs] };
export const detailed = {
  ...common, name: '121-operation plaque',
  operations: [base, ...ribs.flatMap(({ label, position, size, count, step }) =>
    Array.from({ length: count }, (_, index) => ({
      ...atOrigin, kind: 'box', label: label + ' item ' + (index + 1),
      position: { ...position, x: position.x + step.x * index }, size,
    })))],
};

export const largeRevision = {
  ...patterned, name: 'Detailed background revision',
  operations: [
    { ...base, size: vector(60, 80, 6) },
    ...Array.from({ length: 18 }, (_, row) => ({
      ...ribs[row % ribs.length], label: 'Detail row ' + (row + 1), position: vector(-27.5, -34 + 4 * row, 6.25),
    })),
  ],
};
