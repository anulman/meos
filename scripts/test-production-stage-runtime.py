# SPDX-License-Identifier: Apache-2.0
import hashlib
import os
import runpy
from pathlib import Path
import subprocess
import tempfile
import unittest
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
stage_runtime_sources = runpy.run_path(str(ROOT / "scripts/production-stage.py"))["stage_runtime_sources"]


class StagedRuntimeTest(unittest.TestCase):
    def test_entrypoints_load_before_reading_runtime_config(self):
        sources = {
            str(file.relative_to(ROOT)): hashlib.sha256(file.read_bytes()).hexdigest()
            for directory in ('backend', 'scripts', 'meals')
            for file in (ROOT / directory).rglob('*.mjs')
        }
        with tempfile.TemporaryDirectory() as directory:
            staged = Path(directory)

            def copy(source, relative, digest):
                data = source.read_bytes()
                self.assertEqual(hashlib.sha256(data).hexdigest(), digest)
                target = staged / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)

            stage_runtime_sources(ROOT, sources, copy)
            for entry, config in (
                ('serve-real.mjs', '/run/meos/runtime.json'),
                ('serve-calendar.mjs', '/run/meos-calendar/config.json'),
            ):
                with self.subTest(entry=entry):
                    # Main-module evaluation reaches this read only after Node
                    # has resolved and evaluated all static dependencies.
                    preload = quote(f"""
                        import fs from 'node:fs';
                        const read = fs.readFileSync;
                        fs.readFileSync = (file, ...args) => {{
                            if (file === {config!r}) {{
                                console.log('staged runtime loaded');
                                process.exit(0);
                            }}
                            return read(file, ...args);
                        }};
                    """)
                    result = subprocess.run(
                        ['node', '--import', 'data:text/javascript,' + preload,
                         str(staged / 'scripts' / entry)],
                        cwd=staged, env={'PATH': os.environ['PATH']},
                        capture_output=True, text=True, timeout=10,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout.strip(), 'staged runtime loaded')


if __name__ == '__main__':
    unittest.main()
