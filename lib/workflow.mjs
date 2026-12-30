// Portable workflow planning and ephemeral execution. The host supplies
// current policy and invokes the live client. Blood computes every plan,
// expression, binding, approval check and next-step request.
import {InteropError} from './interop-errors.mjs';
import {portable,pinWorkflow} from './profile.mjs';
import {names,schemas} from './workflow-schemas.mjs';

export const RUNTIME_RECORD_CONTRACTS=names;
export const MDBASE_RUNTIME_PROFILE_VERSION='0.2';
export const getRuntimeRecordSchemas=()=>structuredClone(schemas);

function problem(code,message) {
  return {valid:false,diagnostics:[{severity:'error',code,message}]};
}
function failed(job,result) {
  return {...result,workflow:job.workflow?.id??'',trigger:job.trigger_id??'',status:'failed',steps:[]};
}
function schemaDiagnostic({code,instance_path='',schema_path='',message}) {
  const keyword=schema_path.split('/').at(-1);
  let path=instance_path,details;
  if(keyword==='additionalProperties'||keyword==='required'){
    const at=path.lastIndexOf('/');
    const property=path.slice(at+1).replaceAll('~1','/').replaceAll('~0','~');
    path=path.slice(0,at);
    details=keyword==='required'?{missingProperty:property}:{additionalProperty:property};
    message=keyword==='required'?"must have required property '"+property+"'":'must NOT have additional properties';
  }
  return {severity:'error',code:keyword?'schema_'+keyword:code,message:(path||'/')+' '+message,
    path:path||'/',...(details?{details}:{})};
}
function portableFailure(e) {
  return e instanceof InteropError?e.toPortableError():
    {code:'outcome_indeterminate',message:'The action did not return a portable outcome.'};
}

export function createWorkflowRuntime(engine) {
  if(typeof engine!=='function')throw TypeError('Expected a Blood engine');
  const inspect=(command,args)=>engine({op:'workflow',command,...args});
  function validateRuntimeRecord(value,recordType) {
    if(!value||typeof value!=='object'||Array.isArray(value))
      return problem('runtime_record_type_missing','Runtime records must be objects.');
    const type=recordType??(typeof value.type==='string'?value.type:undefined);
    if(type===undefined)return problem('runtime_record_type_missing','Pass the runtime record type, or give the record a string type field.');
    if(!Object.hasOwn(names,type))
      return problem('runtime_record_type_unknown',String(type)+' is not a standard runtime record type.');
    const record=portable(value);
    const result=engine({op:'schema_check',schema:schemas[type],instance:record});
    return {valid:result.valid,schema:names[type],diagnostics:result.issues.map(schemaDiagnostic)};
  }
  function validate(job){
    const diagnostics=[
      ...validateRuntimeRecord(job.workflow,'runtime_workflow').diagnostics,
      ...validateRuntimeRecord(job.policy,'runtime_policy').diagnostics,
    ];
    return diagnostics.length?{valid:false,diagnostics}:null;
  }
  async function preflightWorkflow(workflow,bridge,policy){
    const args=portable({workflow,bridge,policy});
    return validate(args)??inspect('preflight',args);
  }
  function job({workflow,bridge,policy,event,trigger_id,run_id}) {
    return portable({workflow,bridge,policy,event,trigger_id,...(run_id===undefined?{}:{run_id})});
  }
  async function admitWorkflow(options) {
    const input=job(options);
    return validate(input)??inspect('admit',input);
  }
  async function executeRuntimeEvent(options) {
    const input=job(options);
    const invalid=validate(input);
    if(invalid)return failed(input,invalid);
    let next=inspect('start',input);
    if(!next.request)return next;
    let execute;
    try{execute=pinWorkflow(options.client,options.bridge);}
    catch{return failed(input,problem('requested_provider_unavailable','Use an unmodified live bridge description and a client from the same bridge.'));}
    // The policy is an input from the host. Do not replace the snapshot of
    // the workflow, event or admitted provider with user-mutated versions.
    const getPolicy=options.getPolicy??(()=>options.policy);
    while(next.request) {
      const {state,request,binding}=next;
      const check=async()=>{
        try {
          const policy=portable(await getPolicy());
          if(!validateRuntimeRecord(policy,'runtime_policy').valid)throw Error();
          const verdict=inspect('authority',{state,policy});
          if(!verdict.valid){
            const issue=verdict.diagnostics[0];
            throw new InteropError(issue.code,issue.message,issue.details);
          }
        }catch(e){
          if(e instanceof InteropError)throw e;
          throw new InteropError('capability_denied','Current policy is unavailable.');
        }
      };
      let reply;
      try{reply={outcome:await execute(request,binding,check)};}
      catch(e){reply={failure:portableFailure(e)};}
      next=inspect('resume',{state,...reply});
    }
    return next;
  }
  return Object.freeze({MDBASE_RUNTIME_PROFILE_VERSION,RUNTIME_RECORD_CONTRACTS,getRuntimeRecordSchemas,
    validateRuntimeRecord,preflightWorkflow,admitWorkflow,executeRuntimeEvent});
}
