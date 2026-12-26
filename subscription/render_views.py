"""Draw a mesh from six directions without a GPU, for a visual check of the finished model."""
import struct
import sys
import zlib
from pathlib import Path

import numpy as np

TILE = 460
# Row by row: left to right on the contact sheet.
VIEWS = [
    ("front right", (0.75, -1.0, 0.8)), ("top", (0, 0, 1)), ("front", (0, -1, 0)),
    ("back left", (-0.75, 1.0, 0.8)), ("bottom", (0, 0, -1)), ("right", (1, 0, 0)),
]


def read_stl(path):
    data = Path(path).read_bytes()
    count = struct.unpack_from("<I", data, 80)[0]
    rows = np.frombuffer(data, dtype=np.dtype([("normal", "<f4", 3), ("points", "<f4", (3, 3)), ("extra", "<u2")]), count=count, offset=84)
    return rows["points"].astype(np.float64)


def camera(direction):
    toward = np.array(direction, dtype=float)
    toward /= np.linalg.norm(toward)
    up = np.array([0.0, 0, 1]) if abs(toward[2]) < 0.95 else np.array([0.0, np.sign(toward[2]), 0])
    right = np.cross(up, toward)
    right /= np.linalg.norm(right)
    return np.array([right, np.cross(toward, right), toward])


