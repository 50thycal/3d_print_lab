from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepTools import BRepTools
from OCP.gp import gp_Dir, gp_Lin, gp_Pnt
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
import base64
import json
import math
import os
import sys
import time
from pathlib import Path

import cadquery as cq
from cadquery.occ_impl.shapes import offset

started = time.monotonic()
# Leave room to export and return the solid before the process limit of 215 seconds.
REPAIR_SECONDS = 95
# After this a build saves its progress and goes on in the next pass. Without a next pass it hands over what it has.
BUILD_SECONDS = float(os.environ.get("PRINTLAB_PASS_SECONDS") or 165)


def remembered(name):
    """Shapes never change once made, and the checks below ask for the same facts many times."""
    measure = getattr(cq.Shape, name)

    def once(shape, *args, **options):
        if args or options:
            return measure(shape, *args, **options)
        known = shape.__dict__.setdefault("_measured", {})
        if name not in known:
            known[name] = measure(shape)
        return known[name]

    setattr(cq.Shape, name, once)


for fact in ("Volume", "isValid"):
    remembered(fact)


def xyz(vector):
    return tuple(vector[axis] for axis in "xyz")


def size_of(value):
    return f"{value:.2f}".rstrip("0").rstrip(".") if abs(value) >= 0.005 else "0"


class ShapeError(ValueError):
    """The operation's own numbers cannot form a solid. The message says which."""


# --- Paths made of straight lines and arcs ---------------------------------------------

def circle_through(start, via, end):
    a, b = via - start, end - start
    normal = a.cross(b)
    if normal.Length < 1e-6 * max(1, a.Length * b.Length):
        return None
    scale = normal.Length ** 2 * 2
    offset = normal.cross(a) * (b.Length ** 2 / scale) + b.cross(normal) * (a.Length ** 2 / scale)
    return start + offset, offset.Length, normal.normalized()


def read_path(path, flat):
    def point(value):
        return cq.Vector(value["x"], value["y"], 0 if flat else value["z"])

    here = first = point(path["start"])
    pieces = []
    for segment in path["segments"]:
        end = point(segment["to"])
        via = point(segment["via"]) if segment.get("via") else None
        arc = circle_through(here, via, end) if via is not None else None
        if arc and arc[1] < 5000:
            pieces.append(("arc", here, end, via, arc))
        elif (end - here).Length > 1e-4:
            pieces.append(("line", here, end))
        elif via is not None and (via - here).Length > 1e-4:
            raise ShapeError("An arc starts and ends at the same point. Draw a full circle as two arcs.")
        here = end
    if path["closed"] and (first - here).Length > 1e-4:
        pieces.append(("line", here, first))
    if not pieces:
        raise ShapeError("The path has no length.")
    return pieces


def rounded(pieces, radius, closed, keep=lambda corner: False):
    """Round the corners between straight segments, shrinking the radius where a side is short."""
    if radius <= 0:
        return pieces
    count = len(pieces)
    trims = {}
    for index in range(count if closed else count - 1):
        after = (index + 1) % count
        if index == after or pieces[index][0] != "line" or pieces[after][0] != "line" or keep(pieces[index][2]):
            continue
        incoming = (pieces[index][2] - pieces[index][1])
        outgoing = (pieces[after][2] - pieces[after][1])
        turn = incoming.getAngle(outgoing)
        if turn < 0.02 or turn > math.pi - 0.02:
            continue
        trim = min(radius * math.tan(turn / 2), incoming.Length * 0.49, outgoing.Length * 0.49)
        trims[index] = (trim, incoming.normalized(), outgoing.normalized(), turn)
    result = []
    for index, piece in enumerate(pieces):
        before, after = trims.get((index - 1) % count if closed or index else None), trims.get(index)
        if piece[0] == "line" and (before or after):
            start = piece[1] + before[2] * before[0] if before else piece[1]
            end = piece[2] - after[1] * after[0] if after else piece[2]
            if (end - start).Length > 1e-4:
                result.append(("line", start, end))
        else:
            result.append(piece)
        if after:
            corner, (trim, incoming, outgoing, turn) = piece[2], after
            start, end = corner - incoming * trim, corner + outgoing * trim
            inward = (outgoing - incoming).normalized()
            actual = trim / math.tan(turn / 2)
            via = corner + inward * (actual / math.cos(turn / 2) - actual)
            result.append(("arc", start, end, via, circle_through(start, via, end)))
    return result


def sweep_angle(piece):
    _, start, end, via, (center, _, normal) = piece
    a, b = start - center, end - center
    angle = math.atan2(normal.dot(a.cross(b)), a.dot(b))
    return angle if angle > 0 else angle + 2 * math.pi


def piece_points(piece, error=0.05):
    if piece[0] == "line":
        return [piece[1], piece[2]]
    _, start, _, _, (center, radius, normal) = piece
    angle = sweep_angle(piece)
    steps = max(2, math.ceil(angle / (2 * math.acos(max(0.2, 1 - error / max(radius, error * 1.3))))))
    spoke, side = start - center, normal.cross(start - center)
    return [center + spoke * math.cos(angle * i / steps) + side * math.sin(angle * i / steps) for i in range(steps + 1)]


def pipe_pieces(op):
    """The bends of a tube: one flowing curve through the points, or straight legs with rounded corners."""
    closed, pieces = op["path"]["closed"], read_path(op["path"], False)
    if op.get("smooth"):
        return smooth_arcs(pieces, closed), closed
    return rounded(pieces, op["cornerRadius"], closed), closed


def polyline(pieces, error=0.05):
    points = []
    for piece in pieces:
        points.extend(piece_points(piece, error)[1 if points else 0:])
    return points


def smooth_points(pieces, closed, per_span=8):
    """A centripetal Catmull-Rom curve. It passes through every corner without overshooting it."""
    points = [pieces[0][1]] + [piece[2] for piece in pieces]
    if closed:
        points = points[:-1]
    if len(points) < 3:
        return points
    count = len(points)

    def at(index):
        if closed:
            return points[index % count]
        if index < 0:
            return points[0] * 2 - points[1]
        if index >= count:
            return points[-1] * 2 - points[-2]
        return points[index]

    curve = []
    for index in range(count if closed else count - 1):
        a, b, c, d = (at(index + offset) for offset in (-1, 0, 1, 2))
        t1 = max((b - a).Length, 1e-6) ** 0.5
        t2 = t1 + max((c - b).Length, 1e-6) ** 0.5
        t3 = t2 + max((d - c).Length, 1e-6) ** 0.5
        for step in range(per_span):
            t = t1 + (t2 - t1) * step / per_span
            p = a * ((t1 - t) / t1) + b * (t / t1)
            q = b * ((t2 - t) / (t2 - t1)) + c * ((t - t1) / (t2 - t1))
            r = c * ((t3 - t) / (t3 - t2)) + d * ((t - t2) / (t3 - t2))
            s = p * ((t2 - t) / t2) + q * (t / t2)
            u = q * ((t3 - t) / (t3 - t1)) + r * ((t - t1) / (t3 - t1))
            curve.append(s * ((t2 - t) / (t2 - t1)) + u * ((t - t1) / (t2 - t1)))
    if not closed:
        curve.append(points[-1])
    return curve


def arc_between(start, end, heading):
    """The arc that leaves start in this direction and arrives at end."""
    chord = end - start
    side = heading - chord * (heading.dot(chord) / chord.Length ** 2)
    if side.Length < 1e-5:
        return ("line", start, end)
    rise = chord.Length / 2 * math.tan(math.atan2(side.Length, heading.dot(chord) / chord.Length) / 2)
    via = (start + end) * 0.5 + side.normalized() * rise
    circle = circle_through(start, via, end)
    return ("arc", start, end, via, circle) if circle and circle[1] < 5000 else ("line", start, end)


def smooth_arcs(pieces, closed, spans=8):
    """A smooth curve made of tangent arcs, flat or in space. The kernel handles arcs far better than splines."""
    fine = smooth_points(pieces, closed, spans)
    if len(fine) < 3:
        return [piece for piece in pieces if piece[0] == "line"] or pieces
    count = len(fine)
    # Arcs go straight from point to point, so an S or a scroll stays as round as its points allow.
    marks = list(range(0, count, spans))
    heading = {}
    for index in marks:
        if closed or 0 < index < count - 1:
            heading[index] = ((fine[(index + 1) % count] - fine[index]).normalized() + (fine[index] - fine[index - 1]).normalized()).normalized()
    if not closed:
        # An open end carries on the bend of its neighbour, which makes that stretch one arc.
        for end, beside in ((marks[0], marks[1]), (marks[-1], marks[-2])):
            along = (fine[beside] - fine[end]).normalized()
            heading[end] = (along * (2 * heading[beside].dot(along)) - heading[beside]).normalized()
    result = []
    for index, here in enumerate(marks):
        if index + 1 == len(marks) and not closed:
            break
        there = marks[(index + 1) % len(marks)]
        start, end, first, last = fine[here], fine[there], heading[here], heading[there]
        span, both = end - start, first + last
        spread = 2 * (1 - first.dot(last))
        if spread < 1e-9:
            reach = span.dot(span) / max(4 * span.dot(last), 1e-9)
        else:
            reach = (-span.dot(both) + math.sqrt(max(0, span.dot(both) ** 2 + spread * span.dot(span)))) / spread
        middle = (start + end + (first - last) * reach) * 0.5
        opening = arc_between(start, middle, first)
        closing = arc_between(end, middle, last * -1)
        closing = (closing[0], closing[2], closing[1], *((closing[3], circle_through(closing[2], closing[3], closing[1])) if closing[0] == "arc" else ()))
        result.extend([opening, closing])
    return result


def path_edge(piece):
    return cq.Edge.makeLine(piece[1], piece[2]) if piece[0] == "line" else cq.Edge.makeThreePointArc(piece[1], arc_middle(piece), piece[2])


def arc_middle(piece):
    _, start, _, _, (center, _, normal) = piece
    half = sweep_angle(piece) / 2
    spoke = start - center
    return center + spoke * math.cos(half) + normal.cross(spoke) * math.sin(half)


def crossing(points, closed):
    """The first place where a flat outline crosses itself, or None."""
    chain = points if not closed or (points[0] - points[-1]).Length < 1e-6 else points + [points[0]]
    segments = [(a, b) for a, b in zip(chain, chain[1:]) if (b - a).Length > 1e-7]
    total = len(segments)
    for i in range(total):
        (a, b) = segments[i]
        for j in range(i + 2, total):
            if closed and i == 0 and j == total - 1:
                continue
            (c, d) = segments[j]
            if max(a.x, b.x) < min(c.x, d.x) or max(c.x, d.x) < min(a.x, b.x) or max(a.y, b.y) < min(c.y, d.y) or max(c.y, d.y) < min(a.y, b.y):
                continue
            first, second = b - a, d - c
            scale = first.x * second.y - first.y * second.x
            if abs(scale) < 1e-12:
                continue
            gap = c - a
            t = (gap.x * second.y - gap.y * second.x) / scale
            u = (gap.x * first.y - gap.y * first.x) / scale
            if -1e-9 <= t <= 1 + 1e-9 and -1e-9 <= u <= 1 + 1e-9:
                return a + first * t
    return None


