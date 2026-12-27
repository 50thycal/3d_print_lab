"""Read a 3D file somebody downloaded and turn it into closed solids in millimetres.

STL, OBJ and 3MF hold a surface made of triangles. STEP holds real CAD solids.
Everything ends up as closed triangle solids, because those can be cut and joined reliably."""
import io
import json
import math
import re
import struct
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree

import numpy as np
from manifold3d import Manifold, Mesh64, OpType, triangulate

MAX_TRIANGLES = 4_000_000
COMFORTABLE_TRIANGLES = 700_000
COLOR_TRIANGLES = 1_500_000  # Above this a file opens in one color.
MAX_COLORS = 16
MAX_UNPACKED = 900_000_000
UNITS = {"micron": 0.001, "millimeter": 1, "centimeter": 10, "inch": 25.4, "foot": 304.8, "meter": 1000}
NO_INSIDE = "This file is an open surface with no inside, like a sheet with no thickness, so there is nothing solid to change or print."
MODEL_FILES = (".stl", ".obj", ".3mf", ".step", ".stp")


class FileProblem(ValueError):
    """The message is shown to the person who uploaded the file."""


# --- Reading ---------------------------------------------------------------------------

def read_stl(data):
    count = struct.unpack_from("<I", data, 80)[0] if len(data) >= 84 else 0
    fits = (len(data) - 84) // 50 if len(data) >= 84 else 0
    # Many binary files also start with the word "solid". Their length gives them away.
    if count and (count == fits or not data[:300].lstrip().lower().startswith(b"solid") or b"\0" in data[:300]):
        rows = np.frombuffer(data, dtype=np.dtype([("normal", "<f4", 3), ("points", "<f4", (3, 3)), ("extra", "<u2")]), count=min(count, fits), offset=84)
        points = rows["points"].reshape(-1, 3).astype(np.float64)
    else:
        found = re.findall(rb"vertex\s+(\S+)\s+(\S+)\s+(\S+)", data, re.I)
        points = np.array(found, dtype=np.float64).reshape(-1, 3)
        points = points[:len(points) // 3 * 3]
    if not len(points):
        raise FileProblem("This STL file has no triangles in it. It may not have downloaded completely.")
    return points, np.arange(len(points)).reshape(-1, 3)


def read_obj(data):
    points, faces = [], []
    for line in data.replace(b"\\\r\n", b" ").replace(b"\\\n", b" ").splitlines():
        line = line.lstrip()
        if line[:2] == b"v ":
            points.append(line.split()[1:4])
        elif line[:2] == b"f ":
            corners = [int(part.split(b"/")[0]) for part in line.split()[1:]]
            corners = [corner - 1 if corner > 0 else len(points) + corner for corner in corners]
            faces.extend((corners[0], corners[i], corners[i + 1]) for i in range(1, len(corners) - 1))
    faces = np.array(faces, dtype=np.int64).reshape(-1, 3)
    faces = faces[((faces >= 0) & (faces < len(points))).all(1)]
    if not len(faces):
        raise FileProblem("This OBJ file has no faces in it.")
    return np.array(points, dtype=np.float64), faces


def local(tag):
    return tag.rsplit("}", 1)[-1]


def attribute(element, name):
    for key, value in element.attrib.items():
        if local(key) == name:
            return value


def read_transform(text):
    if not text:
        return np.eye(4)
    numbers = [float(part) for part in text.split()]
    matrix = np.eye(4)
    matrix[:3, :] = np.array(numbers).reshape(4, 3).T
    return matrix


def slicer_roles(archive):
    """What Bambu Studio, OrcaSlicer and PrusaSlicer say each volume is for: part, hole or helper."""
    parts, ranges = {}, {}
    names = {name.lower(): name for name in archive.namelist()}
    for path, kind in (("metadata/model_settings.config", "bambu"), ("metadata/slic3r_pe_model.config", "prusa")):
        if path not in names:
            continue
        try:
            root = ElementTree.fromstring(archive.read(names[path]))
        except ElementTree.ParseError:
            continue
        for item in root.iter("object"):
            for part in item.iter("part" if kind == "bambu" else "volume"):
                facts = {entry.get("key"): entry.get("value") for entry in part.iter("metadata")}
                role = part.get("subtype") or facts.get("volume_type") or ""
                role = {"negative_part": "cut", "NegativeVolume": "cut", "normal_part": "add", "ModelPart": "add", "": "add"}.get(role, "skip")
                if kind == "bambu":
                    parts[(item.get("id"), part.get("id"))] = role
                elif part.get("firstid") is not None:
                    ranges.setdefault(item.get("id"), []).append((int(part.get("firstid")), int(part.get("lastid")), role))
        named = {item.get("id"): next((entry.get("value") for entry in item.findall("metadata") if entry.get("key") == "name"), None) for item in root.iter("object")}
        return parts, ranges, named
    return parts, ranges, {}


def hex_color(value):
    """#rrggbb from a 3MF color such as #RRGGBBAA, or None."""
    found = re.fullmatch(r"#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?", (value or "").strip())
    return "#" + found[1].lower() if found else None


def file_colors(archive):
    """The filament of each volume, from the project Bambu Studio and OrcaSlicer save: by (object, part), then by object."""
    names = {name.lower(): name for name in archive.namelist()}
    filaments, chosen = [], {}
    try:
        settings = json.loads(archive.read(names["metadata/project_settings.config"]))
        filaments = [hex_color(value) for value in settings.get("filament_colour") or settings.get("filament_color") or []]
        root = ElementTree.fromstring(archive.read(names["metadata/model_settings.config"]))
    except (KeyError, ValueError, AttributeError, TypeError, ElementTree.ParseError):
        return {}

    def filament(item):
        number = next((entry.get("value") for entry in item.findall("metadata") if entry.get("key") == "extruder"), None)
        return filaments[int(number) - 1] if number and number.isdigit() and 0 < int(number) <= len(filaments) else None

    for item in root.iter("object"):
        whole = filament(item) or (filaments[0] if filaments else None)
        chosen[item.get("id")] = whole
        for part in item.iter("part"):
            chosen[(item.get("id"), part.get("id"))] = filament(part) or whole
    return chosen


def material_colors(root):
    """The colors a plain 3MF lists, by group and position."""
    found = {}
    for group in root.iter():
        if local(group.tag) in ("basematerials", "colorgroup"):
            for index, entry in enumerate(group):
                found[(group.get("id"), str(index))] = hex_color(entry.get("displaycolor") or entry.get("color"))
    return found


def read_3mf(data):
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise FileProblem("This 3MF file could not be opened. It may not have downloaded completely.") from None
    check_archive(archive)
    models = {}

    def model(path):
        path = path.lstrip("/")
        if path not in models:
            try:
                root = ElementTree.fromstring(archive.read(path))
            except (KeyError, ElementTree.ParseError):
                raise FileProblem("This 3MF file is damaged. Its model could not be read.") from None
            models[path] = root, {item.get("id"): item for item in root.iter() if local(item.tag) == "object"}, UNITS.get(root.get("unit", "millimeter"), 1), material_colors(root)
        return models[path]

    main = next((name for name in archive.namelist() if name.lower() == "3d/3dmodel.model"), None) \
        or next((name for name in archive.namelist() if name.lower().endswith(".model")), None)
    if not main:
        raise FileProblem("This 3MF file has no 3D model in it. It may only hold print settings.")
    parts, ranges, named = slicer_roles(archive)
    filaments = file_colors(archive)
    lattice = False

    def meshes(path, key, matrix, role="add", depth=0, color=None):
        """Every mesh below one object, placed, with its role and its color."""
        nonlocal lattice
        _, objects, unit, materials = model(path)
        item = objects.get(key)
        if item is None or depth > 12 or item.get("type") in ("support", "solidsupport"):
            return
        if depth == 0:
            color = filaments.get(key)
        color = color or materials.get((item.get("pid"), item.get("pindex") or "0"))
        for child in item:
            if local(child.tag) == "mesh":
                points = [(v.get("x"), v.get("y"), v.get("z")) for v in child.iter() if local(v.tag) == "vertex"]
                faces = [(t.get("v1"), t.get("v2"), t.get("v3")) for t in child.iter() if local(t.tag) == "triangle"]
                lattice = lattice or any(local(part.tag) == "beamlattice" for part in child)
                if not faces:
                    continue
                points = np.array(points, dtype=np.float64) @ matrix[:3, :3].T + matrix[:3, 3]
                faces = np.array(faces, dtype=np.int64)
                if np.linalg.det(matrix[:3, :3]) < 0:
                    faces = faces[:, ::-1]
                for first, last, kind in ranges.get(key) or [(0, len(faces) - 1, role)]:
                    yield points * unit, faces[first:last + 1], kind, color
            elif local(child.tag) == "components":
                for part in child:
                    where = attribute(part, "path") or path
                    kind = parts.get((key, part.get("objectid")), role) if depth == 0 else role
                    shade = filaments.get((key, part.get("objectid")), color) if depth == 0 else color
                    yield from meshes(where, part.get("objectid"), matrix @ read_transform(part.get("transform")), kind, depth + 1, shade)

    root, objects, _, _ = model(main)
    items = [item for item in root.iter() if local(item.tag) == "item" and item.get("printable") != "0"]
    wanted = [(attribute(item, "path") or main, item.get("objectid"), read_transform(item.get("transform"))) for item in items] \
        or [(main, key, np.eye(4)) for key in objects]
    result = []
    for path, key, matrix in wanted:
        found = [entry for entry in meshes(path, key, matrix) if entry[2] != "skip"]
        if found:
            name = named.get(key) or (objects[key].get("name") if key in objects else None) or f"Object {len(result) + 1}"
            result.append((Path(name).stem if name.lower().endswith(MODEL_FILES) else name, found))
    if not result:
        raise FileProblem("This 3MF file stores a beam lattice, which PrintLab can't read. Export it as an STL and upload that." if lattice
                          else "This 3MF file has no printable shapes in it.")
    return result


def check_archive(archive):
    if sum(item.file_size for item in archive.infolist()) > MAX_UNPACKED:
        raise FileProblem("This file is too big once it is unpacked. Use a smaller or simpler version of the model.")


def read_step(path):
    import cadquery as cq
    try:
        found = cq.importers.importStep(str(path))
    except Exception:
        raise FileProblem("This STEP file could not be read. It may be damaged or incomplete.") from None
    return [solid for shape in found.vals() for solid in shape.Solids()], [shape for shape in found.vals()]


def shape_triangles(shape, tolerance=0.04, angle=0.12):
    points, faces = shape.tessellate(tolerance, angle)
    return np.array([point.toTuple() for point in points], dtype=np.float64).reshape(-1, 3), np.array(faces, dtype=np.int64).reshape(-1, 3)


# --- Repairing -------------------------------------------------------------------------

def connected(count, first, second):
    """A label for each of count things, the same for things that are linked."""
    label = np.arange(count)
    while True:
        a, b = label[first], label[second]
        different = a != b
        if not different.any():
            return label
        np.minimum.at(label, np.maximum(a, b)[different], np.minimum(a, b)[different])
        while True:
            shorter = label[label]
            if (shorter == label).all():
                break
            label = shorter


def weld(points, faces, tolerance=0):
    keys = np.round(points / tolerance).astype(np.int64) if tolerance else points + 0.0
    order = np.lexsort(keys.T)
    ordered = keys[order]
    fresh = np.concatenate([[True], (ordered[1:] != ordered[:-1]).any(1)])
    label = np.empty(len(points), dtype=np.int64)
    label[order] = np.cumsum(fresh) - 1
    faces = label[faces]
    sound = (faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 0] != faces[:, 2])
    return points[order[fresh]], faces[sound]


