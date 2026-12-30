// Bind the mdbase standalone CEL host to one native or WASM engine.
// JS handles caller-owned Date and bigint values and template callbacks.
// The parser, expression compiler, evaluator and calendar run in Blood.
const reserved=['record','raw','file','projection','this','values','old','operation',
  'event','workflow','trigger','steps','vars','item'];
export const RESERVED_NAMES=new Set(reserved);
const plain=value=>value!==null&&typeof value==='object'&&
  (Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null);
const mapObject=(obj,fn)=>Object.fromEntries(Object.entries(obj).map(([k,v])=>[k,fn(v,k)]));

export function normalizeCelValue(value) {
  if(typeof value==='bigint')return Number.isSafeInteger(Number(value))?Number(value):String(value);
  if(value instanceof Date)return value.toISOString().replace(/\.000Z$/,'Z');
  if(Array.isArray(value))return value.map(normalizeCelValue);
  if(value instanceof Map)return Object.fromEntries([...value].map(([k,v])=>[String(k),normalizeCelValue(v)]));
  if(value!==null&&typeof value==='object') {
    if(value.constructor?.name==='Duration'&&'nanos' in value&&'seconds' in value)return String(value);
    return mapObject(value,normalizeCelValue);
  }
  return value;
}
function encode(value,depth=0){
  if(depth>88)throw RangeError('CEL activation is too deep');
  if(value===null||typeof value==='boolean'||typeof value==='string')return value;
  if(typeof value==='bigint')return ['int',String(value)];
  if(typeof value==='number'&&Number.isFinite(value))return ['double',String(value)];
  if(value instanceof Date)return ['date',value.toISOString()];
  if(Array.isArray(value))return ['list',value.map(v=>encode(v,depth+1))];
  if(plain(value))return Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined)
    .map(([key,v])=>[key,encode(v,depth+1)]));
  throw TypeError('Expected CEL inputs to be records, lists, finite numbers, dates or scalar values');
}
function parseFields(json){
  return JSON.parse(json,(_,value,context)=>{
    if(typeof value!=='number')return value;
    if(!context?.source)throw Error('Reading typed YAML numbers requires JSON.parse source context');
    return /^-?\d+$/.test(context.source)?BigInt(context.source):value;
  });
}
export function applyReadDefaults(fields,defaults={}){
  const extra=Object.entries(defaults).filter(([k])=>!Object.hasOwn(fields,k));
  return {...fields,...Object.fromEntries(extra)};
}
export function buildWorkflowActivation(options={}){
  return {event:options.event,steps:options.steps??{},vars:options.vars??{},
    ...(Object.hasOwn(options,'item')?{item:options.item}:{})};
}
export function withMissingFieldsAsNull(activation){
  return new Proxy(activation,{get:(obj,k)=>{
    if(typeof k!=='string'||Object.hasOwn(obj,k))return Reflect.get(obj,k);
    return reserved.includes(k)?undefined:null;
  }});
}
function template(value,context,fn,depth){
  if(depth>88)throw RangeError('CEL template is too deep');
  if(Array.isArray(value))return value.map(v=>template(v,context,fn,depth+1));
  if(!plain(value))return value;
  if(Object.hasOwn(value,'$expr')&&Object.keys(value).length===1&&typeof value.$expr==='string')
    return fn(value.$expr,context);
  return mapObject(value,v=>template(v,context,fn,depth+1));
}
export function evaluateTemplate(value,context,fn){
  return template(value,context,fn,0);
}
export class DateValueError extends Error {}

