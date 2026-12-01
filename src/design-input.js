import { readChatHistory, validateDesign } from './spec.js';

export function readDesignInput(body) {
  const { description = '', measurement = '', image = null, previous = null, conversation = [], model = null } = body ?? {};
  if (typeof description !== 'string' || description.length > 4000 ||
      typeof measurement !== 'string' || measurement.length > 500 ||
      (!description.trim() && !measurement.trim() && !image)) {
    throw new Error('Add a description or a reference photo. The description can be up to 4,000 characters.');
  }
  if (image !== null && (typeof image !== 'string' || image.length > 2_800_000 ||
      !/^data:image\/(jpeg|png|webp);base64,[a-z0-9+/]+={0,2}$/i.test(image))) {
    throw new Error('Choose a JPEG, PNG, or WebP reference photo under 2 MB.');
  }
  if (model !== null && (typeof model !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(model))) {
    throw new Error('Choose a valid model in AI settings.');
  }
  const history = readChatHistory(conversation);
  try {
    return { description, measurement, image, previous: previous ? validateDesign(previous) : null, conversation: history, model };
  } catch {
    throw new Error('The existing design could not be read. Start a new design or load another revision.');
  }
}
