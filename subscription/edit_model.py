"""Change an uploaded 3D model: add, cut, stretch and resize, and leave everything else exactly as it was.

The design is the same list of operations as any other PrintLab model. Its first operation is the uploaded file.
Tools are made by the CAD kernel, then cut into or joined to the file's own triangles, so untouched
surfaces keep the very same points. The result is measured, compared with the version before, and drawn."""
import base64
import importlib.util
import json
import math
import os
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
from manifold3d import Manifold, OpType

sys.path.insert(0, str(Path(__file__).parent))
import model_file
import render_views
from model_file import FileProblem, box_of, connected, joined, solid_from, weld

started = time.monotonic()
BUILD_SECONDS = 120
PREVIEW_TRIANGLES = 36_000
COLOR_PREVIEW_TRIANGLES = 180_000  # Sent as shared corners. The answer of a function may be 4.5 MB at most.
AXES = {"x": np.array([1.0, 0, 0]), "y": np.array([0, 1.0, 0]), "z": np.array([0, 0, 1.0])}
WHOLE = ("resize", "turn", "mirror", "stretch", "split")
kernel = None


def load_kernel():
    global kernel
    if kernel is None:
        spec = importlib.util.spec_from_file_location("build_cad", Path(__file__).parent / "build-cad.py")
        kernel = importlib.util.module_from_spec(spec)
        sys.modules["build_cad"] = kernel
        spec.loader.exec_module(kernel)
    return kernel


class Problem(ValueError):
    def __init__(self, text, code="shape"):
        super().__init__(text)
        self.code = code


def short(value):
    return f"{value:.2f}".rstrip("0").rstrip(".") if abs(value) >= 0.005 else "0"


def spans(solid):
    low, high = box_of(solid)
    return ", ".join(f"{axis} {short(a)} to {short(b)}" for axis, a, b in zip("xyz", low, high))


def arrays(solid):
    mesh = solid.to_mesh64()
    return np.asarray(mesh.vert_properties)[:, :3], np.asarray(mesh.tri_verts).astype(np.int64), mesh


def seat_of(solid):
    """The move that centers a model on the bed, with its lowest point at z = 0."""
    low, high = box_of(solid)
    return -(low[0] + high[0]) / 2, -(low[1] + high[1]) / 2, -low[2]


def seated(solid):
    return solid.translate(seat_of(solid))


def ray(solid, start, end):
    """Points where a straight line enters or leaves the model."""
    start, end = np.asarray(start, float), np.asarray(end, float)
    return [np.array(hit.position) for hit in solid.ray_cast(tuple(start), tuple(end))]


# --- Tools ------------------------------------------------------------------------------

def as_triangles(shape):
    solids = []
    for solid in shape.Solids():
        points, faces = weld(*model_file.shape_triangles(solid, 0.03, 0.1))
        made = solid_from(points, faces)
        if made is None:
            made, _ = model_file.make_solid(points, faces)
        solids.append(made if made.volume() > 0 else model_file.turned_out(made))
    return solids


def where(stock, tool):
    """Measured facts that let the next attempt place the feature correctly."""
    low, high = box_of(tool)
    middle = (low + high) / 2
    bottom, top = box_of(stock)
    facts = [f"It spans {spans(tool)} mm."]
    for axis in "zxy":
        index = "xyz".index(axis)
        start, end = middle.copy(), middle.copy()
        start[index], end[index] = bottom[index] - 1, top[index] + 1
        hits = [hit[index] for hit in ray(stock, start, end)]
        if hits:
            layers = ", ".join(f"{short(a)} to {short(b)}" for a, b in zip(hits[::2], hits[1::2]))
            facts.append(f"Along {axis} through its center there is material at {axis} {layers}.")
    if len(facts) == 1:
        facts.append("There is no material in line with its center.")
    return " ".join(facts) + f" The model spans {spans(stock)} mm."


def nudged(stock, tool, cut):
    """A short move that brings a near miss into contact, or None."""
    limit = 2.5 if cut else 1.0
    gap = stock.min_gap(tool, limit + 0.01)
    if gap > limit:
        return None
    best = None
    for axis in AXES.values():
        for sign in (-1, 1):
            shift = axis * sign * (gap + 0.35)
            moved = tool.translate(tuple(shift))
            shared = (stock ^ moved).volume()
            if shared > (0.25 * tool.volume() if cut else 1e-4) and (best is None or shared > best[1]):
                best = shift, shared
    return best and best[0]