def draw(triangles, normals, direction, size=TILE):
    axes = camera(direction)
    points = triangles @ axes.T
    low, high = points.reshape(-1, 3).min(0), points.reshape(-1, 3).max(0)
    scale = (size - 36) / max(high[0] - low[0], high[1] - low[1], 1e-6)
    center = (low + high) / 2
    screen = (points[:, :, :2] - center[:2]) * scale + size / 2
    depth = points[:, :, 2]
    facing = normals @ axes[2]
    keep = facing > 1e-4
    screen, depth, shown = screen[keep], depth[keep], normals[keep]
    buffer = np.full(size * size, -np.inf, dtype=np.float32)
    owner = np.full(size * size, -1, dtype=np.int64)
    # Turn each triangle so its longest side is the base, then sample along the base and the height.
    sides = np.stack([np.linalg.norm(screen[:, i] - screen[:, (i + 1) % 3], axis=1) for i in range(3)], axis=1)
    turn = (np.argmax(sides, axis=1)[:, None] + np.arange(3)) % 3
    rows = np.arange(len(screen))[:, None]
    corners = np.concatenate([screen, depth[:, :, None]], axis=2)[rows, turn].astype(np.float32)
    base = sides.max(1) if len(sides) else np.zeros(0)
    area = np.abs((screen[:, 1, 0] - screen[:, 0, 0]) * (screen[:, 2, 1] - screen[:, 0, 1]) - (screen[:, 1, 1] - screen[:, 0, 1]) * (screen[:, 2, 0] - screen[:, 0, 0]))
    level = lambda length: np.ceil(np.log(np.clip(length * 1.45, 1, 3 * size)) / np.log(1.4)).astype(int)
    grid = level(base) * 100 + level(area / np.maximum(base, 1e-9))
    for key in np.unique(grid):
        across, down = (int(np.ceil(1.4 ** int(part))) for part in divmod(int(key), 100))
        u, v = np.meshgrid(np.linspace(0, 1, across + 1, dtype=np.float32), np.linspace(0, 1, down + 1, dtype=np.float32), indexing="ij")
        u, v = (u * (1 - v)).ravel(), v.ravel()
        weights = np.stack([1 - u - v, u, v])
        members = np.nonzero(grid == key)[0]
        chunk = max(1, int(1_500_000 // len(u)))
        for start in range(0, len(members), chunk):
            part = members[start:start + chunk]
            samples = (corners[part].transpose(0, 2, 1) @ weights).transpose(0, 2, 1).reshape(-1, 3)
            pixel = samples[:, :2].astype(np.int32)
            index = np.clip(size - 1 - pixel[:, 1], 0, size - 1) * size + np.clip(pixel[:, 0], 0, size - 1)
            z = samples[:, 2]
            best = np.full(size * size, -np.inf, dtype=np.float32)
            np.maximum.at(best, index, z)
            winner = np.nonzero((z >= best[index]) & (z > buffer[index]))[0]
            buffer[index[winner]] = z[winner]
            owner[index[winner]] = part[winner // len(u)]
    hit = owner >= 0
    # Samples land beside the pixel center. Take the exact depth from the face that owns the pixel.
    view = shown @ axes.T if len(shown) else np.zeros((1, 3))
    slopes = np.zeros((size * size, 2))
    if hit.any():
        ids = owner[hit]
        slopes[hit] = -view[ids, :2] / view[ids, 2:]
        rows, columns = np.divmod(np.nonzero(hit)[0], size)
        offset = (np.stack([columns + 0.5, size - rows - 0.5], axis=1) - screen[ids, 0]) / scale
        exact = depth[ids, 0] + (slopes[hit] * offset).sum(1)
        buffer = buffer.astype(np.float64)
        buffer[hit] = np.clip(exact, depth[ids].min(1), depth[ids].max(1))
    light = axes.T @ np.array([-0.35, 0.55, 0.76])
    shade = np.zeros(size * size)
    shade[hit] = 0.42 + 0.58 * np.clip(shown[owner[hit]] @ light, 0, 1)
    # Lower surfaces are darker, which separates engraved detail from raised detail.
    if hit.any():
        nearest = buffer[hit].max()
        shade[hit] *= 1 - 0.3 * np.clip((nearest - buffer[hit]) / min(max(nearest - buffer[hit].min(), 1e-6), 12), 0, 1)
    image = np.full((size * size, 3), 250.0)
    image[hit] = shade[hit, None] * np.array([206, 226, 128.0])
    image = image.reshape(size, size, 3)
    # Ink the steps in depth and the creases, so shallow engraving stays visible.
    z = np.where(hit, buffer, low[2] - (high[2] - low[2]) - 5).reshape(size, size)
    normal = np.where(hit[:, None], shown[np.clip(owner, 0, None)] if len(shown) else 0, 0).reshape(size, size, 3)
    grade = slopes.reshape(size, size, 2) / scale
    slope = np.zeros((size, size), dtype=bool)
    for axis, sign in ((0, -1), (1, 1)):
        near = [slice(None)] * 2
        far = [slice(None)] * 2
        near[axis], far[axis] = slice(None, -1), slice(1, None)
        near, far = tuple(near), tuple(far)
        rise = z[far] - z[near]
        step = np.minimum(np.abs(rise - sign * grade[near + (1 - axis,)]), np.abs(rise - sign * grade[far + (1 - axis,)]))
        crease = ((normal[far] - normal[near]) ** 2).sum(2)
        slope[far] |= (step > 0.25) | (crease > 0.3)
    image[slope] = image[slope] * 0.25 + 10
    return image.clip(0, 255).astype(np.uint8)


def png(image):
    height, width, _ = image.shape
    raw = b"".join(b"\0" + image[row].tobytes() for row in range(height))
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 7)) + chunk(b"IEND", b"")


def contact_sheet(stl):
    triangles = read_stl(stl)
    normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    length = np.linalg.norm(normals, axis=1)
    triangles, normals = triangles[length > 1e-12], normals[length > 1e-12] / length[length > 1e-12, None]
    tiles = [draw(triangles, normals, direction) for _, direction in VIEWS]
    for tile in tiles:
        tile[:2], tile[-2:], tile[:, :2], tile[:, -2:] = 190, 190, 190, 190
    return png(np.vstack([np.hstack(tiles[:3]), np.hstack(tiles[3:])]))


if __name__ == "__main__":
    Path(sys.argv[2]).write_bytes(contact_sheet(sys.argv[1]))