def outline_wire(path, corner=0, smooth=False, role="outline"):
    pieces = read_path({**path, "closed": True}, True)
    pieces = smooth_arcs(pieces, True) if smooth else rounded(pieces, corner, True)
    points = polyline(pieces, 0.1)
    clash = crossing(points, True)
    if clash is not None:
        raise ShapeError(f"The {role} crosses itself near x {size_of(clash.x)}, y {size_of(clash.y)}. List its points in order around the shape.")
    return cq.Wire.assembleEdges([path_edge(piece) for piece in pieces]), points


def solid_face(op, depth):
    outer, points = outline_wire(op["profile"], op["cornerRadius"], op["smooth"])
    holes = [outline_wire(hole, op["cornerRadius"], op["smooth"], f"hole {index + 1} outline")[0] for index, hole in enumerate(op["holes"])]
    box = outer.BoundingBox()
    for index, hole in enumerate(holes):
        bounds = hole.BoundingBox()
        if bounds.xmin < box.xmin or bounds.xmax > box.xmax or bounds.ymin < box.ymin or bounds.ymax > box.ymax:
            raise ShapeError(f"Hole {index + 1} reaches outside the outline. Keep it inside, or use a separate cut.")
    return cq.Solid.extrudeLinear(outer, holes, cq.Vector(0, 0, depth))


def disc(center, radius, depth):
    return cq.Solid.makeCylinder(radius, depth, center)


def flat_piece(piece, width, depth):
    half = width / 2
    up = cq.Vector(0, 0, depth)
    if piece[0] == "line":
        along = (piece[2] - piece[1]).normalized()
        side = cq.Vector(-along.y, along.x, 0) * half
        wire = cq.Wire.makePolygon([piece[1] + side, piece[1] - side, piece[2] - side, piece[2] + side], close=True)
        return cq.Solid.extrudeLinear(wire, [], up)
    _, start, end, _, (center, radius, _) = piece
    middle = arc_middle(piece)
    if radius <= half * 1.02:
        return None
    ends = [(point - center).normalized() for point in (start, middle, end)]
    outer = [center + spoke * (radius + half) for spoke in ends]
    inner = [center + spoke * (radius - half) for spoke in ends]
    edges = [cq.Edge.makeThreePointArc(*outer), cq.Edge.makeLine(outer[2], inner[2]), cq.Edge.makeThreePointArc(*reversed(inner)), cq.Edge.makeLine(inner[0], outer[0])]
    return cq.Solid.extrudeLinear(cq.Wire.assembleEdges(edges), [], up)


def stroke_pieces(op):
    width, depth, closed = op["width"], op["depth"], op["path"]["closed"]
    pieces = read_path(op["path"], True)
    pieces = smooth_arcs(pieces, closed) if op["smooth"] else rounded(pieces, op["cornerRadius"], closed)
    solids = []
    for piece in pieces:
        solid = flat_piece(piece, width, depth)
        if solid is None:
            points = piece_points(piece)
            solids.extend(flat_piece(("line", a, b), width, depth) for a, b in zip(points, points[1:]))
            solids.extend(disc(point, width / 2, depth) for point in points[1:-1])
        else:
            solids.append(solid)
    joints = [piece[1] for piece in pieces] + ([] if closed else [pieces[-1][2]])
    return solids + [disc(point, width / 2, depth) for point in joints]


def merged(solids):
    if len(solids) == 1:
        return solids[0]
    try:
        result = solids[0].fuse(*solids[1:]).clean()
        if result.isValid() and result.Volume() > 0:
            return result
    except Exception:
        pass
    result = solids[0]
    for solid in solids[1:]:
        result = result.fuse(solid)
    return result


def tube_pieces(points, radius, closed):
    """Short straight tubes along a path. Gentle bends are mitred and only sharp corners get a ball."""
    chain = [point for index, point in enumerate(points) if index == 0 or (point - points[index - 1]).Length > 1e-4]
    legs = list(zip(chain, chain[1:]))
    turns = [(b - a).getAngle(d - c) for (a, b), (c, d) in zip(legs, legs[1:])]
    if closed and legs:
        turns.append((legs[-1][1] - legs[-1][0]).getAngle(legs[0][1] - legs[0][0]))
    reach = [radius * math.tan(turn / 2) if turn < 0.7 else 0 for turn in turns]
    solids = []
    for index, (a, b) in enumerate(legs):
        along = (b - a).normalized()
        before = reach[index - 1] if index or closed else 0
        after = reach[index] if index < len(reach) else 0
        solids.append(cq.Solid.makeCylinder(radius, (b - a).Length + before + after, a - along * before, along))
    for index, turn in enumerate(turns):
        if turn >= 0.7:
            solids.append(cq.Workplane().sphere(radius).val().translate(legs[index][1]))
    return solids


def mitred_tube(points, radius, closed):
    """One tube along a chain of straight legs, or its separate pieces joined when that fails."""
    chain = [point for index, point in enumerate(points) if index == 0 or (point - points[index - 1]).Length > 1e-4]
    try:
        wire = cq.Wire.makePolygon(chain)
        length = sum((b - a).Length for a, b in zip(chain, chain[1:]))
        solid = swept_tube(wire, radius, chain[0], chain[1] - chain[0], length, transitionMode="right")
        if solid is not None:
            return solid
    except Exception:
        pass
    return merged(tube_pieces(chain, radius, closed))


def swept_tube(wire, radius, start, tangent, length, **options):
    ring = cq.Wire.makeCircle(radius, start, tangent)
    solid = cq.Solid.sweep(ring, [], wire, True, **options)
    if not solid.isValid():
        return None
    expected = math.pi * radius ** 2 * length
    return solid if abs(solid.Volume() - expected) <= expected * 0.12 else None


def pipe(op):
    radius, (pieces, closed) = op["radius"], pipe_pieces(op)
    for piece in pieces:
        if piece[0] == "arc" and piece[4][1] <= radius:
            raise ShapeError(f"A bend of radius {size_of(piece[4][1])} mm is too tight for a tube of radius {size_of(radius)} mm. Widen the bend or use a thinner tube.")
    edges = [path_edge(piece) for piece in pieces]
    length = sum(edge.Length() for edge in edges)
    try:
        solid = swept_tube(cq.Wire.assembleEdges(edges), radius, pieces[0][1], edges[0].tangentAt(0), length, transitionMode="round")
        if solid is not None:
            return solid
    except Exception:
        pass
    return mitred_tube(polyline(pieces, max(0.05, radius * 0.03)), radius, closed)


def spline_tube(op):
    points = []
    for value in op["points"]:
        point = cq.Vector(*xyz(value))
        if not points or (point - points[-1]).Length > 1e-3:
            points.append(point)
    if len(points) < 2:
        raise ShapeError("The path needs at least two different points.")
    radius = op["radius"]
    closed = len(points) > 3 and (points[0] - points[-1]).Length < 1e-3
    straight = all(circle_through(points[0], point, points[-1]) is None for point in points[1:-1])
    if straight and not closed:
        edge = cq.Edge.makeLine(points[0], points[-1])
    elif closed:
        edge = cq.Edge.makeSpline(points[:-1], periodic=True)
    else:
        edge = cq.Edge.makeSpline(points)
    for options in ({"isFrenet": True}, {"isFrenet": False}):
        try:
            solid = swept_tube(edge, radius, edge.positionAt(0), edge.tangentAt(0), edge.Length(), **options)
            if solid is not None:
                return solid
        except Exception:
            continue
    # The kernel could not bend a tube this tightly. A chain of short tubes always forms.
    lines = [("line", a, b) for a, b in zip(points, points[1:])]
    curve = smooth_points(lines, closed, 5)
    return mitred_tube(curve + ([curve[0]] if closed else []), radius, closed)


def rounded_box(op):
    size, edges = xyz(op["size"]), op["edges"]
    limits = {"vertical": size[:2], "top": size, "all": size}[edges]
    room = min(limits) / 2
    if edges == "top":
        room = min(size[0] / 2, size[1] / 2, size[2])
    radius = min(op["radius"], room * 0.995)
    for scale in (1, 0.98, 0.9):
        try:
            box = cq.Workplane().box(*size)
            if edges in ("vertical", "all"):
                box = box.edges("|Z").fillet(radius * scale)
            if edges == "all":
                box = box.faces(">Z or <Z").edges().fillet(min(radius, size[2] / 2) * scale * 0.999)
            elif edges == "top":
                box = box.faces(">Z").edges().fillet(radius * scale)
            if box.val().isValid():
                return box.val()
        except Exception:
            continue
    raise ShapeError(f"A {size_of(op['radius'])} mm edge radius does not fit this box. Use a smaller radius.")


def section_wire(section):
    width, depth, center = section["width"], section["depth"], cq.Vector(section["x"], section["y"], section["z"])
    if section["shape"] == "ellipse":
        if abs(width - depth) < 1e-6:
            return cq.Wire.makeCircle(width / 2, center, cq.Vector(0, 0, 1))
        major, minor, turn = (width, depth, 0) if width > depth else (depth, width, 90)
        return cq.Wire.assembleEdges([cq.Edge.makeEllipse(major / 2, minor / 2, center, xdir=cq.Vector(0, 1, 0) if turn else cq.Vector(1, 0, 0))])
    x, y = width / 2, depth / 2
    corners = [cq.Vector(-x, -y), cq.Vector(x, -y), cq.Vector(x, y), cq.Vector(-x, y)]
    pieces = rounded([("line", a, b) for a, b in zip(corners, corners[1:] + corners[:1])], section["cornerRadius"], True)
    edges = [cq.Edge.makeLine(p[1], p[2]) if p[0] == "line" else cq.Edge.makeThreePointArc(p[1], p[3], p[2]) for p in pieces]
    return cq.Wire.assembleEdges(edges).translate(center)


def loft(op):
    sections = sorted(op["sections"], key=lambda section: section["z"])
    if any(b["z"] - a["z"] < 0.05 for a, b in zip(sections, sections[1:])):
        raise ShapeError("Two loft sections share a height. Give each section its own z.")
    solid = cq.Solid.makeLoft([section_wire(section) for section in sections], op["ruled"])
    if not solid.isValid() or solid.Volume() <= 0:
        solid = cq.Solid.makeLoft([section_wire(section) for section in sections], True)
    return solid


def hollow_section(pieces, wall):
    """The inside of a turned part: the full silhouette moved inward, kept on one side of the axis."""
    right = [piece for piece in pieces if max(point.x for point in piece_points(piece)) > 0.02]
    flip = lambda point: cq.Vector(-point.x, point.y, 0)
    left = []
    for piece in reversed(right):
        start, end = flip(piece[2]), flip(piece[1])
        left.append(("line", start, end) if piece[0] == "line" else ("arc", start, end, flip(arc_middle(piece)), circle_through(start, flip(arc_middle(piece)), end)))
    # Straight parts that meet on the axis become one edge.
    silhouette = cq.Wire.assembleEdges([path_edge(piece) for piece in right + left])
    box = silhouette.BoundingBox()
    low, high, far = box.ymin - 1, box.ymax + 1, box.xmax + 1
    half = cq.Face.makeFromWires(cq.Wire.makePolygon([cq.Vector(0, low), cq.Vector(far, low), cq.Vector(far, high), cq.Vector(0, high)], close=True))
    return [part for offset in silhouette.offset2D(-wall) for part in cq.Face.makeFromWires(offset).intersect(half).Faces()]


