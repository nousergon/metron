"""Metron's dependency-free PEP 517 backend for the staged Node.js distribution."""


def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):
    import base64
    import csv
    import hashlib
    import io
    import tomllib
    import zipfile
    from pathlib import Path

    package = Path(__file__).resolve().parent
    root = package.parents[1]
    project = tomllib.loads((root / "pyproject.toml").read_text())["project"]
    name, version = project["name"], project["version"]
    tag = "py3-none-any"
    info = f"{name}-{version}.dist-info"
    staging = root / "local" / "wheel"
    if not (staging / ".complete").is_file():
        raise RuntimeError("Run npm run bundle before building the wheel")

    filename = f"{name}-{version}-{tag}.whl"
    output = Path(wheel_directory) / filename
    records = io.StringIO()
    record = csv.writer(records, lineterminator="\n")
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        def add(path, data):
            archive.writestr(path, data)
            digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
            record.writerow((path, f"sha256={digest}", len(data)))

        for filename_py in ("__init__.py", "__main__.py"):
            add(f"{name}/{filename_py}", (package / filename_py).read_bytes())
        add(f"{name}/main.mjs", (staging / "main.mjs").read_bytes())
        for folder in ("db", "web", "licenses"):
            for path in sorted((staging / folder).rglob("*")):
                if path.is_file():
                    add(f"{name}/{path.relative_to(staging).as_posix()}", path.read_bytes())
        metadata = [
            "Metadata-Version: 2.4",
            f"Name: {name}",
            f"Version: {version}",
            f"Summary: {project['description']}",
            f"Requires-Python: {project['requires-python']}",
            f"License-Expression: {project['license']}",
        ]
        for license_file in project["license-files"]:
            metadata.append(f"License-File: {license_file}")
            add(f"{info}/licenses/{license_file}", (root / license_file).read_bytes())
        add(f"{info}/METADATA", ("\n".join(metadata) + "\n").encode())
        add(f"{info}/WHEEL", f"Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: {tag}\n".encode())
        scripts = [f"{key} = {value}" for key, value in project["scripts"].items()]
        add(f"{info}/entry_points.txt", ("\n".join(["[console_scripts]", *scripts]) + "\n").encode())
        path = f"{info}/RECORD"
        record.writerow((path, "", ""))
        archive.writestr(path, records.getvalue())
    return filename
