import {sessionGeneration} from './session-authentication.mjs';
import {decodeMappedResponse} from './gwt-mapped.mjs';

const RPC_INTERFACE='com.bowmansystems.sp5.core.client.services.GenericService';
const GWT_ALPHABET='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789$_';
const sessionWires=new WeakMap();

function parseGwtResponse(body) {
 if(typeof body!=='string'||!body.startsWith('//OK[')||body.length>5_000_000)throw Error('GWT read failed');
 const values=JSON.parse(body.slice(4).replace(/"(?:[^"\\]|\\.)*"|'([A-Za-z0-9$_]+)'/g,(token,long)=>long===undefined?token.replace(/\\(?:x([0-9a-fA-F]{2})|.)/g,(escape,hex)=>hex===undefined?escape:`\\u00${hex}`):JSON.stringify(long)));
 if(values.pop()!==7||values.pop()!==0)throw Error('Unsupported GWT response');
 const strings=values.pop();
 if(!Array.isArray(strings)||strings.some(s=>typeof s!=='string'))throw Error('Invalid GWT strings');
 return {values,strings};
}

function decodeGwtLong(token) {
 if(typeof token!=='string'||!token.length)throw Error('Invalid GWT long');
 let n=0n;
 for(const c of token){
  const digit=GWT_ALPHABET.indexOf(c);
  if(digit<0)throw Error('Invalid GWT long');
  n=n*64n+BigInt(digit);
 }
 n=BigInt.asIntN(64,n);
 const number=Number(n);
 if(!Number.isSafeInteger(number))throw Error('GWT integer exceeds safe range');
 return number;
}

/** Passively capture the active session's GWT policy and headers from any /service/ request.
 * Automatically invalidates when sessionGeneration(page) changes on reauthentication. */
export function attachSessionWire(page,moduleBaseUrl) {
 const existing=sessionWires.get(page);
 if(existing?.listener){
  if(existing.generation==='unmanaged'&&sessionGeneration(page)!=='unmanaged')existing.generation=sessionGeneration(page);
  return existing.detach;
 }
 const prefix=moduleBaseUrl+'service/';
 const gen=sessionGeneration(page);
 const inheritedWire=existing?.wire&&existing.moduleBaseUrl===moduleBaseUrl&&existing.generation===gen?existing.wire:undefined;
 const state={generation:gen,wire:inheritedWire,moduleBaseUrl};
 const listener=request=>{
  if(!request.url().startsWith(prefix))return;
  const body=request.postData();
  if(!body?.startsWith('7|0|'))return;
  const tokens=body.split('|');
  const policy=tokens[4];
  if(!policy||!/^[A-Fa-f0-9]{16,64}$/.test(policy))return;
  const capturedGen=sessionGeneration(page);
  Promise.resolve(request.allHeaders()).then(h=>{
   const headers=Object.fromEntries(['content-type','x-gwt-module-base','x-gwt-permutation'].map(k=>[k,h?.[k]]));
   if(Object.values(headers).some(v=>typeof v!=='string'||!v))return;
   if(sessionGeneration(page)!==capturedGen)return;
   state.generation=capturedGen;
   state.wire={policy,headers};
  }).catch(()=>{});
 };
 state.listener=listener;
 state.detach=()=>{
  if(typeof page.off==='function')page.off('request',listener);
  sessionWires.delete(page);
 };
 if(typeof page.on==='function')page.on('request',listener);
 sessionWires.set(page,state);
 return state.detach;
}

export function getSessionWire(page,moduleBaseUrl) {
 const state=sessionWires.get(page);
 if(!state?.wire)return undefined;
 if(state.generation!==sessionGeneration(page)){state.wire=undefined;return undefined;}
 if(moduleBaseUrl&&state.moduleBaseUrl!==moduleBaseUrl)return undefined;
 return state.wire;
}

export function setSessionWire(page,moduleBaseUrl,wire) {
 const existing=sessionWires.get(page);
 if(existing){
  existing.generation=sessionGeneration(page);
  existing.moduleBaseUrl=moduleBaseUrl;
  existing.wire=wire;
 }else{
  sessionWires.set(page,{generation:sessionGeneration(page),moduleBaseUrl,wire});
 }
}

export function clearSessionWire(page) {
 const state=sessionWires.get(page);
 if(state)state.wire=undefined;
}

