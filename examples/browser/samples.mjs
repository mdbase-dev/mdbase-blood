// The first three notes and the type are also the CLI example. Keep these
// additional records small enough to inspect and edit in their entirety.
const fieldwork = [
  ['Calibrate the GPS',1,'2027-01-04','equipment','Check a known point near the gate.\n\nLog any drift before leaving the trailhead.'],
  ['Check the river gauge',2,'2027-01-06','safety','Read the gauge upstream of the ford. Add a photo to the paper log.'],
  ['Charge audio recorders',2,'2027-01-04','equipment','Use the blue batteries first. Leave one spare set at camp.'],
  ['Label sample bags',3,'2027-01-07','prep','Use the transect code and a two-digit sample number.'],
  ['Pack the first aid kit',2,'2027-01-02','safety','Replace the waterproof tape and check the emergency blanket.','done'],
  ['Photograph the flood line',3,'2027-01-08','fieldwork','Take the same shot from three marked points on the eastern bank.'],
  ['Send the route to Kim',3,'2027-01-03','admin','Attach the route from [[Print maps]] and mark both meeting points.'],
  ['Verify radio channels',4,'2027-01-05','equipment','Write the call signs on the outside of each radio case.'],
  ['Collect spare keys',4,'2027-01-02','admin','Pick up the north gate key at the ranger station.','done'],
  ['Transcribe field notes',5,'2027-01-12','archive','File the originals in order by transect before transcribing.']
];

export function sampleFiles(samples,key) {
  if (key==='bases') return {...samples.bases};
  const files = {...samples.tasks};
  if (key==='survey') {
    for(const [title,priority,due,tag,body,status='open'] of fieldwork) {
      files['Tasks/'+title+'.md'] = ['---','type: task','title: '+title,'status: '+status,'priority: '+priority,
        'due: '+due,'tags: ['+tag+']','---','',body,''].join('\n');
    }
    return files;
  }
  if(key!=='large') throw new Error('Choose an example collection.');
  for(const key of Object.keys(files)) if (key.startsWith('Tasks/')) delete files[key];
  for(let i=0;i<10000;i++) {
    const id = String(i).padStart(5,'0');
    files['Tasks/Observation '+id+'.md'] = [
      '---','type: task','title: Observation '+id,'status: '+(i%4?'open':'done'),'priority: '+(i%5+1),
      'due: 2027-01-'+String(1+i%28).padStart(2,'0'),'tags: [survey, area/'+i%11+']','---','',
      'Check the field log for observation '+id+'.',''
    ].join('\n');
  }
  return files;
}
