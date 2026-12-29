import { DatabaseSync } from 'node:sqlite';
import { parse, stringify } from './engine.mjs';

// A single state document per deployment. SQLite serializes the transition,
// not provider I/O. Dispatch only after step() or atomic() has returned.
export class RuntimeStore {
  #db;
  #scope;
  #engine;
  #load;
  #save;

  constructor(file, engine, scope) {
    if (!scope || typeof scope !== 'string') throw new TypeError('A deployment scope is required');
    this.#engine = engine;
    this.#scope = scope;
    this.#db = new DatabaseSync(file);
    try {
      this.#db.exec('PRAGMA busy_timeout = 30000; PRAGMA synchronous = FULL');
      this.#db.exec('CREATE TABLE IF NOT EXISTS mdbase_state (scope TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT');
      this.#load = this.#db.prepare('SELECT body FROM mdbase_state WHERE scope = ?');
      this.#save = this.#db.prepare('INSERT INTO mdbase_state(scope,body) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET body = excluded.body');
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  snapshot() {
    return parse(this.#load.get(this.#scope)?.body ?? '{}');
  }

  atomic(context, operation) {
    this.#db.exec('BEGIN IMMEDIATE');
    let active = true;
    try {
      const apply = command => {
        if (!active) throw new Error('Expired transaction');
        const input = { ...context, op: 'runtime', scope: this.#scope, state: this.snapshot(), command };
        const { state, ...result } = this.#engine(input);
        if (result.valid) this.#save.run(this.#scope, stringify(state));
        return result;
      };
      const result = operation(apply);
      if (typeof result?.then === 'function') throw new TypeError('Runtime transactions must be synchronous');
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    } finally {
      active = false;
    }
  }

  step(context, command) {
    return this.atomic(context, apply => apply(command));
  }

  close() {
    this.#db.close();
  }
}

