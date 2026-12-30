"""Draw a mesh from several directions without a GPU, for a visual check of the finished model."""
import struct
import sys
import zlib
from pathlib import Path

import numpy as np

TILE = 400
CORNERS = [("front right", (0.75, -1.0, 0.8)), ("back left", (-0.75, 1.0, 0.8))]
SIDES = [("top", (0, 0, 1)), ("front", (0, -1, 0)), ("right side", (1, 0, 0)), ("back", (0, 1, 0)), ("left side", (-1, 0, 0)), ("bottom", (0, 0, -1))]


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


def surroundings(z, hit, reach):
    """The average depth around each pixel, counting only what lies at nearly the same depth.

    A doorway or a tall wall nearby would otherwise throw a halo, which looks like detail that is not there."""
    def total(values):
        sums = np.pad(values, ((reach + 1, reach), (reach + 1, reach))).cumsum(0).cumsum(1)
        wide = 2 * reach + 1
        return sums[wide:, wide:] - sums[:-wide, wide:] - sums[wide:, :-wide] + sums[:-wide, :-wide]
    low, high = z[hit].min(), z[hit].max()
    step = max(1.0, (high - low) / 40)
    span = max(3.0, 2 * step)
    level = np.where(hit, ((z - low) / step).astype(int), -1)
    amount, weight = np.zeros_like(z), np.full_like(z, 1e-9)
    for each in np.unique(level[hit]):
        here = level == each
        share = np.where(hit, np.clip(1 - np.abs(z - low - (each + 0.5) * step) / span, 0, 1), 0)
        if share.any():
            amount += share * total(np.where(here, z, 0.0))
            weight += share * total(here.astype(float))
    return np.where(hit, amount / weight, z)


def draw(triangles, normals, direction, size=TILE, cut=None, tint=None, paint=None):
    """One view. With cut, everything nearer than that depth is removed and the sliced material is orange.

    Tinted triangles are blue. paint holds the color of each triangle. Without either everything is the same green."""
    axes = camera(direction)
    points = triangles @ axes.T
    low, high = points.reshape(-1, 3).min(0), points.reshape(-1, 3).max(0)
    scale = (size - 36) / max(high[0] - low[0], high[1] - low[1], 1e-6)
    center = (low + high) / 2
    screen = (points[:, :, :2] - center[:2]) * scale + size / 2
    depth = points[:, :, 2]
    facing = normals @ axes[2]
    keep = np.abs(facing) > 1e-4 if cut is not None else facing > 1e-4
    screen, depth, shown, facing = screen[keep], depth[keep], normals[keep], facing[keep]
    paint = paint[keep] if paint is not None else None
    blue = tint[keep] if tint is not None else None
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
            z = samples[:, 2] if cut is None else np.where(samples[:, 2] > cut, -np.inf, samples[:, 2])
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
    # Raised detail is lighter and sunken detail darker than what surrounds it. Lower surfaces are darker too, which separates engraved detail from raised detail.
    if hit.any():
        nearest = buffer[hit].max()
        shade[hit] *= 1 - 0.3 * np.clip((nearest - buffer[hit]) / min(max(nearest - buffer[hit].min(), 1e-6), 12), 0, 1)
        flat = np.where(hit, buffer, 0).reshape(size, size)
        front = np.zeros(size * size)
        front[hit] = np.clip(np.abs(facing[owner[hit]]) * 2 - 0.8, 0, 1)
        level = (front > 0).reshape(size, size)
        if level.any():
            relief = np.where(level, flat - surroundings(flat, level, size // 14), 0).ravel() / 1.1
            shade *= 1 + 0.45 * relief * np.exp(-relief ** 2 / 2) * front
    image = np.full((size * size, 3), 250.0)
    if paint is None:
        image[hit] = shade[hit, None] * np.array([206, 226, 128.0])
    else:
        # Black still needs some light on it, or its shape would not show.
        image[hit] = (0.4 + 0.6 * shade[hit, None]) * (24 + paint[owner[hit]] * 0.95)
    fresh = 0
    if blue is not None and hit.any():
        new = np.zeros(size * size, dtype=bool)
        new[hit] = blue[owner[hit]]
        image[new] = shade[new, None] * np.array([120, 190, 255.0])
        fresh = int(new.sum())
    sliced = np.zeros(size * size, dtype=bool)
    if cut is not None and hit.any():
        # Looking at the inside of a wall means the slice went through solid material there.
        sliced[hit] = facing[owner[hit]] < 0
        image[sliced] = (236, 120, 40)
        buffer[sliced] = cut
        slopes[sliced] = 0
    image = image.reshape(size, size, 3)
    # Ink the steps in depth and the creases, so shallow engraving stays visible.
    z = np.where(hit, buffer, low[2] - (high[2] - low[2]) - 5).reshape(size, size)
    normal = np.where((hit & ~sliced)[:, None], shown[np.clip(owner, 0, None)] if len(shown) else 0, 0).reshape(size, size, 3)
    grade = slopes.reshape(size, size, 2) / scale
    turned = np.where(hit, np.abs(facing[np.clip(owner, 0, None)]) if len(shown) else 0, 1).reshape(size, size)
    slope = np.zeros((size, size), dtype=bool)
    hue = np.where(hit[:, None], paint[np.clip(owner, 0, None)], 0).reshape(size, size, 3) if paint is not None else None
    detail = 0
    for axis, sign in ((0, -1), (1, 1)):
        near = [slice(None)] * 2
        far = [slice(None)] * 2
        near[axis], far[axis] = slice(None, -1), slice(1, None)
        near, far = tuple(near), tuple(far)
        rise = z[far] - z[near]
        step = np.minimum(np.abs(rise - sign * grade[near + (1 - axis,)]), np.abs(rise - sign * grade[far + (1 - axis,)]))
        crease = ((normal[far] - normal[near]) ** 2).sum(2)
        # Facets seen almost edge-on are noise, not detail.
        ink = (step > 0.25) | (crease > 0.3) & (np.minimum(turned[near], turned[far]) > 0.2)
        slope[far] |= ink
        # A flush inlay has no step to draw, but its outline is detail too.
        border = (hue[far] != hue[near]).any(2) if paint is not None else False
        detail += int(((ink | border) & (np.minimum(turned[near], turned[far]) > 0.75) & hit.reshape(size, size)[near] & hit.reshape(size, size)[far]).sum())
    image[slope] = image[slope] * 0.25 + 10
    # In millimeters: the round end of a long thin part fills its tile, so its pixels would outweigh lettering along the side.
    # How much of each color this view shows, in square millimeters.
    seen = {}
    if paint is not None and hit.any():
        hues, pixels = np.unique(paint[owner[hit]], axis=0, return_counts=True)
        seen = {tuple(each): count / scale ** 2 for each, count in zip(hues.tolist(), pixels.tolist())}
    return image.clip(0, 255).astype(np.uint8), detail / scale, fresh, seen


def png(image):
    height, width, _ = image.shape
    raw = b"".join(b"\0" + image[row].tobytes() for row in range(height))
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 7)) + chunk(b"IEND", b"")


