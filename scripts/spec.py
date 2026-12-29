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
from pack_cases import run_pack, check_pack_field
from interop_cases import run_interop

ROOT = Path(__file__).resolve().parents[1]
VENDORED = ROOT / '.reference/runtime/conformance/spec'
SPEC = VENDORED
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
    after: dict | None


def cases():
    recorded = {s.split()[0]:s.split()[1] for s in (SPEC.parent / 'spec-expectations.txt').read_text().splitlines()
                if s.strip() and not s.startswith('#')} if SPEC == VENDORED else None
    for src in sorted(CASES.rglob('*.yaml')):
        doc = yaml.load(src.read_text(), Loader=Loader)
        name = str(src.relative_to(CASES))
        for i, group in enumerate(doc.get('groups', [])):
            for j, test in enumerate(group.get('tests', [])):
                key = test.get('id', f'{name}@g{i}.t{j}')
                setup = {**(group.get('setup') or {}), **(test.get('setup') or {})}
                yield Case(key, name, test['operation'], setup, test.get('input') or {},
                           test.get('expect'), recorded[key] if recorded is not None else 'standalone', test.get('verify_after'))


def artifact_inputs(data):
    """Read files for the host boundary. All artifact parsing stays in Blood."""
    resources = {}
    paths = set()
    patterns = list(data.get('paths', []))
    patterns.extend(data[k] for k in ('path','type','contract','schema','record')
                    if isinstance(data.get(k), str))
    for pattern in patterns:
        files = sorted(p for p in SPEC.glob(pattern) if p.is_file())
        if not files:
            raise FileNotFoundError(pattern)
        for path in files:
            paths.add(path)
            if path.name == 'mdbase-pack.yaml':
                paths.update(p for p in path.parent.rglob('*') if p.is_file())
            for parent in path.parents:
                if parent == SPEC:
                    break
                if parent.name in ('_types','_contracts'):
                    paths.update((parent.parent/'schemas').rglob('*.json'))
                    break
    for path in sorted(paths):
        name = path.resolve().relative_to(SPEC.resolve()).as_posix()
        resources[name] = path.read_bytes().decode('utf-8')
    return resources


def request(case):
    data = dict(case.data)
    setup = dict(case.setup)
    if case.op == 'migrate_type':
        # Supply the legacy collection and public contract. Do not read the
        # fixture's proposed v0.3 type, config, or expected migration report.
        folder = SPEC / setup['source_collection']
        data['source'] = Path(data['source']).relative_to(folder.name).as_posix()
        data['task_contract'] = (ROOT / 'profiles/tasknotes.task.md').read_text()
        setup = {'files': {f.relative_to(folder).as_posix(): f.read_bytes().decode()
                           for f in sorted(folder.rglob('*')) if f.is_file()}}
    if case.op.startswith('data_contract_') or case.op in (
            'inspect_yaml', 'json_document_valid', 'json_schema_meta_validate',
            'json_document_schema_validate', 'yaml_document_schema_validate',
            'markdown_frontmatter_schema_validate', 'embedded_json_schema_validate',
            'type_pack_resources_validate'):
        data['assets'] = artifact_inputs(data)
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


def has_pointer(data, ptr):
    if not ptr:
        return True
    if not ptr.startswith('/'):
        return False
    for key in ptr[1:].split('/'):
        key = key.replace('~1', '/').replace('~0', '~')
        if isinstance(data, list) and key.isdigit() and int(key) < len(data):
            data = data[int(key)]
        elif isinstance(data, dict) and key in data:
            data = data[key]
        else:
            return False
    return True


