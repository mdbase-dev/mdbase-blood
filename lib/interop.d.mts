import type {Engine, Fields, Value, Diagnostic} from './index.mjs';

export * from './profile.mjs';
export class InteropError extends Error {
  constructor(code:string,message?:string,details?:unknown);
  readonly details?: unknown;
  toPortableError(retryable?:boolean):{code:string;message:string;details?:unknown;retryable?:boolean};
  constructor(error: Diagnostic);
  readonly code: string;
  readonly detail: Diagnostic;
}
export interface Identity {
  application: string;
  implementation: string;
  version: string;
  instance_id?: string;
}
export type Role = 'register_contract'|'register_source'|'publish'|'subscribe'|'register_provider'|'invoke';
export interface ClientOptions {
  identity: Identity;
  /** Permission per role, either global or narrowed to contract IDs. */
  allow?: Partial<Record<Role, boolean | readonly string[]>>;
}
export interface ContractRequirement {
  id: string;
  version: string;
  digest?: string;
}
export interface Artifact extends ContractRequirement {
  kind: 'mdbase.contract';
  contract_type: 'action'|'event'|'record';
  [property: string]: unknown;
}
export interface ExactContract extends ContractRequirement { digest: string }
export interface Declaration {
  id: string;
  digest: string;
  client: string;
  identity: Identity;
  contract: ExactContract;
  requirement: ContractRequirement;
  binding?: Fields;
}
export interface SourceDeclaration extends Declaration { source: string }
export interface ProviderDeclaration extends Declaration {
  handler_id: string;
  idempotency?: 'request'|'none';
  cancellation?: 'cooperative'|'none';
}
export interface EventOptions {
  id?: string;
  time?: string;
  subject?: string;
  correlation_id?: string;
  causation_id?: string;
}
export interface CloudEvent {
  specversion: '1.0';
  id: string;
  type: string;
  time: string;
  source: string;
  datacontenttype: 'application/json';
  dataschema: string;
  data: Value;
  mdbaseprofile: '0.1';
  mdbaseapplication: string;
  mdbaseimplementation: string;
  mdbaseimplementationversion: string;
  mdbasecontractversion: string;
  mdbasecontractdigest: string;
  subject?: string;
  correlationid?: string;
  causationid?: string;
}
export interface Publication {
  event: CloudEvent;
  duplicate: boolean;
  deliveries: Array<{client:string;subscription:string;status:'delivered'|'disposed'|'failed'}>;
}
export interface InvocationOptions {
  request_id?: string;
  requested_provider?: string | Partial<Identity>;
  idempotency_key?: string;
  deadline?: string;
  correlation_id?: string;
  causation_id?: string;
  signal?: AbortSignal;
}
export interface Binding {
  request_id: string;
  invocation_id: string;
  attempt_id: string;
  provider: Identity;
  contract: ExactContract;
  handler_id: string;
  declaration_digest: string;
  correlation_id?: string;
  causation_id?: string;
}
export interface Invocation extends Binding {
  caller: Identity;
  signal: AbortSignal;
  idempotency_key?: string;
  deadline?: string;
  admitted_at: string;
  dispatched_at: string;
}
export interface ActionOutcome extends Binding {
  outcome_id: string;
  status: 'succeeded'|'failed'|'rejected'|'cancelled'|'outcome_indeterminate';
  completed_at: string;
  output?: Value;
  error?: Diagnostic;
}
export interface InteropClient {
  register(artifacts: readonly Artifact[], options?: {assets?: Fields;path?: string}): ExactContract[];
  source(contract: ContractRequirement | Artifact,
    options: {source:string;id?:string;binding?:Fields;ordering?:string}): SourceDeclaration;
  subscribe(contract: ContractRequirement | Artifact, receive: (event:CloudEvent)=>unknown,
    options?: {id?:string}): string;
  publish(source: string, data: Value, options?: EventOptions): Promise<Publication>;
  provide(contract: ContractRequirement | Artifact,
    handle: (input:Value, context:Invocation)=>Value|void|Promise<Value|void>,
    options?: {id?:string;handler_id?:string;binding?:Fields;idempotency?:'request'|'none';
               cancellation?:'cooperative'|'none';limits?:Fields}): ProviderDeclaration;
  invoke(contract: ContractRequirement, input: Value, options?: InvocationOptions): Promise<ActionOutcome>;
  dispose(): void;
}
export class InteropBridge {
  constructor(engine:Engine, context:{scope:string;now?:()=>string;capabilities?:readonly string[]});
  connect(id:string, options:ClientOptions): InteropClient;
  inspect(): {
    contracts: Record<string,Fields>;
    providers: Record<string,ProviderDeclaration>;
    sources: Record<string,SourceDeclaration>;
    subscribers: Record<string,{client:string;identity:Identity;requirement:ContractRequirement}>;
  };
}
