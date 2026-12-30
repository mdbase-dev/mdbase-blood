import type {Engine} from './index.mjs';

type Fields=Record<string,unknown>;
export interface MarkdownRecord {path:string;frontmatter:Fields;body:string}
export interface BuildRecordActivationOptions {
  readDefaults?:Fields;dateTimeFields?:Iterable<string>;includeBody?:boolean;
}
export interface MdbaseFileActivation {
  path:string;name:string;basename:string;folder:string;ext:string;body?:string;
  tags:string[];links:string[];embeds:string[];
}
export interface RecordActivation extends Fields {raw:Fields;record:Fields;file:MdbaseFileActivation}
export interface BuildWorkflowActivationOptions {event?:Fields;steps?:Fields;vars?:Fields;item?:unknown}
export interface WorkflowActivation extends Fields {event?:Fields;steps:Fields;vars:Fields;item?:unknown}
export interface CelDiagnostic {code:string;message:string}
export interface CelEvaluationResult {valid:boolean;value:unknown;diagnostics:CelDiagnostic[]}
export interface EvaluateCelOptions {timezone?:string;now?:Date}
export interface CivilDate {year:number;month:number;day:number}
export class DateValueError extends Error {}
export const RESERVED_NAMES:Set<string>;
export function applyReadDefaults(fields:Fields,defaults?:Fields):Fields;
export function buildWorkflowActivation(options?:BuildWorkflowActivationOptions):WorkflowActivation;
export function normalizeCelValue(value:unknown):unknown;
export function withMissingFieldsAsNull(activation:Fields):Fields;
export function evaluateTemplate(value:unknown,activation:Fields,evaluate:(expression:string,activation:Fields)=>unknown):unknown;
export interface CelHost {
  readonly RESERVED_NAMES:typeof RESERVED_NAMES;
  applyReadDefaults:typeof applyReadDefaults;
  withMissingFieldsAsNull:typeof withMissingFieldsAsNull;
  buildWorkflowActivation:typeof buildWorkflowActivation;
  normalizeCelValue:typeof normalizeCelValue;
  evaluateTemplate:typeof evaluateTemplate;
  parseMarkdownRecord(path:string,source:string):MarkdownRecord;
  buildFileActivation(record:MarkdownRecord,options?:BuildRecordActivationOptions):MdbaseFileActivation;
  buildRecordActivation(record:MarkdownRecord,options?:BuildRecordActivationOptions):RecordActivation;
  evaluateCel(expression:string,activation:Fields,options?:EvaluateCelOptions):CelEvaluationResult;
  evaluateExpressionValueTemplate(value:unknown,activation:Fields,options?:EvaluateCelOptions):unknown;
  extractTags(fields:Fields,body:string):string[];
  extractBodyTags(body:string):string[];
  hasTag(tags:readonly string[],query:string):boolean;
  inFolder(folder:string,query:string):boolean;
  readonly dates:{
    DateValueError:typeof DateValueError;
    parseFullDate(value:unknown):CivilDate;
    formatFullDate(date:CivilDate):string;
    addDays(value:string,days:number):string;
    addMonths(value:string,months:number):string;
    addYears(value:string,years:number):string;
    daysUntil(value:string,other:string):number;
    isoWeekday(value:string):number;
    dateOfInstant(instant:Date,timezone:string):string;
    startOfDay(value:string,timezone:string):Date;
  };
}
export function createCelHost(engine:Engine):CelHost;
