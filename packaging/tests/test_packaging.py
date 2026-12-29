import json
import os
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from metron import __main__ as wrapper


class Packaging(unittest.TestCase):
    @patch.dict(os.environ, AWS_REGION="local", PORT="4321", HOSTNAME="localhost")
    @patch.object(wrapper, "ssm_secret", return_value="value")
    @patch.object(os, "execve")
    def test_parameters_never_enter_node_arguments(self, execute, read):
        for args, expected in [
            (["take-in"], [wrapper.COMMAND, "take-in"]),
            (["serve"], [wrapper.SERVER]),
            (["evening", "--", "A=/other"], [wrapper.COMMAND, "evening", "--", "A=/other"]),
        ]:
            with self.subTest(args=args):
                wrapper.main(["--node", "N", "A=/x", *args])
                execute.assert_called_once_with("N", ["N", *expected], {**os.environ, "A": "value"})
                read.assert_called_once_with("/x", region="local")
                execute.reset_mock()
                read.reset_mock()

    @patch.dict(os.environ, AWS_REGION="local")
    @patch.object(os, "execve")
    def test_failed_parameter_names_only_the_variable_and_never_starts(self, execute):
        for failure in ("", "  ", RuntimeError("private")):
            with patch.object(wrapper, "ssm_secret", side_effect=["good", failure]):
                with self.assertRaises(SystemExit) as error:
                    wrapper.main(["--node", "N", "A=/x", "B=/y", "serve"])
                self.assertEqual(error.exception.code, "B")
        execute.assert_not_called()

    @patch.object(subprocess, "check_output", return_value=b"v23.9.0\n")
    @patch.object(subprocess, "Popen")
    def test_old_node_cannot_pass_check(self, start, version):
        with self.assertRaisesRegex(SystemExit, "Node.js 24"):
            wrapper.main(["--node", "N", "check"])
        start.assert_not_called()

    def test_wheel_has_steps_relative_to_command_and_complete_portable_web_tree(self):
        wheel, = Path("dist").glob("*.whl")
        with ZipFile(wheel) as archive:
            names = archive.namelist()
            self.assertIn("metron/command/bin/main.mjs", names)
            self.assertIn("metron/db/001-start.sql", names)
            self.assertIn("metron/web/server.js", names)
            routes = json.loads(archive.read("metron/web/.next/routes-manifest.json"))
            self.assertEqual(routes["basePath"], os.environ.get("METRON_BASE_PATH", ""))
            self.assertTrue(any(name.startswith("metron/web/.next/static/") for name in names))
            for package in ("pg", "hyparquet", "next/dist/compiled/webpack"):
                self.assertTrue(archive.read(f"metron/licenses/{package}/LICENSE"))
            for name in names:
                self.assertNotRegex(name, r"\.(map|node)$|/(tests?|__tests__|answers)/")
        self.assertTrue((wrapper.COMMAND.parent / "../../db/001-start.sql").is_file())

    def test_command_loads_without_optional_native_postgres(self):
        result = subprocess.run(
            ["node", wrapper.COMMAND, "take-in"], env={"PATH": os.environ["PATH"]}, capture_output=True
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr, b"Error: take-in database connection\n")
