import type {Engine} from './index.mjs';
import type {ProfileClient,ProfileEvent,ProfileBridge,ProfileOutcome,ContractRequirement,
  Identity,ExactContract} from './interop.mjs';

export const MDBASE_RUNTIME_PROFILE_VERSION:'0.2';
export const RUNTIME_RECORD_CONTRACTS:{
  readonly runtime_workflow:'mdbase.runtime.workflow';
  readonly runtime_policy:'mdbase.runtime.policy';
  readonly runtime_provider_registration:'mdbase.runtime.provider-registration';
  readonly runtime_capability_grant:'mdbase.runtime.capability-grant';
  readonly runtime_run:'mdbase.runtime.run';
  readonly runtime_action_attempt:'mdbase.runtime.action-attempt';
  readonly runtime_checkpoint:'mdbase.runtime.checkpoint';
  readonly runtime_timer:'mdbase.runtime.timer';
  readonly runtime_diagnostic:'mdbase.runtime.diagnostic';
  readonly runtime_dead_letter:'mdbase.runtime.dead-letter';
};
export type RuntimeRecordType=keyof typeof RUNTIME_RECORD_CONTRACTS;
export function getRuntimeRecordSchemas():Record<RuntimeRecordType,Record<string,unknown>>;
type Description=ReturnType<ProfileBridge['describe']>;
type Selector=Partial<Pick<Identity,'application'|'implementation'|'instance_id'>>;
type Needs={capabilities?:string[]};
export interface ExpressionObject {$expr:string}
export type ExpressionValue=null|boolean|number|string|ExpressionObject|ExpressionValue[]|
  {[key:string]:ExpressionValue};
export interface RuntimeWorkflowTrigger {
  id:string;event:ContractRequirement;if?:ExpressionObject;debounce?:string;minimum_interval?:string;
}
export interface RuntimeWorkflowStep {
  id:string;name?:string;action:ContractRequirement;provider?:Selector;requires?:Needs;
  if?:ExpressionObject;input?:Record<string,ExpressionValue>;for_each?:{items:ExpressionValue;as?:string};
}
export interface RuntimeWorkflow {
  id:string;name:string;version:string;enabled:boolean;type?:'runtime_workflow';
  description?:string;requires?:Needs;vars?:Record<string,ExpressionValue>;
  triggers:RuntimeWorkflowTrigger[];steps:RuntimeWorkflowStep[];
  run?:{on_error?:'stop'|'continue';idempotency?:{key:ExpressionValue};limits?:{timeout?:string;max_items?:number};
    concurrency?:{group?:ExpressionValue;policy:'skip'|'queue'|'replace'|'allow'}};
  [extension:`x-${string}`]:unknown;
}
export interface RuntimeCapabilityGrant {
  capability:string;mode:'allow'|'deny';actions?:ContractRequirement[];providers?:Selector[];
  max_calls_per_run?:number;max_records_per_run?:number;
}
export interface RuntimePolicy {
  id:string;version:string;enabled:boolean;name?:string;type?:'runtime_policy';
  grants:RuntimeCapabilityGrant[];executors?:{default?:string;workflows?:Record<string,string>};
  provider_selections?:{contract:ContractRequirement;selector:Selector}[];
  [extension:`x-${string}`]:unknown;
}
export interface RuntimeDiagnostic {
  severity:'info'|'warning'|'error';code:string;message:string;path?:string;details?:unknown;
}
export interface ValidationResult {valid:boolean;diagnostics:RuntimeDiagnostic[]}
export interface RuntimeRecordValidationResult extends ValidationResult {schema?:string}
export interface AdmittedActionBinding {
  id:string;provider:Identity;handler_id:string;contract:ExactContract;provider_declaration_digest:string;
}
interface Revision {profile_version:'0.2';workflow_revision:string}
export interface RuntimePreflightPlan extends Revision {
  triggers:{trigger_id:string;contract:ExactContract;sources:Description['event_sources']}[];
  steps:(AdmittedActionBinding&{handler:Description['action_providers'][number]['handlers'][number]})[];
}
export interface AdmittedWorkflowPlan extends Revision {
  event:{contract:ExactContract;source:Identity;source_declaration_digest:string};
  steps:AdmittedActionBinding[];
}
export interface RuntimeAdmissionInput {
  workflow:RuntimeWorkflow;event:ProfileEvent<unknown>;trigger_id:string;bridge:Description;policy:RuntimePolicy;
}
export interface RuntimePreflightResult extends ValidationResult {plan?:RuntimePreflightPlan}
export interface RuntimeAdmissionResult extends ValidationResult {plan?:AdmittedWorkflowPlan}
export interface ExecuteRuntimeEventOptions extends RuntimeAdmissionInput {
  client:ProfileClient;run_id?:string;
  /** Read current grants immediately before dispatch. A thrown error refuses the action. */
  getPolicy?:()=>RuntimePolicy|Promise<RuntimePolicy>;
}
type Status='succeeded'|'skipped'|'failed';
export interface StepExecutionResult {
  id:string;action:string;status:Status;input?:unknown;output?:unknown;outcome?:ProfileOutcome;
  diagnostics:RuntimeDiagnostic[];
}
export interface RuntimeExecutionResult extends ValidationResult {
  workflow:string;trigger:string;status:Status;steps:StepExecutionResult[];
}
export function createWorkflowRuntime(engine:Engine): {
  readonly MDBASE_RUNTIME_PROFILE_VERSION:typeof MDBASE_RUNTIME_PROFILE_VERSION;
  readonly RUNTIME_RECORD_CONTRACTS:typeof RUNTIME_RECORD_CONTRACTS;
  getRuntimeRecordSchemas:typeof getRuntimeRecordSchemas;
  validateRuntimeRecord(value:unknown,recordType?:RuntimeRecordType):RuntimeRecordValidationResult;
  preflightWorkflow(workflow:RuntimeWorkflow,bridge:Description,policy:RuntimePolicy):Promise<RuntimePreflightResult>;
  admitWorkflow(options:RuntimeAdmissionInput):Promise<RuntimeAdmissionResult>;
  executeRuntimeEvent(options:ExecuteRuntimeEventOptions):Promise<RuntimeExecutionResult>;
};
