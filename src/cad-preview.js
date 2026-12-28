import { checkDimensions } from './dimension-checks.js';

export function decodeFile(base64) {
  return Uint8Array.from(atob(base64), character => character.charCodeAt(0));
}

export function readCadMesh(encoded) {
  const stl = decodeFile(encoded);
  const view = new DataView(stl.buffer);
  if (view.byteLength < 84) throw new Error('CadQuery returned an invalid preview.');
  const triangles = view.getUint32(80, true);
  if (!triangles || 84 + triangles * 50 !== view.byteLength) throw new Error('CadQuery returned an invalid preview.');
  const positions = new Float32Array(triangles * 9);
  for (let i = 0; i < triangles; i++) {
    for (let j = 0; j < 9; j++) positions[i * 9 + j] = view.getFloat32(96 + i * 50 + j * 4, true);
  }
  return { positions, triangles };
}

/** A detailed preview in several colors: counts, the size of one step, points, then the corners of each triangle. */
export function readPackedMesh(encoded) {
  const bytes = decodeFile(encoded);
  const view = new DataView(bytes.buffer);
  const invalid = () => { throw new Error('The preview of this model is incomplete.'); };
  if (bytes.byteLength < 12) invalid();
  const [corners, triangles, unit] = [view.getUint32(0, true), view.getUint32(4, true), view.getFloat32(8, true)];
  const from = 12 + corners * 6 + corners * 6 % 4;
  if (!triangles || from + triangles * 12 !== bytes.byteLength) invalid();
  const points = new Int16Array(bytes.buffer, 12, corners * 3);
  const faces = new Uint32Array(bytes.buffer, from, triangles * 3);
  const positions = new Float32Array(triangles * 9);
  for (let index = 0; index < faces.length; index++) {
    if (faces[index] >= corners) invalid();
    for (let axis = 0; axis < 3; axis++) positions[index * 3 + axis] = points[faces[index] * 3 + axis] * unit;
  }
  return { positions, triangles, joints: faces };
}

export async function buildCadPreview(design, checks, compile) {
  const built = await compile(design);
  const omitted = design.concept && Array.isArray(built.omittedOperations) ? new Set(built.omittedOperations) : new Set();
  // A color that did not work out still has its shape in the model.
  const failed = new Set((built.failures ?? []).filter(failure => failure.code !== 'color').map(failure => failure.index).filter(Number.isInteger));
  // Save the exact positions the compiler used when it corrected a near miss.
  const shifted = new Map((built.adjusted ?? []).map(({ index, position }) => [index, position]));
  if (shifted.size) design = { ...design, operations: design.operations.map((op, index) => shifted.has(index) ? { ...op, position: shifted.get(index) } : op) };
  const omittedLabels = design.operations.filter((_, index) => omitted.has(index)).map(op => op.label);
  const effectiveDesign = omittedLabels.length || failed.size
    ? { ...design, operations: design.operations.filter((_, index) => !omitted.has(index) && !failed.has(index)) }
    : design;
  const mesh = built.previewUnavailable ? { positions: new Float32Array(0), triangles: 0 } : built.packed ? readPackedMesh(built.packed) : readCadMesh(built.stl);
  const result = { design: effectiveDesign, attempted: design, failures: built.failures ?? [],
    adjustedLabels: [...shifted.keys()].map(index => design.operations[index].label), omittedLabels, dimensions: built.dimensions, origin: built.origin, volume: built.volume,
    ...mesh, previewUnavailable: built.previewUnavailable, step: built.step, asset: built.asset, printing: built.printing, exact: built.exact, reducedPreview: built.reducedPreview, solidCount: built.solidCount ?? 1,
    ...(built.parts && { parts: built.parts, regions: built.regions ?? [] }) };
  // Use the CAD kernel bounds. The existing socket probe requires a Manifold boolean.
  if (checks.length) result.dimensionReport = checkDimensions(checks.filter(check => check.kind === 'overall'), result);
  return result;
}
