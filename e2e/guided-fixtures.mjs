// What a good answer looks like at each step of a guided project. A stand-in for ChatGPT in the browser checks.
import { aroundColor } from '../src/guided.js';

const at = (x, y, z) => ({ x, y, z });
const op = (kind, label, position, fields, { color = 1, action = 'add', rotation = at(0, 0, 0) } = {}) => ({ kind, label, action, optional: false, part: 1, color, position, rotation, ...fields });
const line = (...points) => ({ start: at(...points[0]), segments: points.slice(1).map(([x, y, z]) => ({ to: at(x, y, z), via: null })) });
const sketch = (name, summary, assumptions, operations) => ({
  engine: 'cadquery', layout: 'plate', name, summary, needsReview: true, assumptions, parts: [],
  colors: [{ name: 'Print', hex: '#e07b39' }, { name: 'Around it', hex: aroundColor }], operations,
});
const wall = op('box', 'Wall', at(0, 6, 40), { size: at(150, 12, 190) }, { color: 2 });

const hook = sketch('Wide hook', 'One wide hook on a back plate.', ['The hose loop is about 10 inches across.'], [
  op('roundedBox', 'Back plate', at(0, -3, 45), { size: at(70, 6, 110), radius: 8, edges: 'top' }),
  op('pipe', 'Hook left', at(-22, 0, 0), { path: { closed: false, ...line([0, -3, 60], [0, -40, 40], [0, -75, 45], [0, -85, 75]) }, radius: 7, cornerRadius: 0, smooth: true }),
  op('pipe', 'Hook right', at(22, 0, 0), { path: { closed: false, ...line([0, -3, 60], [0, -40, 40], [0, -75, 45], [0, -85, 75]) }, radius: 7, cornerRadius: 0, smooth: true }),
  op('pipe', 'Front bar', at(0, 0, 0), { path: { closed: false, ...line([-22, -84, 74], [22, -84, 74]) }, radius: 7, cornerRadius: 0, smooth: false }),
  op('cylinder', 'Top screw', at(0, 5, 88), { radius: 3, height: 20 }, { action: 'cut', rotation: at(90, 0, 0) }),
  wall,
]);
const saddle = sketch('Round saddle', 'A half drum that keeps the hose round.', ['The hose loop is about 10 inches across.'], [
  op('cylinder', 'Drum', at(0, 0, 40), { radius: 55, height: 80 }, { rotation: at(90, 0, 0) }),
  op('cylinder', 'Hollow', at(0, 1, 40), { radius: 50, height: 90 }, { action: 'cut', rotation: at(90, 0, 0) }),
  op('box', 'Open bottom', at(0, -40, -30), { size: at(130, 100, 100) }, { action: 'cut' }),
  op('box', 'Back plate', at(0, -3, 58), { size: at(110, 6, 76) }),
  op('box', 'Front lip', at(0, -80, 88), { size: at(60, 5, 26) }),
  wall,
]);
const shelf = sketch('Shelf clamp', 'A clamp that slides on the shelf edge.', ['The shelf is 3/4 inch thick.'], [
  op('box', 'Top jaw', at(0, -10, 84), { size: at(50, 60, 6) }),
  op('box', 'Front', at(0, -43, 68), { size: at(50, 6, 38) }),
  op('box', 'Lower jaw', at(0, -10, 58), { size: at(50, 60, 6) }),
  op('pipe', 'Loop', at(0, -10, 0), { path: { closed: false, ...line([0, 0, 58], [0, -12, 20], [0, -45, 5], [0, -72, 40]) }, radius: 7, cornerRadius: 0, smooth: true }),
  op('box', 'Shelf', at(0, 20, 71), { size: at(150, 118, 19) }, { color: 2 }),
]);

