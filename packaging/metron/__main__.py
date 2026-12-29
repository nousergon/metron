"""Run Metron's web part or its Node.js command after reading parameters from SSM."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Callable, Sequence
from pathlib import Path

PACKAGE = Path(__file__).resolve().parent
COMMAND = PACKAGE / "main.js"
WEB = PACKAGE / "web" / "server.js"
ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=(?:/.*)?$")
NODE_VERSION = re.compile(r"^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?")


class ParameterError(Exception):
    """A parameter was unreadable or empty; the message is only the variable name."""


def read_parameter(name: str) -> str:
    """Read one decrypted parameter from the AWS parameter store."""
    env = os.environ.copy()
    # The operator's AWS CLI may keep a history database with command output.
    env["AWS_CLI_HISTORY_FILE"] = os.devnull
    try:
        completed = subprocess.run(
            ["aws", "ssm", "get-parameter", "--name", name, "--with-decryption", "--output", "json"],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
            env=env,
        )
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError(name) from None
    if completed.returncode != 0:
        raise RuntimeError(name)
    try:
        payload = json.loads(completed.stdout)
        value = payload["Parameter"]["Value"]
    except (ValueError, KeyError, TypeError):
        raise RuntimeError(name) from None
    return value if isinstance(value, str) else ""


def parse_arguments(argv: Sequence[str]) -> tuple[str | None, list[tuple[str, str]], list[str]]:
    """Split --node, NAME=/parameter pairs, and the words that go to Node.js."""
    node: str | None = None
    parameters: list[tuple[str, str]] = []
    words: list[str] = []
    index = 0
    while index < len(argv):
        word = argv[index]
        if word == "--":
            words.extend(argv[index + 1 :])
            break
        if word == "--node":
            index += 1
            if index >= len(argv):
                raise ValueError("--node needs a path")
            node = argv[index]
        elif word.startswith("--node="):
            node = word.split("=", 1)[1]
        elif ASSIGNMENT.match(word):
            name, path = word.split("=", 1)
            parameters.append((name, path))
        else:
            words.append(word)
        index += 1
    return node, parameters, words


def resolve_parameters(
    parameters: Sequence[tuple[str, str]],
    read: Callable[[str], str] | None = None,
) -> dict[str, str]:
    """Return the environment with each parameter in its named variable."""
    reader = read_parameter if read is None else read
    env = os.environ.copy()
    for name, path in parameters:
        try:
            value = reader(path)
        except Exception:
            raise ParameterError(name) from None
        if not isinstance(value, str) or not value:
            raise ParameterError(name)
        env[name] = value
    return env


def node_version(node: str) -> tuple[int, int, int]:
    """The version of the selected Node.js binary, or an error when it cannot be read."""
    try:
        completed = subprocess.run(
            [node, "--version"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError("node") from None
    match = NODE_VERSION.match(completed.stdout.strip()) if completed.returncode == 0 else None
    if not match:
        raise RuntimeError("node")
    return tuple(int(part or 0) for part in match.groups())


def node_binary(node: str | None) -> str:
    """The selected Node.js path, or the one on PATH."""
    wanted = node or shutil.which("node")
    if not wanted:
        raise RuntimeError("node")
    found = shutil.which(wanted) if not os.path.isabs(wanted) else wanted
    if not found or not os.path.exists(found):
        raise RuntimeError("node")
    major, _, _ = node_version(found)
    if major < 24 or major >= 27:
        raise RuntimeError("node-version")
    return found


def main(argv: Sequence[str] | None = None) -> int:
    """Run one command, replacing this process with the selected Node.js process."""
    args = list(sys.argv[1:] if argv is None else argv)
    try:
        selected_node, parameters, words = parse_arguments(args)
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2

    try:
        env = resolve_parameters(parameters)
    except ParameterError as error:
        print(str(error), file=sys.stderr)
        return 1

    try:
        node = node_binary(selected_node)
    except RuntimeError as error:
        if str(error) == "node-version":
            print("Node.js 24 or newer is required", file=sys.stderr)
        else:
            print("node", file=sys.stderr)
        return 1

    if words and words[0] == "serve":
        target = WEB
        command = [node, str(target)]
    else:
        target = COMMAND
        command = [node, str(target), *words]
    if not target.exists():
        print(target.name, file=sys.stderr)
        return 1
    try:
        os.execve(node, command, env)
    except OSError:
        print("node", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
