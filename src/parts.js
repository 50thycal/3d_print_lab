// Separate parts and colors of one design.
// A design without them stays exactly as it always was: one part in the color picked in the preview.

export const maxParts = 12;
export const maxColors = 16;
export const partColor = /^#[\da-f]{6}$/i;

const clean = (value, max) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '';
const whole = value => Number.isInteger(value) ? value : 0;

/**
 * Work out the parts and colors of a design and number them without gaps.
 * Operations carry part (from 1) and color (from 1, or 0 for the color of their part).
 * Returns null for a plain design, so nothing about it changes.
 */
export function readParts(value, operations) {
  const colors = (Array.isArray(value?.colors) ? value.colors : []).slice(0, maxColors).map((color, index) => ({
    name: clean(color?.name, 30) || `Color ${index + 1}`,
    hex: partColor.test(color?.hex) ? color.hex.toLowerCase() : null,
  }));
  if (colors.some(color => !color.hex)) throw new Error('Give every color a hex value such as #ff0000.');
  const parts = (Array.isArray(value?.parts) ? value.parts : []).slice(0, maxParts).map((part, index) => ({
    name: clean(part?.name, 40) || `Part ${index + 1}`,
    color: whole(part?.color) >= 1 && part.color <= colors.length ? part.color : 1,
  }));
  if (!colors.length && parts.length < 2) return null;
  if (!parts.length) parts.push({ name: clean(value.name, 40) || 'Part 1', color: 1 });

  const placed = operations.map(operation => {
    const part = operation.part ?? 1;
    const own = parts[part - 1].color;
    return { part, color: operation.action === 'cut' ? null : operation.color || own };
  });
  // Only what is really used gets a filament or a place on the plate.
  const usedParts = parts.map((_, index) => index + 1).filter(number => placed.some(item => item.part === number));
  const usedColors = colors.map((_, index) => index + 1).filter(number => placed.some(item => item.color === number));
  if (usedParts.length < 2 && usedColors.length < 2 && !colors.length) return null;
  const partNumber = number => usedParts.indexOf(number) + 1;
  const colorNumber = number => usedColors.indexOf(number) + 1;
  const own = usedParts.map(number => usedColors.includes(parts[number - 1].color) ? parts[number - 1].color
    : placed.find(item => item.part === number && item.color)?.color);
  return {
    colors: usedColors.map(number => colors[number - 1]),
    parts: usedParts.map((number, index) => ({ name: parts[number - 1].name, color: colorNumber(own[index]) || 1 })),
    operations: operations.map((operation, index) => {
      const { part: _part, color: _color, ...rest } = operation;
      const { part, color } = placed[index];
      const number = partNumber(part);
      // An operation in the color of its part says nothing, so recoloring the part takes it along.
      return { ...rest, ...(usedParts.length > 1 && { part: number }), ...(color && usedColors.length && color !== own[number - 1] && { color: colorNumber(color) }) };
    }),
  };
}

/** An uploaded file is one part. Its colors come from the file and can be changed, but not added or removed. */
export function readUploadColors(value) {
  if (!Array.isArray(value?.colors) || value.colors.length < 2 || value.colors.length > maxColors) return null;
  const colors = value.colors.map((color, index) => ({ name: clean(color?.name, 30) || `Color ${index + 1}`, hex: partColor.test(color?.hex) ? color.hex.toLowerCase() : null }));
  if (colors.some(color => !color.hex)) throw new Error('Give every color a hex value such as #ff0000.');
  return { colors, parts: [{ name: clean(value.name, 40) || 'Part 1', color: 1 }] };
}

const known = { White: 'ffffff', Black: '000000', Gray: '808080', Silver: 'c0c0c0', Red: 'e02020', Orange: 'f08020', Yellow: 'f5d020', Green: '2e9e40', Blue: '2060d0', 'Light blue': '80c0f0', Purple: '8030b0', Pink: 'f080b0', Brown: '704020', Cream: 'f0d8b8', Tan: 'd0a878', Teal: '209090' };
const channels = hex => [0, 2, 4].map(at => parseInt(hex.slice(at, at + 2), 16));
/** Everyday names for hex colors, each used once. */
export function nameColors(list) {
  const used = new Map();
  return list.map(hex => {
    const own = channels(hex.slice(1));
    const distance = name => channels(known[name]).reduce((sum, value, index) => sum + (value - own[index]) ** 2, 0);
    const name = Object.keys(known).reduce((best, next) => distance(next) < distance(best) ? next : best);
    used.set(name, (used.get(name) ?? 0) + 1);
    return { name: used.get(name) > 1 ? `${name} ${used.get(name)}` : name, hex };
  });
}

