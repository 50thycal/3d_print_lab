import assert from 'node:assert/strict';
import test from 'node:test';
import { smoothNormals } from '../src/smooth-normals.js';

const near = (actual, expected, limit) => assert(Math.hypot(...expected.map((value, axis) => value - actual[axis])) < limit, `${actual} is not ${expected}`);

/** An upright cylinder of flat strips, with its lid. */
function cylinder(strips) {
  const at = (index, z) => { const angle = index * 2 * Math.PI / strips; return [5 * Math.cos(angle), 5 * Math.sin(angle), z]; };
  return new Float32Array(Array.from({ length: strips }, (_, index) => [
    at(index, 0), at(index + 1, 0), at(index + 1, 9), at(index, 0), at(index + 1, 9), at(index, 9), [0, 0, 9], at(index, 9), at(index + 1, 9),
  ]).flat(2));
}

test('a round side is shaded round, and its rim stays sharp', () => {
  const positions = cylinder(24);
  const normals = smoothNormals(positions);
  for (let corner = 0; corner < positions.length / 3; corner += 1) {
    const [x, y] = positions.subarray(corner * 3);
    near(normals.subarray(corner * 3, corner * 3 + 3), corner % 9 < 6 ? [x / 5, y / 5, 0] : [0, 0, 1], 0.002);
  }
});
test('the corners of a square bar stay sharp, and an empty triangle does no harm', () => {
  const positions = new Float32Array([...cylinder(4), ...[1, 1, 1], ...[1, 1, 1], ...[1, 1, 1]]);
  const normals = smoothNormals(positions);
  assert(normals.every(Number.isFinite));
  near(normals.subarray(0, 3), [Math.SQRT1_2, Math.SQRT1_2, 0], 0.002);
});
