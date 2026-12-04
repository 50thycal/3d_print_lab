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

const mugVector = (x, y, z) => ({ x, y, z });
const mugOperation = (kind, label, action, position, dimensions, rotation = [0, 0, 0]) => ({
  kind, label, action, position: mugVector(...position), ...dimensions, rotation: mugVector(...rotation),
});

export const birthdayMug = {
  engine: 'cadquery', layout: 'single', name: 'Birthday mug lettering test',
  summary: 'A two-line raised inscription on an integrated plaque.', needsReview: true, assumptions: [],
  operations: [
    mugOperation('cylinder', 'Mug body', 'add', [0, 0, 0], { radius: 39, height: 78 }),
    mugOperation('box', 'Lettering plaque', 'add', [0, -35, 40], { size: mugVector(63, 12, 26) }),
    mugOperation('cylinder', 'Handle stock', 'add', [52, 4, 41], { radius: 17, height: 8 }, [90, 0, 0]),
    mugOperation('cylinder', 'Handle opening', 'cut', [52, 8, 41], { radius: 11, height: 16 }, [90, 0, 0]),
    mugOperation('cylinder', 'Hollow bowl', 'cut', [0, 0, 4], { radius: 35, height: 78 }),
    mugOperation('text', 'Inscription line one', 'add', [0, -40.5, 44], { text: 'I don’t know', fontSize: 7.5, depth: 1.2 }, [90, 0, 0]),
    mugOperation('text', 'Inscription line two', 'add', [0, -40.5, 35], { text: 'happy birthday', fontSize: 7, depth: 1.2 }, [90, 0, 0]),
  ],
};

export const train = {
  ...common, name: 'Test train',
  operations: [
    mugOperation('box', 'Spine', 'add', [87.5, 0, 3], { size: vector(175, 6, 4) }),
    mugOperation('assemblyPattern', 'Cars', 'add', [0, 0, 0], {
      count: 5, pitch: 40, lengthScale: 1,
      members: [
        mugOperation('box', 'Car body', 'add', [0, 0, 10], { size: vector(36, 16, 12) }),
        mugOperation('box', 'Roof', 'add', [0, 0, 16], { size: vector(34, 15, 4) }),
        mugOperation('box', 'Windows', 'cut', [0, 0, 12], { size: vector(17, 19, 3) }),
        mugOperation('cylinder', 'Roof vent', 'add', [8, 0, 17], { radius: 3, height: 3 }),
      ],
    }),
  ],
};
export const trainRevision = {
  engine: 'cad-patch', layout: null, summary: 'Longer cars.', needsReview: false, assumptions: [],
  edits: [{ action: 'setAssembly', operationIndex: 2, pitch: 46, lengthScale: 1.2, count: null }],
};

const houseBody = mugOperation('box', 'Walls', 'add', [0, 0, 13], { size: vector(40, 32, 26) });
const houseRoof = mugOperation('gableRoof', 'Main gable roof', 'add', [0, 0, 25.5], { width: 44, depth: 36, rise: 12 });
export const houseModel = {
  ...common, name: 'Gable House',
  summary: 'A house with a continuous roof and an inset door.',
  operations: [
    houseBody,
    mugOperation('box', 'Door recess', 'cut', [0, -16, 6], { size: vector(9, 3, 12) }),
    houseRoof,
  ],
};
export const houseWithRoofPattern = {
  ...houseModel,
  operations: [
    ...houseModel.operations.slice(0, 2),
    mugOperation('assemblyPattern', houseRoof.label, 'add', [0, 0, 25.5], {
      count: 2, pitch: 12, lengthScale: 1,
      members: [mugOperation('box', 'Roof section', 'add', [0, 0, 6], { size: vector(24, 36, 12) })],
    }),
  ],
};

export const houseWithWindowTrim = {
  ...houseModel,
  operations: [
    ...houseModel.operations,
    mugOperation('linearPattern', 'Paired front window trim', 'add', [6, -16.5, 17], {
      size: vector(12, 2, 9), step: vector(-10, 0, 0), count: 2,
    }),
  ],
};
