"""Drive pack scenarios with public assess and apply requests and actual file changes."""
import hashlib
import re

import yaml


def revision(s):
    return 'sha256:' + hashlib.sha256(s.encode()).hexdigest()


def run_pack(case, invoke, read_assets, loader):
    data = case.data
    files = dict(case.setup.get('files', {}))
    trace = []

    def run(path, apply, options):
        assets = read_assets({'path': path})
        if options.get('corrupt_digest'):
            assets[path], n = re.subn(r'sha256:([0-9a-f])', lambda m: 'sha256:' + ('0' if m[1] != '0' else '1'),
                                      assets[path], count=1)
            assert n == 1
        manifest = yaml.load(assets[path], Loader=loader)
        targets = [r['target'] for r in manifest['resources']]
        args = {'pack': path, 'assets': assets, 'installed_by': 'dev.mdbase.conformance'}
        if options.get('adopt_conflicts'):
            args['adopt'] = {t: revision(files[t]) for t in targets if t in files}

        def execute(operation):
            result = invoke({'op': 'collection', **case.setup, 'files': files, 'operations': [operation]})
            trace.append(result)
            row = result['results'][0]
            if operation['op'] == 'assess_type_pack' or not row.get('valid'):
                assert not result['changes'], case.id
            else:
                for target, text in result['changes'].items():
                    assert target == 'mdbase.lock.yaml' or target in targets, (case.id, target)
                    if text is None:
                        files.pop(target, None)
                    else:
                        files[target] = text
            return row

        plan = execute({'op': 'assess_type_pack', **args})
        if not apply or not plan.get('valid'):
            return plan, targets
        if (name := options.get('mutate_after_assess')):
            files[name] = files.get(name, '') + '\nConcurrent edit.\n'
        applied = execute({'op': 'apply_type_pack', **args, 'assessment_digest': plan['assessment_digest']})
        if applied['valid']:
            assert applied['assessment_digest'] == plan['assessment_digest']
            assert applied['resources'] == plan['resources']
            if plan['status'] == 'current' and set(plan['actions']) <= {'unchanged', 'preserve'}:
                assert not trace[-1]['changes'], case.id
        return applied, targets

    for step in data.get('history', []):
        if 'apply' in step:
            result, _ = run(step['apply'], True, {})
            assert result.get('valid'), (case.id, result)
        elif 'write' in step:
            files[step['write']['path']] = step['write']['content']
        elif 'replace' in step:
            edit = step['replace']
            current = files[edit['path']]
            assert current.count(edit['old']) == 1
            files[edit['path']] = current.replace(edit['old'], edit['new'], 1)
        else:
            raise AssertionError(step)
    if (name := data.get('install_then_modify')):
        result, _ = run(data['pack'], True, {})
        assert result.get('valid'), (case.id, result)
        files[name] += '\nUser edit.\n'

    before = dict(files)
    runs = []
    for _ in range(data.get('repeat', 1)):
        row, targets = run(data['pack'], case.op == 'apply_type_pack', data)
        if not row.get('valid'):
            out = dict(row, targets_exist=[t in files for t in targets])
            break
        if case.op == 'assess_type_pack':
            out = row
            break
        runs.append(row)
    else:
        present = {t: files[t] for t in targets if t in files}
        lock = yaml.load(files['mdbase.lock.yaml'], Loader=loader)
        origins = {r['target']: r.get('origin_digest', 'absent') for p in lock['packs'] for r in p['resources']}
        fields = {}
        for target, text in present.items():
            if target.endswith('.md'):
                front = re.split(r'^---\s*$', text, flags=re.M, maxsplit=2)
                if len(front) == 3:
                    fields[target] = yaml.load(front[1], Loader=loader)
        out = dict(valid=True, runs=runs, resources=runs[0]['resources'], lock_exists='mdbase.lock.yaml' in files,
                   implementations=row['implementations'], targets_exist=[t in files for t in targets],
                   target_unchanged=[t for t in targets if files.get(t) == before.get(t)],
                   targets=present, target_fields=fields, origins=origins)
    return {'results': [out], 'trace': trace}


def check_pack_field(key, expected, actual, root, matches):
    if key == 'target_matches_source':
        return all(actual['targets'].get(t) == (root / p).read_bytes().decode() for t, p in expected.items())
    if key == 'lock_origin':
        return all(actual['origins'].get(t) == ('absent' if p == 'absent' else revision((root / p).read_bytes().decode()))
                   for t, p in expected.items())
    if key == 'target_body_contains':
        return all(all(s in actual['targets'][t].split('\n---\n', 1)[-1] for s in strings)
                   for t, strings in expected.items())
    if key == 'target_frontmatter':
        for t, pointers in expected.items():
            for pointer, expected_value in pointers.items():
                value = actual['target_fields'][t]
                for name in pointer[1:].split('/'):
                    name = name.replace('~1', '/').replace('~0', '~')
                    if isinstance(value, list):
                        value = value[int(name)]
                    elif isinstance(value, dict) and name in value:
                        value = value[name]
                    else:
                        return False
                if not matches(expected_value, value):
                    return False
        return True
    raise AssertionError(key)

