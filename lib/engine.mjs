import { loadReplay } from './wasm.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true });

// Never round trip a large integer through Number when saving a collection.
export function parse(text) {
  // JSON.parse with a reviver allocates source contexts for every value.
  // Every unsafe integer has at least sixteen digits and ends at a token
  // boundary. False positives inside strings only take the slower path.
  if (typeof text==='string' && !/(?:^|[\s[:,])-?\d{16,}(?=$|[\s,\]}])/.test(text)) return JSON.parse(text);
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || Number.isSafeInteger(value)) return value;
    if (!context?.source) throw new RangeError('This host cannot read a large integer losslessly');
    return /^-?\d+$/.test(context.source) ? BigInt(context.source) : value;
  });
}

export function stringify(input, space) { return encode(input,space,false); }

// An engine reply has already passed through parse(). Bare large integers
// are bigint, so remaining wide integral numbers came from floating tokens.
// This only applies to trusted engine output. Never use it to encode requests.
export function formatReply(input, space) { return encode(input,space,true); }
function encode(input, space, response) {
  // Only history operations admit unsigned counters. Other requests retain
  // the signed limit, including record properties also named "size".
  const action=input?.action;
  const unsigned=response || (typeof action==='string' && (action.startsWith('history_') ||
    ['replica_open','submit','receive','append'].includes(action))) || input?.op==='replica' || input?.op==='replica_transfers' || input?.op==='backup_changes' || input?.format==='mdbase-blood/replica/1' || input?.op==='history_log' || input?.op==='record_history' || input?.op==='record_writes' || input?.format==='mdbase-blood/record-history/1';
  const max=unsigned?18446744073709551615n:9223372036854775807n;
  return JSON.stringify(input, (key, value) => {
    if (typeof value === 'bigint') {
      if (typeof JSON.rawJSON !== 'function') throw new RangeError('This host cannot encode a bigint losslessly');
      if (value < -9223372036854775808n || value > max) throw new RangeError(unsigned?'Expected a 64-bit integer':'Expected a signed 64-bit integer');
      return JSON.rawJSON(String(value));
    }
    if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
      if (response && Number.isFinite(value) && typeof JSON.rawJSON==='function') {
        const n=String(value);
        return JSON.rawJSON(n.includes('e')?n:n+'.0');
      }
      throw new RangeError('Unsafe number in ' + key + '. Pass a bigint for exact integers.');
    }
    return value;
  }, space);
}

// Both engines deliberately share the very same operation envelope.
export function createEngine(replay) {
  function batch(operations) {
    const input = operations.map(op => stringify(op)).join('\n') + '\n';
    const reply = parse(decoder.decode(replay(input)));
    if (reply.rejected || reply.entries !== operations.length || reply.results.length !== operations.length) {
      throw new Error('Replay rejected an operation', { cause: reply });
    }
    return reply.results;
  }
  return Object.assign(operation => batch([operation])[0], { batch, replay });
}

export async function wasmEngine(bytes) {
  return createEngine(await loadReplay(bytes));
}