def turned(face, angle):
    return cq.Solid.revolve(face, angle, cq.Vector(0, 0, 0), cq.Vector(0, 1, 0)).rotate((0, 0, 0), (1, 0, 0), 90)


def revolve(op):
    pieces = read_path({**op["profile"], "closed": True}, True)
    lowest = min(point.x for point in polyline(pieces))
    if lowest < -0.02:
        raise ShapeError(f"The profile crosses the axis at x {size_of(lowest)}. In a revolve, x is the distance from the axis, so keep every x at 0 or more.")
    wall = op.get("wall") or 0
    on_axis = lambda point: point.x <= 0.02
    points = [pieces[0][1]] + [piece[2] for piece in pieces[:-1]]
    if op["smooth"] and any(on_axis(point) for point in points):
        # Smooth only the outside, so the base and the rim stay flat.
        first = next((index for index, point in enumerate(points) if on_axis(point) and not on_axis(points[(index + 1) % len(points)])), 0)
        points = points[first:] + points[:first]
        side = [point for point in points if not on_axis(point)]
        low, high = points[0], next((point for point in points[1:] if on_axis(point)), points[0])
        shell = [("line", low, side[0]), *smooth_arcs([("line", a, b) for a, b in zip(side, side[1:])], False), ("line", side[-1], high)]
        if (high - low).Length > 1e-4:
            shell.append(("line", high, low))
    elif op["smooth"]:
        shell = smooth_arcs(pieces, True)
    else:
        # A corner on the axis is the middle of a face, not an edge to round.
        shell = rounded(pieces, op["cornerRadius"], True, on_axis)
    points = polyline(shell, 0.1)
    if min(point.x for point in points) < -0.02:
        raise ShapeError("The smoothed profile bulges across the axis. Turn smooth off or move the profile outward.")
    clash = crossing(points, True)
    if clash is not None:
        raise ShapeError(f"The profile crosses itself near x {size_of(clash.x)}, y {size_of(clash.y)}. List its points in order around the shape.")
    wire = cq.Wire.assembleEdges([path_edge(piece) for piece in shell])
    if not wall:
        return turned(cq.Face.makeFromWires(wire), op["angle"])
    if min(point.x for point in points) > 0.02:
        raise ShapeError("With a wall thickness, draw the solid outside shape from the axis at the bottom to the axis at the top. Use wall 0 to draw the wall itself.")
    inner = hollow_section(shell, wall)
    if not inner:
        raise ShapeError(f"A {size_of(wall)} mm wall leaves no room inside. Use a thinner wall or a wider shape.")
    top = wire.BoundingBox().ymax
    opening = max(face.BoundingBox().ymax for face in inner)
    rim = max(vertex.X for face in inner for vertex in face.Vertices() if vertex.Y > opening - 0.02)
    # Carry the inside up through the rim at the same slope as the outside.
    side = polyline(shell, 0.05)
    lip = max(rim, max(point.x for point in side if point.y > top - 0.02) - wall)
    low = opening - min(0.2, wall / 4)
    mouth = cq.Wire.makePolygon([cq.Vector(0, low), cq.Vector(rim, low), cq.Vector(rim, opening), cq.Vector(lip, top), cq.Vector(lip, top + 1), cq.Vector(0, top + 1)], close=True)
    # Cut the outline flat, then turn it once. That is steadier than cutting solids from solids.
    section = cq.Face.makeFromWires(wire).cut(*inner, cq.Face.makeFromWires(mouth))
    walls = [turned(face, op["angle"]) for face in section.Faces()]
    if len(walls) != 1:
        raise ShapeError(f"A {size_of(wall)} mm wall falls into separate pieces here. Use a thicker wall or widen the narrow part of the shape.")
    return walls[0]


def flat_drawing(op, depth):
    """The pieces of a line drawing, a filled shape or a word as if it stood on its own flat plane."""
    flat = {**op, "depth": depth, "follow": False}
    return stroke_pieces(flat) if op["kind"] == "stroke" else make_shape(flat).Solids()


def landing(before, op):
    """The faces a drawing lands on when it is pushed straight onto the part, and the longest push."""
    frame = lambda point: moved(cq.Vertex.makeVertex(*point.toTuple()), op).Center()
    into = frame(cq.Vector(0, 0, -1)) - frame(cq.Vector(0, 0, 0))
    probe = IntCurvesFace_ShapeIntersector()
    probe.Load(before.wrapped, 1e-6)
    faces, longest = [], 0
    for piece in flat_drawing(op, 1):
        for edge in piece.Edges():
            if edge.BoundingBox(tolerance=0).zmax > 1e-4:
                continue
            steps = max(1, math.ceil(edge.Length()))
            last = None
            for point in edge.positions([index / steps for index in range(steps + 1)]):
                start = frame(point)
                probe.PerformNearest(gp_Lin(gp_Pnt(*start.toTuple()), gp_Dir(*into.toTuple())), 0, 1000)
                if not probe.IsDone() or probe.NbPnt() < 1:
                    raise ShapeError(f"The drawing misses the part at local x {size_of(point.x)}, y {size_of(point.y)}. Place the drawing plane outside the part, facing it, and keep the drawing inside its outline.")
                push = probe.WParameter(1)
                if last is not None and abs(push - last) > 3:
                    raise ShapeError(f"The drawing falls across a step, or wraps too far around the side, at local x {size_of(point.x)}, y {size_of(point.y)}. Make it smaller or keep it on one smooth surface.")
                last, longest = push, max(longest, push)
                face = cq.Shape.cast(probe.Face(1))
                if not any(face.isSame(other) for other in faces):
                    faces.append(face)
    return faces, longest


def surface_layer(face, below, above, stencil):
    """The skin on both sides of a face, from below to above it."""
    thick = lambda sheet: [part.thicken(below + above) for part in offset(sheet, -below, cap=False).Faces()]
    try:
        layers = thick(face)
        if layers and all(layer.isValid() and layer.Volume() > 0 for layer in layers):
            return layers
    except Exception:
        pass
    # Some faces, such as a dome with its pole, only work on the part under the drawing.
    return [layer for patch in face.intersect(stencil).Faces() for layer in thick(patch)]


def laid_on(before, op):
    """A drawing, a filled shape or a word wrapped onto a curved surface with an even depth."""
    faces, longest = landing(before, op)
    depth = op["depth"]
    reach = longest + depth + 1
    upright = moved(merged([piece.translate(cq.Vector(0, 0, -reach)) for piece in flat_drawing(op, reach)]), op)
    box = upright.BoundingBox()
    margin = 2 * depth + 1
    stencil = cq.Solid.makeBox(box.xlen + 2 * margin, box.ylen + 2 * margin, box.zlen + 2 * margin, cq.Vector(box.xmin - margin, box.ymin - margin, box.zmin - margin))
    if op["kind"] == "stroke":
        wider = {**op, "width": op["width"] + 4 * depth}
        stencil = moved(merged([piece.translate(cq.Vector(0, 0, -reach)) for piece in flat_drawing(wider, reach)]), op)
    tools = []
    for face in faces:
        # Raised detail only needs a grip in the wall. Going deeper could break through a thin one.
        # A painted one goes in to its full depth and pokes out a little, so its color reaches the surface everywhere.
        below, above = (min(depth, 0.4), depth) if op["action"] == "add" else (depth, depth if op["action"] == "cut" else 0.2)
        for layer in surface_layer(face, below, above, stencil):
            tools.extend(upright.intersect(layer).Solids())
    if not tools:
        raise ShapeError("The drawing could not be laid onto this surface.")
    return tools


def repeated_unit(op):
    unit = None
    for index, member in enumerate(op["members"]):
        unit, _ = add_to_model(unit, member, f'Member {index + 1} “{member["label"]}”')
    return unit


def repeat(op):
    unit = repeated_unit(op)
    copies = []
    if op["mode"] == "circular":
        full = abs(abs(op["angle"]) - 360) < 1e-6
        step = op["angle"] / (op["count"] if full else op["count"] - 1)
        copies = [unit.rotate((0, 0, 0), (0, 0, 1), step * index) if index else unit for index in range(op["count"])]
    else:
        step, row_step = xyz(op["step"]), xyz(op["rowStep"])
        copies = [unit.translate(tuple(a * column + b * row for a, b in zip(step, row_step)))
                  for row in range(op["rows"]) for column in range(op["count"])]
    solids = [solid for copy in copies for solid in copy.Solids()]
    boxes = [solid.BoundingBox(tolerance=0) for solid in solids]
    near = lambda a, b: a.xmin <= b.xmax + 0.01 and b.xmin <= a.xmax + 0.01 and a.ymin <= b.ymax + 0.01 and b.ymin <= a.ymax + 0.01 and a.zmin <= b.zmax + 0.01 and b.zmin <= a.zmax + 0.01
    if any(near(boxes[i], boxes[j]) for i in range(len(boxes)) for j in range(i + 1, len(boxes))):
        return merged(solids)
    return cq.Compound.makeCompound(solids)


