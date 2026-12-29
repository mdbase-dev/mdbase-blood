"""Protocol peer for upstream interop scenarios. No expected values flow into this driver."""
import re


def schema(required, **properties):
    return dict(dialect='json-schema-2020-12', value=dict(type='object', required=required.split(), properties={
        key: ({'type': value} if isinstance(value, str) else value) for key, value in properties.items()
    }))


def event_contract(name='tasknotes.task.completed', version='1.0.0'):
    return dict(kind='mdbase.contract', id=name, contract_type='event', version=version,
                data_schema=schema('task_id completed_at', task_id='string', completed_at={'type': 'string', 'format': 'date-time'}))


def action_contract(name='canvas.card.create', version='1.0.0'):
    return dict(kind='mdbase.contract', id=name, contract_type='action', version=version,
                input_schema=schema('canvas title', canvas='string', title='string'),
                output_schema=schema('card_id', card_id='string'),
                behavior={'idempotency': 'optional', 'cancellation': 'cooperative'})


def client(name, *grants):
    return dict(identity=dict(application=name, implementation=name+'.local', version='1.2.0'),
                allow={key: True for key in grants})


def problem(reply):
    return reply.get('error', {}).get('code')


def simplify(reply):
    return dict(valid=reply['valid'], error=problem(reply))


def contract_ref(ref):
    return (isinstance(ref.get('id'), str) and isinstance(ref.get('version'), str)
            and bool(re.fullmatch(r'sha256:[a-f0-9]{64}', ref.get('digest', ''))))


class Bridge:
    def __init__(self, invoke, key):
        self.invoke = invoke
        self.scope = key
        self.state = {}
        self.trace = []
        self.clients = {'registry': client('registry', 'register_contract'), 'caller': client('caller', 'invoke'),
                        'source': client('tasknotes', 'register_source', 'publish'), 'denied': client('denied')}
        self.event = event_contract()
        self.action = action_contract()
        self.value = dict(canvas='Demo.canvas', title='Demo')
        self.event_data = dict(task_id='task-1', completed_at='2026-07-28T01:30:00Z')
        self.event_req = dict(id=self.event['id'], version='^1.0.0')
        self.req = dict(id=self.action['id'], version='^1.0.0')
        self.calls = []

    def exchange(self, *commands):
        message = dict(op='bridge', scope=self.scope, state=self.state, commands=commands, clients=self.clients,
                       now='2026-07-28T02:00:00Z', capabilities=['ephemeral', 'provider_discovery'])
        out = self.invoke(message)
        self.state = out['state']
        rows = out['results']
        assert len(rows) == len(commands)
        self.trace.append(out)
        self.calls.extend(row['dispatch'] for row in rows if 'dispatch' in row)
        return rows

    def send(self, op, client, **kwargs):
        return self.exchange(dict(op=op, client=client, **kwargs))[0]

    def init(self):
        row = self.send('register_contracts', 'registry', artifacts=[self.action, self.event])
        assert row['valid'], row

    def provider(self, name, cancellation='none', idempotency='none'):
        self.clients[name] = client(name, 'register_provider', 'subscribe')
        result = self.send('register_provider', name, id=name, contract=self.req, handler_id=name+'.handler',
                           cancellation=cancellation, idempotency=idempotency)
        assert result['valid'], result
        return result['declaration']

    def subscribe(self, name, version):
        self.clients.setdefault(name, client(name, 'subscribe'))
        row = self.send('subscribe', name, id=name, contract={'id': self.event['id'], 'version': version})
        assert row['valid'], row

    def start(self, name):
        uri = name if name.startswith('urn:') else f'urn:mdbase:app:{name}:{name}.local'
        result = self.send('register_source', 'source', id='src', source=uri, contract=self.event_req)
        assert result['valid'], result
        return result['declaration']

    def publish(self, **args):
        return self.send('publish', 'source', source_id='src', **{'data': self.event_data, **args})

    def admit(self, **args):
        return self.send('admit', 'caller', **{'contract': self.req, 'input': self.value, **args})

    def dispatch(self, inv):
        row = self.send('dispatch', 'caller', invocation_id=inv['invocation_id'])
        assert row.get('dispatch'), row
        return row['dispatch']

    def complete(self, inv, status='succeeded', output=None):
        row = self.send('complete', inv['provider_client'], status=status, invocation_id=inv['invocation_id'],
                        attempt_id=inv['attempt_id'], output=output if output is not None else {'card_id': 'c1'})
        assert row.get('outcome'), row
        return row['outcome']

    def action_result(self, inv, **kwargs):
        dispatched = self.dispatch(inv)
        result = self.complete(dispatched, **kwargs)
        for key in ('request_id', 'attempt_id', 'invocation_id', 'provider', 'contract', 'handler_id', 'declaration_digest'):
            assert inv[key] == dispatched[key] == result[key]
        return result


