"""Exercise the installed entry point and the contents of the built wheel."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
METRON = Path(sys.executable).with_name("metron")


class PackagingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.wheel, = (ROOT / "dist").glob("metron-*.whl")

    def test_wheel_does_not_ignore_the_configured_base_path(self):
        with zipfile.ZipFile(self.wheel) as archive:
            manifest = json.loads(archive.read("metron/web/.next/required-server-files.json"))
            self.assertEqual(manifest["config"]["basePath"], os.environ.get("METRON_BASE_PATH", ""))

    def test_wheel_carries_runtime_files_but_not_build_inputs(self):
        with zipfile.ZipFile(self.wheel) as archive:
            names = archive.namelist()
            self.assertIn("metron/main.mjs", names)
            self.assertIn("metron/web/server.js", names)
            self.assertTrue(any(name.startswith("metron/web/.next/static/") for name in names))
            self.assertTrue(any(name.startswith("metron/licenses/node_modules/next/dist/compiled/") for name in names))
            for migration in (ROOT / "db").glob("*.sql"):
                self.assertEqual(archive.read(f"metron/db/{migration.name}"), migration.read_bytes())
            for name in names:
                self.assertFalse(name.endswith(".map"), name)
                self.assertFalse({"test", "tests", "answers", "__pycache__"} & set(name.split("/")), name)
                self.assertFalse(any(part == ".env" or part.startswith(".env.") for part in name.split("/")), name)

    def test_unreadable_or_empty_parameter_never_starts_node_or_reports_service_output(self):
        with tempfile.TemporaryDirectory() as directory:
            aws = Path(directory) / "aws"
            called = aws.with_suffix(".called")
            aws.write_text(
                f"#!{sys.executable}\n"
                "import os, sys\n"
                "from pathlib import Path\n"
                "assert sys.argv[1:] == ['ssm', 'get-parameter', '--name', '/ZQ-test', '--with-decryption', '--output', 'json']\n"
                "assert os.path.isdir(os.environ['AWS_CLI_HISTORY_FILE'])\n"
                f"Path({str(called)!r}).touch()\n"
                "if os.environ['ZQ_AWS_FAILURE'] == '1':\n"
                "    sys.exit('ZQ service diagnostic')\n"
                "print('{\"Parameter\": {\"Value\": \"\"}}')\n"
            )
            aws.chmod(0o700)
            for path, failure in (("/", "0"), ("/ZQ-test", "1"), ("/ZQ-test", "0")):
                for command in ("serve", "check"):
                    with self.subTest(path=path, failure=failure, command=command):
                        called.unlink(missing_ok=True)
                        result = subprocess.run(
                            [METRON, command, f"ZQ_SECRET={path}"],
                            env={**os.environ, "PATH": directory, "ZQ_AWS_FAILURE": failure},
                            capture_output=True, text=True, timeout=10,
                        )
                        self.assertEqual((result.returncode, result.stdout, result.stderr), (1, "", "ZQ_SECRET\n"))
                        self.assertEqual(called.exists(), path != "/")
