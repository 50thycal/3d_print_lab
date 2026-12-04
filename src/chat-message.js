export function userMessage(input, buildId) {
  return {
    role: 'user',
    text: [
      input.description,
      input.measurement && 'Measurements: ' + input.measurement,
      input.image && (input.photoGridMm ? `Reference photo on a ${input.photoGridMm} mm square grid attached.` : 'Reference photo attached.'),
    ].filter(Boolean).join('\n'),
    ...(buildId && { buildId }),
  };
}
