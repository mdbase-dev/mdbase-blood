/** Pass @mdbase-dev/sdk/thin-client. The returned client keeps its SDK type. */
export interface StdioOptions {
  /** Enable mutations in this process. By default it only serves reads. */
  apply?:boolean;
  /** Path to mdbase-data, defaulting to the adjacent build. */
  binary?:string;
  /** Linux host thread budget. Inherits BLOOD_THREADS when omitted. */
  threads?:1|2|4;
  /** Full byte checks by default. Linux events assume local writes under this root. */
  writeCheck?:'folder'|'events';
  /** Requires apply. Persist WAL (same-machine storage only) or rollback journaling. */
  stateJournal?:'wal'|'delete';
  /** Opt into a SQLite commit decision for single same-path edits. */
  commitMode?:'journal'|'sqlite';
  /** Location of the local profile used for the daemon ownership check. */
  stateDir?:string;
  signal?:AbortSignal;
  app?:{name:string;version:string};
  timezone?:string;
}
export interface StdioFolder<Client> {
  readonly client:Client;
  /** Rescan the folder and publish changes to live readers. */
  refresh():Client extends {getStatus():infer R}?R:Promise<unknown>;
  /** Ends the SDK connection and waits for release of the folder lease. */
  close():Promise<void>;
  [Symbol.asyncDispose]():Promise<void>;
}
export function openStdioFolder<Options,Client>(
  sdk:{connect:(options:Options)=>Promise<Client>;framedPort:unknown;inProcessConnector:unknown;mdbaseError:unknown},
  folder:string,options?:StdioOptions
):Promise<StdioFolder<Client>>;
