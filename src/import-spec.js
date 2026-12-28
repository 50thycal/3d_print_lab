// A design that starts from an uploaded 3D file. The file is operation 1, and everything after it changes that file.

const number = { type: 'number' };
const text = { type: 'string' };
const vector = { type: 'object', additionalProperties: false, required: ['x', 'y', 'z'], properties: { x: number, y: number, z: number } };
const axis = { type: 'string', enum: ['x', 'y', 'z'] };
const whole = {
  resize: { factor: vector },
  turn: { rotation: vector },
  mirror: { axis },
  stretch: { axis, at: number, amount: number },
  split: { axis, at: number, amount: number },
};

export const wholeKinds = Object.keys(whole);
export const modelFormats = ['stl', '3mf', 'obj', 'step', 'zip'];
export const isImported = design => design?.engine === 'cadquery' && design.operations?.[0]?.kind === 'import';

/** Which file a design starts from, and whether it is still exactly that file. */
export function uploadOf(design) {
  if (!isImported(design)) return null;
  const [{ source, objects = null, scale = 1 }] = design.operations;
  return { source, objects, unchanged: design.operations.length === 1 && scale === 1 };
}

/** The part of a download link that lets an upload keep its print settings. painted: somebody chose the colors in PrintLab. */
export function uploadQuery(design, painted) {
  const upload = uploadOf(design);
  if (!upload) return '';
  return `&source=${upload.source}${upload.objects ? '&objects=' + upload.objects.join() : ''}${upload.unchanged ? '&unchanged=1' : ''}${painted ? '&painted=1' : ''}`;
}

export const importDefinitions = Object.fromEntries(Object.entries(whole).map(([kind, fields]) => {
  const properties = { kind: { type: 'string', enum: [kind] }, label: text, ...fields };
  return [kind, { type: 'object', additionalProperties: false, required: Object.keys(properties), properties }];
}));

