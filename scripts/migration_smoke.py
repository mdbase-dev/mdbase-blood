"""Exercise the migration result as a new collection, independently of the upstream expectations."""
from spec import cases, request, execute


def run(backend):
    case = next(c for c in cases() if c.op == "migrate_type")
    source = request(case)
    first = execute([(case.id, source)], backend)[0]
    assert not first['changes']
    proposed = first['results'][0]
    assert proposed['valid'], proposed['report']
    files = proposed['proposal']
    assert files.keys() == {'mdbase.yaml', '_types/task.md', '_contracts/tasknotes.task.md'}
    path = 'TaskNotes/Tasks/Learn Blood.md'
    clock = {'instant': '2026-12-01T05:00:00Z'}
    seed = '0a' * 32
    operations = [
        {'op': 'load_types'},
        {'op': 'create', 'path': path, 'type': 'task', 'clock': clock, 'seed': seed,
         'frontmatter': {'type': 'task', 'title': 'Learn Blood', 'status': 'open'}},
        {'op': 'get_contract_view', 'path': path, 'contract': 'tasknotes.task', 'version': '^0.2.0'},
        {'op': 'update', 'path': path, 'patch': {'status': 'done'}, 'seed': seed,
         'clock': {'instant': '2026-12-02T09:30:00Z'}},
        {'op': 'validate', 'path': path},
        {'op': 'get_contract_view', 'path': path, 'contract': 'tasknotes.task'},
    ]
    out = execute([('task-demo', dict(op='collection', files=files, operations=operations))], backend)[0]
    load, create, read, update, validation, completed = out['results']
    assert load['valid'] and load['types'] == ['task']
    assert create['valid'] and update['valid'] and validation['valid'], out['results']
    assert set(out['changes']) == {path}
    assert read['view']['priority'] == 'normal' and 'priority' not in create['frontmatter']
    assert read['view']['status'] == 'open' and completed['view']['status'] == 'done'
    assert completed['view']['dateCreated'] == '2026-12-01T05:00:00.000Z'
    assert completed['view']['dateModified'] == '2026-12-02T09:30:00.000Z'
    return first, out


if __name__ == '__main__':
    assert run('mdbase') == run('wasm')
    print('TaskNotes dry run, load, create, update, validation and contract projection agree')

