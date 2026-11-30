#!/usr/bin/env python3
"""Find MA installations and workflow definitions without launching them."""

import argparse
import json
import os
import struct
from pathlib import Path


WORKFLOW_NAMES = ("workflow.yaml", "workflow.yml")
DEFINITION_SUFFIXES = {".yaml", ".yml", ".json"}
PACKAGE_METADATA_LIMIT = 1024 * 1024
ARCHIVE_INDEX_LIMIT = 64 * 1024 * 1024


def child_directories(root):
    try:
        return sorted((path for path in root.iterdir() if path.is_dir()), key=str)
    except OSError:
        return []


def workflow_file(directory):
    return next((directory / name for name in WORKFLOW_NAMES if (directory / name).is_file()), None)


def workflow_files(root):
    if root.is_file():
        if root.suffix.lower() in DEFINITION_SUFFIXES:
            yield root
        return
    for directory in (root, *child_directories(root)):
        found = workflow_file(directory)
        if found is not None:
            yield found


def windows_registered_locations():
    if os.name != "nt":
        return
    import winreg

    registry_key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall"
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
            try:
                with winreg.OpenKey(hive, registry_key, access=winreg.KEY_READ | view) as key:
                    for index in range(winreg.QueryInfoKey(key)[0]):
                        try:
                            with winreg.OpenKey(key, winreg.EnumKey(key, index)) as product:
                                name = winreg.QueryValueEx(product, "DisplayName")[0]
                                if not isinstance(name, str):
                                    continue
                                product_name = "".join(char for char in name.casefold() if char.isalnum())
                                if "matrixassistant" not in product_name:
                                    continue
                                location = winreg.QueryValueEx(product, "InstallLocation")[0]
                                if isinstance(location, str) and location.strip(' "'):
                                    yield Path(os.path.expandvars(location.strip(' "')))
                        except OSError:
                            continue
            except OSError:
                continue


def resource_candidates(workspace, explicit):
    yield from explicit
    configured = os.environ.get("RESOURCES_DIR")
    if configured:
        yield Path(configured)
    yield from windows_registered_locations()

    for ancestor in (workspace, *workspace.parents):
        yield ancestor / "MatrixAssistant" / "resources"
        if ancestor.name.lower() == "matrixassistant":
            yield ancestor / "resources"

    for variable, parents in (
        ("LOCALAPPDATA", ("Programs",)),
        ("ProgramFiles", ()),
        ("ProgramFiles(x86)", ()),
    ):
        base = os.environ.get(variable)
        if base:
            for name in ("MatrixAssistant", "matrix-assistant"):
                yield Path(base).joinpath(*parents, name, "resources")
    for applications in (Path("/Applications"), Path.home() / "Applications"):
        yield applications / "MatrixAssistant.app" / "Contents" / "Resources"
    for base in (Path("/opt"), Path("/usr/lib")):
        for name in ("MatrixAssistant", "matrix-assistant", "matrixassistant"):
            yield base / name / "resources"


def resource_directories(workspace, explicit):
    seen = set()
    for location in resource_candidates(workspace, explicit):
        for root in (location, location / "resources", location / "Contents" / "Resources"):
            if not any((root / marker).exists() for marker in (
                "app.asar", "app/package.json", "plugins/sdd/sddflow",
                "yellow/sdd/sddflow", "plugin-installer",
            )):
                continue
            root = root.resolve()
            if root not in seen:
                seen.add(root)
                yield root


def user_data_directories(explicit):
    roots = [*explicit, Path.home() / ".matrixassistant"]
    xdg_config = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
    roots.extend((xdg_config / "matrixassistant", xdg_config / "MatrixAssistant"))
    if os.environ.get("APPDATA"):
        roots.append(Path(os.environ["APPDATA"]) / "MatrixAssistant")
    roots.append(Path.home() / "Library" / "Application Support" / "MatrixAssistant")
    return list(dict.fromkeys(root.resolve() for root in roots if root.is_dir()))


def app_package(archive):
    # Read Electron ASAR package.json as data. This also works without Node or MA.
    with archive.open("rb") as source:
        _, index_size, _, json_size = struct.unpack("<4I", source.read(16))
        if not 0 < json_size <= ARCHIVE_INDEX_LIMIT or json_size + 8 > index_size:
            return {}
        entry = json.loads(source.read(json_size))["files"]["package.json"]
        offset = int(entry["offset"])
        size = int(entry["size"])
        if offset < 0 or not 0 < size <= PACKAGE_METADATA_LIMIT:
            return {}
        source.seek(8 + index_size + offset)
        return json.loads(source.read(size))


def installation_report(root):
    archive = root / "app.asar"
    metadata_paths = (archive, root / "app" / "package.json", root / "app.asar.unpacked" / "package.json")
    for metadata_path in metadata_paths:
        if not metadata_path.is_file():
            continue
        try:
            if metadata_path == archive:
                package = app_package(archive)
            else:
                with metadata_path.open("rb") as source:
                    package = json.loads(source.read(PACKAGE_METADATA_LIMIT))
        except (OSError, ValueError, KeyError, TypeError, struct.error):
            continue
        if isinstance(package, dict) and isinstance(package.get("version"), str):
            return {
                "resources": str(root),
                "version": package["version"],
                "main": package.get("main"),
                "metadata_source": str(metadata_path),
            }
    return {"resources": str(root), "version": None}


def candidates(workspace, extra_roots, data_dirs, resources):
    for root in extra_roots:
        for file in workflow_files(root):
            yield "user-specified", file

    for data_dir in data_dirs:
        for file in workflow_files(data_dir / "sddflow"):
            yield "ma-user", file

    for file in workflow_files(workspace):
        yield "workspace", file
    for root in (workspace / "sddflow", workspace / "workflows", workspace / ".matrixassistant" / "sddflow"):
        for file in workflow_files(root):
            yield "workspace", file

    for resource in resources:
        for flow_dir in (
            resource / "plugins" / "sdd" / "sddflow",
            resource / "yellow" / "sdd" / "sddflow",
        ):
            for file in workflow_files(flow_dir):
                yield "ma-bundled", file
        for installer in child_directories(resource / "plugin-installer"):
            for file in workflow_files(installer):
                yield "ma-installer-payload", file


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, default=Path.cwd(), help="Project root (default: current directory)")
    parser.add_argument("--resources", type=Path, action="append", default=[], help="Additional MA application or resources directory")
    parser.add_argument("--data-dir", type=Path, action="append", default=[], help="Additional MA user-data directory")
    parser.add_argument("--root", type=Path, action="append", default=[], help="Additional definition file or flow directory")
    parser.add_argument("--report", action="store_true", help="Include installation paths and versions")
    args = parser.parse_args()

    workspace = args.workspace.resolve()
    data_dirs = user_data_directories(args.data_dir)
    resources = list(resource_directories(workspace, args.resources))
    found = []
    seen = set()
    for origin, file in candidates(workspace, args.root, data_dirs, resources):
        file = file.resolve()
        if file in seen:
            continue
        seen.add(file)
        found.append({
            "directory_id": file.parent.name if file.name in WORKFLOW_NAMES else None,
            "origin": origin,
            "path": str(file),
        })
    output = {
        "installations": [installation_report(root) for root in resources],
        "user_data_dirs": [str(root) for root in data_dirs],
        "workflows": found,
    } if args.report else found
    print(json.dumps(output, ensure_ascii=True, indent=2))


if __name__ == "__main__":
    main()
