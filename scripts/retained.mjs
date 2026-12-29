// Run the same updates with the base in the record, supplied by the
// caller, supplied by the reference StateView or entirely absent.
import {comparison,hash,config,mutate,stages} from './compare-plans.mjs';
const {add,finish}=comparison('retained');
const a='Notes/entry.md',b='Notes/second.md';
const prefix='---\r\n# preserve this\r\ntitle: Entry\r\n---\r\n';
const update=(id,base,op,inline)=>({op:'update',id,body_base:hash(base),...(inline?{body_base_text:base}:{}),...op});
for(const sep of ['\n','\r\n']){
  for(const title of ['☕️','café','é́🌲','alpha','𐀀']){
    const start=title+sep;
    const base=start+'two'+sep+'three'+sep+'four'+sep;
    const end=Array.from(start).length;
    const stored='one\ntwo\nthree\n';
    const corpus=[[hash(''),''],[hash(base),base],[hash(stored),stored],[hash('unrelated'),'unrelated']];
    for(const [name,source] of [['current',base],['disjoint',base.replace('four','head')],['overlap',base.replace('two','head')]]){
      const state={files:{...config,[a]:prefix+source,[b]:'one\ntwo\nTHREE\n'},ids:{a,b}};
      for(const [tag,available] of [['absent',[]],['retained',corpus],['inline',corpus]]){
        const seed={...state,retained_bodies:Object.fromEntries(available)};
        const request=patch=>update('a',base,patch,tag==='inline');
        for(const stage of stages){
          const label=tag+' '+name+' '+stage.stage;
          const offset={start:end,end:end+3,insert:'edit'};
          const replace={body:base.replace('two','edit')};
          const range={body_edits:[offset]};
          for(const op of [replace,range,{body_edits:[{...offset,start:100,end:101}]},
            {body_edits:[{start:0,end:0,insert:'line'+sep},offset]},{body:base,patch:{title:'Other'}}]){
            add(label,seed,mutate(request(op),stage));
          }
          const second=update('b',stored,{body:stored.replace('one','ONE')},tag==='inline');
          add('two fills '+label,seed,mutate([request(range),second],stage));
          add('restart '+label,seed,mutate({op:'update',id:'a',patch:{count:2}},stage),
            mutate([second,request(replace)],stage),mutate(request(range),stage));
          add('empty '+label,seed,mutate(update('a','',{body:''},tag==='inline'),stage));
          add('rejected '+label,seed,mutate(request(replace),{...stage,conflict_mode:'reject'}));
        }
      }
    }
  }
}
await finish();
