import {compare,request} from './helper-compare.mjs';
import {readFileSync} from 'node:fs';
import {queries} from './query-cases.mjs';

const task={'_types/task.md':readFileSync('examples/tasks/_types/task.md','utf8')};
const tests=[];
function check(query,catalogs=[undefined,{},task]){
  for(const resources of catalogs)tests.push(request('check_query',resources?{query,resources}:{query}));
}
for(const q of queries)check(q);
const values=[null,0,-1,1.25,Number.MAX_SAFE_INTEGER,3,'',false,true,'🍎','id','0','desc',{},[],[1],['word'],{x:'bad'},[{}]];
for(const v of values){
  check(v);
  for(const key of ['where','types','projections','select','order_by','group_by','summaries','include_body','summary_functions',
      'limit','offset','timezone','context','frontmatter_mode','properties','x-experimental','op','clock']){
    check({[key]:v});
  }
  check({context:{this:{path:v}}});
  check({projections:{test:v}});
  check({select:[v]});
  check({summary_functions:{test:v}});
  check({summaries:[{field:'id',function:'sum',name:v}]});
  for(const k of ['order_by','group_by']){
    check({[k]:[{field:'id',direction:v}]});
    check({[k]:[{field:v}]});
  }
}
check(undefined);
check({types:['Note','tAsk','note','Über','Привет','月']},[null,{},task,[],false,{bad:2}]);
for(const field of ['','.', 'x..y', '.bad','raw.path','raw.','raw.a.b','types','file.path','file.name','file.tags','file.size',
    'file.unknown','projection.a.b','file.nested.path','file.body','name','projection.test','projection.zz','😀']){
  const projections={test:'1'};
  for(const section of ['order_by','group_by','summaries','select']){
    const entry=section==='select'?field:section==='summaries'?{field,function:'sum'}:{field};
    check({[section]:[entry],projections});
    check({[section]:[entry,entry],projections});
  }
}
for(const word of ['UTC','GMT','America/Chicago','Europe/Paris','Australia/Melbourne','Unknown/Nowhere','not-a-zone','Etc/GMT+1','UTC+02','US/Pacific','Etc/UTC'])check({timezone:word});
for(const expr of ['','x.','v*','x = 2','(','x ? 1','file.name.startsWith("a")','missing_fn()','missing.prop','[0].map(1,x)','true ? :','bad ||\n )',
   'has(x)','1.2.3','x ?! x','"foo','"bad\\q"','2 + * 7','1 << 3','x ?? true','file.name.matches("[")','projection.x','projection.a + 1',
   "projection['q']","projection.?missing",'this.title','1 + 2 == 3','[].map(x, x+1)','projection[q]','false ? projection.y : true']){
  check({where:expr});
  check({select:[{name:'x',expr}]});
  check({projections:{x:expr,a:{expr:'projection.x'}}});
  check({summary_functions:{test:{expr}}});
  check({summaries:[{field:'name',function:'test'}],summary_functions:{test:expr}});
}
for(const n of [63,64,65]){
  const group_by=Array.from({length:n},(_,i)=>({field:'x'+i}));
  check({group_by});
  check({group_by,summaries:[{field:'a',function:'count'}]});
  check({summary_functions:Object.fromEntries(group_by.map(({field})=>[field,'1']))});
  check({summaries:group_by.map(({field})=>({field,function:'sum',name:field}))});
}
for(const name of ['count','sum','average','minimum','maximum','earliest','latest','empty','filled','avg','max','min','FIRST','x']){
  check({summaries:[{field:'n',function:name}]});
  check({summaries:[{field:'projection.test',function:name,name:'x'}],summary_functions:{[name]:'values.size()'}});
}
await compare('query',tests);
