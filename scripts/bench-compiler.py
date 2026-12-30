#!/usr/bin/env python3
"""Compare release builds with empty compiler caches in alternating order.

Each argument is a source root with a pinned .tools/blood. One source root can
be used twice to measure variability. Optionally measure an incremental build
from an edited, disposable copy of the same sources.
"""
import argparse
from contextlib import nullcontext
import gzip
import hashlib
import json
import os
from pathlib import Path
import resource
import shutil
import statistics
import subprocess
import tempfile
import time

ORIGINAL = b'unknown operation or bad arguments'
EDIT = b'unknown operation or invalid arguments'


def emit(**fields):
    print(json.dumps(fields, separators=(',', ':')), flush=True)


def source_digest(root):
    # Keep the pin separate so that two compilers can run the same inputs.
    h = hashlib.sha256()
    for item in [root / 'package.blood', root / 'bindings/wasm/helpers.c',
                 *sorted((root / 'src').rglob('*.blood'))]:
        h.update(item.relative_to(root).as_posix().encode() + bytes(1))
        h.update(hashlib.sha256(item.read_bytes()).digest())
    return h.hexdigest()


def build(inputs, cmd, output, env, marker, **metadata):
    metadata['sourceSha256'] = source_digest(inputs)
    # Source copies, compiler installation, compression and verification
    # are outside the timer. Count the compiler and its children, including
    # the linker, even if a tool ignores the requested worker limit.
    load = os.getloadavg()
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    start = time.monotonic()
    child = subprocess.run(cmd, cwd=inputs, env=env, capture_output=True)
    wall = time.monotonic() - start
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    end_load = os.getloadavg()
    if child.returncode:
        raise SystemExit((child.stdout + child.stderr).decode(errors='replace')[-8192:])
    if not any(Path(env['BLOOD_CACHE_DIR']).iterdir()):
        raise SystemExit('object cache path unused by compiler')
    binary = output.read_bytes()
    if metadata['target'] == 'wasm':
        if not binary.startswith(b'\0asm'):
            raise SystemExit('missing Wasm header')
    elif not binary or not os.access(output, os.X_OK):
        raise SystemExit('missing native executable')
    if marker and marker not in binary:
        raise SystemExit('output missing expected replay diagnostic')
    user = after.ru_utime - before.ru_utime
    system = after.ru_stime - before.ru_stime
    sample = dict(**metadata, startLoad=load, endLoad=end_load, seconds=round(wall, 3),
                  cpuSeconds=round(user + system, 3), bytes=len(binary),
                  gzipBytes=len(gzip.compress(binary, compresslevel=9, mtime=0)),
                  sha256=hashlib.sha256(binary).hexdigest())
    emit(type='sample', **sample)
    return sample


def run(root, target, version, round_no, cache, jobs, edit):
    # Both releases require their shipped standard library sysroot.
    # Keep it and the OS page cache. Give each clean build a fresh
    # compiler cache, including its own ThinLTO partition.
    if edit:
        (root / 'build').mkdir(exist_ok=True)
    source = (tempfile.TemporaryDirectory(prefix='edit-', dir=root / 'build')
              if edit else nullcontext(root))
    with source as work, tempfile.TemporaryDirectory(prefix='compiler-', dir=cache) as empty:
        inputs, scratch = Path(work), Path(empty)
        if edit:
            for rel in ['.blood-version', 'package.blood', 'bindings/wasm/helpers.c']:
                (inputs / rel).parent.mkdir(exist_ok=True, parents=True)
                shutil.copyfile(root / rel, inputs / rel)
            shutil.copytree(root / 'src', inputs / 'src')
        wasm = target == 'wasm'
        cmd = [str(root / '.tools/blood'), 'build', 'mdbase' if wasm else 'mdbase.main']
        if wasm:
            cmd += ['--target', 'wasm32-unknown-unknown', '--emit', 'cdylib']
        output = scratch / ('mdbase.wasm' if wasm else 'mdbase')
        cmd += ['-o', str(output)]
        env = dict(os.environ, BLOOD_JOBS=str(jobs), BLOOD_TOOLCHAIN='local',
                   BLOOD_CC=str(root / 'scripts/clang-safe'),
                   BLOOD_CACHE_DIR=str(scratch / 'objects'),
                   BLOOD_STD_STORE=str(root / '.tools/std-store'))
        info = dict(root=str(root), version=version, target=target, round=round_no, jobs=jobs)
        yield build(inputs, cmd, output, env, ORIGINAL if edit else None, mode='clean', **info)
        if edit:
            replay = inputs / 'src/replay.blood'
            data = replay.read_bytes()
            if data.count(ORIGINAL) != 1:
                raise SystemExit('expected one editable diagnostic in replay.blood')
            replay.write_bytes(data.replace(ORIGINAL, EDIT))
            yield build(inputs, cmd, output, env, EDIT, mode='edit', **info)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--rounds', default=2, type=int)
    p.add_argument('--jobs', default='1',
                   help='common BLOOD_JOBS limit or comma-separated values, one per root')
    p.add_argument('--edit', action='store_true', help='also rebuild after changing one diagnostic')
    p.add_argument('--target', choices=['native', 'wasm', 'both'], default='both')
    p.add_argument('roots', nargs='+', type=Path)
    a = p.parse_args()
    try:
        limits = [int(item) for item in a.jobs.split(',')]
    except ValueError:
        p.error('jobs must be positive integers')
    if min(limits) < 1 or a.rounds < 1:
        p.error('rounds and jobs must be positive')
    if len(limits) == 1:
        limits *= len(a.roots)
    if len(limits) != len(a.roots):
        p.error('please specify a common worker limit or one per root')
    # The compiler refuses an object cache inside its own Git checkout.
    cache = Path(os.getenv('BLOOD_CACHE_DIR') or os.getenv('XDG_CACHE_HOME') or Path.home() / '.cache').resolve()
    cache.mkdir(exist_ok=True, parents=True)
    targets = ['native', 'wasm'] if a.target == 'both' else [a.target]
    arms = []
    for candidate, jobs in zip(a.roots, limits, strict=True):
        root = candidate.resolve()
        tool = root / '.tools/blood'
        version = (root / '.blood-version').read_text().strip()
        info = subprocess.check_output(
            [str(tool), '--version'], cwd=root,
            env=dict(os.environ, BLOOD_TOOLCHAIN='local'), text=True).strip()
        if info.split()[:2] != ['blood', version]:
            raise SystemExit('compiler mismatch: ' + version + ' vs ' + info)
        if not (root / 'scripts/clang-safe').is_file():
            raise SystemExit('missing compiler wrapper for ' + str(root))
        arms.append((root, version, jobs))
    samples = []
    for i in range(a.rounds):
        for target in targets:
            for root, version, jobs in arms[::1 if i % 2 == 0 else -1]:
                samples.extend(run(root, target, version, i + 1, cache, jobs, a.edit))
    for target in targets:
        for root, version, jobs in dict.fromkeys(arms):
            for mode in ['clean', 'edit'] if a.edit else ['clean']:
                rows = [s for s in samples if s['root'] == str(root)
                        and s['target'] == target and s['mode'] == mode and s['jobs'] == jobs]
                median = {k: statistics.median(s[k] for s in rows)
                          for k in ('seconds', 'cpuSeconds', 'bytes', 'gzipBytes')}
                emit(type='median', mode=mode, jobs=jobs, root=str(root),
                     target=target, version=version,
                     differentInputs=len({s['sourceSha256'] for s in rows}),
                     differentOutputs=len({s['sha256'] for s in rows}), **median)


if __name__ == '__main__':
    main()
