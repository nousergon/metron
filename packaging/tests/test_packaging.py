"""Checks that the wrapper splits arguments, hides parameter failures, and picks Node.js."""

from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

PACKAGING = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PACKAGING))

from metron import __main__ as cli


class PackagingTests(unittest.TestCase):
    def test_words_and_parameters_are_separated_without_losing_order(self) -> None:
        node, parameters, words = cli.parse_arguments(
            ["take-in", "--file", "report.xml", "--node", "/usr/bin/node-24", "A=/one", "B=/two"]
        )
        self.assertEqual(node, "/usr/bin/node-24")
        self.assertEqual(parameters, [("A", "/one"), ("B", "/two")])
        self.assertEqual(words, ["take-in", "--file", "report.xml"])

    def test_an_unreadable_parameter_names_only_its_variable(self) -> None:
        error = io.StringIO()
        with mock.patch.object(cli, "read_parameter", side_effect=RuntimeError("private detail")):
            with redirect_stderr(error):
                status = cli.main(["serve", "SECRET=/metron/secret"])
        self.assertEqual(status, 1)
        self.assertEqual(error.getvalue(), "SECRET\n")

    def test_an_empty_parameter_names_only_its_variable(self) -> None:
        error = io.StringIO()
        with mock.patch.object(cli, "read_parameter", return_value=""):
            with redirect_stderr(error):
                status = cli.main(["serve", "SECRET=/metron/secret"])
        self.assertEqual(status, 1)
        self.assertEqual(error.getvalue(), "SECRET\n")

    def test_an_assignment_without_a_parameter_name_names_only_its_variable(self) -> None:
        error = io.StringIO()
        with mock.patch.object(cli, "read_parameter", side_effect=RuntimeError("private detail")) as reader:
            with redirect_stderr(error):
                status = cli.main(["serve", "SECRET=/"])
        self.assertEqual(status, 1)
        self.assertEqual(error.getvalue(), "SECRET\n")
        reader.assert_called_once_with("/")

    def test_an_argument_separator_stops_wrapper_options(self) -> None:
        node, parameters, words = cli.parse_arguments(
            ["take-in", "--", "--node", "x", "A=/one", "--node=/bad"]
        )
        self.assertIsNone(node)
        self.assertEqual(parameters, [])
        self.assertEqual(words, ["take-in", "--node", "x", "A=/one", "--node=/bad"])

    def test_aws_cli_cannot_write_history(self) -> None:
        completed = subprocess.CompletedProcess(
            args=[],
            returncode=0,
            stdout=json.dumps({"Parameter": {"Value": "secret-value"}}),
            stderr="",
        )
        with mock.patch.object(cli.subprocess, "run", return_value=completed) as run:
            self.assertEqual(cli.read_parameter("/metron/secret"), "secret-value")
        self.assertEqual(run.call_args.kwargs["env"]["AWS_CLI_HISTORY_FILE"], os.devnull)

    def test_serve_runs_the_web_part_and_other_words_run_the_command_with_real_node(self) -> None:
        node = shutil.which("node")
        self.assertIsNotNone(node)
        assert node is not None
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            command_out = root / "command.json"
            web_out = root / "web.json"
            command = root / "main.mjs"
            web = root / "web.mjs"
            command.write_text(
                "import { writeFileSync } from 'node:fs';\n"
                f"writeFileSync({json.dumps(str(command_out))}, JSON.stringify({{ argv: process.argv.slice(2), secret: process.env.SECRET }}));\n",
                encoding="utf-8",
            )
            web.write_text(
                "import { writeFileSync } from 'node:fs';\n"
                f"writeFileSync({json.dumps(str(web_out))}, JSON.stringify({{ argv: process.argv.slice(2), secret: process.env.SECRET }}));\n",
                encoding="utf-8",
            )
            launcher = root / "launcher.py"
            launcher.write_text(
                "import sys\n"
                f"sys.path.insert(0, {str(PACKAGING)!r})\n"
                "from pathlib import Path\n"
                "from metron import __main__ as cli\n"
                f"cli.COMMAND = Path({str(command)!r})\n"
                f"cli.WEB = Path({str(web)!r})\n"
                "cli.read_parameter = lambda path: 'secret-value'\n"
                "raise SystemExit(cli.main(sys.argv[1:]))\n",
                encoding="utf-8",
            )
            first = subprocess.run(
                [
                    sys.executable,
                    str(launcher),
                    "take-in",
                    "SECRET=/metron/secret",
                    "--node",
                    node,
                    "--dry",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            second = subprocess.run(
                [sys.executable, str(launcher), "serve", "SECRET=/metron/secret", "--node", node],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(
                json.loads(command_out.read_text(encoding="utf-8")),
                {"argv": ["take-in", "--dry"], "secret": "secret-value"},
            )
            self.assertEqual(
                json.loads(web_out.read_text(encoding="utf-8")),
                {"argv": [], "secret": "secret-value"},
            )

    def test_the_current_node_is_accepted(self) -> None:
        node = shutil.which("node")
        self.assertIsNotNone(node)
        assert node is not None
        self.assertEqual(cli.node_binary(node), node)

    def test_an_older_node_is_refused(self) -> None:
        node = shutil.which("node")
        self.assertIsNotNone(node)
        assert node is not None
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            marker = root / "ran"
            command = root / "main.mjs"
            command.write_text(
                "import { writeFileSync } from 'node:fs';\n"
                f"writeFileSync({json.dumps(str(marker))}, 'ran');\n",
                encoding="utf-8",
            )
            launcher = root / "launcher.py"
            launcher.write_text(
                "import sys\n"
                "from unittest import mock\n"
                f"sys.path.insert(0, {str(PACKAGING)!r})\n"
                "from pathlib import Path\n"
                "from metron import __main__ as cli\n"
                f"cli.COMMAND = Path({str(command)!r})\n"
                "with mock.patch.object(cli, 'node_version', return_value=(22, 12, 0)):\n"
                "    status = cli.main(['check', '--node', sys.argv[1]])\n"
                "raise SystemExit(status)\n",
                encoding="utf-8",
            )
            result = subprocess.run(
                [sys.executable, str(launcher), node],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 1)
            self.assertIn("24", result.stderr)
            self.assertFalse(marker.exists())


if __name__ == "__main__":
    unittest.main()