def make_shape(op):
    kind = op["kind"]
    if kind == "box":
        return cq.Workplane().box(*xyz(op["size"])).val()
    if kind == "roundedBox":
        return rounded_box(op)
    if kind == "extrude":
        return solid_face(op, op["depth"])
    if kind == "revolve":
        return revolve(op)
    if kind == "stroke":
        return merged(stroke_pieces(op))
    if kind == "pipe":
        return pipe(op)
    if kind == "loft":
        return loft(op)
    if kind == "torus":
        return cq.Solid.makeTorus(op["ringRadius"], op["tubeRadius"])
    if kind == "repeat":
        return repeat(op)
    if kind == "gableRoof":
        half_width = op["width"] / 2
        front = -op["depth"] / 2
        section = cq.Wire.makePolygon([
            cq.Vector(-half_width, front, 0),
            cq.Vector(half_width, front, 0),
            cq.Vector(0, front, op["rise"]),
        ], close=True)
        return cq.Solid.extrudeLinear(section, [], cq.Vector(0, op["depth"], 0))
    if kind == "linearPattern":
        size = xyz(op["size"])
        step = xyz(op["step"])
        count = op["count"]
        moving_axes = [axis for axis in range(3) if step[axis]]
        # A straight row of touching or overlapping boxes has an exact box union.
        if len(moving_axes) == 1 and abs(step[moving_axes[0]]) <= size[moving_axes[0]]:
            travel = tuple(component * (count - 1) for component in step)
            return cq.Workplane().box(*(width + abs(offset) for width, offset in zip(size, travel))).val().translate(
                tuple(offset / 2 for offset in travel)
            )
        box = cq.Workplane().box(*size).val()
        copies = [box.translate(tuple(component * index for component in step)) for index in range(1, count)]
        if all(abs(offset) <= width for offset, width in zip(step, size)):
            return box.fuse(*copies).clean()
        return cq.Compound.makeCompound([box, *copies])
    if kind == "assemblyPattern":
        unit = None
        for index, member in enumerate(op["members"]):
            label = f'Assembly member {index + 1} “{member["label"]}”'
            unit, _ = add_to_model(unit, member, label)
        if len(unit.Solids()) != 1:
            raise ShapeError("Each repeated unit must form one connected solid.")
        scale = op["lengthScale"]
        if scale != 1:
            unit = unit.transformGeometry(cq.Matrix([[scale, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]))
        pitch = op["pitch"]
        width = unit.BoundingBox(tolerance=0).xlen
        if width + 0.01 > pitch:
            raise ShapeError(
                f"Pitch {pitch:.3f} mm must leave a gap after the {width:.3f} mm wide unit. "
                "Use a gable roof solid for a continuous roof, or increase pitch for separate copies."
            )
        return cq.Compound.makeCompound([unit.translate((index * pitch, 0, 0)) for index in range(op["count"])])
    if kind == "cylinder":
        return cq.Solid.makeCylinder(op["radius"], op["height"])
    if kind == "cone":
        return cq.Solid.makeCone(op["radius"], op["tipRadius"], op["height"])
    if kind == "sphere":
        return cq.Workplane().sphere(op["radius"]).val()
    if kind == "thread":
        radius, pitch = op["rootRadius"], op["pitch"]
        half = pitch * 0.265
        path = cq.Wire.makeHelix(pitch, op["length"], radius, lefthand=op["leftHanded"])
        profile = cq.Workplane("XZ", origin=(radius, 0, 0)).polyline(
            [(-min(radius / 3, pitch * 0.2), -half), (op["crestHeight"], 0), (-min(radius / 3, pitch * 0.2), half)]
        ).close()
        return profile.sweep(path, isFrenet=True).val()
    if kind == "text":
        font = Path(os.environ.get("PRINTLAB_CAD_FONT", Path(__file__).parent / "fonts" / "DejaVuSans-Bold-Latin.ttf"))
        if not font.is_file():
            raise FileNotFoundError("The CAD lettering font is unavailable.")
        shape = cq.Compound.makeText(op["text"], op["fontSize"], op["depth"], fontPath=str(font))
        bounds = shape.BoundingBox(tolerance=0)
        return shape.translate((-(bounds.xmin + bounds.xmax) / 2, -(bounds.ymin + bounds.ymax) / 2, 0))
    if kind == "sweep":
        return spline_tube(op)
    if kind == "code":
        # The code itself already ran somewhere else. Here is only the solid it made, or what went wrong.
        if op.get("fault"):
            raise ShapeError(op["fault"])
        shape = cq.Shape.importBrep(str(Path(os.environ["PRINTLAB_SHAPES"]) / Path(op["file"]).name))
        if not shape.isValid():
            raise ShapeError("The shape is not a proper solid. Build it from simpler steps.")
        solids = shape.Solids()
        return solids[0] if len(solids) == 1 else cq.Compound.makeCompound(solids)
    raise ValueError("Unsupported CAD operation.")


def moved(shape, op):
    for axis, angle in enumerate(xyz(op["rotation"])):
        if angle:
            shape = shape.rotate((0, 0, 0), tuple(int(i == axis) for i in range(3)), angle)
    return shape.translate(xyz(op["position"]))


def place(op, label):
    try:
        shape = moved(make_shape(op), op)
        if not shape.Solids() or shape.Volume() <= 1e-7:
            raise ValueError("empty")
        return shape
    except FileNotFoundError:
        raise
    except ShapeError as error:
        raise ValueError(f"{label}: {error}") from None
    except Exception:
        hint = {
            "sweep": "Use a gentler curve or smaller profile radius.",
            "extrude": "Check that the outline is a simple closed loop.",
            "revolve": "Check that the profile is a simple closed loop on one side of the axis.",
        }.get(op["kind"], "Check its dimensions and placement.")
        raise ValueError(f"{label} could not form geometry. {hint}") from None


# --- Joining one operation to the model ------------------------------------------------

class EmptySolidError(ValueError):
    pass


def closest(first, second):
    """Distance between two shapes, and the vector from the first to the second."""
    search = BRepExtrema_DistShapeShape(first.wrapped, second.wrapped)
    if not search.IsDone() or not search.NbSolution():
        return None, None
    a, b = search.PointOnShape1(1), search.PointOnShape2(1)
    return search.Value(), cq.Vector(b.X() - a.X(), b.Y() - a.Y(), b.Z() - a.Z())


def shared_volume(first, second):
    for tolerance in (None, 0.005):
        try:
            return max(0.0, first.intersect(second, tol=tolerance).Volume())
        except Exception:
            continue
    return None


def surface_heights(stock, point):
    """Where a vertical line through this point crosses the model."""
    probe = IntCurvesFace_ShapeIntersector()
    probe.Load(stock.wrapped, 1e-6)
    probe.Perform(gp_Lin(gp_Pnt(point.x, point.y, -1000), gp_Dir(0, 0, 1)), 0, 2000)
    if not probe.IsDone():
        return []
    heights = sorted(probe.Pnt(i).Z() for i in range(1, probe.NbPnt() + 1))
    return [value for index, value in enumerate(heights) if index == 0 or value - heights[index - 1] > 1e-3]


def spans(shape):
    box = shape.BoundingBox(tolerance=0)
    return "; ".join(f"{axis} {size_of(low)} to {size_of(high)}" for axis, low, high in (
        ("x", box.xmin, box.xmax), ("y", box.ymin, box.ymax), ("z", box.zmin, box.zmax)))


def where(stock, shape):
    """Measured facts that let the next attempt place the feature correctly."""
    facts = f"It spans {spans(shape)} mm."
    heights = surface_heights(stock, shape.Center())
    if len(heights) >= 2:
        layers = ", ".join(f"{size_of(low)} to {size_of(high)}" for low, high in zip(heights[::2], heights[1::2]))
        facts += f" Material at its center is z {layers}."
    else:
        facts += f" There is no material at its center. The model spans {spans(stock)} mm."
    return facts


def small_move(stock, shape, cut):
    """A short move that brings a near miss into contact, or None."""
    gap, toward = closest(shape, stock)
    limit = 2.5 if cut else 1.0
    if gap is None or gap > limit:
        return None
    box = shape.BoundingBox(tolerance=0)
    extent = (box.xlen, box.ylen, box.zlen)
    if gap > 1e-3:
        directions = [toward.normalized()]
    else:
        directions = [cq.Vector(*(sign if axis == i else 0 for i in range(3))) for axis in (2, 1, 0) for sign in (-1, 1)]
    best = None
    volume = shape.Volume()
    if not cut and (shared_volume(stock, shape) or 0) > 1e-4:
        return None  # Already inside the part. Which side it should show on is a design choice.
    for direction in directions:
        thickness = sum(abs(part) * size for part, size in zip(direction.toTuple(), extent))
        travel = gap + (min(thickness * 0.6, 1.0) if cut else min(thickness * 0.4, 0.3))
        shift = direction * travel
        shared = shared_volume(stock, shape.translate(shift)) or 0
        # Reject a move that only clips a corner. That needs a real decision.
        if cut and shared < volume * 0.25 or not cut and not 1e-4 < shared < volume * 0.95:
            continue
        if best is None or shared > best[1]:
            best = (shift, shared)
    return best and best[0]


def removed_everything(before, shape, label):
    stock = before.BoundingBox(tolerance=0)
    cutter = shape.BoundingBox(tolerance=0)
    detail = f"Stock Z spans {stock.zmin:.3f} to {stock.zmax:.3f} mm. Cutter top Z is {cutter.zmax:.3f} mm."
    if cutter.xmin <= stock.xmin and cutter.xmax >= stock.xmax and cutter.ymin <= stock.ymin and cutter.ymax >= stock.ymax:
        top = stock.zmin + min(0.6, stock.zlen * 0.10)
        detail += f" For a shallow bottom trim, use cutter top Z {top:.3f} mm."
    return EmptySolidError(f"{label} removed the entire part. {detail}")


def attempt(before, shape, cut, connected_detail, tolerance=None):
    try:
        result = before.cut(shape, tol=tolerance) if cut else before.fuse(shape, tol=tolerance)
        volume, start, tool = result.Volume(), before.Volume(), shape.Volume()
        change = start - volume if cut else volume - start
        if volume > 1e-8 and not result.isValid():
            result = result.fix()
        if cut and volume <= 1e-8:
            return "empty", None
        if abs(change) < 1e-5:
            return "same", None
        # A failed boolean can still return a shape. The change must fit the tool.
        sound = result.isValid() and 0 < change <= tool * 1.02 + 1e-3
        connected = not connected_detail or len(result.Solids()) == len(before.Solids())
        return ("good", result) if sound and connected else ("bad", None)
    except Exception:
        return "bad", None


def accounted_for(before, shape, result, cut, shared):
    """Material must add up. The kernel can return a valid solid with a slice missing."""
    if shared is None:
        return True
    tool = shape.Volume()
    expected = before.Volume() - shared if cut else before.Volume() + tool - shared
    return abs(result.Volume() - expected) <= tool * 0.015 + 0.05


def without_crumbs(result, tools):
    """Drop loose bits a cut leaves behind: specks, and scraps that sit inside a cutter."""
    solids = result.Solids()
    if len(solids) < 2:
        return result
    kept = [solid for solid in solids if solid.Volume() > 0.05 and not (
        solid.Volume() < 5 and any(tool.isInside(solid.Center(), 1e-3) for tool in tools))]
    return result if len(kept) == len(solids) else kept[0] if len(kept) == 1 else cq.Compound.makeCompound(kept)


def all_at_once(before, shape, cut, pieces):
    try:
        result = before.cut(*pieces) if cut else before.fuse(*pieces)
        result = result if result.isValid() else result.fix()
        if cut:
            result = without_crumbs(result, pieces)
        change = abs(result.Volume() - before.Volume())
        if result.isValid() and 1e-5 < change <= shape.Volume() * 1.1 + 0.05 and len(result.Solids()) == len(before.Solids()):
            return result
    except Exception:
        return None


def apply_operation(before, shape, cut, label, connected_detail, pieces=None, alternative=None):
    if before is None:
        if shape.isValid() and shape.Volume() > 0:
            return shape
        raise ValueError(f"{label} could not form a valid solid.")
    outcomes = []
    shared = None
    nudge = cq.Vector(0.0021, 0.0013, 0.0017)
    for tolerance, tool in ((None, shape), (0.005, shape), (None, shape.translate(nudge)), (0.02, shape), (None, shape.translate(nudge * -1.7))):
        outcome, result = attempt(before, tool, cut, connected_detail, tolerance)
        if outcome == "good":
            shared = shared_volume(before, shape) if shared is None else shared
            if accounted_for(before, shape, result, cut, shared):
                return result
            outcome = "bad"
        outcomes.append(outcome)
        if outcome == "empty":
            raise removed_everything(before, shape, label)
        if len(outcomes) == 1 and outcome == "same":
            # Trust a second, independent measurement before calling this a misplacement.
            gap, _ = closest(before, shape)
            shared = shared_volume(before, shape)
            if gap is not None and gap > 1e-4 or cut and not reaches_into(shape, before) and shared is not None or not cut and shared is not None and (shared < 1e-5 if cut else shared > shape.Volume() - 1e-4):
                raise misplaced(before, shape, cut, label)
        if time.monotonic() - started > REPAIR_SECONDS:
            break
    pieces = pieces() if pieces else None
    if pieces and len(pieces) > 1 and alternative:
        # The same tube with plain faces often joins where the smooth surface does not.
        whole = alternative()
        outcome, result = attempt(before, whole, cut, connected_detail) if whole else ("bad", None)
        if outcome == "good" and accounted_for(before, whole, result, cut, shared_volume(before, whole)):
            return result
    if pieces and len(pieces) > 1:
        together = all_at_once(before, shape, cut, pieces)
        if together:
            return together
        result = before
        for piece in pieces:
            for tolerance in (None, 0.005):
                outcome, joined = attempt(result, piece, cut, False, tolerance)
                if outcome == "good" and accounted_for(result, piece, joined, cut, shared_volume(result, piece)):
                    result = joined
                    break
            else:
                if outcome != "same":
                    break
        else:
            if abs(result.Volume() - before.Volume()) > 1e-5 and (not connected_detail or len(result.Solids()) == len(before.Solids())):
                return result
    raise ValueError(f"{label} could not {'be cut' if cut else 'join'} cleanly. {'Its position is fine' if cut else 'Avoid a face or edge that only just touches'}, so {'describe the same shape with a simpler operation or change its size slightly' if cut else 'overlap it by at least 0.3 mm or change its size slightly'}. {where(before, shape)}")


class MisplacedError(ValueError):
    pass


def reaches_into(shape, stock):
    """Does the tool enter the material? Measured by points, so a failed boolean cannot mislead it."""
    for face in shape.Faces()[:80]:
        try:
            center = face.Center()
            _, near = closest(cq.Vertex.makeVertex(*center.toTuple()), face)
            on_face = center + near
            point = on_face - face.normalAt(on_face) * 0.05
            if any(solid.isInside(point) for solid in shape.Solids()) and any(solid.isInside(point) for solid in stock.Solids()):
                return True
        except Exception:
            continue
    return False


def misplaced(before, shape, cut, label):
    hint = "Move the cut into existing material." if cut else "Move the feature so some of it extends beyond the existing surface."
    return MisplacedError(f"{label} did not change the solid. {hint} {where(before, shape)}")


def tube_path(op, before=None):
    if op["kind"] == "stroke":
        points, _, closed = surface_stroke(before, op)
        return points, closed
    if op["kind"] == "pipe":
        pieces, closed = pipe_pieces(op)
        return polyline(pieces, max(0.05, op["radius"] * 0.03)), closed
    points = [cq.Vector(*xyz(value)) for value in op["points"]]
    lines = [("line", a, b) for a, b in zip(points, points[1:]) if (b - a).Length > 1e-3]
    closed = len(lines) > 2 and (points[0] - points[-1]).Length < 1e-3
    curve = smooth_points(lines, closed, 5)
    return curve + ([curve[0]] if closed else []), closed


def exploded(op):
    """The simple convex parts of a line-like operation, in place."""
    if op["kind"] == "stroke":
        return [moved(piece, op) for piece in stroke_pieces(op)]
    if op["kind"] in ("linearPattern", "assemblyPattern", "repeat"):
        return [moved(solid, op) for solid in make_shape(op).Solids()]
    if op["kind"] in ("pipe", "sweep"):
        points, closed = tube_path(op)
        return [moved(piece, op) for piece in tube_pieces(points, op["radius"], closed)]
    return None


def lies_inside(before, shape):
    shared = shared_volume(before, shape)
    return shared is not None and shared >= shape.Volume() * (1 - 1e-5) - 1e-4


def check_letters(before, shape, cut, label):
    if before is None:
        raise ValueError(f"{label} requires a base with a flat face, such as a plaque.")
    for glyph in shape.Solids():
        volume = glyph.Volume()
        overlap = shared_volume(glyph, before)
        if overlap is None:
            raise ValueError(f"{label} could not intersect the base. Check lettering depth and placement.")
        if overlap <= 0.00001 or (not cut and volume - overlap <= 0.00001):
            raise MisplacedError(f"{label} requires every letter to overlap the flat base{'' if cut else ' and raised letters to protrude'}. {where(before, shape)}")


def add_to_model(before, op, label, optional=False, moves=None, inlay=False):
    """Join one operation. With moves, a near miss is corrected and the shift is recorded.

    With inlay, the operation has a color of its own, so it may lie wholly inside the part and change only the color there.
    Painting always does just that: the part stays as it is."""
    cut = op["action"] == "cut"
    laid = op["kind"] in ("stroke", "text", "extrude") and op.get("follow") and before is not None
    if laid:
        try:
            tools = laid_on(before, op)
            shape = cq.Compound.makeCompound(tools)
            if op["action"] == "paint":
                return before, shape
            result = all_at_once(before, shape, cut, tools)
            if result:
                return result, shape
        except ShapeError as error:
            raise ValueError(f"{label}: {error}") from None
        except Exception:
            raise ValueError(f"{label} could not be laid onto the surface. Simplify the drawing or make its corners rounder.") from None
    else:
        shape = place(op, label)
        if op["action"] == "paint":
            if (shared_volume(before, shape) or 0) <= 1e-3:
                raise MisplacedError(f"{label} does not reach the part, so it colors nothing. Move it into the part. {where(before, shape)}")
            return before, shape
        if inlay and lies_inside(before, shape):
            return before, shape

    def join(tool, pieces=None, alternative=None):
        if op["kind"] == "text" and not laid:
            check_letters(before, tool, cut, label)
        return apply_operation(before, tool, cut, label, optional, pieces, alternative)

    def pieces(shift=cq.Vector()):
        try:
            if laid:
                return tools
            return [piece.translate(shift) for piece in exploded(op) or []]
        except Exception:
            return None

    def alternative(shift=cq.Vector()):
        try:
            points, closed = tube_path(op)
            return moved(mitred_tube(points, op["radius"], closed), op).translate(shift)
        except Exception:
            return None

    tubular = op["kind"] in ("pipe", "sweep")
    try:
        return join(shape, pieces, alternative if tubular else None), shape
    except MisplacedError:
        shift = small_move(before, shape, cut) if moves is not None and not laid else None
        if shift is None:
            raise
        shifted = shape.translate(shift)
        result = join(shifted, lambda: pieces(shift), (lambda: alternative(shift)) if tubular else None)
        moves.append(shift)
        return result, shifted


# --- Joining many separate operations at once -------------------------------------------

def rough_box(shape):
    """A quick box that is never too small. The exact one can take seconds on curved parts."""
    known = shape.__dict__.setdefault("_measured", {})
    if "box" not in known:
        box = Bnd_Box()
        BRepBndLib.Add_s(shape.wrapped, box, False)
        known["box"] = box.Get()
    return known["box"]


def apart(first, second):
    a, b = rough_box(first), rough_box(second)
    if any(a[axis] > b[axis + 3] + 0.02 or b[axis] > a[axis + 3] + 0.02 for axis in range(3)):
        return True
    gap, _ = closest(first, second)
    return gap is not None and gap > 0.02


class Suspects(Exception):
    """The operations that did not do their part in a joint step."""


def join_group(stock, entries, cut):
    """One boolean for tools that do not touch each other. None unless every tool demonstrably did its part."""
    owners, units = zip(*[(index, solid) for index, op, shape in entries for solid in (shape.Solids() if op["kind"] == "text" else [shape])])
    tools = [solid for _, _, shape in entries for solid in shape.Solids()]
    try:
        result = stock.cut(*tools) if cut else stock.fuse(*tools)
        common = stock.intersect(*tools)
        # The tools are apart, so each shared piece belongs to exactly one of them.
        shares = [0.0] * len(units)
        boxes = [rough_box(unit) for unit in units]
        for piece in common.Solids():
            middle = piece.Center().toTuple()
            near = [index for index, box in enumerate(boxes) if all(box[axis] - 0.01 < middle[axis] < box[axis + 3] + 0.01 for axis in range(3))]
            if len(near) > 1:
                corner = piece.Vertices()[0]
                near = [index for index in near if (closest(corner, units[index])[0] or 0) < 0.005]
            if len(near) != 1:
                return None
            shares[near[0]] += piece.Volume()
        volumes = [unit.Volume() for unit in units]
        suspects = {owner for owner, share, volume in zip(owners, shares, volumes) if share <= 1e-4 or not cut and volume - share <= 1e-4}
        if suspects:
            raise Suspects(suspects)
        if not result.isValid() or len(result.Solids()) != len(stock.Solids()):
            return None
        expected = stock.Volume() - sum(shares) if cut else stock.Volume() + sum(volumes) - sum(shares)
        return result if abs(result.Volume() - expected) <= 0.02 + 0.001 * sum(volumes) else None
    except Suspects:
        raise
    except Exception:
        return None


def join_separate(stock, entries):
    """Join operations that are apart from each other. Their order does not matter."""
    for cut in (False, True):
        group = [entry for entry in entries if (entry[1]["action"] == "cut") == cut]
        if group:
            stock = join_group(stock, group, cut)
            if stock is None:
                return None
    return stock


# --- Building in passes ----------------------------------------------------------------

class Unfinished(Exception):
    """This pass is over. The next one goes on from the saved progress."""


class Progress:
    """Keeps a long build on disk, so a pass that ends or is stopped never starts over.

    It also names what is being worked on. A pass that was stopped in the middle of one operation
    leaves that name behind, and the next pass does not get stuck on it again."""

    FINISH = -1

    def __init__(self, path, last):
        self.path, self.last = Path(path), last  # last: there is no next pass.
        self.state = self.read(".json") or {}
        self.saved = time.monotonic()
        self.count = self.state.get("count", 0)
        busy = self.read(".now")
        if busy:
            if busy == [self.FINISH]:
                self.state["plain"] = True
            else:
                name = "alone" if len(busy) > 1 else "stuck"
                self.state[name] = sorted({*self.state.get(name, []), *busy})
            self.write(".json", self.state)
            self.file(".now").unlink()

    def file(self, extension):
        return self.path.with_name(self.path.name + extension)

    def read(self, extension):
        try:
            return json.loads(self.file(extension).read_text())
        except (OSError, ValueError):
            return None

    def write(self, extension, value):
        part = self.file(extension + ".part")
        part.write_text(json.dumps(value))
        part.replace(self.file(extension))

    def solid(self):
        return cq.Shape.importBrep(str(self.file(f".{self.count}.brep"))) if self.state.get("done") else None

    def save(self, result, **facts):
        self.count += 1
        if result is not None:
            result.exportBrep(str(self.file(f".{self.count}.brep")))
        kept = {name: self.state[name] for name in ("alone", "stuck", "plain") if name in self.state}
        self.state = {**kept, **facts, "count": self.count}
        self.write(".json", self.state)
        self.file(f".{self.count - 1}.brep").unlink(missing_ok=True)
        self.saved = time.monotonic()

    def clear(self):
        for file in self.path.parent.glob(self.path.name + ".*"):
            if file.suffix != ".lock":
                file.unlink(missing_ok=True)


# --- The whole model -------------------------------------------------------------------

def loose_pieces(result, shapes):
    """Name the operation behind each piece that does not touch the main body."""
    solids = sorted(result.Solids(), key=lambda solid: solid.Volume(), reverse=True)
    main, found = solids[0], []
    for solid in solids[1:]:
        center = solid.Center()
        gap, toward = closest(solid, main)
        owner = None
        for index, shape in shapes.items():
            shared = shared_volume(shape, solid) or 0
            if shared > solid.Volume() * 0.3 and (owner is None or shared > owner[1]):
                owner = (index, shared)
        found.append((owner and owner[0], gap or 0, toward, center, solid))
    return main, found


def gaps_in_surface(solid):
    """How many triangle edges have no neighbour in the print file. A sound part has none."""
    try:
        import numpy as np
    except ImportError:
        return 0
    points, triangles = solid.tessellate(0.10, 0.25)
    corners = np.round(np.array([point.toTuple() for point in points]), 4)
    _, same = np.unique(corners, axis=0, return_inverse=True)
    faces = same.reshape(-1)[np.array(triangles)]
    faces = faces[(faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 0] != faces[:, 2])]
    edges = np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), axis=1)
    _, uses = np.unique(edges, axis=0, return_counts=True)
    return int((uses == 1).sum())


