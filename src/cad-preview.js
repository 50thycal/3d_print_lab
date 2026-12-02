import { checkDimensions } from './dimension-checks.js';

export function decodeFile(base64) {
  return Uint8Array.from(atob(base64), character => character.charCodeAt(0));
}

export async function buildCadPreview(design, checks, compile) {
  const built = await compile(design);
  const stl = decodeFile(built.stl);
  const view = new DataView(stl.buffer);
  if (view.byteLength < 84) throw new Error('CadQuery returned an invalid preview.');
  const triangles = view.getUint32(80, true);
  if (!triangles || 84 + triangles * 50 !== view.byteLength) throw new Error('CadQuery returned an invalid preview.');
  const positions = new Float32Array(triangles * 9);
  for (let i = 0; i < triangles; i++) {
    for (let j = 0; j < 9; j++) positions[i * 9 + j] = view.getFloat32(96 + i * 50 + j * 4, true);
  }
  const result = { design, dimensions: built.dimensions, origin: built.origin, volume: built.volume, positions, triangles, step: built.step };
  // Use the CAD kernel bounds. The existing socket probe requires a Manifold boolean.
  if (checks.length) result.dimensionReport = checkDimensions(checks.filter(check => check.kind === 'overall'), result);
  return result;
}
