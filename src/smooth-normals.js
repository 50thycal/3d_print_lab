/**
 * The direction each corner of each triangle faces, so round surfaces look round.
 * Faces that meet at less than the crease angle are blended. Sharper edges stay sharp.
 * joints numbers the shared point of each corner, when that is known. Finding them is most of the work on a detailed model.
 */
export function smoothNormals(positions, { crease = 28, joints } = {}) {
  const corners = positions.length / 3;
  const faces = new Float32Array(positions.length);
  const shares = new Float32Array(corners);
  const limit = Math.cos(crease * Math.PI / 180);
  for (let first = 0; first < corners; first += 3) {
    const a = first * 3, b = a + 3, c = a + 6;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    const wx = vx - ux, wy = vy - uy, wz = vz - uz;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const twice = Math.hypot(nx, ny, nz);
    if (!twice) continue;
    // A face counts by its angle at the corner, however thin its triangles are.
    shares[first] = Math.atan2(twice, ux * vx + uy * vy + uz * vz);
    shares[first + 1] = Math.atan2(twice, -(ux * wx + uy * wy + uz * wz));
    shares[first + 2] = Math.max(0, Math.PI - shares[first] - shares[first + 1]);
    for (let at = a; at < a + 9; at += 3) {
      faces[at] = nx / twice; faces[at + 1] = ny / twice; faces[at + 2] = nz / twice;
    }
  }
  const meeting = new Map();
  for (let corner = 0, at = 0; corner < corners; corner += 1, at += 3) {
    const point = joints ? joints[corner] : `${Math.round(positions[at] * 1e4)},${Math.round(positions[at + 1] * 1e4)},${Math.round(positions[at + 2] * 1e4)}`;
    const group = meeting.get(point);
    if (group) group.push(corner); else meeting.set(point, [corner]);
  }
  const normals = faces.slice();
  for (const group of meeting.values()) {
    for (const corner of group) {
      if (!shares[corner]) continue;
      const at = corner * 3;
      let x = 0, y = 0, z = 0;
      for (const other of group) {
        const from = other * 3;
        if (faces[at] * faces[from] + faces[at + 1] * faces[from + 1] + faces[at + 2] * faces[from + 2] < limit) continue;
        x += faces[from] * shares[other]; y += faces[from + 1] * shares[other]; z += faces[from + 2] * shares[other];
      }
      const length = Math.hypot(x, y, z);
      if (length > 1e-9) { normals[at] = x / length; normals[at + 1] = y / length; normals[at + 2] = z / length; }
    }
  }
  return normals;
}