def contact_sheet(stl, tint=None):
    triangles = read_stl(stl)
    normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    length = np.linalg.norm(normals, axis=1)
    tint = tint[length > 1e-12] if tint is not None else None
    triangles, normals = triangles[length > 1e-12], normals[length > 1e-12] / length[length > 1e-12, None]
    small = {name: draw(triangles, normals, direction, tint=tint) for name, direction in CORNERS + SIDES}
    # Enlarge the side with the most drawn detail, so small lettering and lines can be judged. After a change, that is the side where it shows most.
    order = sorted(SIDES, key=lambda side: (small[side[0]][2] if small[side[0]][2] > 40 else 0, small[side[0]][1]), reverse=True)
    busiest = order[0]
    large = draw(triangles, normals, busiest[1], TILE * 2, tint=tint)[0]
    points = triangles.reshape(-1, 3)
    middle, extent = (points.min(0) + points.max(0)) / 2, np.ptp(points, axis=0)
    across = SIDES[1] if extent[0] >= extent[1] else SIDES[2]
    # A hair off center, so the slice does not run along a seam.
    section = draw(triangles, normals, across[1], TILE, cut=float(middle @ camera(across[1])[2]) - 0.013, tint=tint)[0]
    names = ["front right", "top", "front", "back left", "right side"]
    if busiest[0] in names[1:3] + names[4:]:
        names[names.index(busiest[0])] = "back" if busiest[0] != "back" else "left side"
    # A change on a side that is not in the sheet takes the place of a side where nothing changed.
    for name, _ in order[1:4]:
        unchanged = [index for index in (4, 2, 1) if not small[names[index]][2]]
        if small[name][2] > 40 and name not in names and unchanged:
            names[unchanged[0]] = name
    tiles = [large, *(small[name][0] for name in names), section]
    for tile in tiles:
        tile[:2], tile[-2:], tile[:, :2], tile[:, -2:] = 190, 190, 190, 190
    sheet = np.hstack([tiles[0], np.vstack([np.hstack(tiles[1:4]), np.hstack(tiles[4:7])])])
    return png(sheet), [f"large: {busiest[0]}", *names, f"cut through the middle, seen from the {across[0]}"]


