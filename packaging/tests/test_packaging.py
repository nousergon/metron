"""Checks that the wrapper splits arguments, hides parameter failures, and picks Node.js."""

from __future__ import annotations

import io
import os
import stat
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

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

    def test_serve_runs_the_web_part_and_other_words_run_the_command(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            node = Path(folder) / "node"
            node.write_text("#!/bin/sh\necho v24.0.0\n", encoding="utf-8")
            node.chmod(node.stat().st_mode | stat.S_IXUSR)
            calls: list[tuple[str, list[str], dict[str, str]]] = []

            def fake_execve(path: str, argv: list[str], env: dict[str, str]) -> None:
                calls.append((path, argv, env))

            with mock.patch.object(cli, "read_parameter", return_value="secret-value"):
                with mock.patch.object(cli, "COMMAND", Path(folder) / "main.js"):
                    with mock.patch.object(cli, "WEB", Path(folder) / "web" / "server.js"):
                        (Path(folder) / "main.js").write_text("", encoding="utf-8")
                        (Path(folder) / "web").mkdir()
                        (Path(folder) / "web" / "server.js").write_text("", encoding="utf-8")
                        with mock.patch.object(cli.os, "execve", side_effect=fake_execve):
                            self.assertEqual(
                                cli.main(["take-in", "SECRET=/metron/secret", "--node", str(node), "--dry"]),
                                0,
                            )
                            self.assertEqual(cli.main(["serve", "SECRET=/metron/secret", "--node", str(node)]), 0)

            self.assertEqual(calls[0][1][1:], [str(Path(folder) / "main.js"), "take-in", "--dry"])
            self.assertEqual(calls[0][2]["SECRET"], "secret-value")
            self.assertEqual(calls[1][1][1:], [str(Path(folder) / "web" / "server.js")])
            self.assertEqual(calls[1][2]["SECRET"], "secret-value")

    def test_an_older_node_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            node = Path(folder) / "node"
            node.write_text("#!/bin/sh\necho v22.12.0\n", encoding="utf-8")
            node.chmod(node.stat().st_mode | stat.S_IXUSR)
            error = io.StringIO()
            with redirect_stderr(error):
                with mock.patch.object(cli.os, "execve") as execve:
                    status = cli.main(["check", "--node", str(node)])
            self.assertEqual(status, 1)
            execve.assert_not_called()
            self.assertIn("24", error.getvalue())


if __name__ == "__main__":
    unittest.main()