def matches(expected, actual):
    if isinstance(expected, dict) and isinstance(actual, dict):
        for k, e in expected.items():
            if k in ("target_matches_source", "lock_origin", "target_body_contains", "target_frontmatter"):
                if "targets" not in actual or not check_pack_field(k, e, actual, SPEC, matches):
                    return False
                continue
            if k in ("has", "not_has") and "documents" in actual:
                docs = actual["documents"]
                if not docs or not actual["valid"] or not all(has_pointer(x, ptr) == (k == "has")
                                                              for x in docs for ptr in e):
                    return False
                continue
            if k == "report_contains":
                if not actual.get("valid") or "report" not in actual:
                    return False
                for part, subset in e.items():
                    found = actual['report'].get(part)
                    if part == "mappings":
                        if not isinstance(found, list) or not unordered(subset, found):
                            return False
                    elif not matches(subset, found):
                        return False
                continue
            if k == "error_contains":
                if e not in str(actual.get('error','')):
                    return False
                continue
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
    results, pending = [], []
    for c in batch:
        if c.op.startswith('runtime_'):
            if pending:
                results.extend(execute(pending, backend))
                pending = []
            payload = json.dumps(dict(op=c.op, data=c.data), ensure_ascii=False).encode()
            scenario = subprocess.run(['node','--no-warnings','scripts/runtime-cases.mjs',backend],
                                      cwd=ROOT, input=payload, stdout=subprocess.PIPE)
            if scenario.returncode:
                raise RuntimeError('runtime scenario failed: ' + c.id)
            results.append(json.loads(scenario.stdout))
        elif c.op.startswith('interop_') or c.op in ('assess_type_pack','apply_type_pack'):
            if pending:
                results.extend(execute(pending, backend))
                pending = []
            def invoke(entry):
                return execute([(c.id, entry)], backend)[0]
            if c.op.startswith('interop_'):
                results.append(run_interop(c, invoke))
            else:
                results.append(run_pack(c, invoke, artifact_inputs, Loader))
        else:
            pending.append((c.id, request(c)))
    results.extend(execute(pending, backend) if pending else [])
    assert len(results) == len(batch)
    # Check read-after-write both within the same snapshot and after
    # reconstructing it from the actual staged bytes (including tombstones).
    followups = []
    for c, reply in zip(batch, results):
        if not c.after:
            continue
        original = request(c)
        read = {'op': c.after['operation'], **c.after.get('input', {})}
        files = dict(original.get('files', {}))
        for path, value in reply['changes'].items():
            if value is None:
                del files[path]
            else:
                files[path] = value
        followups.extend([
            (c.id, {**original, 'operations': original['operations'] + [read]}),
            (c.id, {**original, 'files': files, 'operations': [read]}),
        ])
    if followups:
        pending_results = iter(execute(followups, backend))
        for c, reply in zip(batch, results):
            if c.after:
                same, reopened = next(pending_results), next(pending_results)
                assert same['changes'] == reply['changes'] and not reopened['changes'], c.id
                assert same['results'][1:] == reopened['results'], c.id
                reply['verify_after'] = reopened['results'][0]
    return results


def execute(batch, backend):
    payload = ''.join(json.dumps(entry, ensure_ascii=False, separators=(',', ':'))+'\n' for _, entry in batch).encode()
    cmd = ['node','scripts/run-wasm.mjs'] if backend == 'wasm' else ['build/'+backend]
    proc = subprocess.run(cmd,cwd=ROOT,input=payload,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    if proc.returncode != 0:
        if len(batch) == 1:
            raise RuntimeError(f'{batch[0][0]} exited {proc.returncode} {proc.stderr[:600]!r}')
        half = len(batch)//2
        return execute(batch[:half],backend)+execute(batch[half:],backend)
    results = json.loads(proc.stdout)['results']
    assert len(results) == len(batch)
    return results


def main():
    global SPEC, CASES
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pattern', nargs='?', default='.')
    parser.add_argument('--backend',choices=['dev','mdbase','wasm','both'],default='both')
    parser.add_argument('--list',action='store_true')
    parser.add_argument('--details',type=int,default=6)
    parser.add_argument('--required',action='store_true',help='only cases marked pass by the pinned Rust runner')
    parser.add_argument('--spec',type=Path,help='directory containing the standalone specification with tests/v0.3')
    args = parser.parse_args()
    if args.spec:
        if args.required:
            parser.error('--required applies to the Connect suite only')
        SPEC = args.spec.resolve()
        CASES = SPEC / 'tests/v0.3'
        if not (CASES / 'manifest.yaml').is_file():
            parser.error('Missing tests/v0.3/manifest.yaml')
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
                if json.dumps(x, ensure_ascii=False) != json.dumps(y, ensure_ascii=False):
                    raise AssertionError('native/WASM differ for '+c.id)
        for c, reply in zip(batch, results):
            actual = reply.get('results', [reply])[0]
            totals[c.op] += 1
            if c.after and not matches(c.after['expect'], reply['verify_after']):
                mismatches.append(dict(id=c.id,op='verify_after',status=c.status,
                                       expected=c.after['expect'],actual=reply['verify_after']))
            elif matches(c.expect, actual):
                passes[c.op] += 1
                success.append(c.id)
            else:
                mismatches.append(dict(id=c.id,op=c.op,status=c.status,expected=c.expect,actual=actual))
    report = ROOT/'build'/('spec-' + ('standalone-' if args.spec else '') + args.backend + '.json')
    report.write_text(json.dumps(dict(passed=success,failed=mismatches),ensure_ascii=False,indent=2)+'\n')
    for op in sorted(totals):
        print(f'{op:40} {passes[op]:3}/{totals[op]}')
    for item in mismatches[:args.details]:
        print(item['id'], item['op'], '\n  expected', str(item['expected'])[:500], '\n  actual  ', str(item['actual'])[:550])
    print(sum(bool(c.after) for c in chosen), 'verify_after reads on staged and reopened snapshots')
    print(f'{args.backend} {len(success)}/{len(chosen)} passed, {len(mismatches)} failed')
    if mismatches:
        sys.exit(1)


if __name__ == '__main__':
    main()
