#!/usr/bin/env python3
"""Compare release builds with empty compiler caches in alternating order.

Each argument is a source root with a pinned .tools/blood. One source root can
be used twice to measure variability. Keep the original source tree unchanged.
"""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import resource
import statistics
import subprocess
import tempfile
import time

def emit(**fields):
    print(json.dumps(fields, separators=(',', ':')), flush=True)

def run(root, target, version, round_no, cache):
    cc = root / 'scripts/clang-safe'
    tool = root / '.tools/blood'
    wasm = target == 'wasm'
    # The checkout, compiler installation, source dependencies and OS page
    # cache stay in place. The shipped std-store is a required sysroot.
    # Each process gets a fresh output and empty compiler cache. Setup
    # and compression both fall outside the timer.
    with tempfile.TemporaryDirectory(prefix='compiler-', dir=cache) as empty:
        scratch = Path(empty)
        cmd = [str(tool),'build','mdbase' if wasm else 'mdbase.main']
        if wasm:
            cmd += ['--target','wasm32-unknown-unknown','--emit','cdylib']
        output = scratch / ('mdbase.wasm' if wasm else 'mdbase')
        cmd += ['-o',str(output)]
        env = dict(os.environ, BLOOD_JOBS='1', BLOOD_TOOLCHAIN='local',
                   BLOOD_CC=str(cc), BLOOD_CACHE_DIR=str(scratch/'objects'),
                   BLOOD_STD_STORE=str(root/'.tools/std-store'))
        load = os.getloadavg()
        before = resource.getrusage(resource.RUSAGE_CHILDREN)
        start = time.monotonic()
        child = subprocess.run(cmd, cwd=root, env=env, capture_output=True)
        wall = time.monotonic()-start
        after = resource.getrusage(resource.RUSAGE_CHILDREN)
        end_load = os.getloadavg()
        if child.returncode:
            raise SystemExit((child.stdout+child.stderr).decode(errors='replace')[-8192:])
        if not any((scratch/'objects').iterdir()):
            raise SystemExit('object cache path unused by compiler')
        binary = output.read_bytes()
        if wasm and not binary.startswith(b'\0asm'):
            raise SystemExit('missing Wasm header')
        if not wasm and (not binary or not os.access(output, os.X_OK)):
            raise SystemExit('missing native executable')
        user = after.ru_utime-before.ru_utime
        system = after.ru_stime-before.ru_stime
        sample = dict(root=str(root),version=version,target=target,round=round_no,
                      startLoad=load,endLoad=end_load,seconds=round(wall,3),
                      cpuSeconds=round(user+system,3),bytes=len(binary),
                      gzipBytes=len(gzip.compress(binary,compresslevel=9,mtime=0)),
                      sha256=hashlib.sha256(binary).hexdigest())
        emit(type='sample', **sample)
        return sample

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--rounds',default=2,type=int)
    p.add_argument('--target',choices=['native','wasm','both'],default='both')
    p.add_argument('roots',nargs='+',type=Path)
    a = p.parse_args()
    if a.rounds < 1:
        p.error('at least one round is required')
    cache = Path(os.environ.get('BLOOD_CACHE_DIR','build')).resolve()
    cache.mkdir(exist_ok=True, parents=True)
    targets = ['native','wasm'] if a.target=='both' else [a.target]
    arms = []
    for candidate in a.roots:
        root = candidate.resolve()
        tool = root/'.tools/blood'
        version = (root/'.blood-version').read_text().strip()
        info = subprocess.check_output([str(tool),'--version'],cwd=root,
            env=dict(os.environ,BLOOD_TOOLCHAIN='local'),text=True).strip()
        if version not in info.split():
            raise SystemExit('compiler mismatch: '+version+' vs '+info)
        if not (root/'scripts/clang-safe').is_file():
            raise SystemExit('missing compiler wrapper for '+str(root))
        arms.append((root, version))
    samples = []
    for i in range(a.rounds):
        for target in targets:
            for root,version in arms[::1 if i%2==0 else -1]:
                samples.append(run(root,target,version,i+1,cache))
    for target in targets:
        for root,version in dict.fromkeys(arms):
            rows = [s for s in samples if s['root']==str(root) and s['target']==target]
            median = {k:statistics.median(s[k] for s in rows)
                      for k in ('seconds','cpuSeconds','bytes','gzipBytes')}
            emit(type='median',root=str(root),target=target,version=version,
                 differentOutputs=len({s['sha256'] for s in rows}), **median)

if __name__ == '__main__':
    main()
