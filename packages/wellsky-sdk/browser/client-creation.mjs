import {apiScope} from './connection.mjs';
import {createHash} from 'node:crypto';
import {toItems} from '../dist/esm/index.js';
const digest=v=>createHash('sha256').update(JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x)).digest('hex');
const fields=['firstName','middleName','lastName','suffix','search_alias','nameDataQuality','socSecNo','ssnDataQuality','veteranStatus','dateEffective'];
const nameFields=['firstName','middleName','lastName','suffix'];
const visibilityDelayMs=120_000;
const veteranStatuses=['Yes (HUD)','No (HUD)',"Client doesn't know (HUD)",'Client prefers not to answer (HUD)','Data not collected (HUD)'];
const id=n=>{if(!Number.isSafeInteger(n)||n<1)throw Error('Positive client ID required');return n;};
const error=(code,message,details={})=>Object.assign(Error(message),{code,...details});
function prepareClientCreation(input){
 if(!input||Object.keys(input).some(k=>!['sourceId','body','allowDistinctClient'].includes(k))||typeof input.sourceId!=='string'||!input.sourceId.trim()||input.sourceId.length>500)throw Error('Stable source ID required');
 const body=structuredClone(input.body);if(!body||Object.keys(body).some(k=>!fields.includes(k))||!body.firstName?.trim()||!body.lastName?.trim())throw Error('Supported identity fields and names required; use DOB/profile helpers for assessment fields');
 if('veteranStatus' in body&&!veteranStatuses.includes(body.veteranStatus))throw error('INVALID_VETERAN_STATUS',`Veteran status must be omitted or one of: ${veteranStatuses.join('; ')}`);
 for(const [k,v]of Object.entries(body))if(typeof v!=='string'||/[\r\n\0]/.test(v)||v.length>255)throw Error('Invalid client identity field');
 if(body.socSecNo!==undefined&&!/^\d{9}$/.test(body.socSecNo))throw Error('SSN must contain nine digits');
 if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.000)?(?:Z|[+-]\d\d:\d\d)$/.test(body.dateEffective??'')||!Number.isFinite(Date.parse(body.dateEffective))||new Date(body.dateEffective.slice(0,19)+'Z').toISOString().slice(0,19)!==body.dateEffective.slice(0,19))throw Error('Explicit valid creation effective date required');
 body.dateEffective=new Date(body.dateEffective).toISOString();if(input.allowDistinctClient!==undefined&&typeof input.allowDistinctClient!=='boolean')throw Error('allowDistinctClient must be boolean');
 return {body,sourceHash:digest(input.sourceId),intentHash:digest({body,allowDistinctClient:input.allowDistinctClient??false})};
}
function transformNames(body,transform){
 const result={...body};
 for(const field of nameFields){
  if(!body[field])continue;
  const value=transform(body[field],field);
  if(typeof value!=='string'||/[\r\n\0]/.test(value)||value.length>255||
     ((field==='firstName'||field==='lastName')&&!value.trim()))throw Error('Invalid transformed client name');
  result[field]=value;
 }
 return result;
}
/** Source IDs map to server-returned IDs. Names and SSNs only flag candidates.
 * Check all identity spellings before retrying an unacknowledged creation. */
