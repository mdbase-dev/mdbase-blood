"""Run upstream mdbase v0.3 cases against Blood. Never send expected answers to the engine."""
import argparse
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, date
import json
from pathlib import Path
import re
import subprocess
import sys

import yaml

ROOT = Path(__file__).resolve().parents[1]
SPEC = ROOT / '.reference/runtime/conformance/spec'
CASES = SPEC / 'tests'


# The fixture envelope uses YAML 1.2. Source files inside it stay verbatim and
# are parsed by Blood. PyYAML's default YAML 1.1 interprets dates and 'on' etc.
class Loader(yaml.CSafeLoader if hasattr(yaml, 'CSafeLoader') else yaml.SafeLoader):
    pass


Loader.yaml_implicit_resolvers = {
    k: [(tag, r) for tag, r in vals if tag.rsplit(':', 1)[-1] not in ('bool', 'timestamp', 'int', 'float')]
    for k, vals in Loader.yaml_implicit_resolvers.items()
}
Loader.add_implicit_resolver('tag:yaml.org,2002:bool', re.compile(r'^(true|false)$', re.I), None)
Loader.add_implicit_resolver('tag:yaml.org,2002:int', re.compile(r'^[-+]?(0|[1-9][0-9]*)$'), None)
Loader.add_implicit_resolver('tag:yaml.org,2002:float',
    re.compile(r'^[-+]?(?:[0-9]+\.[0-9]*|\.[0-9]+|[0-9]+[Ee][-+]?[0-9]+)(?:[Ee][-+]?[0-9]+)?$'), None)


@dataclass
class Case:
    id: str
    file: str
    op: str
    setup: dict
    data: dict
    expect: dict
    status: str


def cases():
    recorded = {s.split()[0]:s.split()[1] for s in (SPEC.parent / 'spec-expectations.txt').read_text().splitlines()
                if s.strip() and not s.startswith('#')}
    for src in sorted(CASES.rglob('*.yaml')):
        doc = yaml.load(src.read_text(), Loader=Loader)
        name = str(src.relative_to(CASES))
        for i, group in enumerate(doc.get('groups', [])):
            for j, test in enumerate(group.get('tests', [])):
                key = test.get('id', f'{name}@g{i}.t{j}')
                setup = {**(group.get('setup') or {}), **(test.get('setup') or {})}
                yield Case(key, name, test['operation'], setup, test.get('input') or {},
                           test.get('expect'), recorded[key])


def request(case):
    data = dict(case.data)
    setup = dict(case.setup)
    # Fixture clocks are explicit and deterministic across both runtimes.
    if case.op in ['evaluate_cel', 'evaluate_workflow_input', 'query', 'execute_view']:
        data.setdefault('timezone', 'UTC')
        data.setdefault('clock', {}).setdefault('instant', '2026-01-01T00:00:00Z')
    if case.op in ['create', 'update', 'rename', 'delete', 'batch']:
        data.setdefault('clock', {'instant': '2026-01-01T00:00:00Z'})
        data.setdefault('seed', '00' * 32)
    return {'op':'collection', **setup, 'operations':[{'op':case.op, **data}]}


def unordered(expected, actual):
    if not expected:
        return True
    return any(matches(expected[0], a) and unordered(expected[1:], actual[:i]+actual[i+1:])
               for i, a in enumerate(actual))


