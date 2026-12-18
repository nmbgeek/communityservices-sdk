import {classifyProfilePut,createProfileDiagnostics} from './client-profile-diagnostics.mjs';
import {apiScope} from './connection.mjs';
import {createHash} from 'node:crypto';
import {toItems} from '../dist/esm/index.js';

const restKeys=['firstName','middleName','lastName','suffix','search_alias','socSecNo','nameDataQuality','ssnDataQuality','veteranStatus'];
const limits={firstName:30,middleName:30,lastName:30,suffix:10,search_alias:255};
const protectedKeys=['svpprofdob','svpprofdobtype','svpprofgender','hud_raceethnicity','hud_raceethnicitydetail','phone','email'];
const digest=value=>createHash('sha256').update(JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v)).digest('hex');
const pick=(value,keys)=>Object.fromEntries(keys.map(k=>[k,value[k]??'']));
const same=(a,b)=>Object.entries(b).every(([k,v])=>a[k]===v);
const id=n=>{if(!Number.isSafeInteger(n)||n<=0)throw Error('Positive client ID required');};
const instant=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.000)?(?:Z|[+-]\d{2}:\d{2})$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s.slice(0,19)+'Z').toISOString().slice(0,19)===s.slice(0,19);

const nameKeys=['firstName','middleName','lastName','suffix'];
const FAST_INSPECT_SYMBOL=Symbol.for('wellsky-sdk.profile-fast-inspect');
const hashShape=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);

