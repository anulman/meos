# SPDX-License-Identifier: Apache-2.0
import importlib.util
from pathlib import Path
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('cache', Path(__file__).with_name('release-wasm-cache.py'))
cache = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cache)

COMPONENT = b'\x00asm\x0d\x00\x01\x00'


class WasmCacheTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.store = root / 'cache'
        self.store.mkdir()
        self.bundle = root / 'bundle.mjs'
        self.bundle.write_bytes(b'export {}')
        self.wit = root / 'wit'
        self.wit.mkdir()
        (self.wit / 'guest.wit').write_bytes(b'world guest {}')
        self.compiler = root / 'compiler'
        self.output = root / 'output.wasm'
        self.calls = root / 'calls'
        self.compiler.write_text(
            f'#!/bin/sh\nprintf "compile\\n" >> "{self.calls}"\n'
            f'printf "\\000asm\\015\\000\\001\\000" > "{self.output}"\n'
        )
        self.compiler.chmod(0o755)

    def build(self, flags=cache.FLAGS):
        key = cache.cache_key(self.bundle, self.compiler, self.wit, flags)
        self.output.unlink(missing_ok=True)
        status = cache.compile_or_reuse(self.store, key, self.output, [str(self.compiler)])
        self.assertEqual(self.output.read_bytes(), COMPONENT)
        if status == 'miss':
            cache.publish(self.store, key, self.output.read_bytes())
        return status, key

    def test_hit_skips_compilation_and_corruption_rebuilds(self):
        status, key = self.build()
        self.assertEqual(status, 'miss')
        self.assertEqual(self.build(), ('hit', key))
        self.assertEqual(self.calls.read_text(), 'compile\n')
        entry = self.store / key
        entry.write_bytes(entry.read_bytes() + b'corrupt')
        self.assertEqual(self.build(), ('miss', key))
        self.assertEqual(self.calls.read_text(), 'compile\ncompile\n')
        self.assertEqual(self.build(), ('hit', key))

    def test_each_input_change_recompiles(self):
        self.assertEqual(self.build()[0], 'miss')
        self.bundle.write_bytes(b'export const changed = 1')
        self.assertEqual(self.build()[0], 'miss')
        with self.compiler.open('a') as stream:
            stream.write('# compiler changed\n')
        self.assertEqual(self.build()[0], 'miss')
        (self.wit / 'guest.wit').write_bytes(b'world changed {}')
        self.assertEqual(self.build()[0], 'miss')
        (self.wit / 'guest.wit').rename(self.wit / 'renamed.wit')
        self.assertEqual(self.build()[0], 'miss')
        self.assertEqual(self.build((*cache.FLAGS, '--changed'))[0], 'miss')
        self.assertEqual(self.calls.read_text().splitlines(), ['compile'] * 6)


if __name__ == '__main__':
    unittest.main()
