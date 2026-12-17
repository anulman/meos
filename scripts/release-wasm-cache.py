# SPDX-License-Identifier: Apache-2.0
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile

CACHE = Path('/var/cache/meos-release-wasm-v1')
WASM_COMPONENT = b'\x00asm\x0d\x00\x01\x00'
FLAGS = ('--sync', '--wit', '/opt/guest-wit', '--js', '/work/guest-bundle.mjs',
         '--output', '/work/meos-guest.wasm')
ENV = {'HOME': '/tmp', 'PATH': '/usr/bin:/bin'}


def regular_file(path, *, hashed=False):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError(f'Not a regular file: {path}')
        return hashlib.file_digest(stream, 'sha256').hexdigest() if hashed else stream.read()


def cache_key(bundle, compiler, wit, flags=FLAGS, *, expected_compiler=None):
    if wit.is_symlink() or not wit.is_dir():
        raise ValueError(f'Invalid WIT directory: {wit}')
    files = []
    for path in sorted(wit.rglob('*')):
        if path.is_dir() and not path.is_symlink():
            continue
        files.append((path.relative_to(wit).as_posix(), regular_file(path, hashed=True)))
    compiler_digest = regular_file(compiler, hashed=True)
    if expected_compiler is not None and compiler_digest != expected_compiler:
        raise ValueError('Compiler no longer matches its admitted digest')
    inputs = [regular_file(bundle, hashed=True), compiler_digest, files, flags, ENV]
    return digest(json.dumps(inputs, separators=(',', ':'), sort_keys=True).encode())


def digest(data):
    return hashlib.sha256(data).hexdigest()


def entry_digest(key, data):
    return digest(key.encode() + data).encode()


def lookup(cache, key):
    try:
        checksum, wasm = regular_file(cache / key).split(b'\n', 1)
    except (OSError, ValueError):
        return None
    if wasm.startswith(WASM_COMPONENT) and checksum == entry_digest(key, wasm):
        return wasm
    return None


def prepare_cache(cache, build_gid):
    for path in (cache.parent, cache):
        if path == cache:
            path.mkdir(mode=0o700, exist_ok=True)
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError(f'Cache storage is not root-controlled: {path}')
    os.chown(cache, 0, build_gid)
    cache.chmod(0o2750)


def publish(cache, key, wasm):
    if not wasm.startswith(WASM_COMPONENT):
        raise ValueError('Compiler did not produce a WASM component')
    with tempfile.NamedTemporaryFile(dir=cache, delete=False) as stream:
        path = Path(stream.name)
        try:
            stream.write(entry_digest(key, wasm) + b'\n' + wasm)
            stream.flush()
            os.fchmod(stream.fileno(), 0o640)
            os.replace(path, cache / key)
        finally:
            path.unlink(missing_ok=True)


def compile_or_reuse(cache, key, output, command):
    wasm = lookup(cache, key)
    if wasm is not None:
        output.write_bytes(wasm)
        return 'hit'
    subprocess.run(command, env=ENV, check=True)
    return 'miss'


if __name__ == '__main__':
    compiler = Path('/opt/componentize-qjs')
    key = cache_key(Path('/work/guest-bundle.mjs'), compiler, Path('/opt/guest-wit'))
    status = compile_or_reuse(Path('/opt/wasm-cache'), key, Path('/work/meos-guest.wasm'),
                              [str(compiler), *FLAGS])
    Path('/work/wasm-cache.json').write_text(json.dumps({'key': key, 'status': status}))
