// The standalone binary owns the lock, SQLite connection, scanner,
// journal and session. This adapter only translates the package framing.
import {parse,stringify} from './engine.mjs';
import {hostEnvironment} from './host-env.mjs';
import {openLineProcess} from './line-process.mjs';

export async function openLibraryProcess(root, init, options = {}) {
  const input = message => Object.assign(new Error(message), {code:'invalid_input'});
  if (typeof root !== 'string' || !root || root.includes('\0')) throw input('Expected a collection directory');
  const args = ['-C',root,'serve','--apply'];
  const setting = (name,value) => {
    if (value === undefined) return;
    if (typeof value !== 'string' || value.includes('\0')) throw input('Invalid value for '+name);
    args.push(name,value);
  };
  if (init !== undefined && init !== null) {
    const layout={...init};
    // Mirror Node's detected default for Node callers only. Blood-only
    // applications pass an explicit timezone or default to UTC.
    layout.timezone??=Intl.DateTimeFormat().resolvedOptions().timeZone??'UTC';
    setting('--init',stringify(layout));
  }
  setting('--state-dir',options.stateDir);
  setting('--state-journal',options.stateJournal);
  setting('--commit-mode',options.commitMode);
  setting('--timezone',options.timezone);
  setting('--write-check',options.writeCheck);
  if (options.constrained) args.push('--constrained');
  if (options.takeOver === true) args.push('--take-over');
  const transport = openLineProcess(new URL('../build/mdbase-local',import.meta.url),args,hostEnvironment(options.threads));
  try {
    const ready = parse(await transport.receive());
    if (ready.error) throw new Error(ready.error.message,{cause:ready});
    if (typeof ready.ok !== 'string') throw new Error('Invalid startup reply from mdbase-local');
  } catch(error) {
    await transport.close();
    if (error.code === 'ENOENT') {
      throw Object.assign(new Error('Missing mdbase-local binary'),{code:'unavailable',help:'Run make native-library to build the standalone host.'});
    }
    throw error;
  }
  return {
    async call(name,input) { return parse(await transport.command(stringify({name,input}))); },
    close() { return transport.close(); },
  };
}
