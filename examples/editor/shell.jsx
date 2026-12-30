// The offline shell has no application directory or HTTP service worker.
export const offlineShell={ready(){}};
export function AppSwitcher(){
  return <span className="blood-mark" title="mdbase Editor · Blood WebAssembly">
    <svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true">
      <path fill="currentColor" d="M2 4.5l9 2V22l-9-2.5zM13 6.5l9-2V19l-9 3z"/>
      <path d="M6 1.5 12 3l6-1.5" fill="none" stroke="currentColor" strokeWidth="2"/>
    </svg><span>mdbase <b>editor</b></span>
  </span>;
}
