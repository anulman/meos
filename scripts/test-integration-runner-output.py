# SPDX-License-Identifier: Apache-2.0
import hashlib
import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest

collect_outputs = runpy.run_path(str(Path(__file__).with_name('integration-runner.py')))['collect_outputs']


class QualificationOutputTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.qualification = self.root / 'qualification'
        self.qualification.mkdir()
        self.sandbox = self.qualification / 'sandbox'
        self.sandbox.mkdir()
        self.private = self.sandbox / 'private'
        self.private.mkdir()
        self.qualification_fd = os.open(self.qualification, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, self.qualification_fd)
        self.sandbox_fd = os.open(self.sandbox, os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, self.sandbox_fd)
        self.receipt_path = self.qualification / 'run-evidence-calendar-release.json'

    def collect(self, mode='checks'):
        collect_outputs(self.sandbox_fd, self.qualification_fd, 'calendar-', 'calendar-' + mode,
                        {'runId': 'synthetic-run', 'mode': mode, 'exitCode': 0})

    def seed_release(self):
        for name, count in [('access-browser-evidence.json', 6), ('integration-evidence.json', 26),
                            ('production-path-evidence.json', 4)]:
            (self.sandbox / name).write_text(json.dumps({'runId': 'synthetic-run', 'count': count}))
        (self.private / 'live-checks.json').write_text('{"runId":"synthetic-run"}')

    def test_release_publishes_validated_evidence_and_artifact_hashes(self):
        self.seed_release()
        client = self.sandbox / 'dist' / 'client'
        (client / 'assets').mkdir(parents=True)
        (client / 'assets' / 'app.js').write_bytes(b'synthetic client')
        self.collect('release')
        self.assertEqual((self.qualification / "calendar-live-checks.json").stat().st_mode & 0o777, 0o600)
        receipt = json.loads(self.receipt_path.read_bytes())
        self.assertEqual([receipt[field]['count'] for field in
                          ['accessBrowserEvidence', 'browserEvidence', 'productionPathEvidence']], [6, 26, 4])
        artifacts = {'assets/app.js': hashlib.sha256(b'synthetic client').hexdigest()}
        self.assertEqual(receipt['clientFiles'], artifacts)
        self.assertEqual(receipt['clientArtifactDigest'], hashlib.sha256(json.dumps(artifacts).encode()).hexdigest())
        self.assertEqual((self.qualification / 'calendar-live-checks.json').read_text(),
                         '{"runId":"synthetic-run"}')

    def test_release_rejects_invalid_counts_before_publishing(self):
        self.seed_release()
        (self.sandbox / 'access-browser-evidence.json').write_text('{"runId":"synthetic-run","count":5}')
        with self.assertRaises(ValueError):
            self.collect('release')
        self.assertEqual(set(self.qualification.iterdir()), {self.sandbox})

    def test_empty_optional_outputs_are_allowed(self):
        self.collect()
        receipt = json.loads((self.qualification / 'run-evidence-calendar-checks.json').read_bytes())
        self.assertEqual(receipt['clientFiles'], {})

    def test_alternate_directories_are_not_followed(self):
        outside = self.root / 'outside'
        outside.mkdir()
        self.private.rmdir()
        dist = self.sandbox / 'dist'
        client = dist / 'client'
        for path in (self.private, dist, client, client / 'assets'):
            with self.subTest(path=path.relative_to(self.sandbox)):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.symlink_to(outside, target_is_directory=True)
                with self.assertRaises(OSError):
                    self.collect()
                path.unlink()
        self.assertEqual(set(self.qualification.iterdir()), {self.sandbox})

    def test_invalid_leaf_types_and_oversized_files_are_rejected(self):
        outside = self.root / 'outside.json'
        outside.write_text('{}')
        output = self.sandbox / 'integration-evidence.json'
        for make, error in [(lambda: output.symlink_to(outside), OSError),
                            (lambda: os.link(outside, output), ValueError),
                            (lambda: os.mkfifo(output), ValueError),
                            (lambda: output.write_bytes(b'x' * 1_000_000), ValueError)]:
            make()
            with self.assertRaises(error):
                self.collect()
            output.unlink()
        client = self.sandbox / 'dist' / 'client'
        client.mkdir(parents=True)
        with (client / 'large.js').open('wb') as file:
            file.truncate(64 * 1024 * 1024 + 1)
        with self.assertRaises(ValueError):
            self.collect()
        self.assertEqual(set(self.qualification.iterdir()), {self.sandbox})

    def test_keeps_original_sandbox_and_replaces_receipt_link_without_touching_target(self):
        self.seed_release()
        self.sandbox.rename(self.qualification / 'original')
        self.sandbox.mkdir()
        sentinel = self.root / 'sentinel'
        sentinel.write_bytes(b'unchanged')
        self.receipt_path.symlink_to(sentinel)
        published = self.qualification / 'calendar-live-checks.json'
        os.link(sentinel, published)
        self.collect('release')
        self.assertEqual(sentinel.read_bytes(), b'unchanged')
        self.assertEqual(published.read_bytes(), b'{"runId":"synthetic-run"}')
        self.assertFalse(self.receipt_path.is_symlink())
        self.assertEqual(self.receipt_path.stat().st_uid, os.geteuid())
        self.assertEqual(list(self.qualification.glob('.receipt-*')), [])


if __name__ == '__main__':
    unittest.main()
