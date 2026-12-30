import { markLines } from './marks.js';
import { referencePhotos } from './spec.js';

export function userMessage(input, buildId) {
  const photoCount = input.photoCount ?? referencePhotos(input).length;
  // A choice says everything in one line. The photos were sent with an earlier message.
  if (input.approved) return { role: 'user', text: input.description.slice(0, 4600), ...(buildId && { buildId }) };
  const attachment = photoCount > 1 ? `${photoCount} reference photos attached.` : 'Reference photo attached.';
  const grid = input.photoGridMm && `Photo 1 is on a ${input.photoGridMm} mm square grid.`;
  return {
    role: 'user',
    text: [
      input.description,
      input.marks?.length && markLines(input.marks).join('\n'),
      input.measurement && 'Measurements: ' + input.measurement,
      photoCount > 0 && [attachment, grid].filter(Boolean).join(' '),
    ].filter(Boolean).join('\n').slice(0, 4600),
    ...(buildId && { buildId }),
  };
}