def event_case(b, op, data):
    b.start(data.get('source', 'tasknotes'))
    if op == 'interop_event_multicast':
        for subscriber in data['subscribers']:
            b.subscribe(subscriber['id'], subscriber['version'])
    else:
        b.subscribe('listener', '^1.0.0')
    if 'contract' in data:
        assert data['contract'] == b.event['id'] and data['version'] == b.event['version']
    args = {k: v for k, v in data.items() if k in ('id', 'correlation_id', 'causation_id', 'data')}
    row = b.publish(**args)
    if not row['valid']:
        assert not b.state['events']
        return simplify(row)
    event = row['event']
    assert all(delivery['event'] == event for delivery in row['deliveries'])
    if op == 'interop_event_duplicate':
        assert row['deliveries']
        duplicate = b.publish(**args)
        assert duplicate['event'] == event
        return dict(duplicate=duplicate['duplicate'], additional_deliveries=len(duplicate['deliveries']))
    if op == 'interop_event_multicast':
        ref = b.state['sources']['src']['contract']
        schema_urn = 'urn:mdbase:contract:{id}:{version}:{digest}'.format(**ref)
        exact = (event['type'] == ref['id'] and event['mdbasecontractversion'] == ref['version']
                 and event['mdbasecontractdigest'] == ref['digest'] and event['dataschema'] == schema_urn and contract_ref(ref))
        return dict(deliveries=[d['subscription'] for d in row['deliveries']],
                    cloudevents_specversion=event['specversion'], exact_contract=exact)
    received = row['deliveries'][0]['event']
    return dict(id=received['id'], correlation_id=received['correlationid'], causation_id=received['causationid'])


def outcome(row):
    return dict(status=row['status'], error=problem(row))


def action_case(b, op, data):
    if op == 'interop_action_invoke':
        for name in data['providers']:
            b.provider(name)
        row = b.admit(contract=data['contract'], requested_provider=data.get('requested_provider'), input=data.get('value', b.value))
        if not row['valid']:
            assert not b.state['invocations']
            return simplify(row)
        got = b.action_result(row['invocation'])
        ids = {k: bool(got[k]) for k in ['request_id', 'invocation_id', 'attempt_id', 'outcome_id']}
        assert len({got[k] for k in ids}) == 4
        return dict(status=got['status'], provider=got['provider']['application'], exact_contract=contract_ref(got['contract']), **ids)
    if op == 'interop_action_pin_then_register':
        b.provider(data['initial_provider'])
        inv = b.admit()['invocation']
        b.provider(data['added_provider'])
        got = b.action_result(inv)
        return dict(admitted_provider=inv['provider']['application'], outcome_provider=got['provider']['application'])
    if op == 'interop_action_cancellation':
        results = {}
        for name, mode in [('unsupported', 'none'), ('cooperative', 'cooperative')]:
            b.provider(name, cancellation=mode)
            inv = b.dispatch(b.admit(requested_provider=name)['invocation'])
            reply = b.send('cancel', 'caller', invocation_id=inv['invocation_id'])
            if reply.get('cancel'):
                assert reply['cancel']['attempt_id'] == inv['attempt_id']
                results[name] = b.complete(inv, 'cancelled')['status']
            else:
                results[name] = problem(reply)
        return results
    b.provider('canvas', idempotency=data.get('idempotency', 'none'))
    if op == 'interop_action_invalid_output':
        return outcome(b.action_result(b.admit()['invocation'], output={'card_id': 123}))
    if op == 'interop_action_failures':
        return {k: outcome(b.action_result(b.admit()['invocation'], status=k)) for k in ('rejected','failed')}
    if op == 'interop_action_duplicate':
        args = dict(request_id='req_retry', idempotency_key='customer_operation')
        first = b.action_result(b.admit(**args)['invocation'])
        retry = b.admit(**args)['invocation']
        second = retry.get('outcome') or b.action_result(retry)
        return dict(handler_calls=len(b.calls), same_outcome=first == second)
    if op == 'interop_action_indeterminate':
        inv = b.dispatch(b.admit()['invocation'])
        return outcome(b.send('abandon', 'caller', invocation_id=inv['invocation_id'])['outcome'])
    raise AssertionError(op)


def scenario(b, op, data):
    b.init()
    if op.startswith('interop_event_'):
        return event_case(b, op, data)
    if op.startswith('interop_action_'):
        return action_case(b, op, data)
    if op == 'interop_authorization':
        b.provider('canvas')
        b.start('tasknotes')
        return dict(publish=problem(b.send('publish', 'denied', source_id='src', data=b.event_data)),
                    subscribe=problem(b.send('subscribe', 'denied', contract=b.event_req, id='unauthorized')),
                    provider_registration=problem(b.send('register_provider', 'denied', contract=b.req, handler_id='untrusted', id='denied')),
                    invocation=problem(b.send('admit', 'denied', contract=b.req, input=b.value)))
    if op == 'interop_contract_conflict':
        before = b.state
        conflict = {**b.event, 'data_schema': schema('name', name='string')}
        row = b.send('register_contracts', 'registry', artifacts=[action_contract('new.action'), conflict])
        return dict(**simplify(row), atomic=b.state == before)
    if op == 'interop_client_dispose':
        b.provider('plugin')
        b.subscribe('plugin', '^1.0.0')
        assert b.state['subscribers'] and b.state['providers']
        b.send('dispose', 'plugin')
        return dict(subscriptions=len(b.state['subscribers']), providers=len(b.state['providers']), new_invocation=problem(b.admit()))
    if op == 'interop_transport_requirement':
        assert data['binding'] == 'ephemeral'
        return simplify(b.send('check', 'caller', requires=[data['required']]))
    raise AssertionError(op)


def run_interop(case, invoke):
    peer = Bridge(invoke, case.id)
    result = scenario(peer, case.op, case.data)
    return {'results': [result], 'trace': peer.trace}

