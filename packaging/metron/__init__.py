"""Metron's PEP 517 hook packages the complete staged Node tree, including .next."""


def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):
    import re
    import shutil
    import subprocess
    import tempfile
    import tomllib
    from pathlib import Path

    from pip._vendor.distlib.wheel import Wheel

    config = tomllib.loads(Path("pyproject.toml").read_text())
    project = config["project"]
    scm = config["tool"]["setuptools_scm"]
    description = subprocess.check_output(scm["scm"]["git"]["describe_command"], text=True)
    tag, distance, _ = description.strip().rsplit("-", 2)
    version = re.fullmatch(scm["tag_regex"], tag)["version"]
    if int(distance):
        version += f".post{distance}"

    wheel = Wheel()
    wheel.name = project["name"]
    wheel.version = version
    wheel.dirname = wheel_directory
    with tempfile.TemporaryDirectory() as temp:
        package = Path(temp, wheel.name)
        source = Path(__file__).parent
        package.mkdir()
        for module in ("__init__.py", "__main__.py"):
            shutil.copy(source / module, package)
        for folder in ("command", "db", "web", "licenses"):
            shutil.copytree(source / folder, package / folder)
        for file in ("command/bin/main.mjs", "web/server.js", "web/.next/BUILD_ID", "db/001-start.sql"):
            if not (package / file).is_file():
                raise RuntimeError("Run npm run bundle before building the wheel")
        info = Path(temp, f"{wheel.name}-{version}.dist-info")
        info.mkdir()
        shutil.copy("LICENSE", info)
        (info / "METADATA").write_text(
            f"Metadata-Version: 2.1\nName: {wheel.name}\nVersion: {version}\n"
            f"Requires-Python: {project['requires-python']}\n"
            + "".join(f"Requires-Dist: {dep}\n" for dep in project["dependencies"])
        )
        (info / "entry_points.txt").write_text(
            "[console_scripts]\n" + "".join(f"{key} = {entry}\n" for key, entry in project["scripts"].items())
        )
        wheel.build({"purelib": temp}, tags={"pyver": ["py3"]}, wheel_version=(1, 0))
    return wheel.filename
