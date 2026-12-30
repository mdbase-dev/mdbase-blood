// The combined local file mounts just one of the two production apps per
// load. Share the IndexedDB collection. No client, draft or grant crosses.
const paired=document.documentElement.dataset.bloodSuite==='local';
const key='mdbase-blood:app:'+location.pathname;
export const requestedCollection=paired?document.documentElement.dataset.bloodCollection:null;

export function rememberSelection(app,name){
  if(paired)try{sessionStorage.setItem(key,JSON.stringify({app,name}));}catch{}
}

export function otherApplication(app){
  if(!paired)return;
  return {
    title:app==='tasknotes'?'TaskNotes':'Editor',
    open(name){
      sessionStorage.setItem(key,JSON.stringify({app,name}));
      if(location.hash)history.replaceState(null,'',location.href.split('#')[0]);
      location.reload();
    },
  };
}