export const hoseRequest = 'I need something to hang my garden hose in the garage. It has to be strong.';
export const hoseMeasures = [
  { name: 'Stud width', ask: 'How wide is the wood it screws into?', how: 'Straight across the front, edge to edge.', guessMm: 38, fit: true, photo: 1, sure: true, from: { x: 20, y: 30 }, to: { x: 46, y: 30 } },
  { name: 'Coil size', ask: 'How big is the rolled-up hose?', how: 'Across the whole roll, at its widest.', guessMm: 260, fit: false, photo: 1, sure: true, from: { x: 58, y: 20 }, to: { x: 58, y: 88 } },
  { name: 'Hose thickness', ask: 'How thick is the hose itself?', how: 'Lay the tape across it.', guessMm: 19, fit: false, photo: 0, sure: false, from: { x: 0, y: 0 }, to: { x: 0, y: 0 } },
];
export const hoseIdeas = {
  reply: 'I’d go with the wide hook. It is quick to print and the hose lifts on and off with one hand.',
  options: [
    { title: 'Wide hook', how: 'A plate with two screws and a wide double hook. You drop the coiled hose over it.', better: 'Quickest to print and the hose comes off with one hand.', cost: 'The hose can get a flat spot if it hangs there for months.', view: 'front left', design: hook },
    { title: 'Round saddle', how: 'A half drum on the wall. The hose wraps around it like on a reel.', better: 'Keeps the hose round, so it never kinks.', cost: 'Takes the longest to print and sticks out about 3 inches.', view: 'front left', design: saddle },
    { title: 'Shelf clamp', how: 'A clamp that slides on the edge of your shelf with a hook below it.', better: 'No screws, and you can move it.', cost: 'Only works on a shelf that is 3/4 inch thick, and carries less.', view: 'front left', design: shelf },
  ],
};

/** The finished part behind the first idea, lying the way it prints. */
export const hoseHook = {
  engine: 'cadquery', layout: 'single', name: 'Hose hook', summary: 'A wide double hook on a plate with two screw holes.', needsReview: true, assumptions: ['The hose is about 3/4 in (19 mm) thick.'], colors: [], parts: [],
  operations: [
    { ...op('roundedBox', 'Back plate', at(0, 0, 4), { size: at(80, 110, 8), radius: 8, edges: 'vertical' }), color: 0 },
    ...[-24, 24].map(x => ({ ...op('pipe', x < 0 ? 'Left hook' : 'Right hook', at(x, 0, 0), { path: { closed: false, ...line([0, 10, 4], [0, -5, 40], [0, 0, 78], [0, 28, 88]) }, radius: 7, cornerRadius: 0, smooth: true }), color: 0 })),
    ...[-42, 42].map(y => ({ ...op('cylinder', y < 0 ? 'Lower screw hole' : 'Upper screw hole', at(0, y, -1), { radius: 2.6, height: 10 }, { action: 'cut' }), color: 0 })),
  ],
};
/** A clip that slides over the stud, in three widths. */
export const hoseFitTest = { check: 'Push each one onto the edge of the stud. Which one stays on without wobbling?', variants: [{ number: 1, name: 'Tight', roomMm: 0.1 }, { number: 2, name: 'Middle', roomMm: 0.25 }, { number: 3, name: 'Loose', roomMm: 0.4 }] };
export const hoseFitDesign = {
  engine: 'cadquery', layout: 'single', name: 'Hose hook fit test', summary: 'The clip of the hook in three widths.', needsReview: false, assumptions: [], colors: [], parts: hoseFitTest.variants.map(({ number, name }) => ({ name: `${number} ${name}`, color: 0 })),
  operations: hoseFitTest.variants.flatMap(({ number, roomMm }, index) => {
    const y = (index - 1) * 34;
    return [
      { ...op('box', `Clip ${number}`, at(0, y, 7), { size: at(50, 24, 14) }), part: number, color: 0 },
      { ...op('box', `Opening ${number}`, at(0, y - 6, 7), { size: at(38.1 + 2 * roomMm, 24, 16) }, { action: 'cut' }), part: number, color: 0 },
      { ...op('text', `Number ${number}`, at(0, y + 9, 13.7), { text: String(number), fontSize: 5.6, depth: 0.9, follow: false }), part: number, color: 0 },
    ];
  }),
};