const still = { x: 0, y: 0, z: 0 };
const range = (value, min, max, field) => {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${field} must be a number between ${min} and ${max}.`);
  return value;
};
const xyz = (value, min, max, field) => Object.fromEntries(['x', 'y', 'z'].map(name => [name, range(value?.[name], min, max, field + '.' + name)]));
const line = (value, max) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '';

/** Read the uploaded file's own operation, or one that changes the whole model. */
export function readImportOperation(operation, index) {
  const { kind } = operation;
  const label = line(operation.label, 70) || (kind === 'import' ? 'Uploaded model' : kind);
  const result = { kind, action: 'add', label, position: { ...still }, rotation: { ...still } };
  try {
    if (kind === 'import') {
      if (index) throw new Error('Only the first operation can be an uploaded file.');
      if (!/^[a-f0-9]{64}$/.test(operation.source) || !modelFormats.includes(operation.format)) throw new Error('The uploaded file is not recognised.');
      const { objects } = operation;
      if (objects !== undefined && (!Array.isArray(objects) || !objects.length || objects.length > 500 || objects.some(value => !Number.isInteger(value) || value < 0 || value > 5000))) throw new Error('Choose at least one part of the file.');
      return { ...result, source: operation.source, format: operation.format, file: line(operation.file, 120) || label,
        scale: operation.scale === undefined ? 1 : range(operation.scale, 0.0001, 10_000, 'scale'), ...(objects && { objects: [...objects] }) };
    }
    if (!index) throw new Error('Start from the uploaded file.');
    if (kind === 'resize') return { ...result, factor: xyz(operation.factor, 0.01, 100, 'factor') };
    if (kind === 'turn') return { ...result, rotation: xyz(operation.rotation, -360, 360, 'rotation') };
    if (!axis.enum.includes(operation.axis)) throw new Error('Choose axis x, y or z.');
    if (kind === 'mirror') return { ...result, axis: operation.axis };
    const amount = range(operation.amount, kind === 'split' ? 0.2 : -500, 500, 'amount');
    if (Math.abs(amount) < 0.05) throw new Error('The amount must be at least 0.05 mm.');
    return { ...result, axis: operation.axis, at: range(operation.at, -500, 500, 'at'), amount };
  } catch (error) {
    throw new Error(`Operation ${index + 1} “${label}” (${kind}): ${error.message}`);
  }
}

/** The measured facts and the ruled picture of the model as it is before the change. */
export function readGuide(value) {
  if (value == null) return null;
  const { picture, facts } = value;
  if (typeof picture !== 'string' || picture.length > 1_400_000 || !/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i.test(picture)) return null;
  return { picture, facts: Array.isArray(facts) ? facts.filter(item => typeof item === 'string').slice(0, 90).map(item => item.slice(0, 1600)) : [] };
}

export const importInstructions = `This model starts from a 3D file the user uploaded. Operation 1, kind import, is that file. You cannot see how it was made, and you must not redraw, replace or remove it. Change it with further operations, and leave everything the user did not mention exactly as it is. When currentDesign lists colors, the file came with them: to change a shade send the whole list with the same number of entries, never add or remove one, and say in reply that new material gets the main color.
measuredModel lists what was measured on the model as it is now: its size, its flat faces, its round holes and posts, and a coarse map of its surface. The first image is that same model from the top, front and right side, then the bottom, the back and one corner. The rulers and dotted lines show the design's own coordinates in millimetres. Read positions from the measurements first, and from the rulers for anything not listed. Note that the view from the back has X running the other way, and that the view from the bottom has -Y at its top edge. This picture is not one of the user's photos: any photos come after it, and photo numbers count only those.
When markedSpots is given, each spot is on the surface of the model as it is now, in the same coordinates as measuredModel. Match it to the measured face, hole or edge there before you change anything.
Name in the plan which measured face, hole or edge each change refers to. "Front" is the side facing -Y and "right" is +X, unless the picture clearly shows that the object faces another way.
These measurements and rulers are everything there is, for you and for the user. The file itself is never sent to you, and its exact slopes and heights are not needed for a first try. After every try the CAD kernel measures exactly what was added and removed and where, a picture shows it, and you correct what is off in the next round. So when it is clear what to change, always return the change with your best reading. Never decline, and never tell the user, because you lack the mesh or an exact number. Where the surface that should stay is not listed, stop a cut 0.1 to 0.3 mm short of it rather than below it. Set design to null only to ask for a choice that is the user's to make, or when no operation here can do it.
To change part of the shape:
- Add material with any add operation. Sink it at least 0.6 mm into the model, more on a sloped or curved surface.
- Remove material or a whole feature with cut operations that cover that feature and nothing else. Stop the cut exactly at the surface that should stay.
- Make a hole bigger with a wider cut on the same axis. Make it smaller, move it or close it by adding a plug of the hole's diameter plus 0.4 mm and exactly its length, then cutting the new hole.
- Replace a part by cutting the old one away, then adding the new one, overlapping what is left.
- Lettering and drawings on a surface that is not flat, or that you are unsure about, always use follow true, with the drawing plane outside the model.
To change the whole model, five more operations are available. Each works on everything before it in the list, and later operations use the new coordinates:
- resize: factor for x, y and z. Use the same factor three times to scale evenly. The middle of the bottom stays where it is. Screw holes and clearances are scaled too, so for a longer or wider part prefer stretch. When the user gives a size for the whole model (such as “make it 100 mm wide” for a figure, a toy or anything stretch would spoil), always resize it evenly to that size, as the last operation, with factor = wanted size / measured size. “Leave the rest as it is” then means its shape, not its millimetres: do the resize anyway and say in reply how much bigger or smaller the holes and gaps became.
- stretch: lengthens the model by amount at the plane axis = at, by repeating the outline found there. A negative amount takes that much out, from at towards the positive side. Choose a plane where the shape is plain and nothing like a hole, letter or curve is cut. Everything on the positive side moves. To make a hole pattern or an opening wider, stretch between the features.
- turn: rotates by Euler degrees about the middle and sets it back on the same height, for example to lay it on another side for printing.
- mirror: flips left and right along one axis.
- split: cuts at axis = at and moves the positive side away, leaving a gap of amount, to print a big model in pieces. Split along z also sets the upper piece down on the bed, on its cut face, to the right of the lower one. Use layout plate with it. Add pegs or holes for joining only when asked.
For now an uploaded model is printed in one color: colors and parts are null, every operation has part 1 and color 0, and the part and color rules for new designs do not apply. If the user asks for colors on it, do the rest and say in reply that PrintLab can color only models it built itself.
Keep layout as it is unless the user wants separate pieces. A file that already has several pieces may keep them.
If the user asks for something this cannot do well, such as changing the pose of a figure or restyling an organic surface, do the part that can be done and say plainly in reply what cannot. In assumptions list only sizes you had to guess for the new parts. Set needsReview true only if you guessed a size that has to fit something. In reply say what changed and that the rest of the file is untouched.`;

/** The first answer about an uploaded file changed nothing, though the plan had found what to change. */
export const firstTryIssue = said => `Last response: it changed nothing and said: “${said.trim().replace(/\s+/g, ' ').slice(0, 420)}” The plan is clear enough to try. Return the change now with your best reading of the measurements and rulers. The result is measured and you can correct it in the next round. Only if the user has to choose something first, or no operation can do it, set design to null and say that in under 40 words.`;

export const importPlanNote = 'In requirements, add one statement that everything else in the uploaded model is unchanged.';

export const importReviewNote = `This model was made from a 3D file the user uploaded. In the first image, surfaces that are new in this version are blue and everything else is green. The blue only marks what changed and is not a color of the part. The second image is the model before this change, with rulers. It is not one of the user's photos. builtModel.change was measured: it says how much material was added and removed, and exactly where. Use it to check that each change is in the right place and has the right size, and that nothing else changed. If material was added or removed somewhere the user did not ask about, or a cut damaged a neighbouring feature, the statement that the rest is unchanged is wrong, so say where. A color the user asked for is unseen, because an uploaded model has one color for now. Do not fail an item over the style or quality of the uploaded file itself.`;

const size = value => String(Number(value.toFixed(2)));
/** One line for the list of features. */
export function describeImportStep(operation) {
  const { kind, axis: along, amount } = operation;
  const direction = along?.toUpperCase();
  if (kind === 'import') return `Your file · ${operation.file}${operation.scale === 1 ? '' : ` · scaled ${size(operation.scale)}×`}`;
  if (kind === 'resize') {
    const { x, y, z } = operation.factor;
    return x === y && y === z ? `Whole model · ${size(x * 100)}%` : `Whole model · X ${size(x * 100)}%, Y ${size(y * 100)}%, Z ${size(z * 100)}%`;
  }
  if (kind === 'turn') return 'Whole model · turned';
  if (kind === 'mirror') return `Whole model · mirrored along ${direction}`;
  if (kind === 'split') return `Whole model · split across ${direction}`;
  if (kind === 'stretch') return `Whole model · ${size(Math.abs(amount))} mm ${amount > 0 ? 'longer' : 'shorter'} along ${direction}`;
  return null;
}

/** The operations whose own coordinates still say where they are on the finished model. */
export function placedOperations(design) {
  const operations = design?.operations ?? design?.features ?? [];
  return isImported(design) ? operations.slice(Math.max(...operations.map(({ kind }, index) => kind === 'import' || wholeKinds.includes(kind) ? index : 0)) + 1) : operations;
}