def solid_from(points, faces):
    try:
        found = Manifold(Mesh64(np.ascontiguousarray(points, dtype=np.float64), np.ascontiguousarray(faces, dtype=np.uint64)))
        return None if found.is_empty() else found
    except Exception:
        return None


def without_doubles(faces):
    """Two copies of a triangle become one. Two that face each other cancel out."""
    turn = np.argmin(faces, axis=1)
    rows = np.arange(len(faces))
    a, b, c = faces[rows, turn], faces[rows, (turn + 1) % 3], faces[rows, (turn + 2) % 3]
    low, high, sign = np.minimum(b, c), np.maximum(b, c), np.where(b < c, 1, -1)
    order = np.lexsort((high, low, a))
    key = np.stack([a, low, high], axis=1)[order]
    fresh = np.concatenate([[True], (key[1:] != key[:-1]).any(1)])
    group = np.cumsum(fresh) - 1
    total = np.zeros(group[-1] + 1, dtype=np.int64)
    np.add.at(total, group, sign[order])
    kept = key[fresh][total != 0]
    facing = total[total != 0] > 0
    return np.where(facing[:, None], kept, kept[:, [0, 2, 1]])


def edges_of(faces):
    start, end = faces[:, [0, 1, 2]].ravel(), faces[:, [1, 2, 0]].ravel()
    return start, end, np.repeat(np.arange(len(faces)), 3)