export function buildMappedRequest(moduleBaseUrl,wire,query,limit=1001,offset=0) {
 if(!wire||!/^SELECT /.test(query)||/[|\\\r\n]/.test(query))throw Error('Invalid mapped read');
 const strings=[moduleBaseUrl,wire.policy,RPC_INTERFACE,'getMappedResults','java.lang.String/2004016611','java.util.HashMap/1797211028','I','Z',query+` LIMIT ${limit},${offset}`];
 const body=['7','0',strings.length,...strings,1,2,3,4,5,5,6,7,7,8,9,0,0,limit,1,''].join('|');
 return {url:moduleBaseUrl+'service/MetaQueryService',headers:wire.headers,body};
}

export function buildServiceRpcRequest(moduleBaseUrl,wire,service,method,paramTypes,args) {
 if(!wire||!service||!method)throw Error('Invalid GWT service RPC');
 const strings=[moduleBaseUrl,wire.policy,RPC_INTERFACE,method,...paramTypes];
 const typeIdxs=paramTypes.map((_,i)=>i+5);
 const body=['7','0',strings.length,...strings,1,2,3,4,paramTypes.length,...typeIdxs,...args,''].join('|');
 return {url:moduleBaseUrl+'service/'+service,headers:wire.headers,body};
}

export async function postGwtRpc(page,request,timeoutMs=30000) {
 return page.evaluate(async({url,headers,body,timeoutMs})=>{
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
  try{
   const r=await fetch(url,{method:'POST',headers,body,credentials:'same-origin',redirect:'error',signal:controller.signal});
   return {status:r.status,body:await r.text()};
  }finally{clearTimeout(timer);}
 },{...request,timeoutMs});
}

export async function postGwtBatch(page,requests,timeoutMs=30000) {
 if(!requests.length)return [];
 if(requests.length===1)return [await postGwtRpc(page,requests[0],timeoutMs)];
 return page.evaluate(async({requests,timeoutMs})=>{
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
  try{
   return await Promise.all(requests.map(async({url,headers,body})=>{
    const r=await fetch(url,{method:'POST',headers,body,credentials:'same-origin',redirect:'error',signal:controller.signal});
    return {status:r.status,body:await r.text()};
   }));
  }finally{clearTimeout(timer);}
 },{requests,timeoutMs});
}

/** Decode ClientService.getClientDateOfBirth response into epoch milliseconds or null. */
export function decodeGwtDate(body) {
 const {values,strings}=parseGwtResponse(body);
 if(values.length===1&&values[0]===0&&strings.length===0)return null;
 if(values.length===2&&values[1]===1&&typeof values[0]==='string'&&strings.length===1&&strings[0].startsWith('java.util.Date/')){
  return decodeGwtLong(values[0]);
 }
 throw Error('Unexpected GWT Date response');
}

/** Decode HouseholdService.getCurrentClientHouseholds(clientId, true) LinkedHashMap response.
 * Validates the root LinkedHashMap, entry count, and HouseholdRelationshipInfo member labels. */
export function decodeGwtHouseholdClientIds(body,targetClientId,{strict=false}={}) {
 const {values,strings}=parseGwtResponse(body);
 if(!values.length)throw Error('Invalid household response');
 const rootTag=values[values.length-1];
 if(!Number.isSafeInteger(rootTag)||rootTag<1||!strings[rootTag-1]?.startsWith('java.util.LinkedHashMap/'))throw Error('Invalid household map response');
 // Empty LinkedHashMap: //OK[0,0,1,["java.util.LinkedHashMap/..."],0,7] -> values = [0, 0, 1]
 if(values.length===3&&values[0]===0&&values[1]===0&&values[2]===1&&(!strict||strings.length===1)){
  return {hasHouseholds:false,clientIds:[targetClientId]};
 }
 // LinkedHashMap serializes: rootTag (at end), accessOrderFlag (0 or 1), entryCount (values[len-3])
 const entryCount=values[values.length-3];
 if(!Number.isSafeInteger(entryCount)||entryCount<0)throw Error('Invalid household map count');
 if(strict&&(!entryCount||![0,1].includes(values.at(-2))))throw Error('Unverified household map');
 if(entryCount===0)return {hasHouseholds:false,clientIds:[targetClientId]};
 const infoTag=strings.findIndex(s=>s.startsWith('com.bowmansystems.sp5.core.client.dto.HouseholdRelationshipInfo/'))+1;
 if(!infoTag)throw Error('Missing HouseholdRelationshipInfo in household response');
 const ids=new Set(strict?[]:[targetClientId]);
 let foundInfo=0;
 // Each HouseholdRelationshipInfo appears in the reverse stream as [..., labelStringIdx, infoTag].
 for(let i=values.length-(strict?4:1);i>=1;i--){
  if(values[i]!==infoTag)continue;
  const labelIdx=values[i-1];
  if(!Number.isSafeInteger(labelIdx)||labelIdx<1||labelIdx>strings.length){
   if(strict)throw Error('Invalid household label');
   continue;
  }
  const label=strings[labelIdx-1];
  const match=/^\((\d+)\)\s/.exec(label);
  if(match){
   const cid=Number(match[1]);
   if(!Number.isSafeInteger(cid)||cid<=0)throw Error('Invalid household member client ID');
   ids.add(cid);
   foundInfo++;
   if(strict)i--;
  }else if(strict)throw Error('Unrecognized household member');
 }
 if(strict){
  const omitted=strings.some(s=>{const label=/^\((\d+)\)\s/.exec(s);return label&&!ids.has(Number(label[1]));});
  if(omitted||!ids.has(targetClientId)||foundInfo<entryCount||values[0]===infoTag)throw Error('Incomplete household map');
 }
 if(!foundInfo)throw Error('Incomplete household member response');
 return {hasHouseholds:true,clientIds:[...ids].sort((a,b)=>a-b)};
}

