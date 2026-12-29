"""The command line of Metron, packaged as a wheel around its built Node.js parts."""

from __future__ import annotations

from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

try:
    __version__ = version("metron")
except PackageNotFoundError:
    __version__ = "0.0.0"


def _project() -> tuple[Path, str, str, str, str]:
    import tomllib

    root = Path(__file__).resolve().parents[2]
    data = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))
    project = data["project"]
    license_name = project.get("license", "")
    if not isinstance(license_name, str):
        license_name = str(license_name)
    return root, str(project["name"]), str(project["version"]), str(project.get("description", "")), license_name


def _metadata_text(root: Path, name: str, version_text: str, summary: str, license_name: str) -> str:
    readme = ""
    readme_file = root / "README.md"
    if readme_file.exists():
        readme = readme_file.read_text(encoding="utf-8")
    lines = [
        "Metadata-Version: 2.1",
        f"Name: {name}",
        f"Version: {version_text}",
    ]
    if summary:
        lines.append(f"Summary: {summary}")
    if license_name:
        lines.append(f"License: {license_name}")
    lines.append("Requires-Python: >=3.12")
    return "\n".join(lines) + "\n\n" + readme


def _wheel_text() -> str:
    return (
        "Wheel-Version: 1.0\n"
        "Generator: metron\n"
        "Root-Is-Purelib: true\n"
        "Tag: py3-none-any\n"
    )


def _entry_points() -> str:
    return "[console_scripts]\nmetron = metron.__main__:main\n"


def _wheel_files(root: Path, dist_info: str, name: str, version_text: str, summary: str, license_name: str):
    files: list[tuple[str, Path | bytes]] = []
    package = root / "packaging" / "metron"
    for path in sorted(package.rglob("*")):
        if not path.is_file():
            continue
        if "__pycache__" in path.parts or path.suffix in (".pyc", ".pyo"):
            continue
        files.append((f"metron/{path.relative_to(package).as_posix()}", path))
    dist = root / "dist"
    if not dist.is_dir():
        raise RuntimeError("dist is missing; run the bundle first")
    for path in sorted(dist.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(dist)
        parts = relative.parts
        if any(part in ("test", "tests", "answers") for part in parts):
            continue
        if path.name.endswith((".map", ".whl")) or path.name == ".env" or path.name.startswith(".env."):
            continue
        files.append((f"metron/{relative.as_posix()}", path))
    files.append((f"{dist_info}/METADATA", _metadata_text(root, name, version_text, summary, license_name).encode()))
    files.append((f"{dist_info}/WHEEL", _wheel_text().encode()))
    files.append((f"{dist_info}/entry_points.txt", _entry_points().encode()))
    license_file = root / "LICENSE"
    if license_file.is_file():
        data = license_file.read_bytes()
        files.append((f"{dist_info}/LICENSE", data))
        files.append((f"{dist_info}/licenses/LICENSE", data))
    return files


def get_requires_for_build_wheel(config_settings=None) -> list[str]:
    return []


def get_requires_for_build_sdist(config_settings=None) -> list[str]:
    return []


def prepare_metadata_for_build_wheel(metadata_directory, config_settings=None) -> str:
    root, name, version_text, summary, license_name = _project()
    dist_info = f"{name.replace('-', '_')}-{version_text}.dist-info"
    target = Path(metadata_directory) / dist_info
    target.mkdir(parents=True, exist_ok=True)
    (target / "METADATA").write_text(
        _metadata_text(root, name, version_text, summary, license_name), encoding="utf-8"
    )
    (target / "WHEEL").write_text(_wheel_text(), encoding="utf-8")
    (target / "entry_points.txt").write_text(_entry_points(), encoding="utf-8")
    return dist_info


def build_wheel(wheel_directory, config_settings=None, metadata_directory=None) -> str:
    import base64
    import csv
    import hashlib
    import io
    import zipfile

    root, name, version_text, summary, license_name = _project()
    dist_info = f"{name.replace('-', '_')}-{version_text}.dist-info"
    files = _wheel_files(root, dist_info, name, version_text, summary, license_name)
    buffer = io.BytesIO()
    records: list[tuple[str, str, str]] = []
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for arcname, source in files:
            data = source if isinstance(source, bytes) else source.read_bytes()
            archive.writestr(arcname, data)
            digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
            records.append((arcname, f"sha256={digest}", str(len(data))))
        record_name = f"{dist_info}/RECORD"
        output = io.StringIO()
        writer = csv.writer(output, lineterminator="\n")
        writer.writerows(records)
        writer.writerow((record_name, "", ""))
        archive.writestr(record_name, output.getvalue().encode("utf-8"))
    filename = f"{name.replace('-', '_')}-{version_text}-py3-none-any.whl"
    target = Path(wheel_directory) / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(buffer.getvalue())
    return filename


def build_sdist(sdist_directory, config_settings=None) -> str:
    import io
    import tarfile

    root, name, version_text, _, _ = _project()
    base = f"{name.replace('-', '_')}-{version_text}"
    paths: list[Path] = []
    for entry in ("pyproject.toml", "README.md", "LICENSE"):
        path = root / entry
        if path.exists():
            paths.append(path)
    for folder in ("packaging", "dist"):
        directory = root / folder
        if directory.is_dir():
            paths.extend(path for path in directory.rglob("*") if path.is_file())
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for path in sorted(paths):
            data = path.read_bytes()
            info = tarfile.TarInfo(f"{base}/{path.relative_to(root).as_posix()}")
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    filename = f"{base}.tar.gz"
    target = Path(sdist_directory) / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(buffer.getvalue())
    return filename
