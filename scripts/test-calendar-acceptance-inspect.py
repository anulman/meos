# SPDX-License-Identifier: Apache-2.0
import hashlib
import json
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch


class ReachedCreate(Exception):
    pass


class InspectTest(unittest.TestCase):
    def run_fixture(self, fail_kind=None, reply=None):
        def docker(cmd, **kwargs):
            kind, verb, name = cmd[3:6]
            if verb == 'create':
                self.assertEqual(kind, 'volume')
                raise ReachedCreate
            self.assertEqual(verb, 'inspect')
            if kind == fail_kind:
                return reply
            missing = {'container': f'No such container: {name}', 'volume': f'get {name}: no such volume'}
            error = f'Error response from daemon: {missing[kind]}'.encode()
            return subprocess.CompletedProcess(cmd, 1, b'[]', error)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / 'scripts/calendar-acceptance.py'
            script.parent.mkdir()
            shutil.copyfile(Path(__file__).with_name(script.name), script)
            q = root / '.qualification/release-calendar-acceptance'
            q.mkdir(parents=True)
            candidate = q / 'candidate.json'
            candidate.write_text(json.dumps(dict(image='fixture', origin='https://example.invalid',
                                                 status='candidate-not-admitted-not-deployed')))
            status = 'approved-for-isolated-qualification'
            (q / 'admission.json').write_text(json.dumps(dict(
                candidateSHA256=hashlib.sha256(candidate.read_bytes()).hexdigest(),
                image='fixture', status=status, reviewStatus=status, reviewer='test', evidence='test')))
            with patch('os.geteuid', return_value=0), patch('os.chown'), patch('subprocess.run', docker), \
                    patch('sys.argv', [str(script), '--candidate', str(candidate)]):
                runpy.run_path(str(script))

    def test_only_named_absence_permits_create(self):
        with self.assertRaises(ReachedCreate):
            self.run_fixture()
        for kind in ('container', 'volume'):
            for code, error in [(0, b''), (1, b'permission denied'), (1, b''),
                                (1, b'Error response from daemon: No such container: other'),
                                (1, b'Error response from daemon: get other: no such volume')]:
                with self.subTest(kind=kind, error=error), self.assertRaisesRegex(RuntimeError, 'absence'):
                    self.run_fixture(kind, subprocess.CompletedProcess([], code, b'[]', error))


if __name__ == '__main__':
    unittest.main()
