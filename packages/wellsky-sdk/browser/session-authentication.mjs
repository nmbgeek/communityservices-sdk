import {dashboardHashes,pageConnection} from './connection.mjs';
import {randomUUID} from 'node:crypto';
import {AttachmentConflictError} from './attachment-conflict.mjs';
import {attachSessionWire,clearSessionWire} from './gwt-wire.mjs';
const sessions=new WeakMap();
export class SessionInterruptedError extends Error {
 constructor(reauthenticated,options={}){
  super(reauthenticated?'Session reauthenticated after an interrupted operation. Retry with the same durable journal and operation key to reconcile; the operation was not replayed.':'Session reauthentication failed after an interrupted operation. Resolve authentication, then reconcile with the same durable journal and operation key.',options);
  this.name='SessionInterruptedError';this.code='SESSION_INTERRUPTED';this.reauthenticated=reauthenticated;
  if(options.authenticationSignal)this.authenticationSignal=options.authenticationSignal;
  const status=options.cause?.status??options.authenticationStatus;if(Number.isInteger(status)&&status>=100&&status<=599)this.status=status;
  if(options.authenticationStatus!==undefined)this.authenticationStatus=options.authenticationStatus;
  if(typeof options.cause?.step==='string')this.step=options.cause.step;
  if(options.reauthenticationCause!==undefined)Object.defineProperty(this,'reauthenticationCause',{value:options.reauthenticationCause,enumerable:false});
 }
}
export const sessionAuthentication=page=>sessions.get(page);
export function sessionGeneration(page){return sessions.get(page)?.generation??'unmanaged';}
// Build diagnostic URLs from the configured origins and known routes. Never copy arbitrary URL
// text: even a path segment, host, or SPA fragment can identify a client or contain a token.
function sessionPage(page, target, tenant, oktaOrigin) {
 try {
  const url = new URL(page.url());
  if (url.href === 'about:blank') return {page:'blank',url:'about:blank'};
  if (url.protocol === 'https:' && url.origin === oktaOrigin) {
   if (url.pathname === '/oauth2/v1/authorize')
    return {page:'okta-authorize',url:oktaOrigin+'/oauth2/v1/authorize'};
   if (/^\/oauth2\/[^/]+\/v1\/authorize$/.test(url.pathname))
    return {page:'okta-authorize',url:oktaOrigin+'/oauth2/[redacted]/v1/authorize'};
   for (const path of ['/login','/signin']) {
    if (url.pathname === path || url.pathname.startsWith(path+'/'))
     return {page:'okta-sign-in',url:oktaOrigin+path+(url.pathname === path ? '' : '/[redacted]')};
   }
   return {page:'okta-other',url:oktaOrigin+'/[redacted]'};
  }
  if (url.protocol !== 'https:' || url.origin !== target.origin) return {page:'other-origin',url:'[redacted]'};
  const app = target.origin + target.pathname + 'index.html';
  if (url.pathname === target.pathname + 'index.html') {
   if (dashboardHashes.includes(url.hash)) return {page:'wellsky-dashboard',url:app+'#mainPage'};
   if (/^#loadClient(?:;|$)/.test(url.hash)) return {page:'wellsky-client',url:app+'#loadClient'};
   if (/^#loadProvider(?:;|$)/.test(url.hash)) return {page:'wellsky-provider',url:app+'#loadProvider'};
   return {page:'wellsky-application',url:app+(url.hash ? '#[redacted]' : '')};
  }
  const root = '/'+tenant;
  if (url.pathname === root || url.pathname === root+'/') return {page:'wellsky-tenant-root',url:target.origin+root+'/'};
  if (url.pathname.startsWith(root+'/')) return {page:'wellsky-tenant-other',url:target.origin+root+'/[redacted]'};
  return {page:'wellsky-other',url:target.origin+'/[redacted]'};
 } catch { return {page:'unknown',url:'[unavailable]'}; }
}
// Read only enough of an exception to classify it. Playwright messages can contain inputs and URLs.
function interruptionTrigger(error) {
 const seen = new Set();
 for (let cause = error; cause && typeof cause === 'object' && !seen.has(cause); cause = cause.cause) {
  seen.add(cause);
  if (cause.code === 'SESSION_INTERRUPTED' || cause.name === 'SessionInterruptedError') return 'sdk-interrupted';
  if (typeof cause.message !== 'string') continue;
  if (cause.name === 'TargetClosedError' || /Target (?:page, context or browser has been closed|closed)/i.test(cause.message)) return 'target-closed';
  if (/Page crashed|Target crashed/i.test(cause.message)) return 'page-crashed';
  if (/Execution context was destroyed|navigation.*interrupted by another navigation|frame (?:was|has been) detached/i.test(cause.message)) return 'navigation-interrupted';
 }
}
/** Internal hooks run only while the page lock is held. Never rerun a work callback. */
export function attachAuthentication(page,reconnect,probe,connection=pageConnection(page),{oktaOrigin,onSessionDiagnostic}={}){
 const target=new URL(connection.moduleBaseUrl);
 const currentPage = () => onSessionDiagnostic && sessionPage(page, target, connection.tenant, oktaOrigin);
 const report = (event, phase, trigger, location) => {
  if(!onSessionDiagnostic)return;
  try { Promise.resolve(onSessionDiagnostic({event, phase, trigger, ...location})).catch(()=>{}); }
  catch { /* A logging failure must not change session or write behavior. */ }
 };
 let expired=false,expiredSignal='tenant-401',authenticationStatus,blocked,closed=false,generation=randomUUID(),detachWire,lastVerifiedAt=Date.now();
 const response=r=>{const u=new URL(r.url());if(u.origin===target.origin&&u.pathname.startsWith('/'+connection.tenant+'/')){if(r.status()===401){expired=true;expiredSignal='tenant-401';authenticationStatus=401;}else if(r.status()===200&&!expired&&u.pathname.includes('/service/')){lastVerifiedAt=Date.now();}}};
 page.on('response',response);
 const browser = onSessionDiagnostic && page.context?.().browser?.();
 let terminal = false;
 const lost = trigger => {
  if (closed || terminal) return;
  terminal = true;
  report('session-interrupted','lifecycle',trigger,currentPage());
 };
 const crashed = () => lost('page-crashed');
 const disconnected = () => lost('browser-disconnected');
 const pageClosed = () => lost(browser && !browser.isConnected() ? 'browser-disconnected' : 'page-closed');
 if(onSessionDiagnostic){
  page.on('crash',crashed);
  page.on('close',pageClosed);
 }
 browser?.on('disconnected',disconnected);
 const state={
  get generation(){return generation;},
  get lastVerifiedAt(){return lastVerifiedAt;},
  markAlive(){if(!expired)lastVerifiedAt=Date.now();},
  markExpired(status,signal='session-probe'){expired=true;expiredSignal=signal;if(status!==undefined)authenticationStatus=status;},
  async expirationSignal(){
   if(expired)return expiredSignal;
   if(await page.locator('[id="formfield-login"]:visible, [id="formfield-password"]:visible').count())return 'login-prompt';
  },
  async isExpired(){return Boolean(await state.expirationSignal());},
  async reauthenticate(phase='explicit',trigger='explicit',location=currentPage()){
   if(closed)throw Error('Session closed');
   // Invalidate all prepared payloads even if authentication subsequently fails.
   generation=randomUUID();clearSessionWire(page);expired=true;
   if(trigger !== 'explicit') report('session-interrupted',phase,trigger,location);
   report('reauth-started',phase,trigger,location);
   try{await reconnect();expired=false;authenticationStatus=undefined;blocked=undefined;lastVerifiedAt=Date.now();}
   catch(error){blocked=error;report('reauth-failed',phase,trigger,currentPage());throw error;}
   report('reauth-succeeded',phase,trigger,currentPage());
  },
  async before(){if(closed)throw Error('Session closed');if(blocked)throw blocked;let signal;
   try { signal=await state.expirationSignal(); } catch(error) {
    const trigger=onSessionDiagnostic && interruptionTrigger(error);
    if(trigger && !terminal) report('session-interrupted','preflight',trigger,currentPage());
    throw error;
   }
   if(signal)await state.reauthenticate('preflight',signal);},
  async afterFailure(error){
   // Preserve confirmed conflicts even if the session expired independently.
   // The next operation still performs normal authentication preflight.
   const location=currentPage();
   const trigger=onSessionDiagnostic && interruptionTrigger(error);
   if(trigger && !terminal) report('session-interrupted','after-failure',trigger,location);
   if(error?.code==='CLIENT_PAGE_NOT_READY'&&error.reason==='wrong-application')
    report('wrong-application','after-failure','none',location);
   if(error instanceof AttachmentConflictError||error?.code==='CLIENT_PAGE_NOT_READY'&&['wrong-client','wrong-application'].includes(error.reason))throw error;
   // A closed page can also fail the expiration check. Keep the original operation error
   // unless a tenant signal or an independent probe actually establishes expiry.
   const authenticationSignal=await state.expirationSignal().catch(()=>undefined)??(await Promise.resolve().then(()=>probe?.()).catch(()=>false)?'session-probe':undefined);
   if(!authenticationSignal)throw error;
   const status=authenticationStatus;
   try{await state.reauthenticate('after-failure',authenticationSignal,location);}catch(reauthenticationCause){throw new SessionInterruptedError(false,{cause:error,authenticationSignal,authenticationStatus:status,reauthenticationCause});}
   throw new SessionInterruptedError(true,{cause:error,authenticationSignal,authenticationStatus:status});
  },
  close(){
   closed=true;
   detachWire?.();
   page.off('response',response);
   page.off('crash',crashed);
   page.off('close',pageClosed);
   browser?.off('disconnected',disconnected);
  },
 };
 sessions.set(page,state);
 detachWire=attachSessionWire(page,connection.moduleBaseUrl);
 return state;
}
