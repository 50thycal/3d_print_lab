import { readMarks } from './marks.js';
import { readRequirements, maxPhotoPayload, maxReferencePhotos, referencePhotos, readChatHistory, readDimensionChecks, readModelId, referenceGridMm, validateDesign } from './spec.js';
import { readGuide } from './import-spec.js';
import { knownSizes, readApproved, readFitTest, readMeasures } from './guided.js';

export function readDesignInput(body) {
  const { description = '', measurement = '', image = null, previous = null, conversation = [], model = null, photoGrid = false, photoGridMm = null, repair = null, stage = null, prototype = false, advanced = false, plan = null, effort = null, render = null, built = null, requirements = [], escalate = false, marks = [], guide = null, goal = null, measures = null, ruled: ruledPhotos = null, approved = null, approvedSketch = null, approvedPicture = null, fitting = null, fitResult = null, earlierIdeas = null, sketchFaults = null, drawnIdeas = null } = body ?? {};
  const { images } = body ?? {};
  const photos = referencePhotos({ images, image });
  if (images === null || !Array.isArray(photos) || photos.length > maxReferencePhotos) {
    throw new Error(`Choose up to ${maxReferencePhotos} reference photos.`);
  }
  if ((images === undefined && image !== null && typeof image !== 'string' && !Array.isArray(image)) ||
      photos.some(photo => typeof photo !== 'string' || photo.length > maxPhotoPayload ||
      !/^data:image\/(jpeg|png|webp);base64,[a-z0-9+/]+={0,2}$/i.test(photo)) ||
      photos.reduce((size, photo) => size + photo.length, 0) > maxPhotoPayload) {
    throw new Error('Choose JPEG, PNG, or WebP photos under 2 MB combined after compression.');
  }
  if (typeof description !== 'string' || description.length > 4000 ||
      typeof measurement !== 'string' || measurement.length > 500 ||
      (!description.trim() && !measurement.trim() && !photos.length)) {
    throw new Error('Add a description or a reference photo. The description can be up to 4,000 characters.');
  }
  const spots = readMarks(marks, photos.length);
  if (model !== null && !readModelId(model)) {
    throw new Error('Choose a valid model in Settings.');
  }
  if (stage !== null && !['discuss', 'measure', 'options', 'plan', 'build', 'review'].includes(stage)) throw new Error('Unknown design stage.');
  if (plan !== null && (typeof plan !== 'string' || !plan.trim() || plan.length > 2000)) throw new Error('Invalid CAD plan.');
  if (effort !== null && !['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)) throw new Error('Invalid reasoning effort.');
  const grid = photos.length ? referenceGridMm(photoGrid, photoGridMm) : null;
  if (photos.length && photoGridMm !== null && grid === null) throw new Error('Grid spacing must be between 0.1 and 500 mm.');
  const history = readChatHistory(conversation);
  if (repair !== null && (!Array.isArray(repair?.issues) || repair.issues.length < 1 || repair.issues.length > 24 ||
      repair.issues.some(issue => typeof issue !== 'string' || !issue.trim() || issue.length > 900))) {
    throw new Error('Could not read the failed dimension checks.');
  }
  if (stage === 'review' && (typeof render !== 'string' || render.length > 1_400_000 ||
      !/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i.test(render))) throw new Error('The model picture could not be read.');
  const short = (list, count, max) => Array.isArray(list) ? list.slice(0, count).map(item => Object.fromEntries(Object.entries(item ?? {}).slice(0, 6).map(([key, value]) => [key, String(value).slice(0, max)]))) : null;
  const idea = readApproved(approved);
  const isPhoto = photo => typeof photo === 'string' && photo.length < 1_000_000 && /^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(photo);
  const sizes = knownSizes(readMeasures(measures));
  const steps = {
    ...(sizes.length && { measures: readMeasures(measures), sizes }),
    ...(stage === 'measure' && Array.isArray(ruledPhotos) && ruledPhotos.length === photos.length && ruledPhotos.every(isPhoto) && { ruled: ruledPhotos }),
    ...(typeof goal === 'string' && goal.trim() && { goal: goal.slice(0, 4000) }),
    ...(idea && { approved: idea }),
    ...(['build', 'review'].includes(stage) && fitting && { fitting: readFitTest(fitting) ?? {} }),
    ...(fitResult && Number.isFinite(fitResult.room) && { fitResult: { name: String(fitResult.name).slice(0, 30), room: fitResult.room, ...(typeof fitResult.note === 'string' && { note: fitResult.note.slice(0, 600) }) } }),
    ...(idea && approvedSketch && { approvedSketch: validateDesign(approvedSketch) }),
    ...(idea && typeof approvedPicture === 'string' && approvedPicture.length < 1_400_000 && /^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i.test(approvedPicture) && { approvedPicture }),
    ...(earlierIdeas && { earlierIdeas: short(earlierIdeas, 6, 400) }), ...(sketchFaults && { sketchFaults: short(sketchFaults, 3, 600) }), ...(drawnIdeas && { drawnIdeas: short(drawnIdeas, 3, 400) }),
  };
  try {
    const reviewInput = stage === 'review' && {
      render, built: { dimensions: built.dimensions.map(Number), ...(Array.isArray(built.partDimensions) && { partDimensions: built.partDimensions.slice(0, 12).map(size => size.map(Number)) }), views: (built.views ?? []).slice(0, 40).map(view => String(view).slice(0, 80)), ...(Array.isArray(built.change) && { change: built.change.slice(0, 12).map(item => String(item).slice(0, 1600)) }), design: validateDesign(built.design) },
    };
    const repairInput = repair && {
      candidate: repair.candidate ? validateDesign(repair.candidate) : null,
      issues: repair.issues,
      checks: readDimensionChecks(repair.checks),
    };
    const ruled = readGuide(guide);
    return { description, measurement, images: photos, ...(ruled && { guide: ruled }), previous: previous ? validateDesign(previous) : null, conversation: history, model, photoGridMm: grid, repair: repairInput, stage, prototype: prototype === true, advanced: advanced === true, plan, effort, requirements: readRequirements(requirements), ...(spots.length && { marks: spots }), ...(escalate === true && { escalate: true }), ...steps, ...reviewInput };
  } catch {
    throw new Error('The existing design could not be read. Start a new design or load another revision.');
  }
}
