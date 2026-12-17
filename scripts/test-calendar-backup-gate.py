#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Exercise the backup guard and source preflight on disposable controller data."""
import argparse
from contextlib import nullcontext
import os
import runpy
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
controller = runpy.run_path(str(HERE / 'test-calendar-upgrade-volume.py'))


MIB = 1024**2
RESERVE = 5 * 1024**3
CAP = 700 * MIB


class Gate:
    def test_actual_size_gate(self):
        native, _, _ = controller['fixture'](self.root / 'controller')
        measured = sum(p.stat().st_size for p in (native / 'data').iterdir())
        self.assertEqual(measured, 345059328)
        print(f'Allocated controller data: {measured} bytes ({measured/MIB:.6f} MiB)', flush=True)
        self.c['sources']['native'] = str(native)
        self.c['instanceId'] = controller['run']
        controller['put'](Path(self.c['runtimeStateFile']), {
            'ageAdmissionFile': self.c['ageAdmissionFile'],
            'ageAdmissionSHA256': self.c['ageAdmissionSHA256'],
            'instanceId': self.c['instanceId'], 'volume': controller['volume']})
        identity = (self.c['instanceId'], str(native), self.c['runtimeStateFile'])

        def enter(expected=None, required=identity):
            self.write_config()
            with self.assertRaisesRegex(RuntimeError, expected) if expected else nullcontext():
                with b.upgrade_guard(str(self.config), required_identity=required) as receipt:
                    self.assertIsNone(expected, 'denied guard entered transition')
                    return receipt

        with patch.object(b, 'ancestors'), patch.object(b, 'verify_age') as age, \
             patch.object(b, 'quiesce') as stop, patch.object(b, 'S3') as remote:
            self.assertEqual(b.limit(self.c), 256 * MIB)
            enter('configured limit')
            print('default 256 MiB archive budget: denied before age, transport or quiesce')
            self.c['maxArchiveBytes'] = CAP
            with patch.object(b.shutil, 'disk_usage', return_value=shutil._ntuple_diskusage(
                    RESERVE + 6 * CAP, 1, RESERVE + 6 * CAP - 1)):
                enter('reserve')
            enter('does not cover', (identity[0], str(self.root / 'wrong'), identity[2]))
            for key, value in [('enabled', False), ('requiredPreupgrade', False), ('paused', True)]:
                self.c[key] = value
                enter('requires active preupgrade backup')
                del self.c[key]
            print('reserve short by one byte, wrong depot, disabled, optional and paused: denied')
            age.assert_not_called()
            stop.assert_not_called()
            remote.assert_not_called()

            def simulated_backup(config, root, reason):
                self.assertEqual(reason, 'preupgrade')
                charged = b.source_preflight(config)
                self.assertGreater(charged, 2 * measured)
                return {'instanceId': identity[0], 'dataRestoreSucceededAt': None}

            with patch.object(b, 'backup', side_effect=simulated_backup):
                enter('verified preupgrade restore receipt required')
            with patch.object(b, 'backup', return_value={
                    'instanceId': 'b' * 32, 'dataRestoreSucceededAt': 'synthetic'}):
                enter('verified preupgrade restore receipt required')

            def verified_backup(config, root, reason):
                receipt = simulated_backup(config, root, reason)
                receipt['dataRestoreSucceededAt'] = 'synthetic'
                return receipt

            with patch.object(b, 'backup', side_effect=verified_backup):
                self.write_config()
                with b.upgrade_guard(str(self.config), required_identity=identity) as receipt:
                    self.assertEqual(receipt['dataRestoreSucceededAt'], 'synthetic')
                    with self.assertRaises(BlockingIOError):
                        with b.locked(self.c):
                            self.fail('guard released lock during transition')
            print('missing/foreign restore receipts denied; matching synthetic receipt admitted while lock held')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scratch', type=Path, required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(dir=args.scratch.resolve()) as scratch:
        metadata = Path(scratch)
        (metadata / 'age-admission.json').write_text('{"synthetic":true}')
        with patch.object(tempfile, 'tempdir', scratch), patch.dict(
                os.environ, MEOS_TEST_AGE=str(metadata / 'nonexistent-age')):
            backup = runpy.run_path(str(HERE.parent / 'tools/backup/test_backup.py'))
            b = backup['b']

            class ActualSizeGate(Gate, backup['BackupTests']):
                pass

            suite = unittest.TestSuite([ActualSizeGate('test_actual_size_gate')])
            for name in ('test_release_gate_precedes_transition_mutation',
                         'test_preupgrade_failure_blocks_next_action',
                         'test_capacity_aggregates_same_filesystem', 'test_lock_contention'):
                suite.addTest(backup['BackupTests'](name))
            result = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(not result.wasSuccessful() or bool(result.skipped))