// Keep word boundaries. An alias with no supported characters may be cleared.
export function normalizeProfileAlias(alias){
 const text=alias.normalize('NFD').replace(/\p{M}+/gu,'').replace(/['‘’]/g,'');
 return text.replace(/^[^A-Za-z0-9-]+|[^A-Za-z0-9-]+$/g,'').replace(/[^A-Za-z0-9-]+/g,'-');
}

function validAliasCorrection(entry){
 if(!Object.hasOwn(entry,'aliasCorrection'))return true;
 const link=entry.aliasCorrection,old=link?.original;
 return !entry.nameCorrection&&entry.version===1&&link?.version===1&&['rest','ui'].includes(link.via)&&
  old?.version===1&&!old.aliasCorrection&&!old.nameCorrection&&['planned','rest-verified','ui-attempted'].includes(old.stage)&&
  hashShape(old.keyHash)&&old.keyHash===entry.keyHash&&hashShape(old.intentHash)&&old.intentHash===entry.intentHash&&
  hashShape(old.protectedHash)&&old.protectedHash===entry.protectedHash&&hashShape(old.restExpectedHash)&&hashShape(old.uiExpectedHash)&&
  hashShape(entry.restExpectedHash)&&hashShape(entry.uiExpectedHash)&&link.correctedRestHash===entry.restExpectedHash&&
  link.correctedUiHash===entry.uiExpectedHash&&hashShape(link.beforeUiHash)&&hashShape(link.beforeRestHash)&&
  (entry.stage==='verified'?link.disposition==='superseded':
   ['planned','rest-attempted','rest-verified','ui-attempted'].includes(entry.stage)&&link.disposition==='pending');
}

// Keep the original immutable; this same-key correction becomes terminal only with the verified successor.
export function validProfileNameCorrection(entry){
 if(!entry||typeof entry!=='object'||Array.isArray(entry)||!validAliasCorrection(entry))return false;
 if(!Object.hasOwn(entry,'nameCorrection'))return true;
 const link=entry.nameCorrection,old=link?.original;
 return entry.version===1&&link?.version===1&&old?.version===1&&old.stage==='rest-attempted'&&!Object.hasOwn(old,'nameCorrection')&&validAliasCorrection(old)&&
   hashShape(old.keyHash)&&old.keyHash===entry.keyHash&&hashShape(old.intentHash)&&old.intentHash!==entry.intentHash&&
   hashShape(old.protectedHash)&&old.protectedHash===entry.protectedHash&&hashShape(old.restExpectedHash)&&hashShape(old.uiExpectedHash)&&
   hashShape(entry.intentHash)&&hashShape(entry.restExpectedHash)&&hashShape(entry.uiExpectedHash)&&link.supersededBy===entry.intentHash&&
   (entry.stage==='verified'?link.disposition==='superseded':
    ['rest-attempted','rest-verified'].includes(entry.stage)&&link.disposition==='pending');
}

function isApostropheCorrection(entry,correction,clientId,changes,dateEffective){
 const original=correction?.originalChanges;
 if(!original||entry?.version!==1||entry.stage!=='rest-attempted'||entry.nameCorrection)return false;
 if(!instant(dateEffective)||Date.parse(dateEffective)>Date.now())return false;
 const keys=Object.keys(changes);
 if(Object.keys(original).length!==keys.length||!keys.some(key=>original[key]!==changes[key]))return false;
 const sameNames=keys.every(key=>nameKeys.includes(key)&&Object.hasOwn(original,key)&&typeof original[key]==='string'&&
  changes[key]!==''&&changes[key].trim()===changes[key]&&original[key].replace(/[‘’]/g,"'")===changes[key]);
 const allowedStatus=status=>status===undefined||Number.isInteger(status)&&(status>=500&&status<=599||[400,401,408,422,429].includes(status));
 return sameNames&&digest({clientId,changes:original,dateEffective})===entry.intentHash&&
  allowedStatus(entry.firstFailure?.httpStatus)&&allowedStatus(correction.firstHttpStatus);
}

/** Client Record section only. REST preserves the complete record; Sex uses the UI.
 * Durable hashes prevent replay of uncertain writes without retaining SSNs in the journal. */
export function createClientProfile({api,ui,store,onDiagnostic}) {
 const tenantScope=apiScope(api, ui);
 if(!ui?.inspect||!ui?.updateSex||!store)throw Error('REST client, profile UI and durable store required');
 const readRest=async clientId=>{
  const rows=toItems(await api.clients.get({path:{clientId}}));
  if(rows.length!==1||rows[0].clientId!==clientId||rows[0].isActive===false)throw Error('Active client readback unavailable');return rows[0];
 };
 // An opaque token ties an immediate label update to this helper's own read.
 // Store no profile values in the token, the journal or a process-wide cache.
 let plans=new WeakMap();
 const read=async(clientId,plan)=>{
  const pending=plans=new WeakMap();
  id(clientId);let snapshot=await ui.inspect(clientId),started=performance.now(),rest=await readRest(clientId);
  if(!same(snapshot.values,pick(rest,restKeys))&&snapshot[FAST_INSPECT_SYMBOL]===true){
   snapshot=await ui.inspect(clientId,{preferUi:true});
   started=performance.now();
   rest=await readRest(clientId);
  }
  if(!same(snapshot.values,pick(rest,restKeys)))throw Error('Client Record REST and UI disagree');
  if(plan?.scope&&typeof plan.scope==='object'&&rest.isActive===true&&typeof plan.key==='string'){
   pending.set(plan.scope,{clientId,key:plan.key,snapshot:structuredClone(snapshot),protectedHash:digest(pick(rest,protectedKeys)),started});
  }
  return {clientId,...snapshot};
 };
 const update=async(input,options)=>{
  const planned=plans.get(options?.planningScope);
  plans=new WeakMap();
  if(!input||Object.keys(input).some(k=>!['key','clientId','changes','dateEffective'].includes(k)))throw Error('Unknown profile update field');
  const {key,clientId,dateEffective}=input;id(clientId);
  if(typeof key!=='string'||!key.trim()||key.length>200)throw Error('Stable profile update key required');
  const changes=structuredClone(input.changes);
  if(!changes||typeof changes!=='object'||Array.isArray(changes)||!Object.keys(changes).length)throw Error('Profile changes required');
  for(const [field,value] of Object.entries(changes)){
   if(![...restKeys,'sex'].includes(field))throw Error(`Unsupported Client Record field: ${field}`);
   if(typeof value!=='string'||/[\r\n\0]/.test(value))throw Error(`Invalid Client Record field: ${field}`);
   if(limits[field]!==undefined&&value.length>limits[field])throw Error(`${field} exceeds ${limits[field]} characters`);
   if(field==='socSecNo'&&value!==''&&!/^\d{9}$/.test(value))throw Error('SSN must be nine digits or an empty string');
  }
  const restChanges=Object.fromEntries(Object.entries(changes).filter(([k])=>k!=='sex'));
  if(Object.keys(restChanges).length&&!instant(dateEffective))throw Error('Timezone-qualified dateEffective required for REST profile changes');
  if(dateEffective!==undefined&&!instant(dateEffective))throw Error('Invalid dateEffective');
  const keyHash=digest(key),intentHash=digest({clientId,changes,dateEffective});
  const scope=JSON.stringify([tenantScope,'client-profile',clientId]);
  const trace=createProfileDiagnostics(onDiagnostic??(options?.preserveChangedAlias===true?()=>{}:undefined),key,scope,changes);
  try{return await store.withLock(scope,async()=>{
   const entries=await store.read(scope);
   if(!Array.isArray(entries))throw Error('Invalid profile journal');
   if(!entries.every(validProfileNameCorrection))throw Error('Invalid profile correction journal');
   let entry=entries.find(e=>e.keyHash===keyHash);
   const correction=entry&&entry.intentHash!==intentHash?options?.correctNameApostrophes:undefined;
   const correctable=isApostropheCorrection(entry,correction,clientId,changes,dateEffective);
   if(entries.filter(e=>e.keyHash===keyHash).length>1||entry&&entry.intentHash!==intentHash&&!correctable)throw Error('Profile key conflicts with an earlier intent');
   if(entries.some(e=>e.keyHash!==keyHash&&e.stage!=='verified'))throw Error('Another profile update is unresolved');
   if(entry&&(!['planned','rest-attempted','rest-verified','ui-attempted','verified'].includes(entry.stage)||entry.version!==1))throw Error('Invalid profile journal stage');
   if(options?.clearStrippedPartialAfterSex&&entry?.stage!=='ui-attempted')throw Error('Expected an unresolved Sex save');
   const wasVerified=entry?.stage==='verified';
   let phase=entry?'reconciliation':'preflight';
   const persist=async stage=>{
    const next={...entry,version:1,keyHash,intentHash,stage};
    if(next.aliasCorrection&&stage==='verified')next.aliasCorrection={...next.aliasCorrection,disposition:'superseded'};
    if(next.nameCorrection&&stage==='verified')next.nameCorrection={...next.nameCorrection,disposition:'superseded'};
    const i=entries.findIndex(e=>e.keyHash===keyHash);
    const records=entries.slice();records[i<0?records.length:i]=next;
    await store.write(scope,structuredClone(records));
    entries[i<0?entries.length:i]=next;entry=next;
   };
   const failure=async(transport,reason,nextAction,comparison,error)=>{
    if(!trace)return;
    if(comparison?.protectedFieldsMatch===false&&(reason==='REST_TARGET_MISMATCH'||reason==='UI_TARGET_MISMATCH')){
     reason='PROTECTED_FIELDS_CHANGED';
    }
    const first=trace.record(entry,transport,phase,reason,nextAction,comparison,error);
    if(entry&&!entry.firstFailure&&entries.includes(entry)){
     entry.firstFailure=first;
     // The attempt marker is already durable. Failure to save optional evidence must
     // preserve the original error and the normal readback/reconciliation path.
     try{await store.write(scope,structuredClone(entries));}catch{}
    }
   };
   const observe=async(transport,options)=>{
    try{return transport==='ui'?await ui.inspect(clientId,options):await readRest(clientId);}
    catch(error){
     await failure(transport,transport==='ui'?'UI_READ_FAILED':'REST_READ_FAILED','verify-same-key',undefined,error);
     throw error;
    }
   };
   // Do not reuse the planning form for reconciliation, names, SSNs or alias repairs.
   const reuse=planned&&!entry&&planned.clientId===clientId&&planned.key===key&&
    performance.now()-planned.started<5000&&entries.every(e=>e.stage==='verified')&&
    Object.keys(changes).every(field=>['sex','nameDataQuality','ssnDataQuality','veteranStatus'].includes(field))&&
    (!planned.snapshot.values.search_alias||normalizeProfileAlias(planned.snapshot.values.search_alias)===planned.snapshot.values.search_alias)&&
    Object.entries(changes).some(([field,value])=>planned.snapshot.values[field]!==value);
   let snapshot=reuse?planned.snapshot:await observe('ui'),rest=await observe('rest');
   if(reuse&&(rest.isActive!==true||digest(pick(rest,protectedKeys))!==planned.protectedHash)){
    await failure('rest','PROTECTED_FIELDS_CHANGED','staff-review');
    throw Error('Client Record changed after profile planning');
   }
   for(const [field,options] of Object.entries(snapshot.choices)){
    if(Object.hasOwn(changes,field)&&!options.includes(changes[field])){
     await failure('ui','CHOICE_UNAVAILABLE','staff-review');
     throw Error(`Unavailable Client Record choice: ${field}`);
    }
   }
   let core=pick(rest,restKeys);
   const checkSources=async(values,message)=>{
    if(!same(snapshot.values,values)&&snapshot[FAST_INSPECT_SYMBOL]===true){
     snapshot=await observe('ui',{preferUi:true});
     rest=await observe('rest');
     core=pick(rest,restKeys);
     values=core;
    }
    if(!same(snapshot.values,values)){
     await failure('ui','REST_UI_DISAGREE','staff-review',trace?.sourceComparison(values,snapshot.values));
     throw Error(message);
    }
   };
   const refreshSources=async()=>{
    snapshot=await observe('ui');
    rest=await observe('rest');
    core=pick(rest,restKeys);
    await checkSources(core,'Client Record REST and UI disagree');
   };
   await checkSources(core,'Client Record REST and UI disagree');
   // An operator may have removed a rejected curly apostrophe before confirming Sex.
   // Reconstruct only for comparison. Never send that spelling or relax any other field.
   if(options?.verifySexAfterApostropheRemoval&&entry?.stage!=='ui-attempted'&&!wasVerified)
    throw Error('No pending Sex save to verify');
   const reviewed=options?.verifySexAfterApostropheRemoval?.reviewedFirstName;
   if(typeof reviewed==='string'&&/^[^'‘’]+'[^'‘’]+$/.test(reviewed)&&
      (entry?.stage==='ui-attempted'||wasVerified&&entry.sexVerifiedAfterApostropheRemoval===true)&&
      !entry.aliasCorrection&&!entry.nameCorrection&&entry.firstFailure?.reason==='UI_SAVE_UNCONFIRMED'&&
      entry.firstFailure.transport==='ui'&&entry.firstFailure.dispatch==='dispatched'&&
      Object.keys(changes).length===1&&changes.sex&&core.firstName===reviewed.replace("'","")){
    const matches=firstName=>rest.isActive===true&&snapshot.values.sex===changes.sex&&
     core.firstName===reviewed.replace("'","")&&digest(pick(rest,protectedKeys))===entry.protectedHash&&
     digest({...core,firstName})===entry.restExpectedHash&&digest({...snapshot.values,firstName})===entry.uiExpectedHash;
    const original=['‘','’'].map(mark=>reviewed.replace("'",mark)).find(matches);
    if(original){
     await refreshSources();
     if(!matches(original)){
      await failure('ui','UI_TARGET_MISMATCH','staff-review');
      throw Error('Profile verification mismatch; journal blocks replay');
     }
     if(!wasVerified){
      entry={...entry,sexVerifiedAfterApostropheRemoval:true};
      await persist('verified');
     }
     trace?.record(entry,'ui',phase,'PROFILE_VERIFIED','none');
     return {clientId,key,outcome:wasVerified?'already-present':'verified',values:snapshot.values};
    }
   }
   // During a Sex save the alias is inherited, never part of the requested change.
   // Compare all other fields against the original per-field journal tags. Never
   // reconstruct, normalize or PUT the previous alias during this reconciliation.
   if(options?.preserveChangedAlias===true&&(entry?.stage==='ui-attempted'||wasVerified)&&changes.sex&&
      !entry.nameCorrection&&!correctable&&Object.keys(changes).every(k=>['sex','ssnDataQuality','nameDataQuality'].includes(k))&&
      entry.protectedFieldTags&&trace){
    const tags=values=>trace.protectedTags({...pick(values,restKeys),...pick(values,protectedKeys)});
    const original=entry.protectedFieldTags;
    const unchanged=row=>{
     const current=tags(row);
     return row.clientId===clientId&&row.isActive===true&&same(pick(row,restKeys),restChanges)&&
      digest(pick(row,protectedKeys))===entry.protectedHash&&
      Object.keys(current).every(k=>k==='search_alias'||current[k]===original[k]);
    };
    if(hashShape(original.search_alias)&&tags(rest).search_alias!==original.search_alias){
     const before=digest(core),initialSex=snapshot.values.sex;
     const stable=()=>unchanged(rest)&&digest(core)===before&&snapshot.values.sex===initialSex;
     const hold=async()=>{
      await failure('ui','UI_TARGET_MISMATCH','staff-review');
      throw Error('Client Record UI save unresolved or changed; refusing another save');
     };
     if(!stable())return hold();
     await refreshSources();
     if(!stable())return hold();
     if(initialSex!==changes.sex){
      // A lost acknowledgement alone never authorizes another click. Require the
      // caller's original rejection receipt and a still-blank field. Pin one attempt.
      const failed=entry.firstFailure;
      if(wasVerified||initialSex!==''||options.aliasValidationRejected!==true||entry.aliasDriftSaveAttempted||
         failed?.stage!=='ui-attempted'||failed.transport!=='ui'||failed.dispatch!=='dispatched'||
         failed.reason!=='UI_SAVE_UNCONFIRMED'||(core.socSecNo&&!/^\d{9}$/.test(core.socSecNo)))return hold();
      phase='write';
      try{
       await ui.updateSex({clientId,sex:changes.sex,expected:snapshot.values,requireUnchangedSex:true,
        beforeSave:async()=>{
         const latest=await readRest(clientId);
         if(!unchanged(latest)||digest(pick(latest,restKeys))!==before)throw Error('Client Record changed before Sex save');
         entry={...entry,aliasDriftSaveAttempted:true};
         await persist('ui-attempted');trace.writes.ui='unknown';
        },afterSaveClick:()=>{trace.writes.ui='dispatched';}});
      }catch(error){
       await failure('ui','UI_SAVE_UNCONFIRMED','staff-review',undefined,error);
       throw error;
      }
      phase='final';
      await refreshSources();
      if(!unchanged(rest)||digest(core)!==before||snapshot.values.sex!==changes.sex)return hold();
     }
     if(!wasVerified){entry={...entry,verifiedWithCurrentAlias:true};await persist('verified');}
     trace.record(entry,'ui',phase,'PROFILE_VERIFIED','none');
     return {clientId,key,outcome:wasVerified?'already-present':'verified',values:snapshot.values};
    }
   }
   const normalizeCarriedAlias=!entry?.aliasDriftSaveAttempted&&!options?.verifySexAfterApostropheRemoval&&options?.normalizeAliasParentheses===true&&!Object.hasOwn(changes,'search_alias')&&
    !correctable&&!entry?.nameCorrection&&!entry?.aliasCorrection&&typeof core.search_alias==='string'&&
    normalizeProfileAlias(core.search_alias)!==core.search_alias;
   const restNeeded=!same(core,restChanges);
   const sexNeeded=changes.sex!==undefined&&snapshot.values.sex!==changes.sex;
   const guardedUi=normalizeCarriedAlias&&sexNeeded&&!restNeeded&&
    (!entry||['rest-verified','ui-attempted','planned'].includes(entry.stage));
   const guardedRest=normalizeCarriedAlias&&restNeeded&&!entry;
   if(guardedUi||guardedRest){
    const beforeUiHash=digest(snapshot.values),beforeRestHash=digest(core),protectedHash=digest(pick(rest,protectedKeys));
    const originalTarget={...core,...restChanges},originalUi={...originalTarget,sex:changes.sex??snapshot.values.sex};
    const original=entry??{version:1,keyHash,intentHash,stage:'planned',protectedHash,
     restExpectedHash:digest(originalTarget),uiExpectedHash:digest(originalUi)};
    if(rest.isActive!==true||original.protectedHash!==protectedHash||digest(originalTarget)!==original.restExpectedHash||
       digest(originalUi)!==original.uiExpectedHash||entry&&guardedUi&&snapshot.values.sex!=='')throw Error('Profile alias correction needs review');
    await refreshSources();
    if(rest.isActive!==true||digest(snapshot.values)!==beforeUiHash||digest(core)!==beforeRestHash||
       digest(pick(rest,protectedKeys))!==protectedHash)throw Error('Profile alias correction needs review');
    const target={...originalTarget,search_alias:normalizeProfileAlias(core.search_alias)},uiTarget={...originalUi,search_alias:target.search_alias};
    const restExpectedHash=digest(target),uiExpectedHash=digest(uiTarget);
    entry={protectedHash,restExpectedHash,uiExpectedHash,
     aliasCorrection:{version:1,via:guardedUi?'ui':'rest',disposition:'pending',original,beforeUiHash,beforeRestHash,
      correctedRestHash:restExpectedHash,correctedUiHash:uiExpectedHash}};
    if(trace)entry.protectedFieldTags=trace.protectedTags({...uiTarget,...pick(rest,protectedKeys)});
    if(guardedRest)await persist('planned');
   }
   if(entry?.aliasCorrection?.via==='ui'){
    // A pending attempted save is reconciled by reading both interfaces. It never clicks again.
    if(guardedUi){
     phase='write';
     try{
      await ui.updateSex({clientId,sex:changes.sex,expected:snapshot.values,normalizeAliasParentheses:true,beforeSave:async()=>{
       const latest=await readRest(clientId);
       if(latest.isActive!==true||digest(pick(latest,restKeys))!==entry.aliasCorrection.beforeRestHash||
        digest(pick(latest,protectedKeys))!==entry.protectedHash)throw Error('Profile alias correction needs review');
       await persist('ui-attempted');if(trace)trace.writes.ui='unknown';
      },...(trace?{afterSaveClick:()=>{trace.writes.ui='dispatched';}}:{})});
      if(trace&&trace.writes.ui==='unknown')trace.writes.ui='dispatched';
     }catch(error){
      await failure('ui',entry.stage==='ui-attempted'?'UI_SAVE_UNCONFIRMED':'UI_PREPARATION_FAILED','verify-same-key',undefined,error);
      throw error;
     }
     phase='final';
     await refreshSources();
    }
    if(rest.isActive!==true||digest(pick(rest,protectedKeys))!==entry.protectedHash){
     await failure('rest','PROTECTED_FIELDS_CHANGED','staff-review');throw Error('Unrequested profile fields changed; reconcile before continuing');
    }
    if(digest(core)!==entry.restExpectedHash||digest(snapshot.values)!==entry.uiExpectedHash){
     await failure('ui','UI_TARGET_MISMATCH','staff-review');throw Error('Client Record UI save unresolved or changed; refusing another save');
    }
    await persist('verified');trace?.record(entry,'ui',phase,'PROFILE_VERIFIED','none');
    return {clientId,key,outcome:wasVerified?'already-present':'verified',values:snapshot.values};
   }
   if(entry?.aliasCorrection?.via==='rest'){
    if(entry.stage==='planned'&&digest(core)!==entry.restExpectedHash&&
       (digest(core)!==entry.aliasCorrection.beforeRestHash||digest(snapshot.values)!==entry.aliasCorrection.beforeUiHash))
     throw Error('Profile alias correction needs review');
    restChanges.search_alias=normalizeProfileAlias(core.search_alias);
   }
   if(correctable){
    const previous=entry,before=correction.approvedBefore,changedKeys=Object.keys(changes);
    const checkCorrection=()=>{
     const target={...core,...changes},oldTarget={...core,...correction.originalChanges};
     const namesValid=nameKeys.every(k=>typeof target[k]==='string'&&target[k].length<=limits[k]&&
       !/[^A-Za-zÀ-ÖØ-öø-ÿ0-9 "'\x60.\-]/u.test(target[k]));
     if(rest.isActive!==true||!namesValid||!target.firstName.trim()||!target.lastName.trim()||
       typeof core.search_alias!=='string'||core.search_alias.length>limits.search_alias||
       (core.socSecNo!==''&&!/^\d{9}$/.test(core.socSecNo))||
       digest(oldTarget)!==previous.restExpectedHash||digest({...oldTarget,sex:snapshot.values.sex})!==previous.uiExpectedHash||
       digest(pick(rest,protectedKeys))!==previous.protectedHash)throw Error('Profile apostrophe correction needs review');
     if(same(core,changes))return 'saved';
     if(!before||Object.keys(before).length!==changedKeys.length||!changedKeys.every(k=>
        Object.hasOwn(before,k)&&typeof before[k]==='string'&&before[k]===core[k]))throw Error('Profile apostrophe correction needs review');
     return 'before';
    };
    const first=checkCorrection();
    await refreshSources();
    const second=checkCorrection();
    if(first==='saved'&&second!=='saved')throw Error('Profile apostrophe correction needs review');
    const target={...core,...changes},uiTarget={...target,sex:snapshot.values.sex},protectedValues=pick(rest,protectedKeys);
    // Only persist immediately before dispatch, or during read-only verification of an already-saved target.
    entry={stage:'rest-attempted',restExpectedHash:digest(target),uiExpectedHash:digest(uiTarget),protectedHash:previous.protectedHash,
     nameCorrection:{version:1,original:previous,supersededBy:intentHash,disposition:'pending'}};
    if(trace)entry.protectedFieldTags=trace.protectedTags({...uiTarget,...protectedValues});
   }
   if(!entry){
    const target={...core,...restChanges},uiTarget={...target,sex:changes.sex??snapshot.values.sex},protectedValues=pick(rest,protectedKeys);
    entry={restExpectedHash:digest(target),protectedHash:digest(protectedValues),uiExpectedHash:digest(uiTarget)};
    if(trace)entry.protectedFieldTags=trace.protectedTags({...uiTarget,...protectedValues});
    await persist('planned');
   }
   const protectedMatch=()=>digest(pick(rest,protectedKeys))===entry.protectedHash;
   const restComparison=()=>{
    if(!trace)return;
    const values=pick(rest,restKeys),unchanged=digest({...values,...restChanges})===entry.restExpectedHash&&protectedMatch();
    return trace.targetComparison('rest-target',{...values,...pick(rest,protectedKeys)},entry,unchanged);
   };
   const uiComparison=()=>{
    if(!trace)return;
    const values=pick(snapshot.values,[...restKeys,'sex']);
    return trace.targetComparison('ui-target',values,entry,digest({...values,...changes})===entry.uiExpectedHash);
   };
   // Some Sex saves strip X placeholders. Reconstruct nothing from the remaining
   // digits. The caller must supply the exact pattern already hashed in both targets.
   const restorePartial=async()=>{
    const clear=options?.clearStrippedPartialAfterSex;
    const pattern=clear?.approvedOriginal??options?.restorePartialSsnAfterSex;
    if(typeof pattern!=='string')return;
    if(clear){
     const failure=entry.firstFailure;
     if(options.restorePartialSsnAfterSex!==undefined||!/^\d{3}X{6}$/.test(pattern)||
        failure?.reason!=='PROTECTED_FIELDS_CHANGED'||failure.stage!=='ui-attempted'||
        failure.phase!=='final'||failure.transport!=='ui'||failure.dispatch!=='dispatched')return;
    }else if(!/^XXXXX(?!0000)\d{4}$/.test(pattern))return;
    if(!instant(dateEffective)||!changes.sex||Object.hasOwn(changes,'socSecNo')||entry.stage!=='ui-attempted'||
       entry.nameCorrection||entry.aliasCorrection||Object.hasOwn(entry,'partialRestoreAttempted'))return;
    const digits=pattern.replaceAll('X','');
    const proven=()=>rest.isActive===true&&rest.socSecNo===digits&&snapshot.values.socSecNo===digits&&
     snapshot.values.sex===changes.sex&&protectedMatch()&&
     digest({...pick(rest,restKeys),socSecNo:pattern})===entry.restExpectedHash&&
     digest({...snapshot.values,socSecNo:pattern})===entry.uiExpectedHash;
    if(!proven())return;
    await refreshSources();
    if(!proven())throw Error('Client Record changed before partial SSN restoration');
    const target={...core,socSecNo:clear?'':pattern};
    const body={...target,dateEffective};
    if(clear){
     // Retain both predecessor hashes. No number or approval input enters the journal.
     const uiTarget={...snapshot.values,socSecNo:''};
     entry={...entry,partialClearedFrom:{restExpectedHash:entry.restExpectedHash,uiExpectedHash:entry.uiExpectedHash},
      restExpectedHash:digest(target),uiExpectedHash:digest(uiTarget)};
     delete entry.protectedFieldTags;
     if(trace)entry.protectedFieldTags=trace.protectedTags({...uiTarget,...pick(rest,protectedKeys)});
    }
    entry={...entry,partialRestoreAttempted:true};
    await persist('ui-attempted');
    phase='write';
    try{
     await api.clients.update({path:{client_id:clientId},body});
     if(trace)trace.writes.rest='dispatched';
    }catch(error){
     if(trace)trace.writes.rest=classifyProfilePut(error).dispatch;
     // A lost response can only be resolved by re-reading the same targets.
    }
    phase='readback';
    await refreshSources();
   };
   await restorePartial();
   if(!protectedMatch()){
    await failure('rest','PROTECTED_FIELDS_CHANGED','staff-review',restComparison());
    throw Error('Unrequested profile fields changed; reconcile before continuing');
   }
   let restMatches=digest(pick(rest,restKeys))===entry.restExpectedHash;
   if(!restMatches){
    if(entry.stage!=='planned'&&!correctable){
     await failure('rest','REST_TARGET_MISMATCH','staff-review',restComparison());
     throw Error('REST profile update unresolved or changed; refusing another write');
    }
    // WellSky clears SSN when omitted, even during a middle-name-only update.
    const body={...pick(rest,restKeys),...restChanges,dateEffective};
    if(digest(pick(body,restKeys))!==entry.restExpectedHash){
     await failure('rest','PROTECTED_FIELDS_CHANGED','staff-review',restComparison());
     throw Error('Client Record changed before REST update');
    }
    await persist('rest-attempted');
    phase='write';
    let error;
    try{
     await api.clients.update({path:{client_id:clientId},body});
     if(trace)trace.writes.rest='dispatched';
    }catch(e){
     error=e;
     if(trace){
      const {dispatch,reason}=classifyProfilePut(e);
      trace.writes.rest=dispatch;
      await failure('rest',reason,reason==='REST_WRITE_UNCONFIRMED'?'verify-same-key':'staff-review',undefined,e);
     }
    }
    phase='readback';
    rest=await observe('rest');
    restMatches=digest(pick(rest,restKeys))===entry.restExpectedHash;
    if(!restMatches||!protectedMatch()){
     const reason=protectedMatch()?'REST_TARGET_MISMATCH':'PROTECTED_FIELDS_CHANGED';
     await failure('rest',reason,'staff-review',restComparison());
     throw error??Error('REST profile readback mismatch; journal blocks another write');
    }
    snapshot=await observe('ui');
    await checkSources(pick(rest,restKeys),'Client Record UI did not reflect the REST update');
   }
   if(entry.stage==='planned'||entry.stage==='rest-attempted')await persist('rest-verified');
   trace?.record(entry,'rest',phase,'REST_VERIFIED','none',restComparison());
   if(digest(snapshot.values)!==entry.uiExpectedHash){
    if(entry.stage==='ui-attempted'||wasVerified){
     await failure('ui','UI_TARGET_MISMATCH','staff-review',uiComparison());
     throw Error('Client Record UI save unresolved or changed; refusing another save');
    }
    if(changes.sex===undefined){
     await failure('ui','PROTECTED_FIELDS_CHANGED','staff-review',uiComparison());
     throw Error('Unrequested Sex value changed');
    }
    phase='write';
    try{
     if(reuse&&snapshot.values.sex!==planned.snapshot.values.sex)throw Error('Client Record changed before Sex save');
     snapshot=await ui.updateSex({clientId,sex:changes.sex,expected:snapshot.values,...(reuse?{requireUnchangedSex:true}:{}),beforeSave:async()=>{
      await persist('ui-attempted');if(trace)trace.writes.ui='unknown';
     },...(trace?{afterSaveClick:()=>{trace.writes.ui='dispatched';}}:{})});
     if(trace&&trace.writes.ui==='unknown')trace.writes.ui='dispatched';
    }catch(error){
     const attempted=entry.stage==='ui-attempted';
     await failure('ui',attempted?'UI_SAVE_UNCONFIRMED':'UI_PREPARATION_FAILED','verify-same-key',undefined,error);
     throw error;
    }
   }
   phase='final';
   rest=await observe('rest');
   await restorePartial();
   const uiMatches=digest(snapshot.values)===entry.uiExpectedHash;
   if(!uiMatches||digest(pick(rest,restKeys))!==entry.restExpectedHash||!protectedMatch()){
    if(!protectedMatch())await failure('rest','PROTECTED_FIELDS_CHANGED','staff-review',restComparison());
    else if(!uiMatches)await failure('ui','UI_TARGET_MISMATCH','staff-review',uiComparison());
    else await failure('rest','REST_TARGET_MISMATCH','staff-review',restComparison());
    throw Error('Profile verification mismatch; journal blocks replay');
   }
   await persist('verified');
   trace?.record(entry,'ui',phase,'PROFILE_VERIFIED','none',uiComparison());
   return {clientId,key,outcome:wasVerified?'already-present':'verified',values:snapshot.values};
  });}finally{trace?.flush();}
 };
 return {read,update};
}