def first_with_gaps(stages):
    """The first stage whose result cannot be printed cleanly."""
    low, high = 0, len(stages) - 1
    while low < high:
        middle = (low + high) // 2
        if gaps_in_surface(stages[middle][1]):
            high = middle
        else:
            low = middle + 1
    index, _, before, entries = stages[low]
    # Several operations joined in one step. Repeat them one by one to name the right one.
    for index, op, shape in entries[:-1]:
        try:
            before = apply_operation(before, shape, op["action"] == "cut", op["label"], False)
        except ValueError:
            break
        if gaps_in_surface(before) or time.monotonic() - started > BUILD_SECONDS:
            return index
    return stages[low][0]


def build(design, selection=None, tolerant=False, progress=None, tools=None):
    """Build every operation of one part. In tolerant mode, report all failures and keep the rest.

    With tools, the shape of every added operation is put in it, for telling the colors apart afterwards."""
    operations = [dict(op) for op in design["operations"]]
    state = progress.state if progress else {}
    shifts = {int(index): cq.Vector(*shift) for index, shift in state.get("shifts", {}).items()}
    for index, position in state.get("positions", {}).items():
        operations[int(index)]["position"] = position
    final = state.get("final", False)
    alone, stuck = set(state.get("alone", [])), set(state.get("stuck", []))
    omitted, failures, done = state.get("omitted", []), state.get("failures", []), set(state.get("done", []))
    result = progress.solid() if progress else None
    selected, shapes, fresh = None, {}, False
    stages = [(None, result, None, [])] if result is not None else []

    numbers = design.get("numbers") or range(len(operations))
    paints = design.get("paints") or [None] * len(operations)

    def inlaid(index):
        """Only an operation in another color than what came before it may leave the shape as it was."""
        return paints[index] is not None and any(paint not in (None, paints[index]) for paint in paints[:index])

    def name(index):
        return f'Operation {numbers[index] + 1} “{operations[index]["label"]}” ({operations[index]["kind"]})'

    def out_of_time():
        return time.monotonic() - started > BUILD_SECONDS

    def save():
        progress.save(result, done=sorted(done), failures=failures, omitted=omitted, final=final,
                      shifts={index: shift.toTuple() for index, shift in shifts.items()}, positions={index: operations[index]["position"] for index in shifts})

    def working_on(*indexes):
        """Say what comes next. This is also where a pass ends when its time is up."""
        nonlocal fresh
        if progress is None:
            return
        pause = fresh and out_of_time() and not progress.last
        if fresh and (pause or time.monotonic() - progress.saved > 10):
            save()
            fresh = False
        if pause:
            progress.file(".now").unlink(missing_ok=True)  # Nothing got stuck.
            raise Unfinished(len(done), len(operations))
        progress.write(".now", indexes)

    def join_one(index, op):
        nonlocal result, selected, fresh
        label = name(index)
        before = result
        cut = op["action"] == "cut"
        optional = bool(before is not None and design.get("concept") and not cut and op.get("optional"))
        moves = [] if tolerant else None
        if index in stuck and (before is None or not tolerant):
            raise ValueError(f"{label} takes too long to build. Use simpler or fewer shapes for it.")
        if tolerant and before is not None and (index in stuck or out_of_time() and not (progress and not progress.last)):
            reason = "takes too long to build. Remove it and build it from simpler or fewer shapes." if index in stuck \
                else "was not reached within the build time. Use fewer or simpler operations."
            failures.append({"index": index, "label": op["label"], "code": "slow" if index in stuck else "time", "error": f"{label} {reason}"})
            done.add(index)
            fresh = True
            return
        working_on(index)
        done.add(index)
        fresh = True
        try:
            result, shape = add_to_model(before, op, label, optional, moves, inlaid(index))
        except ValueError as error:
            if optional and index != selection:
                omitted.append(index)
                return
            if not tolerant or before is None:
                raise
            failures.append({"index": index, "label": op["label"], "code": "empty_solid" if isinstance(error, EmptySolidError) else "misplaced" if isinstance(error, MisplacedError) else "shape", "error": str(error)})
            return
        if moves:
            shifts[index] = shifts.get(index, cq.Vector()) + moves[0]
            op["position"] = dict(zip("xyz", (cq.Vector(*xyz(op["position"])) + moves[0]).toTuple()))
        if op["action"] != "paint":
            stages.append((index, result, before, []))
        if not cut:
            shapes[index] = shape
            if progress and tools is not None and op.get("follow"):
                # A later pass cannot lay it on the same surface again.
                shape.exportBrep(str(progress.file(f".tool{index}.brep")))
        if index == selection:
            selected = shape if before is None or result is before else before.cut(result) if cut else shape.cut(before)

    def join_waiting(entries):
        """All in one step when that works out, else in halves, so one bad operation only slows its neighbours."""
        nonlocal result, fresh
        if not entries:
            return
        joined = None
        if len(entries) > 1 and not (progress and progress.last and out_of_time()):
            working_on(*(index for index, _, _ in entries))
            try:
                joined = join_separate(result, entries)
            except Suspects as found:
                suspects = found.args[0]
                join_waiting([entry for entry in entries if entry[0] not in suspects])
                for index, op, _ in entries:
                    if index in suspects:
                        join_one(index, op)
                return
        if joined is not None:
            stages.append((entries[-1][0], joined, result, entries))
            shapes.update((index, shape) for index, op, shape in entries if op["action"] != "cut")
            result = joined
            done.update(index for index, _, _ in entries)
            fresh = True
        elif len(entries) > 3:
            middle = len(entries) // 2
            join_waiting(entries[:middle])
            join_waiting(entries[middle:])
        else:
            for index, op, _ in entries:
                join_one(index, op)

    def recall_shapes():
        """Operations from an earlier pass are only in the solid. Make their shapes again."""
        failed = {failure["index"] for failure in failures}
        for index, op in enumerate(operations):
            if index not in shapes and op["action"] != "cut" and index not in failed and index not in omitted:
                kept = progress and progress.file(f".tool{index}.brep")
                try:
                    shapes[index] = cq.Shape.importBrep(str(kept)) if kept and kept.exists() else place(op, op["label"])
                except (ValueError, OSError):
                    pass

    while True:
        waiting = []
        for index, op in enumerate(operations):
            if index in done:
                continue
            shape = None
            if result is not None and index != selection and op["action"] != "paint" and not op.get("follow") and index not in alone and index not in stuck:
                if progress:
                    progress.write(".now", [index])
                try:
                    shape = place(op, op["label"])
                except ValueError:
                    pass  # Joining it on its own reports what is wrong.
            if shape is None or not all(apart(shape, other) for _, _, other in waiting):
                join_waiting(waiting)
                waiting = []
            if shape is None:
                join_one(index, op)
            else:
                waiting.append((index, op, shape))
        join_waiting(waiting)
        working_on(Progress.FINISH)
        omitted.sort()

        count = len(result.Solids())
        if not count or result.Volume() <= 0:
            raise ValueError("The CAD operations must leave some solid geometry.")
        if design.get("layout") == "plate":
            if count > 8:
                raise ValueError(f"The plate has {count} disconnected pieces. Combine details with their bases or use up to eight pieces.")
            break
        if count == 1:
            break
        if not tolerant:
            raise ValueError("This part has disconnected pieces. Overlap its features, or use a plate layout for separate parts.")
        recall_shapes()
        main, loose = loose_pieces(result, {index: shape for index, shape in shapes.items() if operations[index]["action"] != "paint"})
        fixable = {}
        for index, gap, toward, _, solid in loose:
            if index is None or gap > 1.0 or index in shifts:
                continue
            shift = small_move(main, shapes[index], False)
            if shift is not None:
                fixable[index] = shift
        if fixable and not final and time.monotonic() - started < REPAIR_SECONDS / 2:
            for index, shift in fixable.items():
                shifts[index] = shift
                operations[index]["position"] = dict(zip("xyz", (cq.Vector(*xyz(operations[index]["position"])) + shift).toTuple()))
            final, result, selected = True, None, None
            omitted, failures, shapes, stages, done = [], [], {}, [], set()
            if progress:
                save()
            continue
        for index, gap, toward, center, solid in loose:
            piece = name(index) if index is not None else "A piece"
            distance = f"{size_of(gap)} mm away from the main body" if gap > 0.005 else "only touching the main body along an edge or face"
            direction = "" if gap <= 0.005 else f" Closest approach is x {size_of(toward.x)}, y {size_of(toward.y)}, z {size_of(toward.z)} mm."
            failures.append({"index": index, "label": operations[index]["label"] if index is not None else "Loose piece", "code": "loose",
                             "error": f"{piece} is a separate piece, {distance}.{direction} Overlap it with the body by at least 0.3 mm. The loose piece spans {spans(solid)} mm."})
        result, count = main, 1
        break

    if tools is not None:
        recall_shapes()
        tools.update(shapes)
        if progress and fresh:
            save()  # The next part may need another pass.
    bounds = result.BoundingBox(tolerance=0)
    dimensions = (bounds.xlen, bounds.ylen, bounds.zlen)
    if any(value < 0.2 or value > 500 for value in dimensions):
        raise ValueError(f"The finished model must be between 0.2 and 500 mm on each axis. It measures {' × '.join(size_of(value) for value in dimensions)} mm.")
    origin = ((bounds.xmin + bounds.xmax) / 2, (bounds.ymin + bounds.ymax) / 2, bounds.zmin)
    # Measure first. A meshed solid reports a looser box.
    if tolerant and not (progress and progress.state.get("plain")) and gaps_in_surface(result):
        index = first_with_gaps(stages)
        failures.append({"index": index, "label": operations[index]["label"] if index is not None else "The surface", "code": "gaps",
                         "error": f'{name(index) if index is not None else "One of the features"} leaves gaps in the surface of the print file. Build that feature another way: use simpler shapes, larger radii, or overlap it with the body by at least 0.5 mm instead of letting surfaces only touch.'})
    if selected is not None:
        if design["operations"][selection]["action"] != "cut":
            selected = selected.intersect(result)
        result = selected
    if not result or result.Volume() <= 0:
        raise ValueError("This feature has no visible volume in the finished model.")
    moved_operations = [{"index": index, "position": operations[index]["position"], "distance": shift.Length} for index, shift in sorted(shifts.items())]
    return result.translate(tuple(-value for value in origin)), dimensions, origin, count, omitted, failures, moved_operations


