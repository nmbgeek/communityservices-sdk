import {pageConnection} from './connection.mjs';
import {decodeMappedResponse} from './gwt-mapped.mjs';
import {buildMappedRequest,buildServiceRpcRequest,getSessionWire,postGwtRpc} from './gwt-wire.mjs';
import {withPageLock} from './page-lock.mjs';

const positiveId=n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647;
const USERNAME_PATTERN=/^[A-Za-z0-9._@-]{1,120}$/;

export class SessionModeError extends Error {
 constructor(code,message,options) {
  super(message,options);
  this.name='SessionModeError';
  this.code=code;
 }
}

const fail=(code,message,cause)=>{throw new SessionModeError(code,message,cause?{cause}:undefined);};

function validateShadowTarget(target) {
 if(!target||typeof target!=='object'||Array.isArray(target))fail('INVALID_INPUT','Shadow target object with username or userId required');
 const keys=Object.keys(target);
 if(keys.some(k=>k!=='username'&&k!=='userId'))fail('INVALID_INPUT','Unsupported shadow target field');
 const hasName=target.username!==undefined,hasId=target.userId!==undefined;
 if(hasName===hasId)fail('INVALID_INPUT','Supply exactly one of username or userId');
 if(hasId){
  if(!positiveId(target.userId))fail('INVALID_INPUT','Positive integer userId required');
  return {userId:target.userId};
 }
 const username=typeof target.username==='string'?target.username.trim():'';
 if(!USERNAME_PATTERN.test(username))fail('INVALID_INPUT','Valid username required');
 return {username};
}

function validateEdaTarget(target) {
 if(!target||typeof target!=='object'||Array.isArray(target))fail('INVALID_INPUT','Enter Data As target object with providerId or providerName required');
 const keys=Object.keys(target);
 if(keys.some(k=>k!=='providerId'&&k!=='providerName'))fail('INVALID_INPUT','Unsupported Enter Data As target field');
 const hasId=target.providerId!==undefined,hasName=target.providerName!==undefined;
 if(hasId===hasName)fail('INVALID_INPUT','Supply exactly one of providerId or providerName');
 if(hasId){
  if(!positiveId(target.providerId))fail('INVALID_INPUT','Positive integer providerId required');
  return {providerId:target.providerId};
 }
 const providerName=typeof target.providerName==='string'?target.providerName.trim():'';
 if(!providerName||providerName.length>200||/[\x00-\x1f|]/.test(providerName))fail('INVALID_INPUT','Valid providerName required');
 return {providerName};
}

/** Browser session mode helper for WellSky Shadow Mode and Enter Data As (EDA).
 * Default transport ('ui') drives UI anchors so server session state and client-side GWT state stay synchronized.
 * Optional transport ('rpc') posts AuthenticationService RPCs directly (~100 ms) for pure HQL/GWT-RPC callers. */