/** Read all 10 Client Record fields for an active client via a single SpClient HQL query. */
export async function readClientRecordHql(page,moduleBaseUrl,wire,clientId) {
 const query=`SELECT c.clientId AS clientId, c.active AS active, c.firstName AS firstName, c.middleName AS middleName, c.lastName AS lastName, c.suffix AS suffix, c.searchAlias AS search_alias, c.socSecNo AS socSecNo, c.nameDataQualityValue.name AS nameDataQuality, c.ssnDataQualityValue.name AS ssnDataQuality, c.veteranStatus.name AS veteranStatus, c.sex.name AS sex FROM SpClient AS c WHERE c.clientId = ${clientId}`;
 const response=await postGwtRpc(page,buildMappedRequest(moduleBaseUrl,wire,query,5));
 if(response.status!==200)throw Error('Client Record HQL read failed');
 const data=decodeMappedResponse(response.body);
 if(data.total!==1||data.rows.length!==1)throw Error('Client Record HQL row missing');
 const row=data.rows[0];
 if(row.clientId!==clientId||row.active!==true)throw Error('Active Client Record unavailable');
 const str=v=>v===null||v===undefined?'':typeof v==='string'?v:(()=>{throw Error('Invalid Client Record field');})();
 return {
  firstName:str(row.firstName),
  middleName:str(row.middleName),
  lastName:str(row.lastName),
  suffix:str(row.suffix),
  search_alias:str(row.search_alias),
  socSecNo:str(row.socSecNo),
  nameDataQuality:str(row.nameDataQuality),
  ssnDataQuality:str(row.ssnDataQuality),
  veteranStatus:str(row.veteranStatus),
  sex:str(row.sex),
 };
}

/** Build a PicklistService.getPicklistData(String[] codes, int maxItems) GWT-RPC request. */
export function buildPicklistDataRequest(moduleBaseUrl,wire,codes,maxItems=500) {
 if(!wire||!Array.isArray(codes)||!codes.length||codes.some(c=>typeof c!=='string'||!/^[A-Z0-9_]+$/.test(c)))throw Error('Invalid picklist data request');
 const strings=[moduleBaseUrl,wire.policy,RPC_INTERFACE,'getPicklistData','[Ljava.lang.String;/2600011424','I',...codes];
 const idxs=codes.map((_,i)=>i+7);
 const body=['7','0',strings.length,...strings,1,2,3,4,2,5,6,5,codes.length,...idxs,maxItems,''].join('|');
 return {url:moduleBaseUrl+'service/PicklistService',headers:wire.headers,body};
}

