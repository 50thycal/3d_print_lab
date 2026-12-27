"""Small 3D files of every kind PrintLab opens, sound and damaged, made from scratch."""
import struct
import sys
import zipfile
from pathlib import Path

import cadquery as cq
import numpy as np

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
# A wall bracket: 60 x 40 x 6 plate with four 4 mm holes, a 20 mm round post and a slot.
bracket = (cq.Workplane().box(60, 40, 6, centered=(True, True, False)).faces(">Z").workplane().rect(48, 28, forConstruction=True).vertices().hole(4)
           .faces(">Z").workplane().circle(10).extrude(14).faces(">Z").workplane().hole(8))
points, faces = bracket.val().tessellate(0.02, 0.1)
points, faces = np.array([point.toTuple() for point in points]), np.array(faces)
points += [130, -45, 12]  # Real files are rarely centered.


def binary(path, corners):
    rows = np.zeros(len(corners), dtype=[("normal", "<f4", 3), ("points", "<f4", (3, 3)), ("extra", "<u2")])
    rows["points"] = corners
    path.write_bytes(b"solid but really binary".ljust(80) + struct.pack("<I", len(corners)) + rows.tobytes())


binary(out / "bracket.stl", points[faces])
binary(out / "bracket-inches.stl", points[faces] / 25.4)
damaged = faces.copy()
damaged[::3] = damaged[::3][:, ::-1]
damaged = np.delete(damaged, [3, 40, 41, 90], axis=0)
binary(out / "bracket-damaged.stl", points[np.concatenate([damaged, damaged[:5]])])
sheet = np.array([[[0, 0, 0], [40, 0, 0], [40, 40, 0]], [[0, 0, 0], [40, 40, 0], [0, 40, 0]]], dtype=float)
binary(out / "sheet.stl", sheet)
(out / "cut-short.stl").write_bytes((out / "bracket.stl").read_bytes()[:60])
cube = np.array([[x, y, z] for x in (0, 1) for y in (0, 1) for z in (0, 1)], dtype=float) * 20
quads = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
text = "solid cube\n" + "".join(f"facet normal 0 0 0\nouter loop\n" + "".join("vertex %g %g %g\n" % tuple(cube[i]) for i in tri) + "endloop\nendfacet\n"
                               for a, b, c, d in quads for tri in ((a, b, c), (a, c, d))) + "endsolid cube\n"
(out / "cube-text.stl").write_text(text)
(out / "cube.obj").write_text("".join("v %g %g %g\n" % tuple(p) for p in cube) + "".join("f " + " ".join(str(i + 1) for i in quad) + "\n" for quad in quads))
cq.exporters.export(bracket.translate((5, 5, 5)), str(out / "bracket.step"))


def mesh_xml(key, scale=1, move=(0, 0, 0), name=""):
    shifted = cube * scale + move
    return f'<object id="{key}" type="model" name="{name}"><mesh><vertices>' + "".join('<vertex x="%g" y="%g" z="%g"/>' % tuple(p) for p in shifted) + "</vertices><triangles>" \
        + "".join('<triangle v1="%d" v2="%d" v3="%d"/>' % tri for a, b, c, d in quads for tri in ((a, b, c), (a, c, d))) + "</triangles></mesh></object>"


head = '<?xml version="1.0" encoding="UTF-8"?><model unit="{unit}" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>'
with zipfile.ZipFile(out / "two-parts.3mf", "w", zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("3D/3dmodel.model", head.format(unit="millimeter") + mesh_xml(1, name="Lid") + mesh_xml(2, 0.5, name="Knob")
                     + '</resources><build><item objectid="1"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 40 0 0"/></build></model>')
# As Bambu Studio saves it: one object with a normal part, a negative part and a modifier.
with zipfile.ZipFile(out / "negative-part.3mf", "w", zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("3D/3dmodel.model", head.format(unit="centimeter") + mesh_xml(1, 0.1) + mesh_xml(2, 0.05, (0.5, 0.5, 1.5)) + mesh_xml(3, 0.2)
                     + '<object id="9" type="model"><components><component objectid="1"/><component objectid="2"/><component objectid="3"/></components></object></resources><build><item objectid="9"/></build></model>')
    archive.writestr("Metadata/model_settings.config", '<config><object id="9"><metadata key="name" value="Box.stl"/><part id="1" subtype="normal_part"/><part id="2" subtype="negative_part"/><part id="3" subtype="modifier_part"/></object></config>')
# As Bambu Studio saves a color print: one object of three volumes with a filament each. The third reaches into the first.
with zipfile.ZipFile(out / "three-colors.3mf", "w", zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("3D/3dmodel.model", head.format(unit="millimeter") + mesh_xml(1) + mesh_xml(2, 0.5, (0, 0, 20)) + mesh_xml(3, 0.5, (5, 5, -5))
                     + '<object id="9" type="model"><components><component objectid="1"/><component objectid="2"/><component objectid="3"/></components></object></resources><build><item objectid="9"/></build></model>')
    volume = '<part id="{0}" subtype="normal_part"><metadata key="extruder" value="{1}"/></part>'
    archive.writestr("Metadata/model_settings.config", '<config><object id="9"><metadata key="name" value="Tower"/><metadata key="extruder" value="1"/>' + volume.format(1, 2) + volume.format(2, 1) + volume.format(3, 4) + "</object></config>")
    archive.writestr("Metadata/project_settings.config", '{"filament_colour": ["#FF0000", "#FFFFFFFF", "#00FF00", "#1060C0"]}')
# Plain 3MF materials: two objects in a color of their own.
with zipfile.ZipFile(out / "materials.3mf", "w", zipfile.ZIP_DEFLATED) as archive:
    materials = '<basematerials id="5"><base name="Snow" displaycolor="#FFFFFF"/><base name="Coal" displaycolor="#101010FF"/></basematerials>'
    archive.writestr("3D/3dmodel.model", head.format(unit="millimeter") + materials + mesh_xml(1, name="Lid").replace('type="model"', 'type="model" pid="5" pindex="0"') + mesh_xml(2, 0.5, name="Knob").replace('type="model"', 'type="model" pid="5" pindex="1"')
                     + '</resources><build><item objectid="1"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 40 0 0"/></build></model>')
with zipfile.ZipFile(out / "download.zip", "w") as archive:
    archive.write(out / "bracket.stl", "files/bracket.stl")
    archive.write(out / "cube-text.stl", "files/cube.stl")
    archive.writestr("LICENSE.txt", "CC0")
with zipfile.ZipFile(out / "one-inside.zip", "w") as archive:
    archive.write(out / "bracket.step", "bracket.step")
