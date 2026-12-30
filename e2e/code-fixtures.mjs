// Design code of the kind the AI writes, for shapes the fixed set of operations cannot do.
const at = (x, y, z) => ({ x, y, z });
const base = { action: 'add', optional: false, part: 1, color: 0, position: at(0, 0, 0), rotation: at(0, 0, 0) };
/** The shape on a small foot, so it is also tried how it joins the rest of a part. */
export const withCode = (name, code, sizes) => ({
  engine: 'cadquery', layout: 'single', name: `Code ${name}`, summary: 'A shape written as code on a foot.', needsReview: false, assumptions: [], colors: [], parts: [],
  operations: [
    { ...base, kind: 'box', label: 'Foot', position: at(0, 0, 1.5), size: at(20, 20, 3) },
    { ...base, kind: 'code', label: name, position: at(0, 0, 2.5), sizes, code },
  ],
});
export const codeShapes = {
  clip: {
    sizes: [{ name: 'inside', label: 'Inside width', value: 30 }, { name: 'room', label: 'Room on each side', value: 0.2 }, { name: 'wall', label: 'Arm thickness', value: 2.4 }, { name: 'reach', label: 'Arm length', value: 24 }],
    size: [35.2, 20, 30.9],
    code: `half = inside / 2 + room
hook = 1.6
right = [(0, 0), (half + wall, 0), (half + wall, reach + 4), (half + wall * 0.4, reach + 4), (half - hook, reach + 0.6), (half, reach - 1), (half, 4), (0, 4)]
side = cq.Workplane("XZ").polyline(right).close().extrude(8, both=True)
result = side.union(side.mirror("YZ"))
result = result.edges("|Y").edges("<Z").fillet(1.2)`,
  },
  gear: {
    sizes: [{ name: 'teeth', label: 'Number of teeth', value: 18 }, { name: 'module', label: 'Tooth size', value: 2 }, { name: 'thick', label: 'Thickness', value: 8 }, { name: 'bore', label: 'Hole', value: 5.2 }],
    size: [40, 40, 10.5],
    code: `import math
count = int(teeth)
pitch = module * count / 2
base = pitch * math.cos(math.radians(20))
outer, root = pitch + module, pitch - 1.25 * module

def involute(radius):
    turn = math.sqrt(max(0, (radius / base) ** 2 - 1))
    return turn - math.atan(turn)

half = math.pi / (2 * count) + involute(pitch)
points = []
for tooth in range(count):
    middle = 2 * math.pi * tooth / count
    radii = [max(base, root) + (outer - max(base, root)) * step / 5 for step in range(6)]
    left = [(root, half)] + [(r, half - involute(r)) for r in radii]
    for r, angle in [(r, -a) for r, a in left] + list(reversed(left)):
        points.append((r * math.cos(middle + angle), r * math.sin(middle + angle)))
result = cq.Workplane("XY").polyline(points).close().extrude(thick)
result = result.faces(">Z").workplane().hole(bore, thick - 1)`,
  },
  shell: {
    sizes: [{ name: 'height', label: 'Height', value: 60 }, { name: 'width', label: 'Width', value: 44 }, { name: 'wall', label: 'Wall', value: 2 }],
    size: [44.7, 36.6, 62.5],
    code: `import math
def ring(level, scale, less):
    points = []
    for step in range(12):
        angle = math.radians(step * 30)
        radius = (width / 2 * scale - less) * (1 + 0.08 * math.cos(3 * angle))
        points.append(cq.Vector(radius * math.cos(angle), radius * 0.8 * math.sin(angle), level))
    return cq.Wire.assembleEdges([cq.Edge.makeSpline(points, periodic=True)])
def body(less, floor, top):
    return cq.Solid.makeLoft([ring(floor, 0.7, less), ring(height * 0.4, 1.0, less), ring(height * 0.75, 0.85, less), ring(top, 0.95, less)])
result = body(0, 0, height).cut(body(wall, wall, height + 1))`,
  },
  honeycomb: {
    sizes: [{ name: 'side', label: 'Panel size', value: 60 }, { name: 'cell', label: 'Opening', value: 8 }, { name: 'web', label: 'Wall between', value: 1.6 }, { name: 'thick', label: 'Thickness', value: 4 }],
    size: [60, 60, 6.5],
    code: `import math
plate = cq.Workplane("XY").box(side, side, thick, centered=(True, True, False))
step = cell + web
rows = int((side - 12) / (step * math.sqrt(3) / 2)) // 2
columns = int((side - 12) / step) // 2
spots = [((x + (0.5 if y % 2 else 0)) * step, y * step * math.sqrt(3) / 2) for y in range(-rows, rows + 1) for x in range(-columns, columns + 1)]
spots = [(x, y) for x, y in spots if abs(x) < side / 2 - 6 - cell / 2 and abs(y) < side / 2 - 6 - cell / 2 and not (abs(x) < 16 and abs(y) < 16)]
holes = cq.Workplane("XY").pushPoints(spots).polygon(6, cell / math.cos(math.pi / 6)).extrude(thick * 3, both=True)
result = plate.cut(holes)`,
  },
};