export function createCelHost(engine){
  if(typeof engine!=='function')throw TypeError('Expected a Blood engine');
  const request=(command,args)=>engine({op:'cel_host',command,...args});
  const parseMarkdownRecord=(path,source)=>{
    const result=request('parse',{source});
    if(result.error)throw SyntaxError('Invalid frontmatter for '+path+' ('+result.error+')');
    return {path,body:result.body,frontmatter:parseFields(result.frontmatter_json)};
  };
  const extractBodyTags=body=>request('body_tags',{body});
  const buildFileActivation=({path,frontmatter,body},{includeBody=true}={})=>{
    const value=frontmatter.tags;
    const tags=(Array.isArray(value)?value:[value]).filter(t=>typeof t==='string');
    return request('file',{path,body,tags,include_body:includeBody});
  };
  const extractTags=(frontmatter,body)=>buildFileActivation({frontmatter,body,path:''},{includeBody:false}).tags;
  const buildRecordActivation=(record,options={})=>{
    const timestamps=new Set(options.dateTimeFields??[]);
    const fields=source=>mapObject(source,(v,k)=>{
      if(!timestamps.has(k)||typeof v!=='string'||!/(?:Z|[+-]\d\d:\d\d)$/i.test(v))return v;
      const date=new Date(v);
      return Number.isFinite(date.getTime())?date:v;
    });
    const raw=fields(record.frontmatter);
    const effective=fields(applyReadDefaults(record.frontmatter,options.readDefaults));
    const top=Object.fromEntries(Object.entries(effective).filter(([k])=>!reserved.includes(k)));
    return {...top,raw,record:effective,file:buildFileActivation(record,options)};
  };
  function evaluateMany(expressions,activation,{now=new Date(),timezone='UTC'}={}){
    const {results,code}=request('evaluate',{expressions,bindings:encode(activation),clock:now.toISOString(),timezone});
    if(!results||results.length!==expressions.length)throw TypeError('Invalid activation ('+(code??'malformed result')+')');
    return normalizeCelValue(results);
  }
  const evaluateCel=(expression,activation,options)=>evaluateMany([expression],activation,options)[0];
  function evaluateExpressionValueTemplate(value,activation,options){
    const expressions=[];
    evaluateTemplate(value,activation,expr=>expressions.push(expr));
    const results=expressions.length?evaluateMany(expressions,activation,options):[];
    let position=0;
    return evaluateTemplate(value,activation,()=>results[position++].value);
  }
  function call(name,method,args,timezone='UTC'){
    const result=request('call',{name,method,args:encode(args),timezone});
    if(result.error||result.diagnostics?.length)throw new DateValueError(result.diagnostics?.[0]?.message??result.error);
    return result.value;
  }
  const dates=Object.freeze({
    DateValueError,
    parseFullDate:value=>{
      if(typeof value!=='string')throw new DateValueError('Expected a full date');
      const [year,month,day]=call('date',false,[value]).split('-').map(Number);
      return {year,month,day};
    },
    formatFullDate:({year,month,day})=>[year,month,day].map((x,i)=>String(x).padStart(i===0?4:2,'0')).join('-'),
    addDays:(value,n)=>call('addDays',true,[value,BigInt(n)]),
    addMonths:(value,n)=>call('addMonths',true,[value,BigInt(n)]),
    addYears:(value,n)=>call('addYears',true,[value,BigInt(n)]),
    daysUntil:(value,other)=>call('daysUntil',true,[value,other]),
    isoWeekday:value=>call('dayOfWeek',true,[value]),
    dateOfInstant:(instant,timezone)=>call('date',false,[instant],timezone),
    startOfDay:(value,timezone)=>new Date(call('startOfDay',false,[value],timezone)),
  });
  const hasTag=(tags,query)=>call('hasTag',true,[{tags},query]);
  const inFolder=(folder,query)=>call('inFolder',true,[{folder},query]);
  return Object.freeze({parseMarkdownRecord,buildRecordActivation,buildWorkflowActivation,
    buildFileActivation,evaluateCel,evaluateExpressionValueTemplate,normalizeCelValue,evaluateTemplate,
    applyReadDefaults,withMissingFieldsAsNull,RESERVED_NAMES:new Set(reserved),dates,
    hasTag,inFolder,extractBodyTags,extractTags});
}