def laid_on(stock, op, label):
    """A drawing or a word pressed onto whatever surface it faces, with an even depth."""
    cq = kernel.cq
    frame = lambda *point: np.array(kernel.moved(cq.Vertex.makeVertex(*point), op).Center().toTuple())
    out = frame(0, 0, 1) - frame(0, 0, 0)
    flat = as_triangles(cq.Compound.makeCompound([kernel.moved(piece, op) for piece in kernel.flat_drawing(op, 0.2)]))
    points = np.concatenate([arrays(piece)[0] for piece in flat])
    if len(points) > 400:
        points = points[np.linspace(0, len(points) - 1, 400).astype(int)]
    pushes = []
    for point in points:
        hits = ray(stock, point, point - out * 1000)
        if not hits:
            raise Problem(f"{label} misses the model at x {short(point[0])}, y {short(point[1])}, z {short(point[2])}. Put the drawing plane outside the model, facing it, and keep the drawing inside its outline. {where(stock, joined(flat))}", "misplaced")
        pushes.append(float((point - hits[0]) @ out))
    longest = max(pushes)
    reach = longest + op["depth"] + 0.5
    if longest - min(pushes) > 40:
        raise Problem(f"{label} falls across a deep step in the model. Make it smaller or move it onto one surface. {where(stock, joined(flat))}", "misplaced")
    column = joined(as_triangles(cq.Compound.makeCompound([kernel.moved(piece.translate(cq.Vector(0, 0, -reach)), op) for piece in kernel.flat_drawing(op, reach)])))
    if op["action"] == "cut":
        marks = (column ^ stock) - stock.translate(tuple(-out * op["depth"]))
    else:
        marks = (column ^ stock.translate(tuple(out * op["depth"]))) - stock
    # Keep only what can be seen from the drawing plane, not the walls behind it.
    seen = []
    for part in marks.decompose():
        corners, faces, _ = arrays(part)
        middles = corners[faces].mean(1)[:: max(1, len(faces) // 40)]
        clear = [min(((point - hit) @ out for hit in ray(stock, point + out * (longest + 60), point - out * 0.01)), default=0) > -op["depth"] - 0.3 for point in middles]
        if np.mean(clear) > 0.5:
            seen.append(part)
    if not seen:
        raise Problem(f"{label} could not be laid onto this surface. {where(stock, joined(flat))}", "misplaced")
    marks = joined(seen)
    if op["action"] == "cut":
        # Reach a little out of the surface, so that nothing thin is left standing.
        return [joined([marks, marks.translate(tuple(out * 0.02))]).as_original()]
    # It follows the file's own surface, but it is a new shape.
    return [joined([marks, marks.translate(tuple(-out * min(0.2, op["depth"] / 2)))]).as_original()]


def make_tools(stock, op, label):
    if op["kind"] in ("stroke", "text") and op.get("follow"):
        return laid_on(stock, op, label)
    try:
        return as_triangles(kernel.place(op, label))
    except FileNotFoundError:
        raise
    except ValueError as error:
        raise Problem(str(error)) from None


def join(stock, op, label, moves):
    """Add or cut one operation. Returns the new model and the tool that was used."""
    cut = op["action"] == "cut"
    tools = make_tools(stock, op, label)
    tool = joined(tools)
    if tool.is_empty():
        raise Problem(f"{label} could not form a solid on this surface.")
    shared = (stock ^ tool).volume()
    small = min(1e-3, tool.volume() * 1e-3)
    missing = shared <= small or not cut and shared >= tool.volume() - small
    if missing and moves is not None and not op.get("follow") and not (not cut and shared > small):
        shift = nudged(stock, tool, cut)
        if shift is not None:
            moves.append(shift)
            tools = [piece.translate(tuple(shift)) for piece in tools]
            tool, missing = joined(tools), False
    if missing:
        hint = "It does not reach the model. Move the cut into existing material." if cut else \
            "It is hidden inside the model. Move it so that part of it sticks out." if shared > small else "It does not touch the model. Overlap them by at least 0.4 mm."
        raise Problem(f"{label} did not change the model. {hint} {where(stock, tool)}", "misplaced")
    if op["kind"] == "text" and not op.get("follow"):
        for glyph in tools:
            inside = (stock ^ glyph).volume()
            if inside <= 1e-5 or not cut and inside >= glyph.volume() - 1e-5:
                raise Problem(f"{label}: every letter has to touch the surface{'' if cut else ' and stick out of it'}. On a curved or uneven surface use follow true. {where(stock, tool)}", "misplaced")
    result = stock - tool if cut else stock + tool
    if result.is_empty() or result.volume() < 1e-6:
        raise Problem(f"{label} would remove the whole model. {where(stock, tool)}", "empty_solid")
    return result, tool


# --- Changes to the whole model ----------------------------------------------------------

def halves(stock, axis, at, label):
    low, high = box_of(stock)
    index = "xyz".index(axis)
    if not low[index] + 0.05 < at < high[index] - 0.05:
        raise Problem(f"{label} has to cut through the model. Along {axis} it spans {short(low[index])} to {short(high[index])} mm, and the cut is at {short(at)}.", "misplaced")
    return stock.split_by_plane(tuple(AXES[axis]), at)


def slab(stock, axis, at, thickness):
    """The outline of the model where a plane crosses it, given a thickness along the axis."""
    grip = 0.002
    angle = {"x": (0, -90, 0), "y": (90, 0, 0), "z": (0, 0, 0)}[axis]
    outline = stock.rotate(angle).slice(at)
    return Manifold.extrude(outline, thickness + 2 * grip).translate((0, 0, at - grip)).rotate(tuple(-value for value in angle))


def apart(axis, at, amount, low, high):
    """Where the cut off side goes. An upper piece is set down on the bed, on its cut face, to the right of the lower one."""
    return AXES[axis] * amount if axis != "z" else np.array([high[0] - low[0] + amount, 0.0, low[2] - at])


def reshape(stock, op, label):
    kind = op["kind"]
    low, high = box_of(stock)
    middle = (low + high) / 2
    if kind == "resize":
        foot = np.array([middle[0], middle[1], low[2]])
        factor = np.array([op["factor"][axis] for axis in "xyz"])
        return stock.translate(tuple(-foot)).scale(tuple(factor)).translate(tuple(foot))
    if kind in ("turn", "mirror"):
        moved = stock.translate(tuple(-middle))
        moved = moved.rotate(tuple(op["rotation"][axis] for axis in "xyz")) if kind == "turn" else moved.mirror(tuple(AXES[op["axis"]]))
        bottom, top = box_of(moved)
        return moved.translate((middle[0] - (bottom[0] + top[0]) / 2, middle[1] - (bottom[1] + top[1]) / 2, low[2] - bottom[2]))
    axis, at, amount = op["axis"], op["at"], op["amount"]
    direction = AXES[axis]
    above, below = halves(stock, axis, at, label)
    if kind == "split":
        return above.translate(tuple(apart(axis, at, amount, low, high))) + below
    if amount > 0:
        return joined([below, slab(stock, axis, at, amount), above.translate(tuple(direction * amount))])
    above, _ = halves(stock, axis, at - amount, label)
    above = stock.trim_by_plane(tuple(direction), at - amount - 0.002)
    return joined([below, above.translate(tuple(direction * amount))])


def reshape_color(piece, whole, op):
    """What reshape did to the whole model, done to the material of one color."""
    kind = op["kind"]
    low, high = box_of(whole)
    middle = (low + high) / 2
    if kind == "resize":
        foot = np.array([middle[0], middle[1], low[2]])
        return piece.translate(tuple(-foot)).scale(tuple(op["factor"][axis] for axis in "xyz")).translate(tuple(foot))
    if kind in ("turn", "mirror"):
        def turned(solid):
            moved = solid.translate(tuple(-middle))
            return moved.rotate(tuple(op["rotation"][axis] for axis in "xyz")) if kind == "turn" else moved.mirror(tuple(AXES[op["axis"]]))
        bottom, top = box_of(turned(whole))
        return turned(piece).translate((middle[0] - (bottom[0] + top[0]) / 2, middle[1] - (bottom[1] + top[1]) / 2, low[2] - bottom[2]))
    axis, at, amount = op["axis"], op["at"], op["amount"]
    direction = AXES[axis]
    above, below = piece.split_by_plane(tuple(direction), at)
    if kind == "split":
        return above.translate(tuple(apart(axis, at, amount, low, high))) + below
    if amount > 0:
        return joined([below, slab(piece, axis, at, amount), above.translate(tuple(direction * amount))])
    above = piece.trim_by_plane(tuple(direction), at - amount - 0.002)
    return joined([below, above.translate(tuple(direction * amount))])


# --- Measuring ---------------------------------------------------------------------------

class Surface:
    """The triangles of a model with their neighbours, for finding flat faces and round holes."""

    def __init__(self, solid):
        self.points, self.faces, _ = arrays(solid)
        corners = self.points[self.faces]
        cross = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
        length = np.linalg.norm(cross, axis=1)
        self.area = length / 2
        self.normal = cross / np.maximum(length, 1e-15)[:, None]
        start, end, owner = model_file.edges_of(self.faces)
        low, high = np.minimum(start, end), np.maximum(start, end)
        order = np.lexsort((high, low))
        a, b = order[:-1], order[1:]
        same = (low[a] == low[b]) & (high[a] == high[b])
        # Two triangles meet at every edge. Take each such pair once.
        first = np.nonzero(same)[0]
        first = first[np.concatenate([[True], np.diff(first) > 1])] if len(first) else first
        a, b = order[first], order[first + 1]
        self.edge = low[a], high[a]
        self.pair = owner[a], owner[b]
        self.cosine = np.clip((self.normal[self.pair[0]] * self.normal[self.pair[1]]).sum(1), -1, 1)

    def flats(self, limit=24):
        """The largest flat faces: direction, position, extent and area."""
        level = self.cosine > math.cos(math.radians(0.6))
        label = connected(len(self.faces), self.pair[0][level], self.pair[1][level])
        names, index = np.unique(label, return_inverse=True)
        area = np.bincount(index, self.area)
        found = []
        size = np.ptp(self.points, axis=0)
        for group in np.argsort(-area)[:limit * 3]:
            if area[group] < 0.002 * self.area.sum() or len(found) == limit:
                break
            members = np.nonzero(index == group)[0]
            normal = (self.normal[members] * self.area[members, None]).sum(0)
            normal /= np.linalg.norm(normal)
            points = self.points[self.faces[members]].reshape(-1, 3)
            depth = points @ normal
            if np.ptp(depth) > 0.03 + 1e-3 * size.max():
                continue
            found.append((normal, float(depth.mean()), points.min(0), points.max(0), float(area[group])))
        return found

    def rounds(self, solid, limit=36):
        """Round holes and round posts, from the way neighbouring facets turn around a common axis."""
        turn = np.arccos(self.cosine)
        bend = (turn > math.radians(0.8)) & (turn < math.radians(46))
        one, two = self.pair[0][bend], self.pair[1][bend]
        turn = turn[bend]
        a, b = self.points[self.edge[0][bend]], self.points[self.edge[1][bend]]
        along = b - a
        length = np.linalg.norm(along, axis=1)
        axis = np.cross(self.normal[one], self.normal[two])
        axis /= np.maximum(np.linalg.norm(axis, axis=1), 1e-15)[:, None]
        straight = (length > 0.2) & (np.abs((axis * along).sum(1)) > 0.999 * length)
        one, two, turn, a, b, length, axis = (value[straight] for value in (one, two, turn, a, b, length, axis))
        if not len(one):
            return []
        # A facet of a cylinder is as wide as the chord between two of its edges.
        width = (2 * self.area[one] / length + 2 * self.area[two] / length) / 2
        radius = width / (2 * np.sin(turn / 2))
        outward = self.normal[one] + self.normal[two]
        outward /= np.maximum(np.linalg.norm(outward, axis=1), 1e-15)[:, None]
        # Hollow or raised: does the neighbour rise above this facet or fall below it?
        beyond = self.points[self.faces[two]].mean(1) - self.points[self.faces[one]].mean(1)
        hollow = (beyond * self.normal[one]).sum(1) > 0
        flip = np.array([1.0, 1e-3, 1e-6])
        axis *= np.where(axis @ flip < 0, -1, 1)[:, None]
        center = a + outward * np.where(hollow, radius, -radius)[:, None]
        weight = length * width
        free = np.ones(len(one), dtype=bool)
        found = []
        size = np.ptp(self.points, axis=0).max()
        # Fur or skin has hundreds of thousands of bent edges and no holes among them, so look at fewer of those.
        for seed in np.argsort(-weight)[:max(200, min(4000, 300_000_000 // len(one)))]:
            if not free[seed]:
                continue
            if len(found) >= limit:
                break
            offset = center - center[seed]
            apart = np.linalg.norm(offset - (offset @ axis[seed])[:, None] * axis[seed], axis=1)
            near = free & (hollow == hollow[seed]) & (np.abs(axis @ axis[seed]) > 0.9995) & (apart < 0.05 + 0.06 * radius[seed]) & (np.abs(radius - radius[seed]) < 0.05 + 0.08 * radius[seed])
            free &= ~near
            if near.sum() < 4 or radius[seed] > size:
                continue
            side = np.cross(axis[seed], [1.0, 0, 0] if abs(axis[seed][0]) < 0.9 else [0, 1.0, 0])
            side /= np.linalg.norm(side)
            other = np.cross(axis[seed], side)
            flat = np.stack([a[near] @ side, a[near] @ other], axis=1)
            fit, *_ = np.linalg.lstsq(np.column_stack([2 * flat, np.ones(len(flat))]), (flat ** 2).sum(1), rcond=None)
            exact = math.sqrt(max(0, fit[2] + fit[0] ** 2 + fit[1] ** 2))
            if np.abs(np.linalg.norm(flat - fit[:2], axis=1) - exact).max() > 0.05 + 0.03 * exact:
                continue
            angles = np.sort(np.arctan2(flat[:, 1] - fit[1], flat[:, 0] - fit[0]))
            gaps = np.diff(np.append(angles, angles[0] + 2 * math.pi))
            covered = 360 - math.degrees(gaps.max()) if gaps.max() > math.radians(50) else 360
            if covered < 120:
                continue
            ends = np.sort(np.stack([a[near] @ axis[seed], b[near] @ axis[seed]], axis=1), axis=1)
            stretches = []
            for low, high in ends[np.argsort(ends[:, 0])]:
                if stretches and low <= stretches[-1][1] + 0.05:
                    stretches[-1][1] = max(stretches[-1][1], high)
                else:
                    stretches.append([low, high])
            foot = side * fit[0] + other * fit[1]
            for low, high in stretches[:4]:
                if any(item["hollow"] == hollow[seed] and abs(item["radius"] - exact) < 0.1 + 0.05 * exact and abs(item["axis"] @ axis[seed]) > 0.999
                       and np.linalg.norm(np.cross(item["center"] - foot, axis[seed])) < 0.1 + 0.05 * exact and item["low"] <= high and low <= item["high"] for item in found):
                    continue  # Another strip of a cylinder that is already listed.
                closed = [bool(solid.winding_number([tuple(foot + axis[seed] * at)])[0]) for at in (low - 0.15, high + 0.15)]
                found.append({"hollow": bool(hollow[seed]), "axis": axis[seed], "center": foot, "low": float(low), "high": float(high),
                              "radius": exact, "arc": round(covered), "closed": closed})
        found.sort(key=lambda item: -item["radius"] * (item["high"] - item["low"]))
        return found[:limit]


def direction_name(vector):
    for index, axis in enumerate("xyz"):
        if abs(vector[index]) > 0.9998:
            return ("+" if vector[index] > 0 else "-") + axis.upper()
    return "(" + ", ".join(short(value) for value in vector) + ")"


def landmarks(solid):
    """What the AI needs to know about a shape it cannot see the construction of, in the design's own coordinates."""
    low, high = box_of(solid)
    lines = [f"The model spans {spans(solid)} mm. It is {' x '.join(short(value) for value in high - low)} mm, in {len(solid.decompose())} separate piece(s)."]
    surface = Surface(solid if solid.num_tri() < 400_000 else solid.simplify(float((high - low).max()) * 2e-4))
    for normal, depth, bottom, top, area in surface.flats():
        name = direction_name(normal)
        flat = [index for index in range(3) if abs(normal[index]) > 0.9998]
        extent = ", ".join(f"{axis} {short(bottom[index])} to {short(top[index])}" for index, axis in enumerate("xyz") if index not in flat)
        place = f"at {'xyz'[flat[0]]} = {short((bottom[flat[0]] + top[flat[0]]) / 2)}" if flat else "slanted"
        if not flat and abs(normal[2]) > 0.5:
            # A slope is only usable with its height at every point.
            place += f" (z = {short(depth / normal[2])} {-normal[0] / normal[2]:+.4f} * x {-normal[1] / normal[2]:+.4f} * y)"
        full = area / max(1e-9, np.prod([top[index] - bottom[index] for index in range(3) if index not in flat])) if flat else 1
        lines.append(f"Flat face facing {name} {place}, {extent}, area {short(area)} mm2" + (f", covers {round(full * 100)}% of that rectangle" if full < 0.9 else "") + ".")
    for item in surface.rounds(solid):
        # Rounded edges too fine to print only hide the rounds that matter.
        if item["radius"] < 0.2:
            continue
        axis = item["axis"]
        index = int(np.argmax(np.abs(axis)))
        upright = abs(axis[index]) > 0.9998
        sign = 1 if axis[index] > 0 else -1
        ends = sorted((item["low"] * sign, item["high"] * sign)) if upright else (item["low"], item["high"])
        closed = item["closed"] if sign > 0 else item["closed"][::-1]
        kind = "Round hole" if item["hollow"] else "Round outside"
        if item["arc"] < 360:
            kind = ("Hollow" if item["hollow"] else "Rounded") + f" arc of about {item['arc']} degrees"
        center = ", ".join(f"{name} {short(item['center'][position])}" for position, name in enumerate("xyz") if position != index)
        line = f"{kind}, diameter {short(item['radius'] * 2)}, axis along {'XYZ'[index]}, center {center}, {'xyz'[index]} {short(ends[0])} to {short(ends[1])}" if upright \
            else f"{kind}, diameter {short(item['radius'] * 2)}, axis direction {direction_name(axis)}, passing through {', '.join(short(value) for value in item['center'] + axis * (item['low'] + item['high']) / 2)}, length {short(item['high'] - item['low'])}"
        if item["hollow"] and item["arc"] == 360:
            line += ", open at both ends" if not any(closed) else ", closed at both ends" if all(closed) else f", blind, with its bottom at the {'low' if closed[0] else 'high'} end"
        lines.append(line + ".")
    lines.extend(heights(solid, low, high))
    return lines


def heights(solid, low, high):
    """A coarse map of where the surface lies, seen from the top, the front and the right."""
    result = []
    for name, index, sign, across, up in (("top", 2, 1, 0, 1), ("front", 1, -1, 0, 2), ("right side", 0, 1, 1, 2)):
        columns, rows = [np.linspace(low[axis], high[axis], count + 1)[:-1] + (high[axis] - low[axis]) / count / 2 for axis, count in ((across, 15), (up, 11))]
        grid = []
        for v in rows[::-1]:
            line = []
            for u in columns:
                start = np.zeros(3)
                start[across], start[up] = u, v
                end = start.copy()
                start[index], end[index] = (high[index] + 1, low[index] - 1) if sign > 0 else (low[index] - 1, high[index] + 1)
                hits = ray(solid, start, end)
                line.append(f"{hits[0][index]:.1f}" if hits else ".")
            grid.append(f"{'xyz'[up]}={short(v)}: " + " ".join(line))
        result.append(f"Seen from the {name}, the {'xyz'[index]} of the first surface hit (a dot is empty space), for {'xyz'[across]} = {', '.join(short(value) for value in columns)}. " + "; ".join(grid))
    return result


# --- Pictures ------------------------------------------------------------------------------

FONT = {
    "0": "111101101101111", "1": "010110010010111", "2": "111001111100111", "3": "111001111001111", "4": "101101111001001",
    "5": "111100111001111", "6": "111100111101111", "7": "111001010010010", "8": "111101111101111", "9": "111101111001111",
    "-": "000000111000000", ".": "000000000000010", "X": "101101010101101", "Y": "101101010010010", "Z": "111001010100111",
}


def write(image, text, row, column, scale=2):
    for letter in text:
        cells = np.array([int(cell) for cell in FONT[letter]], dtype=bool).reshape(5, 3)
        block = np.kron(cells, np.ones((scale, scale), dtype=bool))
        height, width = block.shape
        if 0 <= row and row + height <= image.shape[0] and 0 <= column and column + width <= image.shape[1]:
            image[row:row + height, column:column + width][block] = 40
        column += width + scale


def nice_step(length, wanted=8):
    raw = length / wanted
    power = 10 ** math.floor(math.log10(max(raw, 1e-9)))
    return next(power * factor for factor in (1, 2, 5, 10) if power * factor >= raw)


def ruled(triangles, normals, direction, size=430):
    """One straight-on view with a ruler along two sides, in the design's own coordinates."""
    image = render_views.draw(triangles, normals, direction, size)[0]
    axes = render_views.camera(direction)
    points = triangles.reshape(-1, 3) @ axes.T
    low, high = points.min(0), points.max(0)
    scale = (size - 36) / max(high[0] - low[0], high[1] - low[1], 1e-6)
    center = (low + high) / 2
    margin = 46
    sheet = np.full((size + margin, size + margin, 3), 255, dtype=np.uint8)
    sheet[:size, margin:] = image
    for side, vector in ((0, axes[0]), (1, axes[1])):
        index = int(np.argmax(np.abs(vector)))
        sign = 1 if vector[index] > 0 else -1
        ends = sorted((low[side] * sign, high[side] * sign))
        step = nice_step((size - 36) / scale)
        for tick in np.arange(math.ceil(ends[0] / step), math.floor(ends[1] / step) + 1) * step:
            spot = int((tick * sign - center[side]) * scale + size / 2)
            text = short(tick)
            width = len(text) * 8
            if side == 0:
                sheet[:size, margin + spot][::4] = 170
                sheet[size:size + 7, margin + spot] = 40
                write(sheet, text, size + 11, max(0, min(size + margin - width, margin + spot - width // 2)))
            else:
                sheet[size - 1 - spot, margin:][::4] = 170
                sheet[size - 1 - spot, margin - 7:margin] = 40
                write(sheet, text, max(0, size - 6 - spot), margin - 10 - width)
        write(sheet, "XYZ"[index], *((size + 28, margin + size // 2) if side == 0 else (size // 2 - 22, 0)), scale=3)
    return sheet


def guide_sheet(solid):
    """The model as it is now, with rulers, so that a change can be placed by reading coordinates."""
    points, faces, _ = arrays(solid)
    triangles = points[faces]
    normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    length = np.linalg.norm(normals, axis=1)
    triangles, normals = triangles[length > 1e-12], normals[length > 1e-12] / length[length > 1e-12, None]
    views = [("top", (0, 0, 1)), ("front", (0, -1, 0)), ("right side", (1, 0, 0)), ("bottom", (0, 0, -1)), ("back", (0, 1, 0))]
    tiles = [ruled(triangles, normals, direction) for _, direction in views]
    corner = render_views.draw(triangles, normals, (0.75, -1.0, 0.8), tiles[0].shape[0])[0]
    tiles.append(corner)
    for tile in tiles:
        tile[:2], tile[-2:], tile[:, :2], tile[:, -2:] = 190, 190, 190, 190
    return render_views.png(np.vstack([np.hstack(tiles[:3]), np.hstack(tiles[3:])]))


# --- The whole design ------------------------------------------------------------------------

def same_operation(op):
    return json.dumps(op, sort_keys=True)


def run_operations(base, operations, tolerant, selection=None, colors=None):
    """Apply every operation in order. In tolerant mode, report what failed and keep the rest.

    colors holds the material of each color and follows every change to the whole model."""
    stock = base.as_original()
    owners = {stock.original_id(): 0}
    failures, adjusted, selected = [], [], None
    pieces = len(stock.decompose())
    if selection == 0:
        selected = stock
    for index, op in enumerate(operations[1:], 1):
        label = f"Operation {index + 1} “{op['label']}” ({op['kind']})"
        try:
            if time.monotonic() - started > BUILD_SECONDS:
                raise Problem(f"{label} was not reached within the build time. Use fewer or simpler operations.", "time")
            if op["kind"] in WHOLE:
                before = stock
                stock = reshape(before, op, label)
                for number in colors or ():
                    colors[number] = reshape_color(colors[number], before, op)
                pieces = max(pieces, len(stock.decompose())) if op["kind"] == "split" else pieces
                selected = stock if index == selection else selected
                continue
            moves = [] if tolerant else None
            before = stock
            ids = set()
            stock, tool = join(before, op, label, moves)
            mesh = stock.to_mesh64()
            ids = {int(value) for value in np.asarray(mesh.run_original_id)} - set(owners)
            owners.update({value: index for value in ids})
            if moves:
                position = {axis: op["position"][axis] + float(shift) for axis, shift in zip("xyz", moves[0])}
                adjusted.append({"index": index, "position": position, "distance": float(np.linalg.norm(moves[0]))})
            if index == selection:
                selected = before ^ tool if op["action"] == "cut" else tool - before
            count = len(stock.decompose())
            if count > pieces and op["action"] == "cut":
                pieces = count  # A cut may split a part on purpose. The picture check sees the pieces.
        except (Problem, FileProblem) as error:
            if not tolerant:
                raise
            failures.append({"index": index, "label": op["label"], "code": getattr(error, "code", "shape"), "error": str(error)})
    return stock, owners, failures, adjusted, selected, pieces


def without_crumbs(stock, base_volume):
    parts = stock.decompose()
    if len(parts) < 2:
        return stock
    kept = [part for part in parts if part.volume() > min(0.05, base_volume * 1e-4)]
    return stock if len(kept) == len(parts) or not kept else Manifold.batch_boolean(kept, OpType.Add)


def loose_parts(stock, operations, owners, allowed):
    """Added material that does not touch the model."""
    parts = sorted(stock.decompose(), key=lambda part: -part.volume())
    failures = []
    if len(parts) <= allowed:
        return failures
    for part in parts:
        ids = {owners.get(int(value)) for value in np.asarray(part.to_mesh64().run_original_id)}
        if 0 in ids or None in ids:
            continue
        index = max(ids)
        rest = joined([other for other in parts if other is not part])
        gap = part.min_gap(rest, 200)
        failures.append({"index": index, "label": operations[index]["label"], "code": "loose",
                         "error": f"“{operations[index]['label']}” is a separate piece, {short(gap)} mm away from the model. Overlap it with the model by at least 0.4 mm. The loose piece spans {spans(part)} mm. {where(rest, part)}"})
    return failures


def regions(solid):
    parts = sorted(solid.decompose(), key=lambda part: -part.volume()) if not solid.is_empty() else []
    return [part for part in parts if part.volume() > 0.02]


def describe_change(before, after, base, owners, comparable):
    """What is different from the version before, measured."""
    lines = []
    mesh = after.to_mesh64()
    points, faces = np.asarray(mesh.vert_properties)[:, :3], np.asarray(mesh.tri_verts).astype(np.int64)
    area = np.linalg.norm(np.cross(points[faces[:, 1]] - points[faces[:, 0]], points[faces[:, 2]] - points[faces[:, 0]]), axis=1) / 2
    owner = np.zeros(len(faces), dtype=np.int64)
    bounds, ids = np.asarray(mesh.run_index) // 3, np.asarray(mesh.run_original_id)
    for run, value in enumerate(ids):
        owner[int(bounds[run]):int(bounds[run + 1])] = owners.get(int(value), 0)
    kept = float(area[owner == 0].sum())
    if comparable:
        for name, solid in (("removed", before - after), ("added", after - before)):
            found = regions(solid)
            total = sum(part.volume() for part in found)
            lines.append(f"Material {name} since the version before: " + (f"{short(total)} mm3 in {len(found)} place(s): " + "; ".join(f"{short(part.volume())} mm3 at {spans(part)}" for part in found[:10]) if found else "none") + ".")
        lines.append("Everything outside those places is exactly as it was.")
    else:
        lines.append("The whole model was resized, turned, stretched or split in this change, so it is not compared place by place.")
    was, now = len(before.decompose()), len(after.decompose())
    lines.append(f"Separate pieces before: {was}. Now: {now}.")
    return lines, owner, kept


def write_stl(path, points, faces):
    corners = points[faces].astype(np.float32)
    alive = (corners[:, 0] != corners[:, 1]).any(1) & (corners[:, 1] != corners[:, 2]).any(1) & (corners[:, 0] != corners[:, 2]).any(1)
    corners = corners[alive]
    normal = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
    normal /= np.maximum(np.linalg.norm(normal, axis=1), 1e-20)[:, None]
    rows = np.zeros(len(corners), dtype=np.dtype([("normal", "<f4", 3), ("points", "<f4", (3, 3)), ("extra", "<u2")]))
    rows["normal"], rows["points"] = normal, corners
    with open(path, "wb") as target:
        target.write(b"PrintLab AI | coordinates in millimeters".ljust(80, b" ") + len(corners).to_bytes(4, "little"))
        target.write(rows.tobytes())


def divided(stock, colors, changed):
    """The finished model as one solid for each color. New material gets the color that most of the model has."""
    if not changed:
        return colors
    main = max(colors, key=lambda number: colors[number].volume())
    result = {}
    for number, material in colors.items():
        if number != main:
            kept = [part for part in (material ^ stock).decompose() if part.volume() > 1e-3]
            if kept:
                result[number] = joined(kept)
    rest = stock - joined(list(result.values())) if result else stock
    kept = [part for part in rest.decompose() if part.volume() > 1e-3]
    if kept:
        result[main] = joined(kept)
    return dict(sorted(result.items()))


def packed(solids, origin):
    """A preview with shared corners: counts, then points in 1/500 mm, then the corners of each triangle."""
    points, faces, start = [], [], 0
    for solid in solids:
        corners, triangles, _ = arrays(solid)
        points.append(corners - origin)
        faces.append(triangles + start)
        start += len(corners)
    points, faces = np.concatenate(points), np.concatenate(faces)
    unit = max(float(np.abs(points).max()) / 32_000, 1 / 500)
    data = len(points).to_bytes(4, "little") + len(faces).to_bytes(4, "little") + np.array([unit], dtype="<f4").tobytes()
    return data + np.round(points / unit).astype("<i2").tobytes() + b"\0" * (len(points) * 6 % 4) + faces.astype("<u4").tobytes()


def write_colors(path, name, regions, origin, dimensions, hues):
    """The parts file the Bambu Studio download is made from, in the same form as for models made here."""
    fine = {}
    for number, solid in regions.items():
        points, faces, _ = arrays(solid)
        fine[number] = (points - origin)[faces].astype("<f4")
    plate, x, y = load_kernel().lay_out([dimensions], len(regions) > 1)[0]
    header = json.dumps({"version": 1, "bed": load_kernel().BED, "parts": [{"name": name, "size": dimensions, "plate": plate, "bed": [x, y],
                         "regions": [{"color": number, "triangles": len(mesh)} for number, mesh in fine.items()]}]}).encode()
    path.write_bytes(len(header).to_bytes(4, "little") + header + b"".join(mesh.tobytes() for mesh in fine.values()))
    part = {"name": name, "dimensions": dimensions, "origin": origin.tolist(), "place": [0.0, 0.0, 0.0], "plate": plate, "bed": [x, y], "volume": sum(solid.volume() for solid in regions.values())}
    return part, [(fine[number].astype(np.float64), hues[number - 1]) for number in fine]


def preview_of(solid, size):
    if solid.num_tri() <= PREVIEW_TRIANGLES:
        return solid, False
    lighter = solid
    for share in (3e-4, 6e-4, 1.2e-3, 2.5e-3, 5e-3, 1e-2):
        lighter = lighter.simplify(size * share)
        if lighter.num_tri() <= PREVIEW_TRIANGLES:
            return lighter, True
    return None, True


def build(design, folder, tolerant=False, selection=None, previous=None):
    """The finished model, its measurements and its pictures, as files next to the output."""
    load_kernel()
    operations = [dict(op) for op in design["operations"]]
    base = model_file.load_base(source_path("npz"), operations[0].get("objects"))
    unit = operations[0].get("scale", 1)
    seat = seat_of(base)
    placed = lambda solid: solid.translate(seat).scale((unit, unit, unit)) if unit != 1 else solid.translate(seat)
    base = placed(base)
    hues = [color["hex"] for color in design.get("colors") or []]
    colors = {number: placed(solid) for number, solid in model_file.load_colors(source_path("npz"), operations[0].get("objects")).items() if number <= len(hues)} if hues and selection is None else {}
    stock, owners, failures, adjusted, selected, pieces = run_operations(base, operations, tolerant, selection, colors)
    stock = without_crumbs(stock, base.volume())
    if design.get("layout") != "plate":
        loose = loose_parts(stock, operations, owners, pieces)
        if loose and not tolerant:
            raise Problem(loose[0]["error"])
        failures += loose
    low, high = box_of(stock)
    dimensions = [float(value) for value in high - low]
    if any(value < 0.2 or value > 500 for value in dimensions):
        raise Problem(f"The finished model must be between 0.2 and 500 mm on each axis. It measures {' x '.join(short(value) for value in dimensions)} mm. Use a resize operation.")
    origin = np.array([(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, low[2]])
    if selected is not None:
        if selected.is_empty():
            raise Problem("This feature has no visible volume in the finished model.")
        lighter, _ = preview_of(selected, max(dimensions))
        points, faces, _ = arrays(lighter or selected)
        write_stl(folder / "selected.stl", points - origin, faces)
        return {"stl": base64.b64encode((folder / "selected.stl").read_bytes()).decode(), "dimensions": dimensions, "origin": origin.tolist(), "volume": selected.volume()}
    payload = {"dimensions": dimensions, "origin": origin.tolist(), "volume": stock.volume(), "solidCount": len(stock.decompose()), "omittedOperations": [], "imported": True}
    points, faces, _ = arrays(stock)
    write_stl(folder / "result.stl", points - origin, faces)
    lighter, reduced = preview_of(stock, max(dimensions))
    painted = None
    if colors:
        regions = divided(stock, colors, any(op["kind"] not in WHOLE for op in operations[1:]))
        part, painted = write_colors(folder / "result.mesh", str(design.get("name") or "Model")[:80], regions, origin, dimensions, hues)
        shown = list(regions.values())
        for share in (0, 1e-4, 2e-4, 4e-4, 8e-4, 1.6e-3, 3.2e-3, 6.4e-3):
            shown = [solid.simplify(max(dimensions) * share) for solid in shown] if share else shown
            if sum(solid.num_tri() for solid in shown) <= COLOR_PREVIEW_TRIANGLES:
                break
        payload.update(parts=[part], packed=base64.b64encode(packed(shown, origin)).decode(), reducedPreview=sum(solid.num_tri() for solid in shown) < sum(solid.num_tri() for solid in regions.values()),
                       regions=[{"part": 1, "color": number, "triangles": solid.num_tri()} for number, solid in zip(regions, shown)])
    elif lighter is None:
        payload["previewUnavailable"] = True
    else:
        shown, corners, _ = arrays(lighter)
        write_stl(folder / "preview.stl", shown - origin, corners)
        payload["stl"] = base64.b64encode((folder / "preview.stl").read_bytes()).decode()
    payload.setdefault("reducedPreview", reduced and lighter is not None)
    facts = {"landmarks": landmarks(stock)}
    if tolerant:
        payload.update(failures=failures, adjusted=adjusted)
        earlier, comparable = base, True
        old = {same_operation(op) for op in operations[1:]}
        if previous:
            previous_operations = [dict(op) for op in previous["operations"]]
            whole = lambda items: [same_operation(op) for op in items if op["kind"] in WHOLE]
            comparable = whole(previous_operations) == whole(operations) and same_operation(previous_operations[0]) == same_operation(operations[0])
            earlier = run_operations(base, previous_operations, True)[0]
            old = {same_operation(op) for op in previous_operations}
        else:
            comparable = not any(op["kind"] in WHOLE for op in operations)
            old = set()
        change, owner, kept = describe_change(earlier, stock, base, owners, comparable)
        payload["change"] = change
        # Resizing and stretching change every surface on purpose, so there is no share to report.
        payload["keptSurface"] = min(1, kept / max(base.surface_area(), 1e-9)) if not any(op["kind"] in WHOLE for op in operations) else None
        fresh = np.array([index > 0 and same_operation(op) not in old for index, op in enumerate(operations)])
        try:
            if painted and not fresh.any():
                picture, views = render_views.color_sheet([part["name"]], [np.concatenate([mesh for mesh, _ in painted])], [painted])
            else:
                picture, views = render_views.contact_sheet(folder / "result.stl", tint=tint_for(stock, points, faces, owner, fresh))
            (folder / "result.png").write_bytes(picture)
            payload["views"] = views
        except Exception as error:
            print("Preview pictures failed:", error, file=sys.stderr)
    (folder / "guide.png").write_bytes(guide_sheet(stock if stock.num_tri() < 400_000 else stock.simplify(max(dimensions) * 2e-4)))
    (folder / "facts.json").write_text(json.dumps(facts))
    if tolerant or selection is None:
        exact = exact_step(design, operations, adjusted, failures, folder, stock.volume())
        payload["exact"] = exact
    return payload


def tint_for(stock, points, faces, owner, fresh):
    """One flag for each triangle of the STL: is this surface new in this version?"""
    corners = points[faces].astype(np.float32)
    alive = (corners[:, 0] != corners[:, 1]).any(1) & (corners[:, 1] != corners[:, 2]).any(1) & (corners[:, 0] != corners[:, 2]).any(1)
    return fresh[np.clip(owner[alive], 0, len(fresh) - 1)]


# --- The same change on real CAD solids --------------------------------------------------------

def source_path(kind):
    return Path(os.environ["PRINTLAB_SOURCE"]).with_suffix("." + kind)


def exact_step(design, operations, adjusted, failures, folder, volume):
    """A STEP file came in, so try to give a STEP file back. Never at the expense of the build."""
    if not source_path("step").is_file():
        return False
    left = BUILD_SECONDS + 40 - (time.monotonic() - started)
    if left < 8:
        return False
    failed = {failure["index"] for failure in failures}
    moved = {item["index"]: item["position"] for item in adjusted}
    steps = [{**op, "position": moved[index]} if index in moved else op for index, op in enumerate(operations) if index not in failed]
    (folder / "exact.json").write_text(json.dumps({"operations": steps, "volume": volume, "layout": design.get("layout")}))
    try:
        done = subprocess.run([sys.executable, __file__, "exact", str(folder / "exact.json"), str(folder / "result.step")], timeout=left, capture_output=True)
        return done.returncode == 0 and (folder / "result.step").is_file()
    except subprocess.TimeoutExpired:
        (folder / "result.step").unlink(missing_ok=True)
        return False


def build_exact(plan_path, output):
    cad = load_kernel()
    cq = cad.cq
    plan = json.loads(Path(plan_path).read_text())
    first, *rest = plan["operations"]
    solids, _ = model_file.read_step(source_path("step"))
    if first.get("objects"):
        solids = [solids[index] for index in first["objects"]]
    whole = lambda items: items[0] if len(items) == 1 else cq.Compound.makeCompound(items)
    stock = whole(solids)

    def limits(shape):
        box = shape.BoundingBox(tolerance=0.001)
        return np.array([box.xmin, box.ymin, box.zmin]), np.array([box.xmax, box.ymax, box.zmax])

    low, high = limits(stock)
    # Use the same corner as the triangles, which decide where everything goes.
    fine = model_file.load_base(source_path("npz"), first.get("objects"))
    low, high = box_of(fine)
    stock = stock.translate(cq.Vector(-(low[0] + high[0]) / 2, -(low[1] + high[1]) / 2, -low[2]))
    if first.get("scale", 1) != 1:
        stock = stock.scale(first["scale"])
    for index, op in enumerate(rest, 1):
        label = f"Operation {index + 1}"
        low, high = limits(stock)
        middle = (low + high) / 2
        if op["kind"] == "resize":
            x, y, z = (op["factor"][axis] for axis in "xyz")
            foot = cq.Vector(middle[0], middle[1], low[2])
            stock = stock.translate(foot * -1)
            stock = stock.scale(x) if x == y == z else stock.transformGeometry(cq.Matrix([[x, 0, 0, 0], [0, y, 0, 0], [0, 0, z, 0]]))
            stock = stock.translate(foot)
        elif op["kind"] in ("turn", "mirror"):
            stock = stock.translate(cq.Vector(*(-middle)))
            if op["kind"] == "turn":
                for number, axis in enumerate("xyz"):
                    if op["rotation"][axis]:
                        stock = stock.rotate((0, 0, 0), tuple(int(number == i) for i in range(3)), op["rotation"][axis])
            else:
                stock = stock.mirror({"x": "YZ", "y": "XZ", "z": "XY"}[op["axis"]])
            bottom, top = limits(stock)
            stock = stock.translate(cq.Vector(middle[0] - (bottom[0] + top[0]) / 2, middle[1] - (bottom[1] + top[1]) / 2, low[2] - bottom[2]))
        elif op["kind"] in ("stretch", "split"):
            number, amount, at = "xyz".index(op["axis"]), op["amount"], op["at"]
            direction = cq.Vector(*(int(number == i) for i in range(3)))

            def between(start, end):
                corner, size = low - 1, high - low + 2
                corner, size = corner.copy(), size.copy()
                corner[number], size[number] = start, end - start
                return cq.Solid.makeBox(*size, cq.Vector(*corner))

            below = stock.intersect(between(low[number] - 1, at))
            above = stock.intersect(between(at - min(amount, 0) if op["kind"] == "stretch" else at, high[number] + 1))
            parts = [below, above.translate(direction * amount if op["kind"] == "stretch" else cq.Vector(*apart(op["axis"], at, amount, low, high)))]
            if op["kind"] == "stretch" and amount > 0:
                faces = [face for face in below.Faces() if abs(face.normalAt().dot(direction)) > 0.9999 and abs(face.Center().toTuple()[number] - at) < 1e-4]
                parts[1:1] = [cq.Solid.extrudeLinear(face, direction * amount) for face in faces]
            stock = parts[0].fuse(*parts[1:]).clean() if op["kind"] == "stretch" else cq.Compound.makeCompound([solid for part in parts for solid in part.Solids()])
        else:
            stock, _ = cad.add_to_model(stock, op, label)
    if not stock.isValid() or abs(stock.Volume() - plan["volume"]) > 0.01 * plan["volume"] + 0.5:
        raise SystemExit("The exact solid does not match the checked model.")
    low, high = limits(stock)
    stock.translate(cq.Vector(-(low[0] + high[0]) / 2, -(low[1] + high[1]) / 2, -low[2])).exportStep(str(output))


# --- Opening a file for the first time -----------------------------------------------------------

def inspect(path, name, folder):
    """Read, repair and store an uploaded file, and say what is in it."""
    folder = Path(folder)
    model = model_file.read_model(path, name)
    model_file.lighten(model["objects"])
    model_file.save_base(model, folder / "base.npz")
    if model.get("exact"):
        (folder / "base.step").write_bytes(Path(model["path"]).read_bytes())
    objects = []
    for item in model["objects"]:
        low, high = box_of(item["solid"])
        objects.append({"name": " ".join(str(item["name"]).split())[:60] or "Part", "size": [float(value) for value in high - low], "triangles": item["solid"].num_tri(), "repairs": item["repairs"]})
    whole = joined([item["solid"] for item in model["objects"]])
    low, high = box_of(whole)
    return {"format": model["format"], "objects": objects, "size": [float(value) for value in high - low], "triangles": whole.num_tri(), "pieces": len(whole.decompose()),
            "exact": bool(model.get("exact")), "separate": bool(model.get("separate")), **({"colors": model["colors"]} if model.get("colors") else {})}


def main(mode, *arguments):
    if mode == "exact":
        return build_exact(*arguments)
    if mode == "inspect":
        path, name, folder = arguments
        try:
            result = {"status": 200, "payload": inspect(path, name, folder)}
        except FileProblem as error:
            result = {"status": 422, "payload": {"error": str(error), "code": "unreadable_model"}}
        except MemoryError:
            result = {"status": 422, "payload": {"error": "This model is too detailed to open. Look for a lighter version of it.", "code": "unreadable_model"}}
        Path(folder, "result.json").write_text(json.dumps(result))
        return
    design_path, folder, selected, tolerance, previous = (*arguments, "", "", "")[:5]
    folder = Path(folder)
    try:
        design = json.loads(Path(design_path).read_text())
        earlier = json.loads(Path(previous).read_text()) if previous else None
        result = {"status": 200, "payload": build(design, folder, tolerance == "tolerant", int(selected) if selected else None, earlier)}
    except (ValueError, FileProblem) as error:
        result = {"status": 422, "payload": {"error": str(error), "code": "empty_solid" if getattr(error, "code", "") == "empty_solid" else "invalid_geometry"}}
    (folder / "result.json").write_text(json.dumps(result))


if __name__ == "__main__":
    main(*sys.argv[1:])
