"""Runs design code written by the AI and hands over the solid it makes, and nothing else.

This only ever runs in a machine of its own that has no network, no keys and no projects on it, and that is thrown away
afterwards. See design-code.js. The checks below are there to give a clear answer early. They are not what keeps it apart.
"""
import ast
import json
import math
import random
import re
import resource
import sys
import traceback
from pathlib import Path

SECONDS = 50
MODULES = {"cadquery", "math", "random", "itertools", "functools"}
BLOCKED = {"open", "exec", "eval", "compile", "input", "globals", "locals", "vars", "getattr", "setattr", "delattr", "breakpoint", "exit", "quit", "help", "memoryview", "__import__"}
FILES = re.compile(r"^(export|import(Brep|Step|Stl|Bin|Dxf|Shape)|save|load|toFile|fromFile)", re.I)


class CodeError(ValueError):
    pass


def check(code):
    try:
        tree = ast.parse(code)
    except SyntaxError as error:
        raise CodeError(f"line {error.lineno}: {error.msg}") from None
    for node in ast.walk(tree):
        line = getattr(node, "lineno", 0)
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            names = [alias.name for alias in node.names] if isinstance(node, ast.Import) else [node.module or ""]
            wrong = next((name for name in names if name.split(".")[0] not in MODULES), None)
            if wrong is not None:
                raise CodeError(f"line {line}: “{wrong}” cannot be imported here. Only cadquery, math, random, itertools and functools are there.")
        elif isinstance(node, (ast.AsyncFunctionDef, ast.Await, ast.AsyncFor, ast.AsyncWith)):
            raise CodeError(f"line {line}: async code cannot be used here.")
        elif isinstance(node, ast.Attribute) and (node.attr.startswith("_") or FILES.match(node.attr)):
            raise CodeError(f"line {line}: “{node.attr}” cannot be used here. Build the shape in memory and assign it to result.")
        elif isinstance(node, ast.Name) and (node.id in BLOCKED or node.id.startswith("__")):
            raise CodeError(f"line {line}: “{node.id}” cannot be used here.")
    if not any(isinstance(node, ast.Name) and node.id == "result" and isinstance(node.ctx, ast.Store) for node in ast.walk(tree)):
        raise CodeError("The code never assigns the finished shape to result.")
    return tree


def solids_of(cq, value):
    """The solids in whatever the code left in result."""
    if isinstance(value, cq.Assembly):
        value = value.toCompound()
    if isinstance(value, cq.Workplane):
        items = [item for item in value.vals() if isinstance(item, cq.Shape)]
    elif isinstance(value, (list, tuple)):
        items = [solid for item in value for solid in solids_of(cq, item)]
    else:
        items = [value]
    if not items or not all(isinstance(item, cq.Shape) for item in items):
        raise CodeError(f"result has to be a cadquery Workplane, Solid or Compound. It is {type(value).__name__}.")
    solids = [solid for item in items for solid in item.Solids()]
    if not solids:
        raise CodeError("result holds no solid. Close every outline and extrude, revolve, loft or sweep it into a body.")
    return solids


def run(tree, sizes):
    import cadquery as cq
    from OCP.BRepTools import BRepTools  # noqa: F401  the shape is written with it
    allowed = {name: value for name, value in vars(__builtins__).items() if name not in BLOCKED} if not isinstance(__builtins__, dict) else {name: value for name, value in __builtins__.items() if name not in BLOCKED}

    def load(name, *rest):
        if name.split(".")[0] not in MODULES:
            raise ImportError(name)
        return __import__(name, *rest)

    space = {"__builtins__": {**allowed, "__import__": load}, "__name__": "design", "cq": cq, "math": math, "random": random.Random(1), **sizes}
    exec(compile(tree, "<design>", "exec"), space)
    solids = solids_of(cq, space.get("result"))
    shape = solids[0]
    if len(solids) > 1:
        shape = solids[0].fuse(*solids[1:])
        try:
            shape = shape.clean()
        except Exception:
            pass
    if not shape.isValid():
        shape = shape.fix()
        if not shape.isValid():
            raise CodeError("The shape crosses or touches itself, so it is not a proper solid. Use simpler steps or a little more overlap.")
    if shape.Volume() < 0.05:
        raise CodeError("The shape is empty or almost nothing.")
    box = shape.BoundingBox()
    if max(box.xlen, box.ylen, box.zlen) > 500 or max(map(abs, (box.xmin, box.xmax, box.ymin, box.ymax, box.zmin, box.zmax))) > 1000:
        raise CodeError(f"The shape is {box.xlen:.0f} x {box.ylen:.0f} x {box.zlen:.0f} mm. Everything has to stay within 500 mm.")
    if len(shape.Faces()) > 6000:
        raise CodeError(f"The shape has {len(shape.Faces())} faces, which takes too long to finish. Use at most a few hundred repeated details.")
    return shape


def main(source, target):
    target = Path(target)
    given = json.loads(Path(source).read_text())
    resource.setrlimit(resource.RLIMIT_CPU, (SECONDS, SECONDS + 5))
    try:
        shape = run(check(given["code"]), {item["name"]: item["value"] for item in given["sizes"]})
        shape.exportBrep(str(target.with_suffix(".brep")))
        found = {"solids": len(shape.Solids())}
    except CodeError as error:
        found = {"error": str(error)}
    except MemoryError:
        found = {"error": "The code needs too much memory. Use fewer or simpler shapes."}
    except BaseException as error:
        lines = [frame.lineno for frame in traceback.extract_tb(error.__traceback__) if frame.filename == "<design>"]
        said = " ".join(str(error).split())[:300]
        found = {"error": (f"line {lines[-1]}: " if lines else "") + type(error).__name__ + (f": {said}" if said else "")}
    target.with_suffix(".json").write_text(json.dumps(found))


if __name__ == "__main__":
    main(*sys.argv[1:])
