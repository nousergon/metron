import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from metron import __main__ as wrapper


class Wrapper(unittest.TestCase):
    def run_command(self, *args):
        with patch.object(sys, "argv", ["metron", "--node", "N", *args]), \
             patch.object(os, "execvpe") as execute:
            wrapper.main()
            return execute.call_args.args

    @patch("subprocess.run")
    def test_take_in_receives_decrypted_parameter_only_in_environment(self, aws):
        aws.return_value.stdout = json.dumps("ZQvalue\n").encode()
        node, argv, env = self.run_command("A=/x", "take-in")
        self.assertEqual(node, "N")
        self.assertEqual(argv, ["N", str(wrapper.ROOT / "command/bin/main.mjs"), "take-in"])
        self.assertEqual(env["A"], "ZQvalue\n")
        self.assertEqual(aws.call_args.args[0][:6],
                         ["aws", "ssm", "get-parameter", "--name", "/x", "--with-decryption"])

    def test_serve_preserves_listen_address_and_arguments(self):
        with patch.dict(os.environ, HOSTNAME="127.0.0.1", PORT="3001"):
            _, argv, env = self.run_command("serve", "--", "A=/x")
        self.assertEqual(argv, ["N", str(wrapper.ROOT / "web/server.js"), "--", "A=/x"])
        self.assertEqual((env["HOSTNAME"], env["PORT"]), ("127.0.0.1", "3001"))

    def test_wrapper_stops_parsing_at_command(self):
        _, argv, _ = self.run_command("evening", "--", "--node", "A=/x")
        self.assertEqual(argv[2:], ["evening", "--", "--node", "A=/x"])

    @patch("subprocess.run")
    def test_unreadable_or_empty_parameter_reports_only_variable_name(self, aws):
        for output in (b'""', b'null', b'ZQinvalid', b'"\\u0000"'):
            aws.return_value.stdout = output
            with self.assertRaisesRegex(SystemExit, "^A$"):
                self.run_command("A=/x", "serve")
        aws.side_effect = subprocess.CalledProcessError(1, "aws", stderr=b"ZQprivate")
        with self.assertRaisesRegex(SystemExit, "^A$"):
            self.run_command("A=/x", "take-in")

    @patch("subprocess.check_output", return_value=b"v22.0.0\n")
    def test_check_rejects_old_node_before_launch(self, version):
        with self.assertRaisesRegex(SystemExit, "Node.js 24"):
            self.run_command("check")
        version.assert_called_once_with(["N", "--version"], stderr=subprocess.DEVNULL)


class Wheel(unittest.TestCase):
    def test_command_loads_without_external_node_modules(self):
        result = subprocess.run(
            ["node", wrapper.COMMAND, "take-in"],
            env={"PATH": os.environ["PATH"]}, capture_output=True,
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr, b"Error: take-in database connection\n")

    def test_wheel_preserves_upgrade_path_and_staged_payload(self):
        wheel, = Path("dist").glob("*.whl")
        with ZipFile(wheel) as archive:
            names = set(archive.namelist())
            staged = Path("packaging/metron")
            for folder in ("command", "db", "web", "licenses"):
                expected = {
                    path.relative_to(staged.parent).as_posix()
                    for path in (staged / folder).rglob("*") if path.is_file()
                }
                missing = expected - names
                self.assertFalse(missing, f"Wheel omits files from {folder}: {sorted(missing)}")
            command = Path("metron/command/bin/main.mjs")
            self.assertIn(str(command), names)
            self.assertIn(str(command.parents[2] / "db/001-start.sql"), names)
            self.assertIn("metron/web/server.js", names)
            routes = json.loads(archive.read("metron/web/.next/routes-manifest.json"))
            self.assertEqual(routes["basePath"], os.environ.get("METRON_BASE_PATH", ""))
            self.assertTrue(any(name.startswith("metron/web/.next/static/") for name in names))
            self.assertIn("metron/licenses/pg/LICENSE", names)
            self.assertIn("metron/licenses/next/license.md", names)
            for name in names:
                self.assertNotRegex(name, r"(^|/)(tests?|__tests__|answers)/|/\.env|\.(map|test\.js|spec\.js|node)$")
        self.assertTrue((wrapper.COMMAND.parent / "../../db/001-start.sql").is_file())
