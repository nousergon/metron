"""Run the installed Node.js command or Next.js server."""

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

PACKAGE = Path(__file__).resolve().parent
ASSIGNMENT = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)=(/.*)", re.DOTALL)
PARAMETER = re.compile(r"/(?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)?")


def read_parameter(path):
    if not PARAMETER.fullmatch(path):
        raise ValueError()
    result = subprocess.run(
        ["aws", "ssm", "get-parameter", "--name", path, "--with-decryption", "--output", "json"],
        # AWS CLI v2 skips history if it cannot open the SQLite file. A directory
        # cannot be opened as a database, even if the profile enables history.
        env={**os.environ, "AWS_CLI_HISTORY_FILE": "/", "AWS_CLI_AUTO_PROMPT": "off", "AWS_PAGER": ""},
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=30,
    )
    value = json.loads(result.stdout)["Parameter"]["Value"]
    if not isinstance(value, str) or not value or "\0" in value:
        raise ValueError()
    # Reject decoded strings that cannot be passed to execve.
    os.fsencode(value)
    return value


def fail(message):
    print(message, file=sys.stderr)
    return 1


def main():
    env = os.environ.copy()
    words = []
    args = iter(sys.argv[1:])
    for word in args:
        if word == "--":
            words.extend([word, *args])
            break
        assignment = ASSIGNMENT.fullmatch(word)
        if assignment is None:
            words.append(word)
            continue
        name, path = assignment.groups()
        try:
            env[name] = read_parameter(path)
        except (OSError, subprocess.SubprocessError, KeyError, TypeError, ValueError, RecursionError):
            return fail(name)

    node = "node"
    target = PACKAGE / "main.mjs"
    if words[:1] == ["serve"]:
        if words != ["serve"]:
            return fail("usage: metron serve [NAME=/parameter ...]")
        target = PACKAGE / "web" / "server.js"
        words = []
    elif words[:1] == ["check"] and words != ["check"]:
        if len(words) == 3 and words[1] == "--node":
            node = words[2]
        elif len(words) == 2 and words[1].startswith("--node="):
            node = words[1].partition("=")[2]
        else:
            return fail("usage: metron check [--node NODE]")
        words = ["check"]

    try:
        executable = shutil.which(node)
        if not executable:
            return fail("Node.js executable not found")
        version = subprocess.run(
            [executable, "--version"], capture_output=True, timeout=10, check=True,
            env={key: value for key, value in os.environ.items() if key != "NODE_OPTIONS"},
        ).stdout.strip()
        match = re.fullmatch(rb"v([0-9]+)\.[0-9]+\.[0-9]+", version)
        if not match or int(match[1]) < 24:
            return fail("Node.js 24 or newer is required")
        if not target.is_file():
            return fail("Metron installation is incomplete")
        os.execve(executable, [executable, str(target), *words], env)
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        return fail(f"{type(error).__name__} (metron.__main__)")


if __name__ == "__main__":
    raise SystemExit(main())