def edge_groups(faces):
    """Every edge of every triangle, sorted so that the uses of one edge are neighbours."""
    start, end, owner = edges_of(faces)
    low, high = np.minimum(start, end), np.maximum(start, end)
    order = np.lexsort((high, low))
    low, high = low[order], high[order]
    fresh = np.concatenate([[True], (low[1:] != low[:-1]) | (high[1:] != high[:-1])])
    begins = np.nonzero(fresh)[0]
    return order, owner[order], (start < end)[order], begins, np.diff(np.append(begins, len(order))), low, high


def same_way_round(faces):
    """Turn triangles so that neighbours agree about which side is outside."""
    _, owner, forward, begins, uses, _, _ = edge_groups(faces)
    pairs = begins[uses == 2]
    a, b, clash = owner[pairs], owner[pairs + 1], forward[pairs] == forward[pairs + 1]
    if not clash.any():
        return faces, 0
    count = len(faces)
    links = np.concatenate([np.stack([a, b, clash], 1), np.stack([b, a, clash], 1)]).astype(np.int64)
    links = links[np.argsort(links[:, 0], kind="stable")]
    first = np.searchsorted(links[:, 0], np.arange(count + 1))
    state = np.full(count, -1)
    for seed in range(count):
        if state[seed] >= 0:
            continue
        state[seed] = 0
        front = np.array([seed])
        patch = [front]
        while len(front):
            spans = first[front + 1] - first[front]
            index = np.repeat(first[front] - np.concatenate([[0], np.cumsum(spans)[:-1]]), spans) + np.arange(spans.sum())
            near, turned = links[index, 1], links[index, 2] ^ state[np.repeat(front, spans)]
            new = state[near] < 0
            near, turned = near[new], turned[new]
            state[near] = turned
            front = np.unique(near)
            patch.append(front)
        members = np.concatenate(patch)
        # Keep the side most of the patch already agreed on.
        if state[members].mean() > 0.5:
            state[members] ^= 1
    flipped = state == 1
    faces = faces.copy()
    faces[flipped] = faces[flipped][:, ::-1]
    return faces, int(flipped.sum())