export function createClientCreator({api,store,normalizeNamePart=value=>value,formatNewName=value=>value}){
 const tenantScope=apiScope(api);
 if(!store?.withLock)throw Error('REST API and durable store required');
 const scope=JSON.stringify([tenantScope,'client-creation']);
 const read=async clientId=>{const rows=toItems(await api.clients.get({path:{clientId:id(clientId)}}));if(rows.length!==1||rows[0].clientId!==clientId||rows[0].isActive!==true)throw Error('Active client readback required');return rows[0];};
 const verify=(client,body)=>{for(const [k,v]of Object.entries(body))if(k!=='dateEffective'&&client[k]!==v)throw error('CLIENT_CREATION_DRIFT','Client field does not match creation intent',{field:k});};
 const candidates=async(body,mayExclude)=>{
  const quote=s=>"'"+s.replaceAll("'","''")+"'";const filter=`(first_name eq ${quote(body.firstName)} and last_name eq ${quote(body.lastName)})`+(body.socSecNo?` or soc_sec_no eq ${quote(body.socSecNo)}`:'');
  let result;
  try{
   result=await api.clients.list({query:{query:`(${filter}) and isActive eq true`,total_count:true,perPage:100,startPage:1}});
  }catch(cause){
   // WellSky's client-list operation returns 404 for an empty search. A token
   // acquisition error or a status without an operation cannot establish absence.
   if(cause?.operation==='GET /clients'&&cause.status===404)return [];
   throw cause;
  }
  if(!Number.isSafeInteger(result?.count)||!Array.isArray(result.values)||result.count!==result.values.length||result.count>100)throw Error('Candidate list incomplete; review before creating');
  const active=result.values.filter(c=>c.isActive!==false&&c.is_active!==false&&c.active!==false);
  const ids=active.map(c=>id(c.clientId));
  if(new Set(ids).size!==ids.length)throw Error('Duplicate candidate IDs');
  return ids.filter((clientId,i)=>!mayExclude(clientId,active[i]));
 };
 const run=async(input,resolution,options={})=>{
  const {checkMissing,excludedCandidateIds=[]}=options;
  if(!Array.isArray(excludedCandidateIds))throw Error('Expected household client IDs');
  const excluded=new Set(excludedCandidateIds.map(id));
  const mayExclude=(clientId,row)=>excluded.has(clientId)&&options.canExcludeCandidate?.(row)===true;
  const p=prepareClientCreation(input);
  const normalized=transformNames(p.body,normalizeNamePart);
  const normalizedHash=nameFields.some(key=>normalized[key]!==p.body[key])?digest(normalized):null;
  // Keep the original intent hash stable. Only a first create may opt into a new case format.
  const cased=transformNames(normalized,formatNewName);
  const casedHash=nameFields.some(key=>cased[key]!==normalized[key])?digest(cased):null;
  const lookupCandidates=async()=>{
   const found=await candidates(p.body,mayExclude);
   if(normalized.firstName!==p.body.firstName||normalized.lastName!==p.body.lastName)found.push(...await candidates(normalized,mayExclude));
   if(cased.firstName!==normalized.firstName||cased.lastName!==normalized.lastName)found.push(...await candidates(cased,mayExclude));
   return [...new Set(found)];
  };
  return store.withLock(scope,async()=>{
   const entries=await store.read(scope);if(!Array.isArray(entries)||entries.some(e=>e.version!==1||!['attempted','created','verified'].includes(e.stage)))throw Error('Invalid client mapping journal');
   let entry=entries.find(e=>e.sourceHash===p.sourceHash);if(entries.filter(e=>e.sourceHash===p.sourceHash).length>1||entry&&entry.intentHash!==p.intentHash)throw error('SOURCE_ID_CONFLICT','Source ID was already used with different client details');
   const persist=async stage=>{entry={...entry,version:1,sourceHash:p.sourceHash,intentHash:p.intentHash,stage};const i=entries.findIndex(e=>e.sourceHash===p.sourceHash);if(i<0)entries.push(entry);else entries[i]=entry;await store.write(scope,structuredClone(entries));};
   if(entry?.normalizedHash&&entry.normalizedHash!==normalizedHash)throw error('SOURCE_ID_CONFLICT','Previously submitted name formatting changed');
   if(entry?.casedHash&&entry.casedHash!==casedHash)throw error('SOURCE_ID_CONFLICT','Previously submitted name capitalization changed');
   const sentBody=()=>entry?.casedHash?cased:entry?.normalizedHash?normalized:p.body;
   if(entry?.clientId&&excluded.has(entry.clientId))throw error('CLIENT_ALREADY_MAPPED','Client ID already belongs to another household member');
   if(entry?.conflictingReceiptId!==undefined&&(resolution===undefined||entry.conflictingReceiptId===resolution))
    throw error('CLIENT_ALREADY_MAPPED','Creation returned an ID belonging to another person. Verify the intended client before resolving the source.');
   const previous=entry?.stage;
   if(resolution!==undefined){
    id(resolution);if(!entry||entry.stage!=='attempted'||entry.clientId)throw error('RESOLUTION_NOT_REQUIRED','Only a creation attempt without a receipt can be explicitly resolved');
    if(entries.some(e=>e.clientId===resolution))throw error('CLIENT_ALREADY_MAPPED','Client ID already belongs to another source');
    verify(await read(resolution),sentBody());entry.clientId=resolution;delete entry.conflictingReceiptId;await persist('created');
   }
   if(!entry?.clientId){
    if(entry||normalizedHash){
     const uncertain=message=>error(entry?'CLIENT_CREATE_UNCERTAIN':'CLIENT_CREATION_SEARCH_REVIEW',message,{stage:entry?.stage??'preflight'});
     if((entry&&entry.stage!=='attempted')||!checkMissing)
      throw uncertain(entry?'No client receipt was saved. Verify the client ID in WellSky.':'Search for the submitted identity before creating a client with a normalized name.');
     // Old journals have no timestamp. Start the visibility delay on the first recovery check.
     if(entry&&entry.attemptedAt===undefined){
      entry.attemptedAt=Date.now();
      await persist('attempted');
     }
     if(entry&&(!Number.isFinite(entry.attemptedAt)||Date.now()-entry.attemptedAt<visibilityDelayMs))
      throw uncertain('Waiting for the original client creation to become visible in WellSky.');
     let check;
     try{check=await checkMissing();}catch{throw uncertain('The WellSky client search did not complete.');}
     if(check!=='missing')throw uncertain(check==='possible-match'?'WellSky found a possible client. Verify the client ID.':'The WellSky client search did not complete.');
     // Recheck the exact creation identity under this same lock, even after a staff distinct decision.
     let found;
     try{found=await lookupCandidates();}catch{throw uncertain('The WellSky duplicate check did not complete.');}
     if(found.length)throw uncertain('WellSky found a possible client. Verify the client ID.');
     // A legacy retry may have sent only the original spelling. The first normalized
     // submission has its own hash, so subsequent retries can only reconcile it.
     if(entry?.retriedAfterSearch&&(!normalizedHash||entry.normalizedHash))
      throw uncertain('Search completed. No client was found. WellSky already received a repeat creation attempt without returning an ID. Review the submitted client details.');
     if(entry)entry.retriedAfterSearch=true;
     else entry={};
     entry.attemptedAt=Date.now();
     if(normalizedHash)entry.normalizedHash=normalizedHash;
    }else{
     const found=await lookupCandidates();if(found.length&&!input.allowDistinctClient)throw error('POSSIBLE_DUPLICATE','Potential existing clients require review; no automatic matching or merging',{candidateClientIds:found});
     entry={attemptedAt:Date.now()};
    }
    if(!previous&&casedHash)entry.casedHash=casedHash;
    await persist('attempted');let response;
    try{response=await api.clients.create({body:sentBody()});}catch(cause){throw error('CLIENT_CREATE_UNCERTAIN',`Creation receipt unavailable${Number.isInteger(cause?.status)?' (HTTP '+cause.status+')':''}.`,{stage:'attempted',cause});}
    const rows=toItems(response);if(rows.length!==1||!Number.isSafeInteger(rows[0].clientId)||rows[0].clientId<1)throw error('CLIENT_CREATE_UNCERTAIN','Creation returned no unambiguous client ID',{stage:'attempted'});
    if(excluded.has(rows[0].clientId)||entries.some(e=>e.sourceHash!==p.sourceHash&&e.clientId===rows[0].clientId)){
     // A conflicting receipt is evidence of a dispatched create even if later searches find nobody.
     entry.conflictingReceiptId=rows[0].clientId;
     await persist('attempted');
     throw error('CLIENT_ALREADY_MAPPED','Server returned an ID mapped to another source');
    }
    entry.clientId=rows[0].clientId;await persist('created');
   }
   const client=await read(entry.clientId);verify(client,sentBody());await persist('verified');return {clientId:entry.clientId,sourceId:input.sourceId,outcome:previous==='verified'?'already-present':'verified'};
  });
 };
 return {create:(input,options)=>run(input,undefined,options),resolveCreated:({clientId,...input})=>run(input,id(clientId)),lookup:async sourceId=>{
  if(typeof sourceId!=='string'||!sourceId.trim())throw Error('Source ID required');return store.withLock(scope,async()=>{const entries=await store.read(scope),matches=entries.filter(e=>e.sourceHash===digest(sourceId));if(matches.length>1)throw Error('Duplicate source mappings');const e=matches[0];return e?{clientId:e.clientId??null,stage:e.stage}:null;});
 }};
}