/** Decode PicklistService.getPicklistData response into Map<picklistCode, Array<{id,code,name,active,isHeader,displayOrder}>>. */
export function decodeGwtPicklistData(body) {
 const {values,strings}=parseGwtResponse(body);
 const refs=[];
 const pop=()=>{if(!values.length)throw Error('Truncated PicklistData response');return values.pop();};
 const str=idx=>{
  if(idx===0)return null;
  if(!Number.isSafeInteger(idx)||idx<1||idx>strings.length)throw Error('Invalid PicklistData string index');
  return strings[idx-1];
 };
 const readObj=()=>{
  const tag=pop();
  if(tag===0)return null;
  if(tag<0){if(-tag>refs.length)throw Error('Invalid PicklistData reference');return refs[-tag-1];}
  const type=strings[tag-1],slot=refs.length;
  refs.push(null);
  let val;
  if(type==='[Lcom.bowmansystems.sp5.core.client.dto.PicklistData;/181020494'||type==='java.util.ArrayList/4159755760'){
   const len=pop();if(!Number.isSafeInteger(len)||len<0||len>10000)throw Error('Invalid PicklistData list size');
   val=[];refs[slot]=val;
   for(let i=0;i<len;i++)val.push(readObj());
  }else if(type==='com.bowmansystems.sp5.core.client.dto.PicklistData/3492091038'){
   val={};refs[slot]=val;
   val.values=readObj();
   val.picklist=readObj();
  }else if(type==='java.lang.Boolean/476441737'){
   const n=pop();if(n!==0&&n!==1)throw Error('Invalid PicklistData boolean');val=Boolean(n);
  }else if(type==='java.lang.Integer/3438268394'){
   val=pop();if(!Number.isSafeInteger(val))throw Error('Invalid PicklistData integer');
  }else if(type==='java.util.Date/3385151746'){
   val=pop();
  }else if(type==='com.bowmansystems.sp5.model.client.SpPicklistValue/12449620'){
   val={};refs[slot]=val;
   for(let f=1;f<=28;f++){
    if(f===1)val.active=readObj();
    else if(f===5)val.code=str(pop());
    else if(f===8)val.displayOrder=readObj();
    else if(f===9)val.isHeader=Boolean(readObj());
    else if(f===14)val.name=str(pop());
    else if(f===18)val.id=readObj();
    else readObj();
   }
  }else if(type==='com.bowmansystems.sp5.model.client.SpPicklist/1400690460'){
   val={};refs[slot]=val;
   for(let f=1;f<=24;f++){
    if(f===2)val.code=str(pop());
    else if(f===5||f===9)str(pop());
    else if(f===13)val.id=readObj();
    else readObj();
   }
  }else{
   throw Error(`Unsupported PicklistData type: ${type}`);
  }
  refs[slot]=val;
  return val;
 };
 const list=readObj();
 if(values.length||!Array.isArray(list))throw Error('Incomplete PicklistData response');
 const map=new Map();
 for(const item of list){
  const code=item?.picklist?.code;
  if(typeof code!=='string'||!code||!Array.isArray(item.values))throw Error('Invalid PicklistData entry');
  map.set(code,item.values.map(v=>({
   id:v.id,code:v.code??null,name:v.name??'',active:v.active===true,isHeader:v.isHeader===true,displayOrder:v.displayOrder??null,
  })));
 }
 return map;
}

export async function readPicklistData(page,moduleBaseUrl,wire,codes,maxItems=500) {
 const res=await postGwtRpc(page,buildPicklistDataRequest(moduleBaseUrl,wire,codes,maxItems));
 if(res.status!==200||!res.body.startsWith('//OK['))throw Error('PicklistData read failed');
 return decodeGwtPicklistData(res.body);
}

/** Build ProviderPreferenceService.getProviderPreferencesByNames(Integer providerId, ArrayList<String> names). */
export function buildProviderPreferencesRequest(moduleBaseUrl,wire,providerId,names) {
 if(!wire||!Number.isSafeInteger(providerId)||providerId<1||!Array.isArray(names)||!names.length||names.some(n=>typeof n!=='string'||!/^[a-z0-9_]+$/.test(n)))throw Error('Invalid provider preference request');
 const strings=[moduleBaseUrl,wire.policy,RPC_INTERFACE,'getProviderPreferencesByNames','java.lang.Integer/3438268394','java.util.ArrayList/4159755760','java.lang.String/2004016611',...names];
 const nameTokens=names.flatMap((_,i)=>[7,i+8]);
 const body=['7','0',strings.length,...strings,1,2,3,4,2,5,6,5,providerId,6,names.length,...nameTokens,''].join('|');
 return {url:moduleBaseUrl+'service/ProviderPreferenceService',headers:wire.headers,body};
}

