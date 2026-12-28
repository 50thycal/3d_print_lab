"""Makes subscription/print-options.js from the source of Bambu Studio: every print setting that is a number, a switch or a choice, with its limits.

python tools/print-options.py path/to/BambuStudio > subscription/print-options.js"""
import json
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
config = (root / "src/libslic3r/PrintConfig.cpp").read_text()
presets = (root / "src/libslic3r/Preset.cpp").read_text()
bundle = (root / "src/libslic3r/PresetBundle.cpp").read_text()


def names(text, start):
    body = text[text.index(start):]
    body = re.sub(r"/\*.*?\*/|//[^\n]*", "", body[:body.index("};")], flags=re.S)
    return list(dict.fromkeys(re.findall(r'"([a-z][a-zA-Z0-9_]*)"', body)))


print_keys = names(presets, "s_Preset_print_options {")
filament_keys = [key for key in names(presets, "s_Preset_filament_options {") if not key.startswith("filament_dev_")]
project_keys = names(bundle, "s_project_options {")
wanted = dict.fromkeys([*print_keys, *filament_keys, *project_keys, "enable_support", "filament_map", "filament_map_mode"])

# Variables that hold the limits, such as max_temp.
constants = {name: value for name, value in re.findall(r"(?:static )?(?:constexpr |const )*(?:int|double|float|auto) +(\w+) *= *(-?[\d.]+)f?;", config)}
kinds = {"coFloat": "number", "coFloats": "number", "coFloatsNullable": "number", "coInt": "whole", "coInts": "whole", "coIntsNullable": "whole", "coIntsGroups": "",
         "coPercent": "percent", "coPercents": "percent", "coPercentsNullable": "percent", "coFloatOrPercent": "either", "coFloatsOrPercents": "either", "coFloatsOrPercentsNullable": "either",
         "coBool": "switch", "coBools": "switch", "coBoolsNullable": "switch", "coEnum": "choice", "coEnums": "choice", "coEnumsNullable": "choice", "coEnumsGeneric": "choice", "coEnumsGenericNullable": "choice"}
found = {}
pieces = re.split(r'this->(?:add|add_nullable)\(', config)
for piece in pieces[1:]:
    head = re.match(r'\s*"([a-zA-Z0-9_]+)"\s*,\s*(co\w+)', piece)
    if not head or head[1] in found:
        continue
    kind = kinds.get(head[2])
    if not kind:
        continue
    rule = {"kind": kind}
    for limit in ("min", "max"):
        value = re.search(r"def->" + limit + r"\s*=\s*([-\w.]+?)f?;", piece)
        value = value and constants.get(value[1], value[1])
        if value and re.fullmatch(r"-?\d+(\.\d*)?", value):
            rule[limit] = float(value) if "." in value else int(value)
    if kind == "choice":
        rule["values"] = list(dict.fromkeys(re.findall(r'enum_values\.(?:push_back|emplace_back)\("([^"]+)"\)', piece)))
        table = re.search(r"get_enum_values\(\)|ConfigOptionEnum<(\w+)>", piece)
        owner = re.search(r"ConfigOptionEnum<(\w+)>", piece)
        if owner:
            block = re.search(r"s_keys_map_" + owner[1] + r"\s*\{(.*?)\};", config, re.S)
            if block:
                rule["values"] = list(dict.fromkeys([*rule["values"], *re.findall(r'\{\s*"([^"]+)"\s*,', block[1])]))
        if not rule["values"]:
            continue
    found[head[1]] = rule

# A filament can have its own value for a setting of the printer or the process. Those take the rules of that setting.
for key in filament_keys:
    if key not in found and key.startswith("filament_"):
        base = {"filament_retraction_distances_when_cut": "retraction_distances_when_cut"}.get(key, key[9:])
        if base in found:
            found[key] = found[base]
found = {key: rule for key, rule in found.items() if key in wanted}

printers, processes, filaments = {}, [], {}
profiles = root / "resources/profiles/BBL"
for path in sorted((profiles / "machine").glob("Bambu Lab X2D 0.? nozzle.json")):
    facts = json.loads(path.read_text())
    printers[path.stem] = path.stem.split()[-2]
processes = sorted(path.stem for path in (profiles / "process").glob("*@BBL X2D*.json"))
filaments = sorted(path.stem for path in (profiles / "filament").rglob("*@BBL X2D*.json"))
order = [key for key in wanted if key in found]
print("// Made by tools/print-options.py. Do not edit.\nexport default " + json.dumps({"process": {key: found[key] for key in print_keys if key in found}, "filament": {key: found[key] for key in filament_keys if key in found},
                  "project": {key: found[key] for key in order if key not in print_keys and key not in filament_keys},
                  "printers": printers, "processes": processes, "filaments": filaments}, separators=(",", ":")).replace('},"', '},\n"') + ";")
left = [key for key in wanted if key not in found]
print("Left out:", ", ".join(left), file=sys.stderr)
