const v = (x, y, z) => ({ x, y, z });
const op = (kind, label, position, fields, action = 'add', rotation = [0, 0, 0]) => ({ kind, label, action, optional: false, position: v(...position), rotation: v(...rotation), ...fields });

// A stand-in for the saved Flight Board project: 36 operations, so the coffee cup becomes operation 37.
const face = 6;
export const flightBoard = {
  engine: 'cadquery', layout: 'single', name: 'Flight Board', summary: 'A cockpit activity board with gauges, dice and switches.', needsReview: true, assumptions: ['Overall size is estimated from the grid.'],
  operations: [
    op('box', 'Main board', [0, 0, 3], { size: v(200, 140, 6) }),
    op('box', 'Raised top rail', [0, 66, 7], { size: v(200, 8, 4) }),
    op('box', 'Raised bottom rail', [0, -66, 7], { size: v(200, 8, 4) }),
    ...[-70, -25, 25, 70].flatMap((x, index) => [
      op('cylinder', `Gauge ${index + 1} bezel`, [x, 38, face - 0.5], { radius: 18, height: 3 }),
      op('cylinder', `Gauge ${index + 1} dial recess`, [x, 38, face + 0.5], { radius: 15, height: 4 }, 'cut'),
      op('box', `Gauge ${index + 1} needle`, [x + 3, 41, face + 1], { size: v(12, 1.6, 2) }, 'add', [0, 0, 45]),
      op('cylinder', `Gauge ${index + 1} hub`, [x, 38, face - 0.5], { radius: 2.5, height: 3 }),
    ]),
    ...[-30, 0, 30].flatMap((x, index) => [
      op('box', `Die ${index + 1}`, [x, 4, face + 5], { size: v(16, 16, 12) }),
      op('sphere', `Die ${index + 1} pip`, [x, 4, face + 11.6], { radius: 1.8 }, 'cut'),
    ]),
    ...[-24, -8, 8, 24].map((x, index) => op('box', `Switch ${index + 1} base`, [x, -22, face + 1], { size: v(10, 6, 4) })),
    ...[-90, 90].flatMap(x => [-55, 55].map(y => op('cylinder', `Mounting hole ${x < 0 ? 'left' : 'right'} ${y < 0 ? 'bottom' : 'top'}`, [x, y, -1], { radius: 2.2, height: 12 }, 'cut'))),
    op('text', 'Title', [0, 60.5, face - 0.5], { text: 'FLIGHT 50', fontSize: 6, depth: 1.5 }),
    op('box', 'Throttle block', [-75, -5, face + 3], { size: v(22, 30, 8) }),
    op('box', 'Throttle slot', [-75, -5, face + 6], { size: v(5, 22, 6) }, 'cut'),
  ],
};

export const cases = {
  'flight-board': {
    previous: flightBoard, prototype: true, photoGridMm: 12.7, photo: 'flight-board.png',
    description: 'Cool that looks good. You didn’t include the coffee on the bottom left so make sure you include that and then I need you to design sliders essentially for the bottom part there I mean for the switches that are beneath the dice and then also include the images as well, so like the numbering the little lines of between basically everything that you can do here should be included',
  },
  mug: { description: 'A coffee mug about 90 mm tall with a gently tapered body, a rounded rim, 3 mm walls and a comfortable D shaped handle. Engrave a small mountain outline on the front.' },
  viaduct: { description: 'A railway viaduct for a model train layout, 200 mm long, 60 mm tall and 30 mm wide, with three round arches, tapered piers, a flat track bed on top and a low railing with evenly spaced posts along both sides.' },
  vase: { description: 'A curvy vase 140 mm tall that is narrow at the foot, wide in the belly, pinched at the neck and flared at the lip. Hollow, 2.4 mm walls. Put a ring of small teardrop holes around the neck.' },
  hook: { description: 'A headphone hook that screws to the underside of a desk. A flat plate 40 by 50 mm with two countersunk screw holes, and a smooth J shaped curved arm at least 12 mm thick with a small upturned lip so headphones do not slide off.' },
  stand: { description: 'A phone stand with a curved swooping back like a wave, a front lip to hold the phone, a cable slot through the lip, and a hollow arch underneath to save plastic. 75 mm wide.' },
  gear: { description: 'A 20 tooth gear knob, 50 mm across and 10 mm thick, with five rounded spokes, a 6 mm D shaped shaft hole, and a dome in the middle.' },
  sign: { description: 'A desk sign 120 by 50 mm with rounded corners that says CAL’S LAB, a line drawing of a steaming coffee cup on the left and a line drawing of a rocket on the right, and a thin raised border around the edge. It should stand up by itself.' },
};