/** Decode ProviderPreferenceService.getProviderPreferencesByNames response into Map<prefName, boolean>. */
export function decodeProviderPreferences(body,expectedProviderId) {
 const {values,strings}=parseGwtResponse(body);
 const refs=[];
 const pop=()=>{if(!values.length)throw Error('Truncated provider preference response');return values.pop();};
 const str=idx=>{
  if(idx===0)return null;
  if(!Number.isSafeInteger(idx)||idx<1||idx>strings.length)throw Error('Invalid provider preference string index');
  return strings[idx-1];
 };
 const readObj=()=>{
  const tag=pop();
  if(tag===0)return null;
  if(tag<0){if(-tag>refs.length)throw Error('Invalid provider preference reference');return refs[-tag-1];}
  const type=strings[tag-1],slot=refs.length;
  refs.push(null);
  let val;
  if(type==='java.util.ArrayList/4159755760'){
   const len=pop();if(!Number.isSafeInteger(len)||len<0||len>500)throw Error('Invalid provider preference list size');
   val=[];refs[slot]=val;
   for(let i=0;i<len;i++)val.push(readObj());
  }else if(type==='java.lang.Boolean/476441737'){
   const n=pop();if(n!==0&&n!==1)throw Error('Invalid provider preference boolean');val=Boolean(n);
  }else if(type==='java.lang.Integer/3438268394'){
   val=pop();if(!Number.isSafeInteger(val))throw Error('Invalid provider preference integer');
  }else if(type==='java.util.Date/3385151746'){
   val=pop();
  }else if(type==='com.bowmansystems.sp5.model.client.SpPreference/1767455424'){
   // SpPreference has 21 fields: 13=description (str), 14=name (str), 16=product (str), 19=type (str)
   val={};refs[slot]=val;
   for(let f=1;f<=21;f++){
    if(f===13||f===16||f===19)str(pop());
    else if(f===14)val.name=str(pop());
    else readObj();
   }
  }else if(type==='com.bowmansystems.sp5.model.client.SpProviderPreference/3364765535'){
   // SpProviderPreference has 18 fields: 1=null, 2=SpPreference, 3=prefId, 4=null, 5=null/int, 6=providerId, 7=id, 8..10=int, 11=boolValue, 12..18=other values
   val={};refs[slot]=val;
   for(let f=1;f<=18;f++){
    if(f===2)val.preference=readObj();
    else if(f===6)val.providerId=readObj();
    else if(f===11)val.boolValue=readObj();
    else readObj();
   }
  }else{
   throw Error(`Unsupported provider preference type: ${type}`);
  }
  refs[slot]=val;
  return val;
 };
 const list=readObj();
 if(values.length||!Array.isArray(list))throw Error('Incomplete provider preference response');
 const map=new Map();
 for(const item of list){
  const name=item?.preference?.name;
  if(typeof name!=='string'||!name||item.providerId!==expectedProviderId||typeof item.boolValue!=='boolean'||map.has(name)){
   throw Error('Invalid provider preference entry');
  }
  map.set(name,item.boolValue);
 }
 return map;
}

/** Navigate a real WellSky session page to a client's Entry / Exit tab without opening any Entry dialog. */
export async function openClientEntryExitTab(page,moduleBaseUrl,clientId) {
 const ready=()=>page.waitForFunction(()=>!document.body.innerText.includes('Processing...')&&!document.body.innerText.includes('Loading...'),null,{timeout:30000});
 const control=name=>page.locator(`[id="${name}"]:visible`);
 const clientHeading=page.getByText(new RegExp(`^Client - \\(${clientId}\\)`));
 if(!await clientHeading.isVisible()){
  const switcher=page.locator('select:visible').filter({has:page.locator(`option[value="${clientId}"]`)});
  if(await switcher.count()===1&&await control('ClientMainView.householdSubmitButton').isVisible()){
   await switcher.selectOption(String(clientId));await control('ClientMainView.householdSubmitButton').click();
  }else{
   if(new URL(page.url()).hash===`#loadClient;clientId=${clientId}`)throw Error('Client navigation did not load the requested client');
   await page.goto(moduleBaseUrl+`index.html#loadClient;clientId=${clientId}`);
  }
  await clientHeading.waitFor();await ready();
 }
 const backdate=control('BackDateSystemDatePopup.useSysDateBtn');
 if(await backdate.count()){await backdate.last().click();await ready();}
 await page.getByRole('tab',{name:'Summary',exact:true}).click();await ready();
 await page.getByRole('tab',{name:'Entry / Exit',exact:true}).click();await ready();
}
