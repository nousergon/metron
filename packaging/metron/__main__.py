"""Run the installed command or Next.js server with the operator's Node.js."""

import json
import os
import re
import socket
import subprocess
import sys
import time
from html.parser import HTMLParser
from http.client import HTTPConnection
from pathlib import Path

from krepis.agent_slot.secret_files import ssm_secret
from krepis.aws_region import resolve_region

ROOT = Path(__file__).resolve().parent
COMMAND = ROOT / "command/bin/main.mjs"
SERVER = ROOT / "web/server.js"


class Page(HTMLParser):
    script = None
    has_accounts = False

    def handle_starttag(self, tag, attrs):
        if tag == "script" and not self.script:
            self.script = dict(attrs).get("src")
        elif tag == "th" and ("scope", "rowgroup") in attrs:
            self.has_accounts = True


def fetch(port, path):
    connection = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("GET", path)
        response = connection.getresponse()
        body = response.read()
        if response.status != 200 or not body:
            raise SystemExit("check failed to fetch page or asset")
        return response.headers, body
    finally:
        connection.close()


def check(node, env):
    version = subprocess.check_output([node, "--version"], stderr=subprocess.DEVNULL, timeout=5)
    match = re.fullmatch(rb"v(\d+)\.\d+\.\d+", version.strip())
    if not match or int(match[1]) < 24:
        raise SystemExit("Node.js 24 or newer required")

    # Load the command without connecting to an operator's database.
    command = subprocess.run(
        [node, COMMAND, "take-in"], env={**env, "METRON_DATABASE_URL": ""},
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=5,
    )
    if command.returncode != 1 or command.stderr != b"Error: take-in database connection\n":
        raise SystemExit("bundled command did not load")

    manifest = SERVER.parent / ".next/routes-manifest.json"
    base = json.loads(manifest.read_bytes())["basePath"]
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        host, port = sock.getsockname()
    with subprocess.Popen(
        [node, SERVER], env={**env, "HOSTNAME": host, "PORT": str(port)},
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ) as server:
        try:
            deadline = time.monotonic() + 20
            while server.poll() is None and time.monotonic() < deadline:
                try:
                    headers, body = fetch(port, base or "/")
                    break
                except ConnectionRefusedError:
                    time.sleep(0.1)
            else:
                raise SystemExit("server did not start")
            if not headers.get("Content-Security-Policy") or "no-store" not in headers.get("Cache-Control", ""):
                raise SystemExit("missing page protection")
            page = Page()
            page.feed(body.decode())
            if not page.has_accounts or not page.script or not page.script.startswith(f"{base}/_next/static/"):
                raise SystemExit("missing sample accounts or script")
            fetch(port, page.script)
        finally:
            server.kill()


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    usage = "usage: metron --node PATH [NAME=/parameter ...] COMMAND [ARGUMENT ...]"
    if len(args) < 3 or args[0] != "--node" or not args[1] or args[1].startswith("-"):
        raise SystemExit(usage)
    node = args[1]
    args = args[2:]
    parameters = {}
    while args and "=" in args[0]:
        name, path = args.pop(0).split("=", 1)
        if (
            not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", name)
            or name in parameters
            or not re.fullmatch(r"(?:/[\w.-]+)+", path, re.ASCII)
        ):
            raise SystemExit(usage)
        parameters[name] = path
    if not args or not args[0] or args[0].startswith("-"):
        raise SystemExit(usage)

    env = os.environ.copy()
    for name, path in parameters.items():
        try:
            value = ssm_secret(path, region=resolve_region())
            if not value.strip() or "\0" in value:
                raise SystemExit(name)
            env[name] = value
        except Exception:
            raise SystemExit(name) from None

    try:
        if args[0] == "check":
            if len(args) != 1:
                raise SystemExit(usage)
            return check(node, env)
        command = [SERVER, *args[1:]] if args[0] == "serve" else [COMMAND, *args]
        os.execve(node, [node, *command], env)
    except Exception as error:
        raise SystemExit(f"metron failed ({type(error).__name__})") from None


if __name__ == "__main__":
    main()
