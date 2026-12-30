import type {Engine} from './index.mjs';
import type {Identity, ContractRequirement, ExactContract, InteropError, CloudEvent} from './interop.mjs';

type Maybe<T> = T | Promise<T>;
type Profile = { profile_version: '0.1' };
type Schema = {dialect:'json-schema-2020-12'} & ({value:Record<string,unknown>} | {ref:string});
type Base = {kind:'mdbase.contract';id:string;version:string;name?:string;description?:string;
  [extension: `x-${string}`]:unknown};
type Cancellation = 'none'|'cooperative';
type EventContract = Base & {contract_type:'event';data_schema:Schema;source_schema?:Schema};
type ActionContract = Base & {contract_type:'action';input_schema:Schema;output_schema?:Schema;
  provider_schema?:Schema;error_schema?:Schema;behavior?:{idempotency?:'none'|'optional'|'required';cancellation?:Cancellation}};
export type ProfileArtifact = EventContract | ActionContract |
  (Base & {contract_type:'record';record_schema:Schema;binding_schema?:Schema});
export type PortableErrorCode = 'unknown_contract'|'unsupported_contract_version'|'contract_digest_conflict'|
  'invalid_event_data'|'invalid_action_input'|'invalid_action_output'|'no_provider'|'ambiguous_provider'|
  'requested_provider_unavailable'|'unauthorized'|'capability_denied'|'request_rejected'|'deadline_exceeded'|
  'cancellation_unsupported'|'cancelled'|'handler_failure'|'outcome_indeterminate'|'transport_unavailable'|
  'unsupported_transport_capability';
export type PortableError = {code:PortableErrorCode;message:string;details?:unknown;retryable?:boolean};
type Unsuccessful = 'rejected'|'failed'|'outcome_indeterminate';
export class ActionHandlerError extends Error {
  constructor(status:Unsuccessful,error:PortableError);
  readonly status: Unsuccessful;
  readonly error: PortableError;
}
type Metadata = {subject?:string;correlation_id?:string;causation_id?:string};
type Selector = Partial<Pick<Identity,'application'|'implementation'|'instance_id'>>;
type Input<T> = Metadata & {contract:ContractRequirement;input:T;request_id?:string;created_at?:string;
  idempotency_key?:string;deadline?:string;requested_provider?:Selector};
type Evidence = Profile & {request_id:string;invocation_id:string;attempt_id:string;provider:Identity;
  provider_declaration_digest:string;contract:ExactContract};
export type ProfileInvocation<T=unknown> = Evidence & Metadata & {kind:'mdbase.action.invocation';handler_id:string;
  admitted_at:string;caller:Identity;input:T;idempotency_key?:string;deadline?:string;authorization_context?:string};
export type ProfileOutcome<T=unknown> = Evidence & {kind:'mdbase.action.outcome';outcome_id:string;completed_at:string} &
  ({status:'succeeded';output:T}|{status:Unsuccessful|'cancelled';error:PortableError});
type Ordering = ('none'|'source'|'subject')[];
export type ProfileEvent<T> = Omit<CloudEvent,'data'> & {data:T;mdbaseinstanceid?:string;[field:string]:unknown};
type Publish<T> = Metadata & {id?:string;contract:ContractRequirement;time?:string;data:T;
  extensions?:Record<string,string|number|null|boolean>};
type Declaration = Profile & {declaration_id:string;declaration_digest:string};
type Entry = {requirement:ContractRequirement;resolved:ExactContract;binding?:unknown};
type Limits = {handler_id:string;cancellation?:Cancellation;max_concurrency?:number;
  idempotency?:{mode:'none'|'request';retention_seconds?:number}};
type Events = Declaration & {kind:'mdbase.event-source';source:Identity;contracts:(Entry & {ordering?:Ordering})[]};
type Actions = Declaration & {kind:'mdbase.action-provider';provider:Identity;handlers:(Limits & Entry)[]};
type Register<T> = {contract:T;binding?:unknown;requirement?:ContractRequirement};
type ActionInput = Limits & Register<ActionContract> & {
  handler(input:unknown,context:{invocation:ProfileInvocation;signal:AbortSignal}):unknown;
};
type Handle = {dispose():Promise<void>};
export type ProfileTransport = {delivery:('ephemeral'|'at_least_once'|'durable_cursor'|'offline_queue')[];
  ordering:Ordering;cancellation:boolean;deadlines:boolean;provider_discovery?:boolean;
  request_deduplication?:boolean;cross_process_identity?:boolean;outcome_retention_seconds?:number;max_payload_bytes?:number};
export type ProfileAuthorization = {principal:Identity;provider?:Identity;subject?:string;contract?:ContractRequirement;
  operation:'register_event_source'|'publish_event'|'subscribe_event'|'register_action_provider'|'invoke_action'|'cancel_action'};
export interface ProfileOptions {
  now?:()=>Date;
  idFactory?:(kind:string)=>string;
  transport?:Partial<ProfileTransport>;
  recentEventLimit?:number;
  completedRequestLimit?:number;
  authorize?:(request:ProfileAuthorization)=>Maybe<boolean>;
  onInvocation?:(invocation:ProfileInvocation)=>Maybe<void>;
  authorizationContext?:(request:ProfileAuthorization)=>Maybe<string|undefined>;
  onDiagnostic?:(item:{code:string;message:string;severity:'error'|'warning';principal?:Identity;contract?:ExactContract;cause?:unknown})=>void;
}
export interface ProfileClient extends Handle {
  readonly identity:Identity;
  registerEventSource(spec:{declaration_id:string;contracts:(Register<EventContract>&{ordering?:Ordering})[]}):
    Promise<Handle & {declaration:Events}>;
  publishEvent<T=unknown>(event:Publish<T>):Promise<{event:ProfileEvent<T>;duplicate:boolean;deliveries:number}>;
  subscribeEvents<T=unknown>(subscription:{contract:ContractRequirement;require_transport?:Partial<ProfileTransport>},
    listener:(event:ProfileEvent<T>)=>Maybe<void>):Promise<Handle>;
  registerActionProvider(spec:{declaration_id:string;handlers:ActionInput[]}):Promise<Handle & {declaration:Actions}>;
  invokeAction<T=unknown,R=unknown>(request:Input<T>):Promise<ProfileOutcome<R>>;
  cancelAction(requestId:string,reason?:string):Promise<ProfileOutcome|null>;
}
export interface ProfileBridge extends Handle {
  readonly transport:ProfileTransport;
  readonly profileVersion:'0.1';
  connect(identity:Identity):ProfileClient;
  describe():Profile & {transport:ProfileTransport;contracts:{artifact:ProfileArtifact;reference:ExactContract}[];
    event_sources:Events[];action_providers:Actions[]};
}
export function createInteropProfile(engine:Engine): {
  readonly InMemoryInteropBridge:new(options?:ProfileOptions)=>ProfileBridge;
  readonly InteropError:typeof InteropError;
  readonly ActionHandlerError:typeof ActionHandlerError;
  readonly MDBASE_INTEROP_PROFILE_VERSION:'0.1';
  readonly CLOUDEVENTS_SPEC_VERSION:'1.0';
  inlineSchema(value:Record<string,unknown>):{dialect:'json-schema-2020-12';value:Record<string,unknown>};
  resolvedSchema(wrapper:Schema,label?:string):Record<string,unknown>;
  portableDigest(value:unknown):Promise<string>;
  contractDigestInput(artifact:ProfileArtifact):Record<string,unknown>;
  contractDigest(artifact:ProfileArtifact):Promise<string>;
  exactContractReference(artifact:ProfileArtifact):Promise<ExactContract>;
};
