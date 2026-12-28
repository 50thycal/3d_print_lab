"""Set a Bambu Studio project aside for printing: its shapes exactly as they are in the file, and what it says about printing them.

PrintLab repairs and joins the shapes of an upload to work on them. A file that is downloaded unchanged should print like the
original instead, so this keeps every object, plate, helper shape and painted triangle apart. The shapes are written anew from
checked numbers. The settings go to subscription/print-settings.js, which only lets known ones through."""
import io
import json
import re
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree

from model_file import attribute, check_archive, local, read_transform

NUMBERS = re.compile(r"[0-9eE+\-. ]*")
DIGITS = re.compile(r"[0-9 ]*")
PAINT = re.compile(r"[0-9A-Fa-f ]*")
PAINTED = ("paint_color", "paint_supports", "paint_seam", "paint_fuzzy_skin")
HEAD = ('<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
        'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n'
        ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n <resources>\n')


class NotKept(ValueError):
    """The file holds something that cannot be copied faithfully."""


def checked(values, pattern):
    if not pattern.fullmatch(" ".join(values)):
        raise NotKept("A mesh holds something other than numbers.")
    return values


def metadata(item):
    return {entry.get("key"): entry.get("value") for entry in item.findall("metadata") if entry.get("key") and entry.get("value") is not None}


def numbers(text, separator=";"):
    return [float(part) for part in text.split(separator) if part.strip()]


def mesh_text(mesh, number):
    """One mesh as 3MF text, its triangle count and its corners."""
    vertices = [item for item in mesh.iter() if local(item.tag) == "vertex"]
    triangles = [item for item in mesh.iter() if local(item.tag) == "triangle"]
    xs, ys, zs = (checked([item.get(axis) or "0" for item in vertices], NUMBERS) for axis in "xyz")
    points = [tuple(map(float, point)) for point in zip(xs, ys, zs)]
    corners = [checked([item.get(name) or "" for item in triangles], DIGITS) for name in ("v1", "v2", "v3")]
    if not triangles or max(int(value) for row in corners for value in row) >= len(points):
        raise NotKept("A mesh is empty or damaged.")
    extra = [""] * len(triangles)
    for name in PAINTED:
        paint = [item.get(name) or "" for item in triangles]
        if any(paint):
            checked(paint, PAINT)
            extra = [before + f' {name}="{value}"' if value else before for before, value in zip(extra, paint)]
    text = [f'  <object id="{number}" type="model">\n   <mesh>\n    <vertices>\n']
    text += [f'     <vertex x="{x}" y="{y}" z="{z}"/>\n' for x, y, z in zip(xs, ys, zs)]
    text.append("    </vertices>\n    <triangles>\n")
    text += [f'     <triangle v1="{a}" v2="{b}" v3="{c}"{more}/>\n' for a, b, c, more in zip(*corners, extra)]
    text.append("    </triangles>\n   </mesh>\n  </object>\n")
    return "".join(text), len(triangles), points


def print_copy(data):
    """What subscription/print-settings.js needs to know, and a zip with one file of shapes for each object. None for other files."""
    archive = zipfile.ZipFile(io.BytesIO(data))
    check_archive(archive)
    names = {name.lower(): name for name in archive.namelist()}
    if not {"metadata/project_settings.config", "metadata/model_settings.config", "3d/3dmodel.model"} <= names.keys():
        return None
    settings = json.loads(archive.read(names["metadata/project_settings.config"]))
    config = ElementTree.fromstring(archive.read(names["metadata/model_settings.config"]))
    if not isinstance(settings, dict) or not (settings.get("print_settings_id") or settings.get("printer_settings_id")):
        return None
    models = {}

    def model(path):
        path = path.lstrip("/")
        if path not in models:
            root = ElementTree.fromstring(archive.read(path))
            if root.get("unit", "millimeter") != "millimeter":
                raise NotKept("The file does not use millimetres.")
            models[path] = root, {item.get("id"): item for item in root.iter() if local(item.tag) == "object"}
        return models[path]

    main = names["3d/3dmodel.model"]
    root, _ = model(main)
    described = {item.get("id"): item for item in config.iter("object")}
    # The same order as read_3mf, which counts what the person sees as the parts of the file.
    build = [item for item in root.iter() if local(item.tag) == "item" and item.get("printable") != "0"]
    plates, homes = [], {}
    for index, plate in enumerate(config.iter("plate")):
        plates.append(metadata(plate))
        for instance in plate.iter("model_instance"):
            facts = metadata(instance)
            homes[(facts.get("object_id"), facts.get("instance_id") or "0")] = index
    objects, items, places, count = [], [], {}, {}
    counter = 0
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as copies:
        for item in build:
            key = item.get("objectid")
            start = attribute(item, "path") or main
            if (start, key) not in places:
                about = described.get(key)
                parts_about = {part.get("id"): part for part in about.iter("part")} if about is not None else {}
                parts, texts, corners = [], [], []

                def collect(path, number, matrix, owner, depth):
                    nonlocal counter
                    entry = model(path)[1].get(number)
                    if entry is None or depth > 12:
                        raise NotKept("The file refers to a shape it does not hold.")
                    for child in entry:
                        if local(child.tag) == "mesh":
                            counter += 1
                            text, faces, points = mesh_text(child, counter)
                            texts.append(text)
                            low = [min(point[axis] for point in points) for axis in range(3)]
                            high = [max(point[axis] for point in points) for axis in range(3)]
                            described_part = parts_about.get(owner or number)
                            facts = metadata(described_part) if described_part is not None else {}
                            subtype = described_part.get("subtype") if described_part is not None else None
                            parts.append({"id": counter, "subtype": subtype or "normal_part", "about": facts, "transform": matrix[:3, :].T.reshape(-1).tolist(), "triangles": faces})
                            if (subtype or "normal_part") == "normal_part":
                                corners.extend([*(matrix @ [x, y, z, 1])[:3]] for x in (low[0], high[0]) for y in (low[1], high[1]) for z in (low[2], high[2]))
                        elif local(child.tag) == "components":
                            for part in child:
                                collect(attribute(part, "path") or path, part.get("objectid"), matrix @ read_transform(part.get("transform")), owner or part.get("objectid"), depth + 1)

                collect(start, key, read_transform(None), None, 0)
                if not parts or not corners:
                    raise NotKept("An object has no shape.")
                places[(start, key)] = len(objects)
                objects.append({"about": metadata(about) if about is not None else {}, "parts": parts, "corners": corners})
                copies.writestr(f"3D/Objects/object_{len(objects)}.model", HEAD + "".join(texts) + " </resources>\n <build/>\n</model>\n")
            index = places[(start, key)]
            turn = count.get(key, 0)
            count[key] = turn + 1
            matrix = read_transform(item.get("transform"))
            points = [(matrix @ [*corner, 1])[:3] for corner in objects[index]["corners"]]
            items.append({"object": index, "transform": matrix[:3, :].T.reshape(-1).tolist(), "plate": homes.get((key, str(turn))),
                          "low": [float(min(point[axis] for point in points)) for axis in range(3)], "high": [float(max(point[axis] for point in points)) for axis in range(3)]})
    for item in objects:
        del item["corners"]
    if not items:
        return None

    def lines(name):
        """object_id=3|... lines, where 3 counts the objects of the file."""
        for line in archive.read(names[name]).decode("utf-8", "replace").splitlines() if name in names else []:
            found = re.fullmatch(r"object_id=(\d+)\|(.*)", line.strip())
            if found and 0 < int(found[1]) <= len(objects):
                yield objects[int(found[1]) - 1], found[2]

    # These count every object of the file, so they only fit when all of them are here.
    if len(objects) == len(described):
        for item, text in lines("metadata/layer_heights_profile.txt"):
            item["layers"] = numbers(text)
        for item, text in lines("metadata/brim_ear_points.txt"):
            item["ears"] = numbers(text, " ")
        if "metadata/layer_config_ranges.xml" in names:
            for item in ElementTree.fromstring(archive.read(names["metadata/layer_config_ranges.xml"])).iter("object"):
                if (item.get("id") or "").isdigit() and 0 < int(item.get("id")) <= len(objects):
                    objects[int(item.get("id")) - 1]["ranges"] = [{"low": float(entry.get("min_z")), "high": float(entry.get("max_z")),
                                                                    "about": {option.get("opt_key"): option.text or "" for option in entry.iter("option")}} for entry in item.iter("range")]
    changes = {}
    if "metadata/custom_gcode_per_layer.xml" in names:
        for plate in ElementTree.fromstring(archive.read(names["metadata/custom_gcode_per_layer.xml"])).iter("plate"):
            number, mode = plate.find("plate_info"), plate.find("mode")
            # The machine code in this file stays behind. Only the height and the kind of each change are read.
            changes[number.get("id") if number is not None else ""] = {"mode": mode.get("value") if mode is not None else None, "layers": [
                {name: entry.get(name) for name in ("top_z", "type", "extruder", "color")} for entry in plate.iter("layer")]}
    return {"settings": settings, "objects": objects, "items": items, "plates": plates, "changes": changes}, output.getvalue()


if __name__ == "__main__":
    # print_copy.py FILE FOLDER: writes print.json and shapes.zip, or nothing when the file does not say how to print.
    copy = print_copy(Path(sys.argv[1]).read_bytes())
    if copy:
        Path(sys.argv[2], "shapes.zip").write_bytes(copy[1])
        Path(sys.argv[2], "print.json").write_text(json.dumps(copy[0]))