export const partOf = operation => operation?.part ?? 1;
/** The color number of an operation, from 1. A cut has none. */
export const colorOf = (design, operation) => operation.action === 'cut' ? null : operation.color ?? design.parts?.[partOf(operation) - 1]?.color ?? 1;
export const partCount = design => design?.parts?.length ?? 1;
export const isColored = design => Boolean(design?.colors?.length);

/** Colors as they travel in a download link: hex and name of each, in order. Always at least one. */
export const writePalette = colors => JSON.stringify(colors.map(({ name, hex }) => [hex, name]));
export function readPalette(value) {
  let list = [];
  try { list = JSON.parse(value ?? '[]'); } catch { /* The usual color is used. */ }
  const colors = (Array.isArray(list) ? list : []).slice(0, maxColors).flatMap(([hex, name] = []) => partColor.test(hex) ? [{ hex: hex.toLowerCase(), name: clean(name, 30) || 'Color' }] : []);
  return colors.length ? colors : [{ hex: '#bedb59', name: 'Color' }];
}

/** The same shape in other colors is the same file, so changing a color never needs a rebuild. */
export function shapeOnly(design) {
  if (!isColored(design)) return design;
  return { ...design, colors: design.colors.length };
}

export const partsInstructions = `PARTS AND COLORS. The user prints on a Bambu Lab X2D with an AMS, which prints several filament colors in one go. Its bed is 256 x 256 mm and it prints up to 256 mm tall.
- colors lists every filament color as a name and a hex value, such as White #ffffff. Use the colors the user names. With a logo or photo, pick the few solid colors that carry it. Stay at 4 or fewer unless the user asks for more, because one AMS holds 4. When no color matters, use an empty list.
- parts lists the separately printed pieces as a name and a color number, counted from 1 in colors. The color is what the piece is made of. Use one part for one connected object and several when the user asks for several pieces, when pieces must move, open or be swapped, or when an object is too big for the bed. Never split an object that prints well in one piece.
- Every operation has a part number, counted from 1 in parts, and a color number. color 0 means the color of its part. A cut has color 0. An operation in the color of its part has color 0 or that color's own number. In currentDesign a missing part is 1 and a missing color is 0. For a repeat or an assembly, set part and color on the whole, not on its members.
- Each part has its own coordinates. Build it around its own origin, lying the way it should be printed, with its largest flat side down. Never stand it on a point or a rounded end, because the slicer refuses a part without a first layer: turn a pointed object onto its wide end, or lay it down. Do not leave room for other parts: the app places the parts side by side. Each part must be one connected solid whose first operation is an add.
- Where operations of a part overlap, the later one decides the color. So make a body first, then the lettering, stripes or logo shapes in their own color.
- To color something without changing the shape, use action paint with any operation. It gives the material inside that shape its color and adds and removes nothing, so the surface stays smooth. This is the way for a printed-on look: words, stripes and logos that are flush, level, smooth or part of the surface. Paint 0.8 to 1.2 mm deep: on a face at height H use depth 1.5 and position z = H-1. On a curved surface use extrude, text or stroke with follow true and a depth of 0.8 to 1, placed in front of the surface as usual, and the color goes that deep into it. Paint works only when colors are listed. Build a logo from its largest colored area to its smallest, and paint the body's own color last where the logo has gaps that a simple outline cannot leave out.
- A part may lie with its show side down, such as a lid with a lip, and a flush face prints smoothest there. Everything drawn on an underside needs rotation (180, 0, 0), or it comes out mirrored: +Z then points down, so flush words on a face at height 0 use depth 1.5 and position z = 1. Say in reply that they are on the underside and that Turn over in the preview shows them.
- For raised colored details use action add, sunk 0.4 mm into the body and at least 0.6 mm proud of it. Raise details only when the user wants to feel them. When the user gives no wish, prefer paint for logos and for text in another color.
- A color that never reaches the surface is an error. Colored details on a flat top face print best, because the printer then changes filament in only a few layers. Around an upright round body every layer changes filament, so say in reply that it prints slower and uses a bigger purge tower. Keep colored lines and letter strokes at least 0.8 mm wide.
- On a plate with several colors the printer also builds a tower, which takes a strip of about 65 mm along one side of the bed. So keep a part in several colors, or in a set of several colors, under 185 mm in at least one direction, or split it.
- Parts that go together need room: 0.2 mm on each side for a press fit, 0.3 to 0.4 mm for a sliding fit. Give both parts the matching sizes and check the numbers against each other. For a part that is too big, cut it into pieces under 240 mm with pins and holes or a tongue and groove, and say so in reply.
- layout is always single. Keep plate only in a design that already uses it.
- In a revision, colors and parts are null to keep them. Send a whole new list to change them, keep the numbers of the existing entries and put new ones at the end. To recolor something everywhere, change its hex. To remove a part, remove all its operations.`;
