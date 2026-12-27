import {pageConnection} from './connection.mjs';
import {normalizeProfileAlias} from './client-profile.mjs';
import {buildUpdateClientSexRpc,GwtDtoUnsupportedError} from './gwt-dto.mjs';
import {decodeMappedResponse} from './gwt-mapped.mjs';
import {buildMappedRequest,buildPicklistDataRequest,buildServiceRpcRequest,decodeGwtPicklistData,getSessionWire,postGwtBatch,postGwtRpc,readClientRecordHql} from './gwt-wire.mjs';
import {withPageLock} from './page-lock.mjs';

const SAFE_PROFILE_TEXT=/^[A-Za-z0-9 '.-]*$/;
const FAST_INSPECT_SYMBOL=Symbol.for('wellsky-sdk.profile-fast-inspect');

const nameLabels={firstName:'Client First Name',middleName:'Client Middle Name',lastName:'Client Last Name',suffix:'Client Suffix'};
const rowLabels={search_alias:'Alias',socSecNo:'Social Security',nameDataQuality:'Name Data Quality',ssnDataQuality:'SSN Data Quality',veteranStatus:'U.S. Military Veteran?',sex:'Sex'};
const PROFILE_PICKLISTS=[['nameDataQuality','NAMEDATAQUALITY'],['ssnDataQuality','SSNDATAQUALITY'],['veteranStatus','ENHANCEDYESNO'],['sex','HUD_SEX']];
const id=n=>{if(!Number.isSafeInteger(n)||n<=0)throw Error('Positive client ID required');};

// Runs inside the page. Only a classification leaves the DOM, never validation text.
function profileSaveState(form) {
 const visible=el=>!!el?.isConnected&&el.getClientRects().length>0&&getComputedStyle(el).visibility==='visible';
 if(!visible(form))return 'closed';
 // WellSky displays this specific instruction in a GWT alert separate from the form.
 for(const label of document.querySelectorAll('table[role="alert"] div.gwt-Label')){
  if(visible(label)&&!form.contains(label)&&/\benter valid characters for the name and alias\b/i.test(label.innerText.replace(/\s+/g,' ')))return 'name-alias-characters';
 }
 for(const el of document.querySelectorAll('[role="alert"],[role="alertdialog"],[role="dialog"],.gwt-DialogBox,.error,.errorMessage,.gwt-HTML-error')){
  if(!visible(el)||el.contains(form))continue;
  if(el.querySelector('input:not([type=button]):not([type=submit]):not([type=hidden]),select,textarea'))continue;
  const text=el.innerText;
  if(!/\b(?:invalid|validation)\b/i.test(text))continue;
  if(!el.matches('[role="alert"],[role="alertdialog"],.error,.errorMessage,.gwt-HTML-error')&&
     !/\b(?:validation (?:error|failed)|(?:is|are) invalid|invalid (?:entry|input|value|character|format|field))\b/i.test(text))continue;
  return 'validation';
 }
 return false;
}

/** Internal form primitives. Caller holds the page lock through Cancel. */
export function clientRecordForm(page) {
 const connection=pageConnection(page),base=connection.moduleBaseUrl;
 const ready=()=>page.waitForFunction(()=>!document.body.innerText.includes('Processing...')&&!document.body.innerText.includes('Loading...'),null,{timeout:30000});
 const dialog=()=>page.getByRole('dialog',{name:'Client Record',exact:true});
 const row=label=>dialog().getByText(label,{exact:true}).locator('xpath=ancestor::tr[.//input or .//select][1]');
 const cancel=async()=>{if(await dialog().isVisible()){await dialog().getByRole('button',{name:'Cancel',exact:true}).click();await dialog().waitFor({state:'hidden'});}};
 const navigate=async clientId=>{
  id(clientId);if(new URL(page.url()).origin+new URL(page.url()).pathname!==base+'index.html')throw Error('Configured application page required');await ready();
  if(await page.locator('[role=dialog]:visible').count())throw Error('Close dialogs before profile workflow');
  // Leaving the client discards the cached model without reloading the authenticated app.
  if(/Client - \(\d+\)/.test(await page.locator('body').innerText())){
   await page.getByRole('tab',{name:'Client Information',exact:true}).click();await page.getByRole('tab',{name:'Summary',exact:true}).click();await ready();
   await page.getByRole('button',{name:'Exit',exact:true}).click();await page.waitForURL(u=>u.hash==='#clientPointClientMain');await ready();
  }
  await page.goto(base+'index.html#loadClient;clientId='+clientId);
  await page.waitForFunction(clientId=>document.body.innerText.includes(`Client - (${clientId})`)&&!document.body.innerText.includes('Processing...')&&!document.body.innerText.includes('Loading...'),clientId,{timeout:30000});
 };
 const openRecord=async()=>{
  await page.getByRole('tab',{name:'Client Profile',exact:true}).click();await ready();
  await page.getByTitle('Edit Client Record',{exact:true}).click();await dialog().waitFor();await ready();
  await page.waitForFunction(()=>[...document.querySelectorAll('[role="dialog"] select')].length===4&&[...document.querySelectorAll('[role="dialog"] select')].every(e=>e.options.length>1),null,{timeout:30000});
 };
 const read=async({visibleOnly=false}={})=>{
  const values={},choices={};
  for(const [key,label] of Object.entries(nameLabels)){
   const field=dialog().getByLabel(label,{exact:true});
   if(visibleOnly&&!await field.isVisible())throw Error('Client name unavailable');
   values[key]=await field.inputValue();
  }
  for(const [key,label] of Object.entries(rowLabels)){
   const field=row(label).locator(key==='search_alias'||key==='socSecNo'?'input':'select');
   if(visibleOnly&&await field.filter({visible:true}).count()!==(key==='socSecNo'?3:1))throw Error('Client field unavailable');
   if(key==='socSecNo'){
    if(visibleOnly&&await field.evaluateAll(es=>es.some(e=>e.type==='password'||(getComputedStyle(e).webkitTextSecurity||'none')!=='none')))throw Error('Masked Client field');
    const parts=await field.evaluateAll(es=>es.map(e=>({value:e.value,maxLength:e.maxLength})));
    if(JSON.stringify(parts.map(p=>p.maxLength))!=='[3,2,4]')throw Error('SSN widget changed');values[key]=parts.map(p=>p.value).join('');
   }else{
    if(await field.count()!==1)throw Error('Profile field is ambiguous');const value=await field.inputValue();values[key]=value==='-Select-'?'':value;
    if(key!=='search_alias')choices[key]=(await field.locator('option').allTextContents()).filter(v=>v!=='-Select-');
   }
  }
  return {values,choices};
 };
 return {connection,base,ready,dialog,row,cancel,navigate,openRecord,read};
}

/** Fresh Client Record forms; Sex is saved by the UI's current GWT serializer. */
export function createClientProfileUi({page}) {
 const {connection,base,ready,dialog,row,cancel,navigate,openRecord,read}=clientRecordForm(page);
 const open=async clientId=>{await navigate(clientId);await openRecord();};
 let cachedPicklistPolicy,cachedChoices,cachedPicklistBody;
 const inspectFast=async(clientId,wire)=>{
  id(clientId);if(new URL(page.url()).origin+new URL(page.url()).pathname!==base+'index.html')throw Error('Configured application page required');await ready();
  if(await page.locator('[role=dialog]:visible').count())throw Error('Close dialogs before profile workflow');
  const hql=`SELECT c.clientId AS clientId, c.active AS active, c.firstName AS firstName, c.middleName AS middleName, c.lastName AS lastName, c.suffix AS suffix, c.searchAlias AS search_alias, c.socSecNo AS socSecNo, c.nameDataQualityValue.name AS nameDataQuality, c.ssnDataQualityValue.name AS ssnDataQuality, c.veteranStatus.name AS veteranStatus, c.sex.name AS sex FROM SpClient AS c WHERE c.clientId = ${clientId}`;
  const needChoices=!cachedChoices||!cachedPicklistBody||cachedPicklistPolicy!==wire.policy;
  const reqs=[buildMappedRequest(base,wire,hql,5)];
  if(needChoices)reqs.push(buildPicklistDataRequest(base,wire,PROFILE_PICKLISTS.map(([,c])=>c)));
  const [clientRes,plRes]=await postGwtBatch(page,reqs);
  if(clientRes.status!==200)throw Error('Client Record HQL read failed');
  const data=decodeMappedResponse(clientRes.body);
  if(data.total!==1||data.rows.length!==1)throw Error('Client Record HQL row missing');
  const row=data.rows[0];
  if(row.clientId!==clientId||row.active!==true)throw Error('Active Client Record unavailable');
  const str=v=>v===null||v===undefined?'':typeof v==='string'?v:(()=>{throw Error('Invalid Client Record field');})();
  const values={
   firstName:str(row.firstName),middleName:str(row.middleName),lastName:str(row.lastName),suffix:str(row.suffix),
   search_alias:str(row.search_alias),socSecNo:str(row.socSecNo),
   nameDataQuality:str(row.nameDataQuality),ssnDataQuality:str(row.ssnDataQuality),veteranStatus:str(row.veteranStatus),sex:str(row.sex),
  };
  if(values.socSecNo&&!/^[0-9X]{1,9}$/.test(values.socSecNo))throw Error('Unexpected stored SSN format');
  if(needChoices){
   if(!plRes||plRes.status!==200||!plRes.body.startsWith('//OK['))throw Error('Profile picklists unavailable');
   const map=decodeGwtPicklistData(plRes.body);
   const next={};
   for(const [field,code] of PROFILE_PICKLISTS){
    const opts=(map.get(code)??[]).filter(v=>v.active&&!v.isHeader&&typeof v.name==='string'&&v.name).map(v=>v.name);
    if(!opts.length)throw Error('Empty profile picklist: '+code);
    next[field]=opts;
   }
   cachedPicklistPolicy=wire.policy;cachedChoices=next;cachedPicklistBody=plRes.body;
  }
  const choices=Object.fromEntries(Object.entries(cachedChoices).map(([k,v])=>[k,[...v]]));
  for(const [field] of PROFILE_PICKLISTS)if(values[field]&&!choices[field].includes(values[field]))throw Error('Stored profile choice missing from picklist');
  const snapshot={values,choices};
  Object.defineProperty(snapshot,FAST_INSPECT_SYMBOL,{value:true});
  return snapshot;
 };
 const inspect=(clientId,options)=>withPageLock(page,async()=>{
  const wire=options?.preferUi===true?undefined:getSessionWire(page,base);
  if(wire){
   try{return await inspectFast(clientId,wire);}
   catch(err){if(err.message==='Configured application page required'||err.message==='Close dialogs before profile workflow'||err.message==='Positive client ID required')throw err;}
  }
  await open(clientId);try{return await read();}finally{await cancel();}
 });
 const updateSexFast=async({clientId,sex,expected,beforeSave,requireUnchangedSex,normalizeAliasParentheses},wire)=>{
  id(clientId);if(new URL(page.url()).origin+new URL(page.url()).pathname!==base+'index.html')throw Error('Configured application page required');await ready();
  if(await page.locator('[role=dialog]:visible').count())throw Error('Close dialogs before profile workflow');
  const hql=`SELECT c.clientId AS clientId, c.active AS active, c.firstName AS firstName, c.middleName AS middleName, c.lastName AS lastName, c.suffix AS suffix, c.searchAlias AS search_alias, c.socSecNo AS socSecNo, c.nameDataQualityValue.name AS nameDataQuality, c.ssnDataQualityValue.name AS ssnDataQuality, c.veteranStatus.name AS veteranStatus, c.sex.name AS sex FROM SpClient AS c WHERE c.clientId = ${clientId}`;
  const needChoices=!cachedChoices||!cachedPicklistBody||cachedPicklistPolicy!==wire.policy;
  const reqs=[
   buildMappedRequest(base,wire,hql,5),
   buildServiceRpcRequest(base,wire,'ClientService','getClient',['I'],[String(clientId)]),
  ];
  if(needChoices)reqs.push(buildPicklistDataRequest(base,wire,PROFILE_PICKLISTS.map(([,c])=>c)));
  const [hqlRes,clientRes,plRes]=await postGwtBatch(page,reqs);
  if(hqlRes.status!==200||clientRes.status!==200||!clientRes.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('profile-read-failed');
  let data;
  try{data=decodeMappedResponse(hqlRes.body);}catch(err){throw new GwtDtoUnsupportedError('profile-hql-decode:'+err.message);}
  if(data.total!==1||data.rows.length!==1)throw new GwtDtoUnsupportedError('profile-hql-missing');
  const row=data.rows[0];
  if(row.clientId!==clientId||row.active!==true)throw new GwtDtoUnsupportedError('profile-inactive');
  const str=v=>v===null||v===undefined?'':typeof v==='string'?v:(()=>{throw new GwtDtoUnsupportedError('profile-field-type');})();
  const values={
   firstName:str(row.firstName),middleName:str(row.middleName),lastName:str(row.lastName),suffix:str(row.suffix),
   search_alias:str(row.search_alias),socSecNo:str(row.socSecNo),
   nameDataQuality:str(row.nameDataQuality),ssnDataQuality:str(row.ssnDataQuality),veteranStatus:str(row.veteranStatus),sex:str(row.sex),
  };
  if(values.socSecNo&&!/^[0-9X]{1,9}$/.test(values.socSecNo))throw new GwtDtoUnsupportedError('profile-ssn-format');
  if(needChoices){
   if(!plRes||plRes.status!==200||!plRes.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('profile-picklists-failed');
   let map;
   try{map=decodeGwtPicklistData(plRes.body);}catch(err){throw new GwtDtoUnsupportedError('profile-picklists-decode:'+err.message);}
   const next={};
   for(const [field,code] of PROFILE_PICKLISTS){
    const opts=(map.get(code)??[]).filter(v=>v.active&&!v.isHeader&&typeof v.name==='string'&&v.name).map(v=>v.name);
    if(!opts.length)throw new GwtDtoUnsupportedError('profile-picklist-empty:'+code);
    next[field]=opts;
   }
   cachedPicklistPolicy=wire.policy;cachedChoices=next;cachedPicklistBody=plRes.body;
  }
  const choices=Object.fromEntries(Object.entries(cachedChoices).map(([k,v])=>[k,[...v]]));
  for(const [field] of PROFILE_PICKLISTS)if(values[field]&&!choices[field].includes(values[field]))throw new GwtDtoUnsupportedError('profile-stored-choice-missing');
  const current={values,choices};
  if(!current.choices.sex.includes(sex))throw Error('Sex option unavailable');
  for(const [key,value] of Object.entries(expected))if((requireUnchangedSex||key!=='sex')&&current.values[key]!==value)throw new GwtDtoUnsupportedError('profile-hql-expected-mismatch');
  let newAlias;
  if(normalizeAliasParentheses){
   if(current.values.sex!==expected.sex||normalizeProfileAlias(expected.search_alias)===expected.search_alias)throw Error('Client Record changed before alias and Sex save');
   newAlias=normalizeProfileAlias(expected.search_alias);
  }else if(current.values.sex===sex)return current;
  // Fall back to UI when any name or target alias has characters that can trigger WellSky's client-side validation alert.
  const targetAlias=newAlias??values.search_alias;
  if(![values.firstName,values.middleName,values.lastName,values.suffix,targetAlias].every(v=>SAFE_PROFILE_TEXT.test(v))){
   throw new GwtDtoUnsupportedError('profile-unsafe-name-alias-chars');
  }
  const rpc=buildUpdateClientSexRpc({moduleBaseUrl:base,wire,clientBody:clientRes.body,picklistBody:cachedPicklistBody,clientId,sex,expected:values,newAlias});
  await beforeSave();
  const saved=await postGwtRpc(page,rpc);
  if(saved.status!==200||!saved.body.startsWith('//OK['))throw Error('Client Record save failed');
  const hqlValues=await readClientRecordHql(page,base,wire,clientId);
  const wanted={...expected,...(normalizeAliasParentheses?{search_alias:newAlias}:{}),sex};
  if(!Object.keys(wanted).every(k=>hqlValues[k]===wanted[k]))throw Error('Client Record save did not persist');
  return {values:hqlValues,choices:current.choices};
 };
 const updateSex=({clientId,sex,expected,beforeSave,afterSaveClick,requireUnchangedSex=false,normalizeAliasParentheses=false})=>withPageLock(page,async()=>{
  const wire=getSessionWire(page,base);
  if(wire&&!afterSaveClick){
   let committed=false;
   try{
    return await updateSexFast({clientId,sex,expected,beforeSave:async()=>{committed=true;await beforeSave();},requireUnchangedSex,normalizeAliasParentheses},wire);
   }catch(err){
    if(committed||!(err instanceof GwtDtoUnsupportedError))throw err;
   }
  }
  await open(clientId);let attempted=false,verified=false;
  try{
   const current=await read();
   if(!current.choices.sex.includes(sex))throw Error('Sex option unavailable');
   for(const [key,value] of Object.entries(expected))if((requireUnchangedSex||key!=='sex')&&current.values[key]!==value)throw Error('Client Record changed before Sex save');
   if(normalizeAliasParentheses){
    if(current.values.sex!==expected.sex||normalizeProfileAlias(expected.search_alias)===expected.search_alias)throw Error('Client Record changed before alias and Sex save');
    await row('Alias').locator('input').fill(normalizeProfileAlias(expected.search_alias));
   }else if(current.values.sex===sex)return current;
   await row('Sex').locator('select').selectOption({label:sex});
   if(normalizeAliasParentheses){
    const edited=await read(),wanted={...expected,search_alias:normalizeProfileAlias(expected.search_alias),sex};
    if(!Object.keys(wanted).every(k=>edited.values[k]===wanted[k]))throw Error('Client Record changed before alias and Sex save');
   }
   const form=await dialog().elementHandle();
   try{
    const previous=await page.evaluate(profileSaveState,form);
    await beforeSave();attempted=true;
    await dialog().getByRole('button',{name:'Save',exact:true}).click();
    afterSaveClick?.();
    if(previous)await dialog().waitFor({state:'hidden'});
    else{
     const outcome=await page.waitForFunction(profileSaveState,form,{polling:150});
     try{
      const state=await outcome.jsonValue();
      if(state==='validation'||state==='name-alias-characters'){
       // Discard the blocked form before reusing this page. No other button is pressed.
       await page.goto(base+'index.html',{waitUntil:'domcontentloaded'}).catch(()=>{});
       throw Object.assign(Error('Client Record displayed a validation alert after Save'),{code:state==='name-alias-characters'?'PROFILE_UI_NAME_ALIAS_CHARACTERS':'PROFILE_UI_VALIDATION'});
      }
     }finally{await outcome.dispose();}
    }
   }finally{await form.dispose();}
   await ready();
   const wire=getSessionWire(page,base);
   if(wire){
    try{
     const hqlValues=await readClientRecordHql(page,base,wire,clientId);
     const wanted={...expected,...(normalizeAliasParentheses?{search_alias:normalizeProfileAlias(expected.search_alias)}:{}),sex};
     if(Object.keys(wanted).every(k=>hqlValues[k]===wanted[k])){verified=true;return {values:hqlValues,choices:current.choices};}
    }catch{}
   }
   await open(clientId);const result=await read();if(result.values.sex!==sex||normalizeAliasParentheses&&result.values.search_alias!==normalizeProfileAlias(expected.search_alias))throw Error('Client Record save did not persist');verified=true;return result;
  }finally{if(!attempted||verified)await cancel();}
 });
 return {connection,inspect,updateSex};
}
