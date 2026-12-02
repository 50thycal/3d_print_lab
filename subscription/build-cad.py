import base64
import json
import sys
from pathlib import Path

import cadquery as cq


def xyz(vector):
    return tuple(vector[axis] for axis in "xyz")


def make_shape(op):
    kind = op["kind"]
    if kind == "box":
        return cq.Workplane().box(*xyz(op["size"])).val()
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
    if kind == "sweep":
        points = [cq.Vector(*xyz(point)) for point in op["points"]]
        edge = cq.Edge.makeLine(*points) if len(points) == 2 else cq.Edge.makeSpline(points)
        tangent = edge.tangentAt(0)
        return cq.Workplane(cq.Plane(points[0], normal=tangent)).circle(op["radius"]).sweep(edge, isFrenet=True).val()
    raise ValueError("Unsupported CAD operation.")


def build(design):
    result = None
    for index, op in enumerate(design["operations"], 1):
        try:
            shape = make_shape(op)
            for axis, angle in enumerate(xyz(op["rotation"])):
                if angle:
                    shape = shape.rotate((0, 0, 0), tuple(int(i == axis) for i in range(3)), angle)
            shape = shape.translate(xyz(op["position"]))
            if result is None:
                result = shape
            else:
                updated = result.cut(shape) if op["action"] == "cut" else result.fuse(shape)
                if abs(updated.Volume() - result.Volume()) < 0.00001:
                    raise ValueError("Operation did not change the solid.")
                result = updated
            if not result.isValid():
                raise ValueError("Invalid solid.")
        except Exception:
            raise ValueError(f'Operation {index} ({op["kind"]}) could not build or did not touch the solid.') from None
    if len(result.Solids()) != 1 or result.Volume() <= 0:
        raise ValueError("The CAD operations must produce one connected solid.")
    bounds = result.BoundingBox(tolerance=0)
    dimensions = (bounds.xlen, bounds.ylen, bounds.zlen)
    if any(value < 0.2 or value > 500 for value in dimensions):
        raise ValueError("The finished model must be between 0.2 and 500 mm on each axis.")
    origin = ((bounds.xmin + bounds.xmax) / 2, (bounds.ymin + bounds.ymax) / 2, bounds.zmin)
    return result.translate(tuple(-value for value in origin)), dimensions, origin


def main(input_path, output_path):
    output = Path(output_path)
    try:
        solid, dimensions, origin = build(json.loads(Path(input_path).read_text()))
        stl, step = output.with_suffix(".stl"), output.with_suffix(".step")
        # Bound response size while keeping STEP as the precise curved solid.
        solid.exportStl(str(stl), tolerance=0.10, angularTolerance=0.25, relative=False)
        solid.exportStep(str(step))
        if stl.stat().st_size + step.stat().st_size > 2_650_000:
            raise ValueError("This model is too detailed for one preview. Simplify the curve or split the design.")
        data = {suffix: base64.b64encode(file.read_bytes()).decode() for suffix, file in (("stl", stl), ("step", step))}
        result = {"status": 200, "payload": {**data, "dimensions": dimensions, "origin": origin, "volume": solid.Volume()}}
    except ValueError as error:
        result = {"status": 422, "payload": {"error": str(error)}}
    output.write_text(json.dumps(result))


if __name__ == "__main__":
    main(*sys.argv[1:])
