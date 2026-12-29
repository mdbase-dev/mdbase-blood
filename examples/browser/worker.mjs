import {createWorkspace} from './workspace.mjs';

let run;
let queue = Promise.resolve();
self.onmessage = ({data:{id,kind,args}}) => {
  queue = queue.then(async () => {
    try {
      if(kind==='init') {
        run = await createWorkspace(args.bytes,args.samples);
        self.postMessage({id,value:true});
      } else {
        self.postMessage({id,value:await run(kind,args)});
      }
    } catch(err) {
      self.postMessage({id,error:err.message || String(err),fatal:err instanceof WebAssembly.RuntimeError});
    }
  });
};