def open_loops(faces):
    """Closed walks along every edge that is missing a neighbour, in the direction the missing triangles need."""
    start, end, _ = edges_of(faces)
    size = int(faces.max()) + 1
    ahead, back = start * size + end, end * size + start
    keys, place = np.unique(np.concatenate([ahead, back]), return_inverse=True)
    balance = np.zeros(len(keys), dtype=np.int64)
    np.add.at(balance, place[:len(ahead)], 1)
    np.add.at(balance, place[len(ahead):], -1)
    # An edge that is used once more forwards than backwards needs one more backwards.
    missing = np.repeat(keys, np.maximum(-balance, 0))
    following = {}
    for a, b in zip((missing // size).tolist(), (missing % size).tolist()):
        following.setdefault(a, []).append(b)
    loops = []
    for origin in list(following):
        while following.get(origin):
            walk, seen = [origin], {origin: 0}
            while True:
                here = following[walk[-1]].pop()
                if here in seen:
                    loops.append(walk[seen[here]:])
                    for passed in walk[seen[here] + 1:]:
                        del seen[passed]
                    walk = walk[:seen[here] + 1]
                    if len(walk) == 1 and not following.get(walk[0]):
                        break
                    if not following.get(walk[-1]):
                        break
                else:
                    seen[here] = len(walk)
                    walk.append(here)
    return loops


def close_loops(points, faces, loops):
    """Cover every opening. Returns the new surface and the area of the largest cover."""
    extra_points, extra_faces, largest = [], [], 0.0
    for loop in loops:
        if len(loop) < 3:
            continue
        ring = points[loop]
        middle = ring.mean(0)
        spokes = ring - middle
        normal = np.cross(spokes, np.roll(spokes, -1, axis=0)).sum(0)
        area = np.linalg.norm(normal) / 2
        largest = max(largest, area)
        cover = None
        if len(loop) == 3:
            cover = [(0, 1, 2)]
        elif area > 1e-12:
            normal = normal / np.linalg.norm(normal)
            side = np.cross(normal, [1.0, 0, 0] if abs(normal[0]) < 0.9 else [0, 1.0, 0])
            side /= np.linalg.norm(side)
            flat = np.stack([spokes @ side, spokes @ np.cross(normal, side)], axis=1)
            if np.abs(spokes @ normal).max() < 0.05 * math.sqrt(area) + 1e-6:
                try:
                    cover = triangulate([flat])
                    if len(cover) != len(loop) - 2:
                        cover = None
                except Exception:
                    cover = None
        if cover is None:
            extra_points.append(middle)
            hub = len(points) + len(extra_points) - 1
            extra_faces.extend((loop[i], loop[(i + 1) % len(loop)], hub) for i in range(len(loop)))
        else:
            extra_faces.extend(tuple(loop[int(corner)] for corner in face) for face in cover)
    if extra_points:
        points = np.concatenate([points, np.array(extra_points)])
    if extra_faces:
        faces = np.concatenate([faces, np.array(extra_faces, dtype=np.int64)])
    return points, faces, largest


def surface_area(points, faces):
    return float(np.linalg.norm(np.cross(points[faces[:, 1]] - points[faces[:, 0]], points[faces[:, 2]] - points[faces[:, 0]]), axis=1).sum() / 2)


def one_solid(solid):
    """Join shells that run through each other, so that inside means inside."""
    pieces = solid.decompose()
    fixed = [piece if piece.volume() >= 0 else turned_out(piece) for piece in pieces]
    fixed = [piece for piece in fixed if piece is not None and piece.volume() > 1e-9]
    if not fixed:
        return None, 0
    if len(fixed) == 1:
        return fixed[0], 0
    boxes = np.array([piece.bounding_box() for piece in fixed])
    order = np.argsort(boxes[:, 0])
    touching = False
    for position, index in enumerate(order):
        others = order[position + 1:]
        others = others[boxes[others, 0] <= boxes[index, 3]]
        if len(others) and ((boxes[others, 1:3] <= boxes[index, 4:6]) & (boxes[others, 4:6] >= boxes[index, 1:3])).all(1).any():
            touching = True
            break
    if not touching:
        return Manifold.batch_boolean(fixed, OpType.Add), 0
    whole = Manifold.batch_boolean(fixed, OpType.Add)
    # Shells that only just touch can leave slivers behind.
    pieces = whole.decompose()
    smallest = whole.volume() * 1e-6
    kept = [piece for piece in pieces if piece.volume() > smallest]
    if len(kept) < len(pieces):
        whole = Manifold.batch_boolean(kept, OpType.Add)
    return whole, max(0, len(fixed) - len(kept))


def turned_out(piece):
    mesh = piece.to_mesh64()
    return solid_from(np.asarray(mesh.vert_properties)[:, :3], np.asarray(mesh.tri_verts).astype(np.int64)[:, ::-1])


def make_solid(points, faces):
    """A closed solid from any set of triangles, with a plain list of what had to be repaired."""
    if len(faces) > MAX_TRIANGLES:
        raise FileProblem(f"This model has {len(faces) / 1e6:.1f} million triangles. PrintLab can handle up to {MAX_TRIANGLES // 1_000_000} million. Look for a lighter version of it.")
    if not np.isfinite(points).all():
        good = np.isfinite(points).all(1)
        faces = faces[good[faces].all(1)]
        points = np.where(np.isfinite(points), points, 0)
    points, faces = weld(points, faces)
    if not len(faces):
        raise FileProblem("This file has no usable shape in it.")
    diagonal = float(np.linalg.norm(points.max(0) - points.min(0)))
    if diagonal < 1e-9:
        raise FileProblem("This file has no usable shape in it.")
    repairs = {}
    solid = solid_from(points, faces)
    if solid is None:
        for tolerance in (diagonal * 1e-6, diagonal * 1e-5):
            points, faces = weld(points, faces, tolerance)
            solid = solid_from(points, faces)
            if solid is not None:
                break
    if solid is None:
        original_area = surface_area(points, faces)
        before = len(faces)
        faces = without_doubles(faces)
        repairs["doubled"] = before - len(faces)
        if not len(faces):
            raise FileProblem(NO_INSIDE)
        faces, repairs["flipped"] = same_way_round(faces)
        loops = open_loops(faces)
        points, faces, largest = close_loops(points, faces, loops)
        repairs["holes"] = len(loops)
        repairs["largest"] = float(largest / max(original_area, 1e-12))
        solid = solid_from(points, faces)
        if solid is None:
            raise FileProblem(NO_INSIDE)
        box = np.array(solid.bounding_box())
        size = np.maximum(box[3:] - box[:3], 1e-9)
        if repairs["largest"] > 0.3 and abs(solid.volume()) < 0.02 * size.prod() or abs(solid.volume()) < 1e-6 * size.prod():
            raise FileProblem(NO_INSIDE)
    solid, repairs["merged"] = one_solid(solid)
    if solid is None:
        raise FileProblem(NO_INSIDE)
    return solid, {name: value for name, value in repairs.items() if value}


# --- A whole file ----------------------------------------------------------------------

def sniff(data, name):
    head = data[:400].lstrip()
    if head.startswith(b"ISO-10303-21"):
        return "step"
    if data[:2] == b"PK":
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            return "3mf" if any(entry.lower().endswith(".model") for entry in archive.namelist()) else "zip"
    extension = Path(name).suffix.lower()
    if extension in (".stl", ".obj"):
        return extension[1:]
    if extension in (".3mf", ".step", ".stp", ".zip"):
        raise FileProblem(f"This {extension[1:].upper()} file could not be opened. It may not have downloaded completely.")
    raise FileProblem("PrintLab can open STL, 3MF, OBJ and STEP files, or a zip with one of those inside.")


def read_model(path, name):
    """The objects in a file: a name, a solid and what was repaired. Also the CAD solids, when the file has them."""
    data = Path(path).read_bytes()
    try:
        kind = sniff(data, name)
    except zipfile.BadZipFile:
        raise FileProblem("This file could not be opened. It may not have downloaded completely.") from None
    if kind == "zip":
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            check_archive(archive)
            entries = [entry for entry in archive.namelist() if entry.lower().endswith(MODEL_FILES) and not Path(entry).name.startswith(("._", "."))]
            if not entries:
                raise FileProblem("This zip has no STL, 3MF, OBJ or STEP file in it.")
            entries.sort(key=lambda entry: (not entry.lower().endswith((".stl", ".3mf")), entry.lower()))
            if len(entries) == 1:
                inner = Path(path).with_name("inner" + Path(entries[0]).suffix.lower())
                inner.write_bytes(archive.read(entries[0]))
                return read_model(inner, Path(entries[0]).name)
            objects = []
            for entry in entries[:40]:
                inner = Path(path).with_name("inner" + Path(entry).suffix.lower())
                inner.write_bytes(archive.read(entry))
                try:
                    found = read_model(inner, Path(entry).name)["objects"]
                except FileProblem:
                    continue
                objects.append({"name": Path(entry).stem, "solid": joined([item["solid"] for item in found]), "repairs": found[0]["repairs"]})
            if not objects:
                raise FileProblem("None of the models in this zip could be opened.")
            return {"format": "zip", "objects": objects, "separate": True}
    if kind == "step":
        solids, shapes = read_step(path)
        meshes = [shape_triangles(solid) for solid in solids] if solids else [shape_triangles(shape) for shape in shapes]
        objects = []
        for index, (points, faces) in enumerate(meshes):
            if len(faces):
                solid, repairs = make_solid(points, faces)
                objects.append({"name": f"Part {index + 1}", "solid": solid, "repairs": {} if solids else repairs})
        if not objects:
            raise FileProblem("This STEP file has no solid shapes in it.")
        return {"format": "step", "objects": objects, "exact": len(objects) == len(solids), "path": path}
    if kind == "3mf":
        objects = []
        for title, meshes in read_3mf(data):
            made = [(*make_solid(points, faces), role, color) for points, faces, role, color in meshes]
            solid = joined([item for item, _, role, _ in made if role == "add"] or [made[0][0]])
            holes = [item for item, _, role, _ in made if role == "cut"]
            for item in holes:
                solid = solid - item
            repairs = {}
            for _, found, _, _ in made:
                for key, value in found.items():
                    repairs[key] = max(repairs.get(key, 0), value) if key == "largest" else repairs.get(key, 0) + value
            objects.append({"name": title, "solid": solid, "repairs": repairs, "regions": color_regions([(item, color) for item, _, role, color in made if role == "add"], holes)})
        return {"format": "3mf", "objects": objects, "colors": shared_palette(objects)}
    solid, repairs = make_solid(*(read_stl if kind == "stl" else read_obj)(data))
    return {"format": kind, "objects": [{"name": Path(name).stem, "solid": solid, "repairs": repairs}]}


def color_regions(volumes, holes=()):
    """One solid for each color, none inside another. Where volumes overlap the later one wins, as in the slicer."""
    if not volumes or any(color is None for _, color in volumes):
        return {}
    if len({color for _, color in volumes}) == 1:
        return {volumes[0][1]: joined([item for item, _ in volumes])}
    clear = []
    for index, (item, color) in enumerate(volumes):
        low, high = box_of(item)
        for other, shade in volumes[index + 1:]:
            bottom, top = box_of(other)
            # Pieces that only share a wall stay exactly as they are.
            if shade != color and (bottom < high).all() and (top > low).all() and (item ^ other).volume() > 1e-6 * item.volume():
                item = item - other
        for hole in holes:
            item = item - hole
        clear.append((item, color))
    grouped = {}
    for item, color in clear:
        if not item.is_empty():
            grouped.setdefault(color, []).append(item)
    return {color: joined(items) for color, items in grouped.items()}


def shared_palette(objects):
    """The colors of the whole file in order, and nothing when it has one color or too much detail."""
    colors = list(dict.fromkeys(color for item in objects for color in item["regions"]))
    size = sum(solid.num_tri() for item in objects for solid in item["regions"].values())
    if 2 <= len(colors) <= MAX_COLORS and size <= COLOR_TRIANGLES and all(item["regions"] for item in objects):
        return colors
    for item in objects:
        item["regions"] = {}
    return []


def joined(solids):
    return solids[0] if len(solids) == 1 else Manifold.batch_boolean(solids, OpType.Add)


def save_base(model, path):
    """One compact file with every object as closed triangles."""
    arrays = {}
    for index, item in enumerate(model["objects"]):
        mesh = item["solid"].to_mesh64()
        arrays[f"p{index}"] = np.asarray(mesh.vert_properties)[:, :3]
        arrays[f"f{index}"] = np.asarray(mesh.tri_verts).astype(np.uint32)
        for color, solid in item.get("regions", {}).items():
            mesh, number = solid.to_mesh64(), model["colors"].index(color) + 1
            arrays[f"color{index}_{number}_points"] = np.asarray(mesh.vert_properties)[:, :3]
            arrays[f"color{index}_{number}_faces"] = np.asarray(mesh.tri_verts).astype(np.uint32)
    with open(path, "wb") as target:
        np.savez_compressed(target, **arrays)


def box_of(solid):
    box = solid.bounding_box()
    return np.array(box[:3]), np.array(box[3:])


def lighten(objects):
    """Leave out triangles that a very detailed model does not need, so that it can be changed in time.

    No point of the surface moves more than 0.01 mm, or a ten thousandth of a small model. A printer cannot show that."""
    total = sum(item["solid"].num_tri() for item in objects)
    # The colors of a file meet along exact edges, and thinning each on its own would tear them apart.
    if total <= COMFORTABLE_TRIANGLES or any(item.get("regions") for item in objects):
        return
    lows, highs = zip(*(box_of(item["solid"]) for item in objects))
    most = min(0.01, 1e-4 * float((np.max(highs, axis=0) - np.min(lows, axis=0)).max()))
    for item in objects:
        solid = item["solid"]
        wanted = COMFORTABLE_TRIANGLES * solid.num_tri() / total
        lighter = solid
        for part in (0.1, 0.4, 1):
            lighter = solid.simplify(most * part)
            if lighter.num_tri() <= wanted:
                break
        if abs(lighter.volume() - solid.volume()) < 1e-3 * abs(solid.volume()) and lighter.num_tri() < 0.9 * solid.num_tri():
            item["repairs"] = {**item["repairs"], "lightened": solid.num_tri() - lighter.num_tri()}
            item["solid"] = lighter


def load_base(path, wanted=None):
    with np.load(path, allow_pickle=False) as arrays:
        count = sum(re.fullmatch(r"p\d+", name) is not None for name in arrays.files)
        chosen = [index for index in (wanted or range(count)) if index < count]
        solids = [solid_from(arrays[f"p{index}"], arrays[f"f{index}"].astype(np.int64)) for index in chosen]
    if not solids or any(solid is None for solid in solids):
        raise FileProblem("The saved copy of this file could not be read. Upload the file again.")
    return joined(solids)


def load_colors(path, wanted=None):
    """The same saved file as one solid for each color number, or nothing when it has a single color."""
    found = {}
    with np.load(path, allow_pickle=False) as arrays:
        for name in arrays.files:
            match = re.fullmatch(r"color(\d+)_(\d+)_points", name)
            if match and (not wanted or int(match[1]) in wanted):
                solid = solid_from(arrays[name], arrays[name[:-6] + "faces"].astype(np.int64))
                if solid is None:
                    return {}
                found.setdefault(int(match[2]), []).append(solid)
    return {number: joined(found[number]) for number in sorted(found)}


if __name__ == "__main__":
    print(read_model(sys.argv[1], sys.argv[1]))