# --- Separate parts, and the colors of each part ------------------------------------------

BED = 256  # The bed of the Bambu X2D, in millimeters each way.
MARGIN = 6
GAP = 8  # Between parts on the plate.


def boxes_touch(first, second):
    a, b = rough_box(first), rough_box(second)
    return all(a[axis] <= b[axis + 3] + 1e-3 and b[axis] <= a[axis + 3] + 1e-3 for axis in range(3))


def joined_where_touching(shapes):
    """Solids of one color that meet become one, so no wall of plastic is left between them."""
    groups = []
    for solid in (solid for shape in shapes for solid in shape.Solids()):
        meeting = [group for group in groups if any(boxes_touch(solid, other) for other in group)]
        groups = [group for group in groups if group not in meeting] + [[solid, *(other for group in meeting for other in group)]]
    return [solid for group in groups for solid in (merged(group).Solids() if len(group) > 1 else group)]


def split_by_color(final, tools):
    """The final solid cut into one shape per color. tools maps a color to the solids that decide it. The rest is under None."""
    everything = [solid for solids in tools.values() for solid in solids]
    size = sum(solid.Volume() for solid in everything)
    for tolerance in (None, 0.005, 0.02):
        try:
            regions = {}
            rest = final.cut(*everything, tol=tolerance)
            for color, solids in tools.items():
                regions[color] = final.intersect(*solids, tol=tolerance)
            if rest.Volume() > 1e-3:
                regions[None] = rest
            regions = {color: shape if shape.isValid() else shape.fix() for color, shape in regions.items()}
            total = sum(shape.Volume() for shape in regions.values())
            if all(shape.isValid() for shape in regions.values()) and abs(total - final.Volume()) <= 0.02 + 0.001 * size:
                return {color: tidy(shape) for color, shape in regions.items()}
        except Exception:
            continue
    return None


