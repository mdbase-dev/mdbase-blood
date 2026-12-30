import {openExchange} from './workspace.mjs';

let run,queue=Promise.resolve();
self.onmessage=({data:{id,kind,args}})=>{
  queue=queue.then(async()=>{
    let result,error,state,code,fatal=false;
    try{
      if(kind==='init')run=await openExchange(args.bytes,args.samples);
      else result=await run(kind,args);
    }catch(e){
      code=e.code??e.name;error=e.message;
      fatal=!run||e instanceof WebAssembly.RuntimeError;
    }
    // A failed sync can have completed a durable prefix. Always send the
    // live view back, even on cancellation or browser storage failure.
    if(!fatal){
      try{state=await run('snapshot');}
      catch(e){error=e.message;code=e.code;fatal=true;}
    }
    self.postMessage({id,result,state,error,code,fatal});
  });
};
