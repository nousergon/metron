import json
import os
import re
import socket
import subprocess
import sys
import time
from html.parser import HTMLParser
from http.client import HTTPConnection, HTTPException
from pathlib import Path

ROOT = Path(__file__).resolve().parent
COMMAND = ROOT / "command/bin/main.mjs"
SERVER = ROOT / "web/server.js"


def parameter(name, path):
    try:
        result = subprocess.run(
            ["aws", "ssm", "get-parameter", "--name", path, "--with-decryption",
             "--query", "Parameter.Value", "--output", "json", "--no-cli-pager"],
            check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        value = json.loads(result.stdout)
        if isinstance(value, str) and value.strip() and "\0" not in value:
            value.encode()
            return value
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    sys.exit(name)


class Page(HTMLParser):
    asset = None

    def handle_starttag(self, tag, attrs):
        if tag == "script" and not self.asset:
            self.asset = dict(attrs).get("src")


def check(node, env):
    version = subprocess.check_output([node, "--version"], stderr=subprocess.DEVNULL)
    match = re.fullmatch(rb"v(\d+)\.\d+\.\d+\s*", version)
    if not match or int(match[1]) < 24:
        sys.exit("Node.js 24 or newer required")

    base = json.loads((SERVER.parent / ".next/routes-manifest.json").read_bytes())["basePath"]
    host = "127.0.0.1"
    with socket.socket() as sock:
        sock.bind((host, 0))
        port = sock.getsockname()[1]
    with subprocess.Popen(
        [node, SERVER], env=dict(env, HOSTNAME=host, PORT=str(port)),
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ) as server:
        try:
            deadline = time.monotonic() + 30
            while server.poll() is None and time.monotonic() < deadline:
                try:
                    connection = HTTPConnection(host, port, timeout=10)
                    connection.request("GET", base or "/")
                    break
                except ConnectionRefusedError:
                    time.sleep(0.1)
            else:
                sys.exit("Server did not start")
            response = connection.getresponse()
            if (response.status != 200 or not response.getheader("Content-Security-Policy")
                    or "no-store" not in response.getheader("Cache-Control", "")):
                sys.exit("Page or security headers missing")
            html = response.read().decode()
            page = Page()
            page.feed(html)
            if "Sample data" not in html or "<h1>" not in html:
                sys.exit("Sample page missing")
            if not page.asset or not page.asset.startswith(f"{base}/_next/static/"):
                sys.exit("Static file link missing")
            connection.request("GET", page.asset)
            asset = connection.getresponse()
            if asset.status != 200 or "javascript" not in asset.getheader("Content-Type", "") or not asset.read():
                sys.exit("Static file missing")
            connection.close()
        finally:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()


def main():
    args = sys.argv[1:]
    if len(args) < 3 or args[0] != "--node" or not args[1]:
        sys.exit("Expected --node PATH [NAME=/parameter ...] COMMAND")
    node = args[1]
    args = args[2:]
    env = os.environ.copy()
    while args and "=" in args[0]:
        name, path = args.pop(0).split("=", 1)
        if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", name):
            sys.exit("Invalid variable name")
        if not re.fullmatch(r"/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*", path):
            sys.exit(name)
        env[name] = parameter(name, path)
    if not args:
        sys.exit("Missing command")
    try:
        if args[0] == "check":
            if len(args) != 1:
                sys.exit("Unexpected check arguments")
            check(node, env)
        elif args[0] == "serve":
            os.execvpe(node, [node, str(SERVER), *args[1:]], env)
        else:
            os.execvpe(node, [node, str(COMMAND), *args], env)
    except (OSError, ValueError, KeyError, TypeError, HTTPException, subprocess.SubprocessError) as error:
        sys.exit(f"Metron start failed ({type(error).__name__})")


if __name__ == "__main__":
    main()