def tidy(shape):
    """Without specks that are smaller than a drop of filament."""
    solids = shape.Solids()
    kept = [solid for solid in solids if solid.Volume() > 0.01] or solids
    return kept[0] if len(kept) == 1 else cq.Compound.makeCompound(kept)


def color_regions(final, paints, tools, base, describe):
    """Which piece of the finished part is printed in which color. The last operation at a place decides it."""
    added = [(index, paints[index], tools[index]) for index in sorted(tools) if paints[index] is not None]
    if all(paint == base for _, paint, _ in added):
        return {base: final}, []
    skin = cq.Compound.makeCompound(final.Faces())
    problems, deciding, owners = [], {}, {}
    for place_in_order, (index, paint, shape) in enumerate(added):
        if paint == base:
            continue
        over = [other for _, later, other in added[place_in_order + 1:] if later != paint and boxes_touch(shape, other)]
        try:
            shown = shape.cut(*[solid for other in over for solid in other.Solids()]) if over else shape
            shown = shown if shown.isValid() else shown.fix()
            left = shared_volume(shown, final) if shown.Volume() > 1e-3 else 0
        except Exception:
            shown, left = shape, None
        if left is not None and left <= 1e-3:
            problems.append((index, f"{describe(index)} has a color of its own, but later operations cover it or cut it away, so none of it is left. Put it after them or move it."))
            continue
        gap, _ = closest(shown, skin)
        if gap is not None and gap > 1e-3:
            problems.append((index, f"{describe(index)} has a color of its own but lies {size_of(gap)} mm below the surface, so it would never show. Move it until it reaches the surface. {where(final, shape)}"))
            continue
        deciding.setdefault(paint, []).append(shown)
        owners.setdefault(paint, []).append(index)
    if not deciding:
        return {base: final}, problems
    tools_by_color = {paint: joined_where_touching(shapes) for paint, shapes in deciding.items()}
    regions = split_by_color(final, tools_by_color)
    if regions is None:
        # Take the colors one at a time, so one difficult shape does not cost the others theirs.
        regions, rest = {}, final
        for paint, solids in tools_by_color.items():
            step = split_by_color(rest, {paint: solids})
            if step is None or paint not in step:
                problems.extend((index, f"{describe(index)} could not be separated from the part as a color of its own. Build it from simpler shapes, or raise it above the surface instead of letting faces only touch.") for index in owners[paint])
                continue
            regions[paint] = step[paint]
            if None not in step:
                rest = None
                break
            rest = step[None]
        if rest is not None:
            regions[None] = rest
    if None in regions:
        regions[base] = regions.pop(None)
    return dict(sorted(regions.items())), problems


