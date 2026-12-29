// Shared typed queries for candidate lowering and public query checks.
const cases=[];
const add=(where,extra={})=>cases.push({where,...extra});
const atoms=[
  'true','false','status == "done"','status != "done"','active == true','!active','false == active',
  'record.status == "open"','"open" != raw.status','priority > 2','3 == priority','priority == null',
  'raw.priority == "high"','title in ["todo", "next"]','"work" in tags','has(raw.status)',
  'created == "2024-11-30T00:00:00Z"','raw.created != "2024-11-30T00:00:00Z"',
  'raw.nested.when == "2024-11-30T00:00:00Z"','nested.when == false','nested.title != "status"',
  'title.contains("ΟΣ")','title.lower().contains("οσ")','raw.status.contains("Open")',
  'record.status.lower().contains("Open")','raw.nested.status.contains("open")','tags.contains("work")',
  'file.body.contains("Hello")','file.body.lower().contains("world")','file.body.contains("Σ")',
  'file.hasTag("stuff")','file.tags.contains("help")','file.embeds.size() > 1','size(file.backlinks) > 0',
  'file.path == "Work/A.md"','file.basename.contains("Foo")','file.folder.lower().contains("work")',
  'file.inFolder("/Work///")','file.inFolder("/")','file.inFolder("Work")','file.inFolder("Work/Next")',
  'file.hasLink("[[Target]]")','file.links.contains(link("[[/Target.md]]"))','"[[Target]]" in file.links',
  'file.hasLink("Folder/../Target.md")','file.hasLink("../Target")','file.hasLink("./Target")',
  'file.hasLink("[[../x]]")','file.hasLink("https://example.test")','link("[[Target]]").asFile().path == "Target.md"',
  'date(now()) == today()','file.mtime == now()','today() > date("2019-05-23")','1 / 0 > 2',
  'this.title == title', 'raw.?status.orValue("open") == "done"', 'file["body"].contains("world")',
  'file[field] == true','[file].exists(f, f.body.contains("world"))','[raw].all(file, file.links == null)',
  'size([file][0]) > 1','"mt" + "ime" in file','{"x":file}.x.links.size() > 1','has(file.embeds)',
  'file.ext.lower().contains("m")','file.name.contains("A")','file.path.contains(".md")',
  'file.body.lower().contains("ς")','file.body.lower().contains("world\\u0000")',
  'file.hasLink("[[Sub/../Target#heading|Alias]]")','"x" in file', 'file == raw',
  'file.?path.orValue("") == "Work/Foo.md"', 'record.tags == ["work"]','dyn(file).body == ""'
];
for(const a of atoms)add(a);
for(const a of ['due','raw.due','record.due','created','file.path','file.folder','nested.when']){
  for(const op of ['<','<=','>','>=','==','!=']){
    add(a+' '+op+' "2024-11-30"');
    add('"2024-11-30" '+op+' '+a);
    add(a+' '+op+' "2024-1-2"');
  }
}
let x=0x7a50c8;
function random(n){x=(Math.imul(x,1664525)+1013904223)>>>0;return x%n;}
function atom(){return atoms[random(atoms.length)];}
for(let i=0;i<410;i++){
  const a=atom(),b=atom(),c=atom();
  const expr=['!('+a+')','('+a+') && ('+b+')','('+a+') || ('+b+')',
    '!('+a+' && ('+b+' || '+c+'))','('+a+' && '+b+') && ('+c+' && active == false)',
    '(status == "open" && '+a+') || (active == true && '+b+')'][i%6];
  add(expr,[{}, {types:['tASK']},{types:['task','Book']},{types:['Task','TASK','unmatched']},{types:[]}][i%5]);
}
for(const expr of atoms){
  add('true',{projections:{sample:expr},select:['projection.sample']});
  add('true',{select:[{name:'column',expr}]});
}
for(const extra of [{},{include_body:true},{types:['task']},{context:{this:{path:'Work/A.md'}}},
    {select:['file.mtime']},{order_by:[{field:'file.mtime'}]},{group_by:[{field:'file.tags'}]},
    {summaries:[{field:'file.body',function:'count'}]},{select:['file.body']},{select:['file.links']},
    {projections:{a:'file.mtime'},select:['projection.a']},{select:['status'],types:['TASK','Other']}]) cases.push(extra);

export {cases as queries};
