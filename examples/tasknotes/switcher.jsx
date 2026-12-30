import {createContext,useContext,useEffect} from 'react';
import {tasknotesMarkUrl} from './src/app/assets';

export const Navigation=createContext(null);
export function canShowAppSwitcher(){return true;}
export function TaskNotesAppSwitcher(){
  const {active,show}=useContext(Navigation);
  return <button type="button" title={active.name+'  ·  Alt + Shift + L'} aria-label={'Local collections, '+active.name}
    className="wordmark blood-tasknotes" aria-haspopup="dialog" data-blood-library="" onClick={show}>
    <img alt="" src={tasknotesMarkUrl}/>
    <span><strong>TaskNotes</strong><small>{active.name}</small></span>
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5"/></svg>
  </button>;
}
export function TaskNotesAppsMenu({open,onOpenChange}){
  const {show}=useContext(Navigation);
  useEffect(()=>{
    if(open){onOpenChange(false);show();}
  },[open,show,onOpenChange]);
  return null;
}