def one_view(painted, direction, size=720):
    """One clean picture of everything in its colors, smooth at the edges, for choosing between ideas."""
    triangles, normals, keep = surface(np.concatenate([mesh for mesh, _ in painted]))
    hues = np.concatenate([np.tile([int((hue or "#cee280")[at:at + 2], 16) for at in (1, 3, 5)], (len(mesh), 1)) for mesh, hue in painted])[keep].astype(np.float64)
    large = draw(triangles, normals, direction, size * 2, paint=hues)[0].astype(np.float64)
    return png(large.reshape(size, 2, size, 2, 3).mean((1, 3)).round().astype(np.uint8))


def surface(triangles):
    normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0]).astype(np.float64)
    length = np.linalg.norm(normals, axis=1)
    keep = length > 1e-12
    return triangles[keep].astype(np.float64), normals[keep] / length[keep, None], keep


def unseen_sides(sides, shown):
    """The sides to add so that every color can be judged, such as the underside of a lid that prints with its lettering down."""
    added = []
    for hue in sorted({hue for view in sides.values() for hue in view[3]}):
        best = max(sides, key=lambda side: sides[side][3].get(hue, 0))
        if max(view[3].get(hue, 0) for view in [*shown, *(sides[side] for side in added)]) < 0.25 * sides[best][3][hue]:
            added.append(best)
    return added


def color_sheet(names, wholes, painted):
    """All parts together in their real colors, then each part from its best sides.

    wholes holds the triangles of each part, painted its pieces with their colors."""
    def dressed(pieces):
        triangles, normals, keep = surface(np.concatenate([mesh for mesh, _ in pieces]))
        hues = np.concatenate([np.tile([int((hue or "#cee280")[at:at + 2], 16) for at in (1, 3, 5)], (len(mesh), 1)) for mesh, hue in pieces])
        return triangles, normals, hues[keep].astype(np.float64)

    everything = dressed([piece for pieces in painted for piece in pieces])
    single = len(names) == 1
    tiles, views, busiest = [], [], []
    for name, whole, pieces in zip(names, wholes, painted):
        triangles, normals, hues = dressed(pieces)
        look = lambda direction, size=TILE: draw(triangles, normals, direction, size, paint=hues)
        sides = {side: look(direction) for side, direction in SIDES}
        plain, plain_normals, _ = surface(whole)
        best = max(SIDES, key=lambda side: sides[side[0]][1])
        busiest.append((best, triangles, normals, hues))
        points = plain.reshape(-1, 3)
        middle, extent = (points.min(0) + points.max(0)) / 2, np.ptp(points, axis=0)
        across = SIDES[1] if extent[0] >= extent[1] else SIDES[2]
        section = draw(plain, plain_normals, across[1], TILE, cut=float(middle @ camera(across[1])[2]) - 0.013)[0]
        corner = look(CORNERS[0][1])
        if single:
            others = [side for side in ("top", "front", "right side", "back", "bottom") if side != best[0]][:3]
            back = look(CORNERS[1][1])
            for side in unseen_sides(sides, [corner, back, sides[best[0]], *(sides[side] for side in others)]):
                others = [side, *others][:3]
            tiles += [corner[0], *(sides[side][0] for side in others), back[0], section]
            views += ["front right", *others, "back left", f"cut through the middle, seen from the {across[0]}"]
        else:
            extra = unseen_sides(sides, [corner, sides[best[0]]])
            tiles += [corner[0], sides[best[0]][0], *(sides[side][0] for side in extra), *([section] if len(names) <= 4 else [])]
            views += [f"{name}: front right", f"{name}: {best[0]}", *(f"{name}: {side}" for side in extra), *([f"{name}: cut through the middle"] if len(names) <= 4 else [])]
    if single:
        best, triangles, normals, hues = busiest[0]
        large, *_ = draw(triangles, normals, best[1], TILE * 2, paint=hues)
        views.insert(0, f"large: {best[0]}")
    else:
        large, *_ = draw(everything[0], everything[1], CORNERS[0][1], TILE * 2, paint=everything[2])
        views.insert(0, "large: all parts next to each other, front right")
    for tile in (large, *tiles):
        tile[:2], tile[-2:], tile[:, :2], tile[:, -2:] = 190, 190, 190, 190
    columns = 4 if len(tiles) in (7, 8) else 3
    blank = np.full((TILE, TILE, 3), 250, dtype=np.uint8)
    tiles += [blank] * (-len(tiles) % columns)
    rows = [np.hstack(tiles[start:start + columns]) for start in range(0, len(tiles), columns)]
    rows += [np.hstack([blank] * columns)] * (2 - len(rows))
    left = np.vstack([large, *[np.full((TILE, TILE * 2, 3), 250, dtype=np.uint8)] * (len(rows) - 2)])
    return png(np.hstack([left, np.vstack(rows)])), views


if __name__ == "__main__":
    Path(sys.argv[2]).write_bytes(contact_sheet(sys.argv[1])[0])