def tower_size(filaments, height):
    """The tower where a multi-color print changes filament, and the rim around its foot. The same numbers as src/plate-room.js."""
    least = 5 if height <= 5 else 5 + (height - 5) * 15 / 95 if height <= 100 else 20 + (height - 100) * 20 / 150 if height <= 250 else 40 + (min(height, 350) - 250) * 20 / 100
    volume = 30 * filaments + 12.03 * (filaments // 2)
    return max(least, math.sqrt(volume / 0.2 * 1.5)) + 8 / math.sqrt(2), min(height, 100) * 0.08


def shelves(members, sizes, regions):
    """Rows of parts inside the regions, given as left, front, right, back. None when they do not all fit."""
    rows = [[] for _ in regions]
    for index in members:
        width, length = sizes[index][:2]
        for (left, front, right, back), region in zip(regions, rows):
            row = next((row for row in region if left + row["used"] + width <= right + 1e-6 and length <= row["length"] + 1e-6), None)
            if row is None:
                start = sum(row["length"] + GAP for row in region)
                if width > right - left + 1e-6 or start + length > back - front + 1e-6:
                    continue
                row = {"start": start, "used": 0, "length": length, "parts": []}
                region.append(row)
            row["parts"].append((index, row["used"] + width / 2, row["start"] + length / 2))
            row["used"] += width + GAP
            break
        else:
            return None
    found = {}
    for (left, front, right, back), region in zip(regions, rows):
        spots = [spot for row in region for spot in row["parts"]]
        if spots:
            low, high = ([pick(spot[axis] + side * sizes[spot[0]][axis - 1] / 2 for spot in spots) for axis in (1, 2)] for pick, side in ((min, -1), (max, 1)))
            shift = [(begin + end - near - far) / 2 for begin, end, near, far in zip((left, front), (right, back), low, high)]
            found.update({index: (x + shift[0], y + shift[1]) for index, x, y in spots})
    return found


def lay_out(sizes, colors):
    """Put parts side by side on as few plates as they need. Returns the plate and the center of each.

    A plate with several colors keeps room for the tower: at the back, or beside a part that is too long for that."""
    def arranged(members, near):
        filaments = len(set().union(*(colors[index] for index in members)))
        side, brim = tower_size(filaments, max(sizes[index][2] for index in members))
        around = brim + 4
        behind = BED - 15 - side - around
        # Bambu Studio keeps a tower 15 mm from the edge, and the second nozzle does not reach the first 21 mm.
        beside = max(15, 21 + brim) + side + around
        far = BED - near
        options = [[(near, near, far, far)]] if filaments < 2 else [
            [(near, near, far, behind)],
            [(beside, near, far, far), (near, near, beside - GAP, behind)],
            [(near, near, behind, far), (behind + GAP, near, far, behind)],
        ]
        return next(filter(None, (shelves(members, sizes, regions) for regions in options)), None)

    plates = []
    for index in sorted(range(len(sizes)), key=lambda index: -sizes[index][1]):
        for plate in plates:
            spots = arranged([*plate["members"], index], plate["near"])
            if spots:
                plate.update(members=[*plate["members"], index], spots=spots)
                break
        else:
            # Only a part that needs it goes closer to the edge. One without any room for the tower still gets a plate, and the app says so.
            tries = ((near, arranged([index], near)) for near in (MARGIN, 4))
            near, spots = next((found for found in tries if found[1]), (4, {index: (BED / 2, BED / 2)}))
            plates.append({"members": [index], "near": near, "spots": spots})
    return [next((number, *plate["spots"][index]) for number, plate in enumerate(plates) if index in plate["spots"]) for index in range(len(sizes))]


def build_parts(design, selection, tolerant, progress_for):
    """Build each part by itself, then find its colors. Operation numbers stay those of the whole design."""
    operations = design["operations"]
    parts = design["parts"]
    built, omitted, failures, adjusted = [], [], [], []
    done_before = 0
    for number, part in enumerate(parts, 1):
        numbers = [index for index, op in enumerate(operations) if op.get("part", 1) == number]
        if selection is not None and selection not in numbers:
            continue
        paints = [None if operations[index]["action"] == "cut" else operations[index].get("color", part["color"]) for index in numbers]
        group = {**design, "operations": [operations[index] for index in numbers], "numbers": numbers, "paints": paints}
        if len(parts) > 1:
            group["layout"] = "single"
        tools = {}
        progress = progress_for(number)
        try:
            solid, dimensions, origin, count, left_out, faults, moved_operations = build(
                group, numbers.index(selection) if selection is not None else None, tolerant, progress, tools)
        except Unfinished as pause:
            raise Unfinished(done_before + pause.args[0], len(operations)) from None
        except ValueError as error:
            raise type(error)(f"Part {number} “{part['name']}”: {error}") if len(parts) > 1 and "Operation" not in str(error) else error from None
        done_before += len(numbers)
        if progress:
            progress.file(".now").unlink(missing_ok=True)
        for entry in (*faults, *moved_operations):
            if entry["index"] is not None:
                entry["index"] = numbers[entry["index"]]
        omitted.extend(numbers[index] for index in left_out)
        adjusted.extend(moved_operations)
        shift = tuple(-value for value in origin)
        regions = {part["color"]: solid}
        if selection is None:
            describe = lambda index: f'Operation {numbers[index] + 1} “{operations[numbers[index]]["label"]}” ({operations[numbers[index]]["kind"]})'
            regions, problems = color_regions(solid, paints, {index: shape.translate(shift) for index, shape in tools.items()}, part["color"], describe)
            # The shape is right either way, so without a repair loop to fix it the part keeps its own color there.
            faults.extend({"index": numbers[index], "label": operations[numbers[index]]["label"], "code": "color", "error": text} for index, text in problems if tolerant)
        failures.extend(faults)
        built.append({"number": number, "name": part["name"], "solid": solid, "regions": regions, "dimensions": dimensions, "origin": origin, "solids": count})
    return built, sorted(omitted), failures, adjusted


def fineness(dimensions):
    """How closely triangles follow curves. On a small part 0.1 mm already shows as a bump."""
    return (0.05, 0.2) if max(dimensions) <= 100 else (0.10, 0.25)


def triangles_of(shape, path, tolerance, angle):
    from render_views import read_stl
    BRepTools.Clean_s(shape.wrapped)
    shape.exportStl(str(path), tolerance=tolerance, angularTolerance=angle, relative=False)
    return read_stl(path).astype("<f4")


def write_stl(path, triangles):
    import numpy as np
    rows = np.zeros(len(triangles), dtype=np.dtype([("normal", "<f4", 3), ("points", "<f4", (3, 3)), ("extra", "<u2")]))
    normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    rows["normal"] = normals / np.maximum(np.linalg.norm(normals, axis=1), 1e-12)[:, None]
    rows["points"] = triangles
    path.write_bytes(b"PrintLab AI | millimeters".ljust(80, b" ") + len(triangles).to_bytes(4, "little") + rows.tobytes())


def finish_parts(design, output, selection, tolerant, kept, view=None):
    """Everything the app needs from a design with parts or colors: files, preview, pictures and facts."""
    import numpy as np

    def progress_for(number):
        if not kept:
            return None
        opened.append(Progress(f"{kept[0]}-part{number}", kept[1]))
        return opened[-1]

    opened = []
    built, omitted, failures, adjusted = build_parts(design, selection, tolerant, progress_for)
    # A pass that was stopped while finishing leaves the pictures out the next time.
    brief = any(progress.state.get("plain") for progress in opened)
    if opened:
        opened[0].write(".now", [Progress.FINISH])
    scratch = output.with_suffix(".piece.stl")
    pieces = [(part, color, shape) for part in built for color, shape in part["regions"].items()]
    fine = [triangles_of(shape, scratch, *fineness(part["dimensions"])) for part, _, shape in pieces]

    many = len(design["parts"]) > 1
    centers = lay_out([part["dimensions"] for part in built], [set(part["regions"]) for part in built])
    # The preview shows every plate, one next to the other, with the empty room between them left out.
    offsets, right = {}, 0
    for plate in sorted({center[0] for center in centers}):
        mates = [(center, part) for center, part in zip(centers, built) if center[0] == plate]
        low = min(center[1] - part["dimensions"][0] / 2 for center, part in mates)
        high = max(center[1] + part["dimensions"][0] / 2 for center, part in mates)
        front, back = (pick(center[2] + side * part["dimensions"][1] / 2 for center, part in mates) for pick, side in ((min, -1), (max, 1)))
        offsets[plate] = (right - low, -(front + back) / 2)
        right += high - low + 30
    places = [(center[1] + offsets[center[0]][0], center[2] + offsets[center[0]][1]) for center in centers]
    low = [min(place[axis] - part["dimensions"][axis] / 2 for place, part in zip(places, built)) for axis in (0, 1)]
    high = [max(place[axis] + part["dimensions"][axis] / 2 for place, part in zip(places, built)) for axis in (0, 1)]
    places = [(place[0] - (low[0] + high[0]) / 2, place[1] - (low[1] + high[1]) / 2, 0.0) for place in places] if many else [(0.0, 0.0, 0.0)]
    for part, place, center in zip(built, places, centers):
        part.update(place=place, plate=center[0], bed=center[1:])
    placed = lambda meshes: [mesh + np.array(part["place"], dtype="<f4") for (part, _, _), mesh in zip(pieces, meshes)]

    if selection is not None:
        preview = fine
        for tolerance, angle in ((0.20, 0.4), (0.40, 0.6), (0.80, 0.9), (1.60, 1.2)):
            if sum(map(len, preview)) * 50 <= PREVIEW_BUDGET:
                break
            preview = [triangles_of(shape, scratch, tolerance, angle) for _, _, shape in pieces]
        else:
            if sum(map(len, preview)) * 50 > PREVIEW_BUDGET:
                raise ValueError("This feature is too detailed to highlight in the browser.")
        write_stl(output.with_suffix(".preview.stl"), np.concatenate(preview))
        part = built[0]
        return {"stl": base64.b64encode(output.with_suffix(".preview.stl").read_bytes()).decode(), "part": part["number"],
                "dimensions": part["dimensions"], "origin": part["origin"], "volume": part["solid"].Volume(), "solidCount": part["solids"], "omittedOperations": [], "reducedPreview": False}

    for (part, color, _), mesh in zip(pieces, fine):
        if tolerant and open_edges(mesh):
            owner = next((index for index in range(len(design["operations"]) - 1, -1, -1) if design["operations"][index].get("part", 1) == part["number"]
                          and design["operations"][index]["action"] != "cut" and design["operations"][index].get("color", design["parts"][part["number"] - 1]["color"]) == color), None)
            label = design["operations"][owner]["label"] if owner is not None else part["name"]
            if not any(fault["code"] in ("gaps", "color") for fault in failures):
                failures.append({"index": owner, "label": label, "code": "color", "error": f'“{label}” leaves gaps in the surface where its color meets the rest of the part. Build it from simpler shapes, or overlap it with the body by at least 0.5 mm.'})

    # The whole parts, without the walls between colors, for the plain files.
    wholes = [fine[index] if len(built[index]["regions"]) == 1 and len(pieces) == len(built) else triangles_of(part["solid"], scratch, *fineness(part["dimensions"])) for index, part in enumerate(built)]
    whole = [mesh + np.array(part["place"], dtype="<f4") for part, mesh in zip(built, wholes)]
    write_stl(output.with_suffix(".stl"), np.concatenate(whole))
    cq.Compound.makeCompound([shape.translate(part["place"]) for part, _, shape in pieces]).exportStep(str(output.with_suffix(".step")))
    header = json.dumps({"version": 1, "bed": BED, "parts": [{
        "name": part["name"], "size": part["dimensions"], "plate": part["plate"], "bed": part["bed"],
        "regions": [{"color": color, "triangles": len(mesh)} for (owner, color, _), mesh in zip(pieces, fine) if owner is part],
    } for part in built]}).encode()
    output.with_suffix(".mesh").write_bytes(len(header).to_bytes(4, "little") + header + b"".join(mesh.tobytes() for mesh in fine))

    views = []
    if tolerant and not brief:
        try:
            from render_views import color_sheet, one_view
            paint = [design["colors"][color - 1]["hex"] if design.get("colors") else None for _, color, _ in pieces]
            picture, views = (one_view(list(zip(placed(fine), paint)), view), []) if view else color_sheet([part["name"] for part in built], whole, [[(mesh, hue) for (owner, _, _), mesh, hue in zip(pieces, placed(fine), paint) if owner is part] for part in built])
            output.with_suffix(".png").write_bytes(picture)
        except Exception as error:
            print("Preview pictures failed:", error, file=sys.stderr)

    preview = fine
    for tolerance, angle in ((0.20, 0.4), (0.40, 0.6), (0.80, 0.9), (1.60, 1.2), (None, None)):
        if sum(map(len, preview)) * 50 <= PREVIEW_BUDGET or tolerance is None:
            break
        preview = [triangles_of(shape, scratch, tolerance, angle) for _, _, shape in pieces]
    fits = sum(map(len, preview)) * 50 <= PREVIEW_BUDGET
    if fits:
        write_stl(output.with_suffix(".preview.stl"), np.concatenate(placed(preview)))
    size = tuple(high[axis] - low[axis] for axis in (0, 1)) + (max(part["dimensions"][2] for part in built),)
    for progress in opened:
        progress.clear()
    return {
        **({"stl": base64.b64encode(output.with_suffix(".preview.stl").read_bytes()).decode()} if fits else {"previewUnavailable": True}),
        "dimensions": size, "origin": (0.0, 0.0, 0.0) if many else built[0]["origin"], "volume": sum(part["solid"].Volume() for part in built),
        "solidCount": sum(part["solids"] for part in built), "omittedOperations": omitted, "reducedPreview": fits and preview is not fine,
        "parts": [{"name": part["name"], "dimensions": part["dimensions"], "origin": part["origin"], "place": part["place"], "plate": part["plate"], "bed": part["bed"], "volume": part["solid"].Volume()} for part in built],
        "regions": [{"part": part["number"], "color": color, "triangles": len(mesh)} for (part, color, _), mesh in zip(pieces, preview)] if fits else [],
        **({"failures": failures, "adjusted": adjusted, "views": views} if tolerant else {}),
    }


def open_edges(triangles):
    """How many triangle edges have no neighbour. A closed surface has none."""
    import numpy as np
    corners = np.round(triangles.reshape(-1, 3), 4)
    _, same = np.unique(corners, axis=0, return_inverse=True)
    faces = same.reshape(-1, 3)
    faces = faces[(faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 0] != faces[:, 2])]
    edges = np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), axis=1)
    _, uses = np.unique(edges, axis=0, return_counts=True)
    return int((uses == 1).sum())


PREVIEW_BUDGET = 1_800_000


def main(input_path, output_path, selected="", mode=""):
    output = Path(output_path)
    progress = None
    try:
        selection = int(selected) if selected else None
        # A sketch is drawn once, from the side given as x,y,z.
        view = tuple(float(value) for value in mode[7:].split(",")) if mode.startswith("sketch:") else None
        tolerant = mode == "tolerant" or view is not None
        design = json.loads(Path(input_path).read_text())
        kept = (os.environ["PRINTLAB_PROGRESS"], os.environ.get("PRINTLAB_LAST_PASS") == "1") if selection is None and os.environ.get("PRINTLAB_PROGRESS") else None
        sys.path.insert(0, str(Path(__file__).parent))
        if design.get("parts"):
            result = {"status": 200, "payload": finish_parts(design, output, selection, tolerant, kept, view)}
            output.write_text(json.dumps(result))
            return
        progress = Progress(*kept) if kept else None
        views = []
        solid, dimensions, origin, count, omitted, failures, adjusted = build(design, selection, tolerant, progress)
        stl, step = output.with_suffix(".stl"), output.with_suffix(".step")
        # Keep the fine export independent of the browser preview budget.
        tolerance, angle = fineness(dimensions)
        solid.exportStl(str(stl), tolerance=tolerance, angularTolerance=angle, relative=False)
        if tolerant and not (progress and progress.state.get("plain")):
            try:
                from render_views import contact_sheet
                picture, views = contact_sheet(stl)
                output.with_suffix(".png").write_bytes(picture)
            except Exception as error:
                print("Preview pictures failed:", error, file=sys.stderr)
        preview = stl
        if stl.stat().st_size > PREVIEW_BUDGET:
            preview = output.with_suffix(".preview.stl")
            for tolerance, angle in ((0.20, 0.4), (0.40, 0.6), (0.80, 0.9), (1.60, 1.2)):
                BRepTools.Clean_s(solid.wrapped)
                solid.exportStl(str(preview), tolerance=tolerance, angularTolerance=angle, relative=False)
                if preview.stat().st_size <= PREVIEW_BUDGET:
                    break
            else:
                if selection is not None:
                    raise ValueError("This feature is too detailed to highlight in the browser.")
                preview = None
        if selection is None:
            solid.exportStep(str(step))
        data = {"stl": base64.b64encode(preview.read_bytes()).decode()} if preview else {"previewUnavailable": True}
        result = {"status": 200, "payload": {**data, "dimensions": dimensions, "origin": origin, "volume": solid.Volume(), "solidCount": count, "omittedOperations": omitted, "reducedPreview": preview is not None and preview != stl,
                                             **({"failures": failures, "adjusted": adjusted, "views": views} if tolerant else {})}}
    except Unfinished as pause:
        done, total = pause.args
        progress = None
        result = {"status": 202, "payload": {"code": "unfinished", "done": done, "total": total}}
    except ValueError as error:
        code = "empty_solid" if isinstance(error, EmptySolidError) else "invalid_geometry"
        result = {"status": 422, "payload": {"error": str(error), "code": code}}
    output.write_text(json.dumps(result))
    if progress:
        progress.clear()


if __name__ == "__main__":
    main(*sys.argv[1:])