export function createSessionMode({page,transport='ui'}) {
 if(transport!=='ui'&&transport!=='rpc')fail('INVALID_INPUT','Session mode transport must be "ui" or "rpc"');
 const connection=pageConnection(page),base=connection.moduleBaseUrl;
 let rpcState=null;
 const guard=()=>{
  const u=new URL(page.url());
  if(u.origin+u.pathname!==base+'index.html')fail('MODE_TRANSITION_FAILED','Configured application page required');
 };
 const ready=()=>page.waitForFunction(()=>!document.body.innerText.includes('Processing...')&&!document.body.innerText.includes('Loading...'),null,{timeout:30000});
 const assertNoDialogs=async()=>{
  if(await page.locator('[role=dialog]:visible').count()||await page.locator('[id="formfield-password"]:visible').count()){
   fail('DIALOG_OPEN','Authenticated application page with no open dialogs required');
  }
 };

 const readMode=async()=>{
  guard();await ready();
  const dom=await page.evaluate(()=>{
   const visible=el=>!!el&&el.getClientRects().length>0&&getComputedStyle(el).visibility!=='hidden';
   const textOf=sel=>{const e=document.querySelector(sel);return visible(e)?e.innerText.replace(/\s+/g,' ').trim()||null:null;};
   const edaEl=document.querySelector('[id="enterDataAsProviderAnchor"]');
   const edaName=visible(edaEl)?(edaEl.getAttribute('title')?.trim()||edaEl.innerText.replace(/\s+/g,' ').trim()||null):null;
   return {
    accessLevel:textOf('.header-useraccesslvl'),
    shadowModeAvailable:visible(document.querySelector('[id="ShadowModeAnchor.adminShadowUser"]')),
    shadowedUser:textOf('[id="shadowModeUserAnchor"]'),
    enterDataAsAvailable:visible(document.querySelector('[id="enterDataAsModeAnchor"]')),
    enterDataAsProvider:edaName,
   };
  });
  if(transport==='rpc'&&rpcState){
   return {
    ...dom,
    shadowedUser:rpcState.shadowedUser,
    enterDataAsAvailable:rpcState.shadowedUser!==null?true:dom.enterDataAsAvailable,
    enterDataAsProvider:rpcState.enterDataAsProvider,
   };
  }
  return dom;
 };

 const requireRpcWire=()=>{
  const wire=getSessionWire(page,base);
  if(!wire)fail('MODE_TRANSITION_FAILED','Active session wire required for RPC session mode transport');
  return wire;
 };

 const resolveProviderHql=async(wire,target)=>{
  const escaped=target.providerName?target.providerName.replaceAll("'","''"):null;
  const where=target.providerId!==undefined?`p.providerId = ${target.providerId}`:`p.name = '${escaped}'`;
  const res=await postGwtRpc(page,buildMappedRequest(base,wire,`SELECT p.providerId AS providerId, p.name AS name, p.active AS active FROM SpProvider AS p WHERE ${where}`,10));
  if(res.status!==200||!res.body.startsWith('//OK['))fail('PROVIDER_NOT_FOUND','Unable to look up provider for Enter Data As');
  const decoded=decodeMappedResponse(res.body);
  const activeRows=decoded.rows.filter(r=>r.active===true&&positiveId(r.providerId)&&typeof r.name==='string'&&r.name);
  if(!activeRows.length)fail('PROVIDER_NOT_FOUND','Active provider not found for Enter Data As');
  if(activeRows.length>1)fail('PROVIDER_NOT_FOUND','Ambiguous provider match for Enter Data As');
  return {providerId:activeRows[0].providerId,providerName:activeRows[0].name};
 };

 const resolveUserHql=async(wire,target)=>{
  const where=target.userId!==undefined?`u.userId = ${target.userId}`:`u.userName = '${target.username}'`;
  const res=await postGwtRpc(page,buildMappedRequest(base,wire,`SELECT u.userId AS userId, u.userName AS userName, u.active AS active FROM SpUser AS u WHERE ${where}`,10));
  if(res.status!==200||!res.body.startsWith('//OK['))return null;
  const decoded=decodeMappedResponse(res.body);
  const activeRows=decoded.rows.filter(r=>r.active===true&&positiveId(r.userId)&&typeof r.userName==='string'&&r.userName);
  if(!activeRows.length)fail('USER_NOT_FOUND','Active user not found for Shadow Mode');
  if(activeRows.length>1)fail('USER_NOT_FOUND','Ambiguous user match for Shadow Mode');
  return {userId:activeRows[0].userId,username:activeRows[0].userName};
 };

 const waitAuthRpc=method=>{
  const p=page.waitForResponse(r=>r.url()===base+'service/AuthenticationService'&&r.request().postData()?.includes(`|${method}|`),{timeout:30000});
  void p.catch(()=>{});
  return p;
 };

 const shadowUserUnlocked=async rawTarget=>{
  const target=validateShadowTarget(rawTarget);
  guard();await ready();await assertNoDialogs();
  const before=await readMode();
  if(!before.shadowModeAvailable)fail('SHADOW_MODE_UNAVAILABLE','Shadow Mode is not available for the current session');

  let resolved=null;
  const wire=getSessionWire(page,base);
  if(wire)resolved=await resolveUserHql(wire,target);
  const wantedUsername=resolved?.username??target.username;
  if(wantedUsername&&before.shadowedUser&&before.shadowedUser.toLowerCase()===wantedUsername.toLowerCase()){
   return {outcome:'already-active',userId:resolved?.userId??target.userId??null,username:before.shadowedUser,mode:before};
  }
  if(transport==='rpc'){
   const rpcWire=requireRpcWire();
   const user=resolved??await resolveUserHql(rpcWire,target);
   if(!user)fail('USER_NOT_FOUND','Active user not found for Shadow Mode');
   const resp=await postGwtRpc(page,buildServiceRpcRequest(base,rpcWire,'AuthenticationService','shadowUser',['java.lang.Integer/3438268394'],['5',String(user.userId)]));
   if(resp.status!==200||!resp.body.startsWith('//OK['))fail('MODE_TRANSITION_FAILED','Shadow Mode RPC transition failed');
   rpcState={shadowedUser:user.username,enterDataAsProvider:null};
   return {outcome:'switched',userId:user.userId,username:user.username,mode:await readMode()};
  }

  await page.locator('[id="ShadowModeAnchor.adminShadowUser"]').click();
  await page.waitForFunction(()=>document.body.innerText.includes('Search Shadow Mode Users')&&!document.body.innerText.includes('Processing...'),null,{timeout:30000});
  await ready();
  const searchTerm=wantedUsername??String(target.userId);
  const searchBox=page.locator('[id="UserSearchView.ftxtSearch"]');
  await searchBox.waitFor({state:'visible',timeout:15000});
  await searchBox.fill(searchTerm);
  const searchDone=page.waitForResponse(r=>r.url()===base+'service/MetaQueryService'&&(r.request().postData()?.includes('SpUser')||r.request().postData()?.includes('User')),{timeout:15000});
  void searchDone.catch(()=>{});
  await searchBox.press('Enter');
  await searchDone.catch(()=>{});
  await ready();

  // Locate the exact result anchor formatted as "<username> (<userId>)".
  const wantedUserId=resolved?.userId??target.userId??null;
  await page.waitForFunction(({wantedUsername,wantedUserId})=>{
   const visible=el=>!!el&&el.getClientRects().length>0;
   if(document.body.innerText.includes('No matches'))return true;
   return [...document.querySelectorAll('a')].some(a=>{
    if(!visible(a))return false;
    const m=/^(\S+)\s+\((\d+)\)$/.exec(a.innerText.replace(/\s+/g,' ').trim());
    if(!m)return false;
    return (wantedUsername&&m[1].toLowerCase()===wantedUsername.toLowerCase())||(wantedUserId!==null&&Number(m[2])===wantedUserId);
   });
  },{wantedUsername:wantedUsername??null,wantedUserId},{timeout:15000}).catch(()=>{});
  await ready();

  const matches=await page.evaluate(({wantedUsername,wantedUserId})=>{
   const visible=el=>!!el&&el.getClientRects().length>0;
   const out=[];
   for(const a of document.querySelectorAll('a')){
    if(!visible(a))continue;
    const text=a.innerText.replace(/\s+/g,' ').trim();
    const m=/^(\S+)\s+\((\d+)\)$/.exec(text);
    if(!m)continue;
    const nameMatch=wantedUsername?m[1].toLowerCase()===wantedUsername.toLowerCase():true;
    const idMatch=wantedUserId!==null?Number(m[2])===wantedUserId:true;
    if(nameMatch&&idMatch)out.push({text,username:m[1],userId:Number(m[2])});
   }
   return out;
  },{wantedUsername:wantedUsername??null,wantedUserId});

  if(matches.length!==1)fail('USER_NOT_FOUND',matches.length?'Ambiguous Shadow Mode search results':'Target user not found in Shadow Mode search');
  const shadowRpc=waitAuthRpc('shadowUser');
  await page.locator('a').filter({hasText:new RegExp(`^${matches[0].text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}$`)}).first().click();
  const resp=await shadowRpc;
  if(resp.status()!==200||!(await resp.text()).startsWith('//OK['))fail('MODE_TRANSITION_FAILED','Shadow Mode server transition failed');
  const rpcUserId=Number(resp.request().postData()?.split('|').at(-2));
  await page.locator('[id="shadowModeUserAnchor"]').waitFor({state:'visible',timeout:15000});
  await ready();
  const after=await readMode();
  if(!after.shadowedUser||after.shadowedUser.toLowerCase()!==matches[0].username.toLowerCase()){
   fail('MODE_TRANSITION_FAILED','Shadow Mode did not activate the requested user');
  }
  return {
   outcome:'switched',
   userId:positiveId(rpcUserId)?rpcUserId:matches[0].userId,
   username:after.shadowedUser,
   mode:after,
  };
 };

 const clearShadowModeUnlocked=async()=>{
  guard();await ready();await assertNoDialogs();
  const before=await readMode();
  if(!before.shadowedUser)return {outcome:'already-clear',mode:before};
  if(transport==='rpc'){
   const rpcWire=requireRpcWire();
   const resp=await postGwtRpc(page,buildServiceRpcRequest(base,rpcWire,'AuthenticationService','clearShadowMode',[],[]));
   if(resp.status!==200||!resp.body.startsWith('//OK['))fail('MODE_TRANSITION_FAILED','Clearing Shadow Mode RPC failed');
   rpcState={shadowedUser:null,enterDataAsProvider:null};
   return {outcome:'cleared',mode:await readMode()};
  }
  const rpc=waitAuthRpc('clearShadowMode');
  await page.locator('[id="shadowModeUserAnchor"]').click();
  const resp=await rpc;
  if(resp.status()!==200||!(await resp.text()).startsWith('//OK['))fail('MODE_TRANSITION_FAILED','Clearing Shadow Mode failed');
  await page.locator('[id="shadowModeUserAnchor"]').waitFor({state:'hidden',timeout:15000});
  await ready();
  const after=await readMode();
  if(after.shadowedUser)fail('MODE_TRANSITION_FAILED','Shadow Mode remained active after clear');
  return {outcome:'cleared',mode:after};
 };

 const enterDataAsUnlocked=async rawTarget=>{
  const target=validateEdaTarget(rawTarget);
  guard();await ready();await assertNoDialogs();
  const before=await readMode();
  if(!before.enterDataAsAvailable){
   fail('ENTER_DATA_AS_UNAVAILABLE','Enter Data As is unavailable for the current session; System Admin roles must shadow an authorized user first');
  }
  if(target.providerName&&before.enterDataAsProvider&&before.enterDataAsProvider.toLowerCase()===target.providerName.toLowerCase()){
   return {outcome:'already-active',providerId:null,providerName:before.enterDataAsProvider,mode:before};
  }
  if(transport==='rpc'){
   const rpcWire=requireRpcWire();
   const provider=await resolveProviderHql(rpcWire,target);
   if(before.enterDataAsProvider&&before.enterDataAsProvider.toLowerCase()===provider.providerName.toLowerCase()){
    return {outcome:'already-active',providerId:provider.providerId,providerName:before.enterDataAsProvider,mode:before};
   }
   const resp=await postGwtRpc(page,buildServiceRpcRequest(base,rpcWire,'AuthenticationService','enterDataAsProvider',['java.lang.Integer/3438268394'],['5',String(provider.providerId)]));
   if(resp.status!==200||!resp.body.startsWith('//OK['))fail('MODE_TRANSITION_FAILED','Enter Data As RPC transition failed');
   rpcState={shadowedUser:before.shadowedUser,enterDataAsProvider:provider.providerName};
   return {outcome:'switched',providerId:provider.providerId,providerName:provider.providerName,mode:await readMode()};
  }

  await page.locator('[id="enterDataAsModeAnchor"]').click();
  const dialog=page.getByRole('dialog',{name:'Enter Data As Provider Search',exact:true});
  await dialog.waitFor({state:'visible',timeout:15000});
  await ready();
  let switched=false;
  try{
   let providerId=target.providerId??null;
   let providerName=target.providerName??null;
   if(providerId!==null){
    const direct=dialog.locator(`[id="SpProviderSearchPopup.setProvider-imageLink_${providerId}"]`);
    if(!await direct.isVisible().catch(()=>false)){
     const idInput=dialog.getByLabel('Provider ID #',{exact:true});
     if(await idInput.isVisible().catch(()=>false)){
      await idInput.fill(String(providerId));
      await dialog.getByRole('button',{name:'Submit',exact:true}).click();
      await ready();
     }else{
      const box=dialog.locator('[id="ProviderSearchView.searchBox-textbox"]');
      await box.fill(String(providerId));
      await dialog.locator('[id="ProviderSearchView.btnSearch"]').click();
      await ready();
     }
    }
    if(!await direct.isVisible().catch(()=>false))fail('PROVIDER_NOT_FOUND',`Provider ${providerId} is not available for Enter Data As`);
    providerName=await direct.evaluate(el=>{
     const tr=el.closest('tr');
     const link=tr?.querySelector('a');
     return link?link.innerText.replace(/\s*\(\d+\)\s*$/,'').trim():null;
    });
   }else{
    const box=dialog.locator('[id="ProviderSearchView.searchBox-textbox"]');
    await box.fill(providerName);
    await dialog.locator('[id="ProviderSearchView.btnSearch"]').click();
    await ready();
    const matches=await dialog.evaluate((root,wanted)=>{
     const out=[];
     for(const img of root.querySelectorAll('[id^="SpProviderSearchPopup.setProvider-imageLink_"]')){
      if(!img.getClientRects().length)continue;
      const tr=img.closest('tr');
      const link=tr?.querySelector('a');
      if(!link)continue;
      const raw=link.innerText.replace(/\s+/g,' ').trim();
      const stripped=raw.replace(/\s*\(\d+\)\s*$/,'').trim();
      if(stripped.toLowerCase()===wanted.toLowerCase()||raw.toLowerCase()===wanted.toLowerCase()){
       const id=Number(img.id.split('_').at(-1));
       if(Number.isSafeInteger(id)&&id>0)out.push({id,name:stripped});
      }
     }
     return out;
    },providerName);
    if(matches.length!==1)fail('PROVIDER_NOT_FOUND',matches.length?`Ambiguous Enter Data As provider "${providerName}"`:`Provider "${providerName}" is not available for Enter Data As`);
    providerId=matches[0].id;
    providerName=matches[0].name;
   }

   const rpc=waitAuthRpc('enterDataAsProvider');
   await dialog.locator(`[id="SpProviderSearchPopup.setProvider-imageLink_${providerId}"]`).click();
   const resp=await rpc;
   if(resp.status()!==200||!(await resp.text()).startsWith('//OK['))fail('MODE_TRANSITION_FAILED','Enter Data As server transition failed');
   await dialog.waitFor({state:'hidden',timeout:15000});
   await ready();
   switched=true;
   const after=await readMode();
   if(!after.enterDataAsProvider)fail('MODE_TRANSITION_FAILED','Enter Data As provider did not activate');
   return {outcome:'switched',providerId,providerName:after.enterDataAsProvider||providerName,mode:after};
  }finally{
   if(!switched&&await dialog.isVisible().catch(()=>false)){
    const exitBtn=dialog.getByRole('button',{name:'Exit',exact:true});
    if(await exitBtn.isVisible().catch(()=>false)){await exitBtn.click().catch(()=>{});await dialog.waitFor({state:'hidden',timeout:5000}).catch(()=>{});}
   }
  }
 };

 const clearEnterDataAsUnlocked=async()=>{
  guard();await ready();await assertNoDialogs();
  const before=await readMode();
  if(!before.enterDataAsProvider)return {outcome:'already-clear',mode:before};
  if(transport==='rpc'){
   const rpcWire=requireRpcWire();
   const resp=await postGwtRpc(page,buildServiceRpcRequest(base,rpcWire,'AuthenticationService','clearEnterDataAsMode',[],[]));
   if(resp.status!==200||!resp.body.startsWith('//OK['))fail('MODE_TRANSITION_FAILED','Clearing Enter Data As RPC failed');
   rpcState={shadowedUser:before.shadowedUser,enterDataAsProvider:null};
   return {outcome:'cleared',mode:await readMode()};
  }
  const rpc=waitAuthRpc('clearEnterDataAsMode');
  await page.locator('[id="enterDataAsProviderAnchor"]').click();
  const resp=await rpc;
  if(resp.status()!==200||!(await resp.text()).startsWith('//OK['))fail('MODE_TRANSITION_FAILED','Clearing Enter Data As failed');
  await page.locator('[id="enterDataAsProviderAnchor"]').waitFor({state:'hidden',timeout:15000});
  await ready();
  const after=await readMode();
  if(after.enterDataAsProvider)fail('MODE_TRANSITION_FAILED','Enter Data As remained active after clear');
  return {outcome:'cleared',mode:after};
 };

 const inspect=()=>withPageLock(page,readMode);
 const shadowUser=target=>withPageLock(page,()=>shadowUserUnlocked(target));
 const clearShadowMode=()=>withPageLock(page,clearShadowModeUnlocked);
 const enterDataAs=target=>withPageLock(page,()=>enterDataAsUnlocked(target));
 const clearEnterDataAs=()=>withPageLock(page,clearEnterDataAsUnlocked);

 const withContext=async(options,work)=>{
  if(!options||typeof options!=='object'||Array.isArray(options))fail('INVALID_INPUT','Context options object required');
  if(typeof work!=='function')fail('INVALID_INPUT','Work callback required');
  if(!options.shadow&&!options.enterDataAs)fail('INVALID_INPUT','Supply shadow and/or enterDataAs target');
  let changedShadow=false,changedEda=false,previousShadow=null,previousEda=null;
  const before=await inspect();
  previousShadow=before.shadowedUser;
  previousEda=before.enterDataAsProvider;
  try{
   if(options.shadow){
    const s=await shadowUser(options.shadow);
    changedShadow=s.outcome==='switched';
   }
   if(options.enterDataAs){
    const e=await enterDataAs(options.enterDataAs);
    changedEda=e.outcome==='switched';
   }
   const active=await inspect();
   return await work(active);
  }finally{
   // Restore EDA first, then Shadow Mode; preserve any primary error from work().
   if(changedEda){
    try{
     if(previousEda&&!changedShadow)await enterDataAs({providerName:previousEda});
     else await clearEnterDataAs();
    }catch{}
   }
   if(changedShadow){
    try{
     if(previousShadow)await shadowUser({username:previousShadow});
     else await clearShadowMode();
    }catch{}
   }
  }
 };

 return {connection,inspect,shadowUser,clearShadowMode,enterDataAs,clearEnterDataAs,withContext};
}
