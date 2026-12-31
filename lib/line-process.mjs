import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// A failed or closed process rejects every outstanding request. Never
// retry a message automatically, as the child may have committed a write.
export function openLineProcess(executable,args,env) {
  const child = spawn(executable instanceof URL ? fileURLToPath(executable) : executable, args, {env});
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity});
  let error, stderr = '';
  const pending = [];
  const fail = reason => {
    error ??= reason;
    for (const waiter of pending.splice(0)) waiter.reject(error);
  };
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  child.on('error', fail);
  child.stdin.on('error', fail);
  lines.on('error', fail);
  lines.on('line', text => {
    const waiter = pending.shift();
    if (!waiter) fail(new Error('Unsolicited reply from Blood session'));
    else waiter.resolve(text);
  });
  const finished = new Promise(resolve => child.once('close', (code, signal) => {
    fail(new Error('Blood session exited with ' + (signal || code) + '\n' + stderr));
    resolve();
  }));
  return {
    receive() {
      if (error) throw error;
      return new Promise((resolve,reject) => pending.push({resolve,reject}));
    },
    folder(parts) {
      if(error)throw error;
      const reply=this.receive();
      for(const part of parts)child.stdin.write(part);
      return reply;
    },
    command(message) {
      if (error) throw error;
      if (Buffer.byteLength(message) > 128 * 1024 * 1024) throw new RangeError('Input exceeds 128 MiB');
      const reply = this.receive();
      child.stdin.write(message + '\n');
      return reply;
    },
    close() {
      child.stdin.end();
      return finished;
    }
  };
}
