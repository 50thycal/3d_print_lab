from OCP.BRepTools import BRepTools
import base64
import json
import os
import sys
from pathlib import Path

import cadquery as cq


def xyz(vector):
    return tuple(vector[axis] for axis in "xyz")


def make_shape(op):
    kind = op["kind"]
    if kind == "box":
        return cq.Workplane().box(*xyz(op["size"])).val()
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
            raise ValueError("Each repeated unit must form one connected solid.")
        scale = op["lengthScale"]
        if scale != 1:
            unit = unit.transformGeometry(cq.Matrix([[scale, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]))
        pitch = op["pitch"]
        width = unit.BoundingBox(tolerance=0).xlen
        if width + 0.01 > pitch:
            raise ValueError(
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
        points = [cq.Vector(*xyz(point)) for point in op["points"]]
        edge = cq.Edge.makeLine(*points) if len(points) == 2 else cq.Edge.makeSpline(points)
        tangent = edge.tangentAt(0)
        return cq.Workplane(cq.Plane(points[0], normal=tangent)).circle(op["radius"]).sweep(edge, isFrenet=True).val()
    raise ValueError("Unsupported CAD operation.")


def place(op, label):
    try:
        shape = make_shape(op)
        for axis, angle in enumerate(xyz(op["rotation"])):
            if angle:
                shape = shape.rotate((0, 0, 0), tuple(int(i == axis) for i in range(3)), angle)
        return shape.translate(xyz(op["position"]))
    except FileNotFoundError:
        raise
    except ValueError as error:
        if op["kind"] == "assemblyPattern":
            raise ValueError(f"{label}: {error}") from None
        raise ValueError(f"{label} could not form geometry. Check its dimensions and placement.") from None
    except Exception:
        hint = "Use a gentler curve or smaller profile radius." if op["kind"] == "sweep" else "Check its dimensions and placement."
        raise ValueError(f"{label} could not form geometry. {hint}") from None


class EmptySolidError(ValueError):
    pass


def apply_operation(before, shape, cut, label, connected_detail):
    if before is None:
        if shape.isValid() and shape.Volume() > 0:
            return shape
        raise ValueError(f"{label} could not form a valid solid.")
    for tolerance in (None, 0.005):
        try:
            result = before.cut(shape, tol=tolerance) if cut else before.fuse(shape, tol=tolerance)
            volume = result.Volume()
            change = abs(volume - before.Volume())
            valid = result.isValid()
            connected = not connected_detail or len(result.Solids()) == len(before.Solids())
        except Exception:
            continue
        if cut and volume <= 1e-8:
            stock = before.BoundingBox(tolerance=0)
            cutter = shape.BoundingBox(tolerance=0)
            detail = f"Stock Z spans {stock.zmin:.3f} to {stock.zmax:.3f} mm. Cutter top Z is {cutter.zmax:.3f} mm."
            if cutter.xmin <= stock.xmin and cutter.xmax >= stock.xmax and cutter.ymin <= stock.ymin and cutter.ymax >= stock.ymax:
                top = stock.zmin + min(0.6, stock.zlen * 0.10)
                detail += f" For a shallow bottom trim, use cutter top Z {top:.3f} mm."
            raise EmptySolidError(f"{label} removed the entire part. {detail}")
        if change < 0.00001:
            hint = "Move the cut into existing material." if cut else "Move the feature so some of it extends beyond the existing surface."
            raise ValueError(f"{label} did not change the solid. {hint}")
        if valid and connected:
            return result
    raise ValueError(f"{label} could not join cleanly. Move it away from a tangent edge and increase overlap.")


def add_to_model(before, op, label, optional=False):
    cut = op["action"] == "cut"
    shape = place(op, label)
    if op["kind"] == "text":
        if before is None:
            raise ValueError(f"{label} requires a base with a flat face, such as a plaque.")
        for glyph in shape.Solids():
            volume = glyph.Volume()
            try:
                overlap = glyph.intersect(before).Volume()
            except Exception:
                raise ValueError(f"{label} could not intersect the base. Check lettering depth and placement.") from None
            if overlap <= 0.00001 or (not cut and volume - overlap <= 0.00001):
                raise ValueError(f"{label} requires every letter to overlap the flat base and raised letters to protrude.")
    result = apply_operation(before, shape, cut, label, optional)
    return result, shape


def build(design, selection=None):
    result = None
    selected = None
    omitted = []
    for index, op in enumerate(design["operations"]):
        label = f'Operation {index + 1} “{op["label"]}” ({op["kind"]})'
        before = result
        cut = op["action"] == "cut"
        optional = bool(before is not None and design.get("concept") and not cut and op.get("optional"))
        try:
            result, shape = add_to_model(before, op, label, optional)
        except ValueError:
            if not optional or index == selection:
                raise
            omitted.append(index)
            continue
        if index == selection:
            selected = (before.cut(result) if cut else shape.cut(before)) if before is not None else shape

    count = len(result.Solids())
    if not count or result.Volume() <= 0:
        raise ValueError("The CAD operations must leave some solid geometry.")
    if design.get("layout") == "plate":
        if count > 8:
            raise ValueError(f"The plate has {count} disconnected pieces. Combine details with their bases or use up to eight pieces.")
    elif count != 1:
        raise ValueError("This part has disconnected pieces. Overlap its features, or use a plate layout for separate parts.")
    bounds = result.BoundingBox(tolerance=0)
    dimensions = (bounds.xlen, bounds.ylen, bounds.zlen)
    if any(value < 0.2 or value > 500 for value in dimensions):
        raise ValueError("The finished model must be between 0.2 and 500 mm on each axis.")
    origin = ((bounds.xmin + bounds.xmax) / 2, (bounds.ymin + bounds.ymax) / 2, bounds.zmin)
    if selected is not None:
        if design["operations"][selection]["action"] == "add":
            selected = selected.intersect(result)
        result = selected
    if not result or result.Volume() <= 0:
        raise ValueError("This feature has no visible volume in the finished model.")
    return result.translate(tuple(-value for value in origin)), dimensions, origin, count, omitted


PREVIEW_BUDGET = 1_800_000


def main(input_path, output_path, selected=""):
    output = Path(output_path)
    try:
        selection = int(selected) if selected else None
        solid, dimensions, origin, count, omitted = build(json.loads(Path(input_path).read_text()), selection)
        stl, step = output.with_suffix(".stl"), output.with_suffix(".step")
        # Keep the fine export independent of the browser preview budget.
        solid.exportStl(str(stl), tolerance=0.10, angularTolerance=0.25, relative=False)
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
        result = {"status": 200, "payload": {**data, "dimensions": dimensions, "origin": origin, "volume": solid.Volume(), "solidCount": count, "omittedOperations": omitted, "reducedPreview": preview is not None and preview != stl}}
    except ValueError as error:
        code = "empty_solid" if isinstance(error, EmptySolidError) else "invalid_geometry"
        result = {"status": 422, "payload": {"error": str(error), "code": code}}
    output.write_text(json.dumps(result))


if __name__ == "__main__":
    main(*sys.argv[1:])