def matches(expected, actual):
    if isinstance(expected, dict) and isinstance(actual, dict):
        for k, e in expected.items():
            if k == "frontmatter_changed":
                if not all(key in actual.get('frontmatter_changed', []) for key in e):
                    return False
                continue
            if k == "body_contains":
                if e not in actual.get('body', ''):
                    return False
                continue
            if k == "frontmatter_not_contains":
                if 'frontmatter' not in actual or any(f in actual['frontmatter'] for f in e):
                    return False
                continue
            if k == 'frontmatter_contains':
                for f, rule in e.items():
                    if f not in actual.get('frontmatter', {}):
                        return False
                    value = actual['frontmatter'][f]
                    if isinstance(rule, dict) and ('matches' in rule or 'format' in rule):
                        if not isinstance(value, str):
                            return False
                        if 'matches' in rule and re.search(rule['matches'], value, re.ASCII) is None:
                            return False
                        if 'format' in rule:
                            try:
                                if rule['format'] == 'date-time':
                                    if not datetime.fromisoformat(value.replace('Z','+00:00')).tzinfo or 'T' not in value:
                                        return False
                                elif rule['format'] == 'date':
                                    if date.fromisoformat(value).isoformat() != value:
                                        return False
                                else:
                                    raise AssertionError(rule)
                            except ValueError:
                                return False
                    elif not matches(rule, value):
                        return False
                continue
            key = k.removesuffix('_contain') if k in ['issues_contain', 'diagnostics_contain'] else k
            if key not in actual:
                return False
            a = actual[key]
            if key in ['issues', 'diagnostics'] and isinstance(e, list) and isinstance(a, list):
                if key == k and len(e) != len(a):
                    return False
                if not unordered(e, a):
                    return False
            elif not matches(e, a):
                return False
        return True
    if isinstance(expected, list) and isinstance(actual, list):
        return len(expected) == len(actual) and all(matches(e, a) for e, a in zip(expected, actual))
    if isinstance(expected, bool) != isinstance(actual, bool):
        return False
    return expected == actual


def evaluate(batch, backend):
    payload = ''.join(json.dumps(request(c), ensure_ascii=False, separators=(',', ':'))+'\n' for c in batch).encode()
    cmd = ['node','scripts/run-wasm.mjs'] if backend == 'wasm' else ['build/'+backend]
    proc = subprocess.run(cmd,cwd=ROOT,input=payload,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    if proc.returncode != 0:
        if len(batch) == 1:
            raise RuntimeError(f'{batch[0].id} exited {proc.returncode} {proc.stderr[:600]!r}')
        half = len(batch)//2
        return evaluate(batch[:half],backend)+evaluate(batch[half:],backend)
    results = json.loads(proc.stdout)['results']
    assert len(results) == len(batch)
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pattern', nargs='?', default='.')
    parser.add_argument('--backend',choices=['dev','mdbase','wasm','both'],default='both')
    parser.add_argument('--list',action='store_true')
    parser.add_argument('--details',type=int,default=6)
    parser.add_argument('--required',action='store_true',help='only cases marked pass by the pinned Rust runner')
    args = parser.parse_args()
    all_cases = list(cases())
    assert len(set(c.id for c in all_cases)) == len(all_cases) > 0
    chosen = [c for c in all_cases if re.search(args.pattern,c.file+' '+c.id+' '+c.op)
              and (not args.required or c.status == 'pass')]
    if not chosen:
        parser.error("no cases selected")
    if args.list:
        print(Counter(c.status for c in chosen))
        for key, n in Counter(c.op for c in chosen).most_common():
            print(key,n,dict(Counter(c.status for c in chosen if c.op == key)))
        return
    totals, passes = Counter(), Counter()
    mismatches, success = [], []
    for index in range(0, len(chosen), 100):
        batch = chosen[index:index+100]
        results = evaluate(batch, 'mdbase' if args.backend == 'both' else args.backend)
        if args.backend == 'both':
            other = evaluate(batch, 'wasm')
            for c, x, y in zip(batch, results, other):
                if not matches(x, y) or not matches(y, x):
                    raise AssertionError('native/WASM differ for '+c.id)
        for c, reply in zip(batch, results):
            actual = reply.get('results', [reply])[0]
            totals[c.op] += 1
            if matches(c.expect, actual):
                passes[c.op] += 1
                success.append(c.id)
            else:
                mismatches.append(dict(id=c.id,op=c.op,status=c.status,expected=c.expect,actual=actual))
    report = ROOT/'build'/f'spec-{args.backend}.json'
    report.write_text(json.dumps(dict(passed=success,failed=mismatches),ensure_ascii=False,indent=2)+'\n')
    for op in sorted(totals):
        print(f'{op:40} {passes[op]:3}/{totals[op]}')
    for item in mismatches[:args.details]:
        print(item['id'], item['op'], '\n  expected', str(item['expected'])[:500], '\n  actual  ', str(item['actual'])[:550])
    print(f'{args.backend} {len(success)}/{len(chosen)} passed, {len(mismatches)} failed')
    if mismatches:
        sys.exit(1)


if __name__ == '__main__':
    main()
