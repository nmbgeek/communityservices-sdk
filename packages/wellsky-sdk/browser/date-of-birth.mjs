import {apiScope} from './connection.mjs';
import {createHash} from 'node:crypto';
import {parseRestInstant,toItems} from '../dist/esm/index.js';

const coreKeys=['firstName','middleName','lastName','suffix','search_alias','socSecNo','nameDataQuality','ssnDataQuality','veteranStatus'];
const protectedKeys=[...coreKeys,'svpprofdobtype','svpprofgender','hud_raceethnicity','hud_raceethnicitydetail','phone','email'];
const hash=value=>createHash('sha256').update(JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v)).digest('hex');
const pick=(value,keys)=>Object.fromEntries(keys.map(k=>[k,value[k]??'']));
const fail=message=>{throw Error(`Date of birth: ${message}`);};
export function validateBirthDate(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value<'0001-01-01'||!Number.isFinite(Date.parse(value+'T00:00:00Z'))||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value)fail('valid YYYY-MM-DD calendar date required');
 return value;
}
const instant=value=>{
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.000)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value.slice(0,19)+'Z').toISOString().slice(0,19)!==value.slice(0,19))fail('timezone-qualified whole-second effective date required');
 return new Date(value).toISOString();
};
const storedDate=value=>value==null||value===''?null:validateBirthDate(value.replaceAll('/','-'));
function blankDobQuestion(row,clientId){
 // An unanswered definition row has an explicit null client_id. Missing fields are not evidence of absence.
 return row?.virt_field_name==='SVPPROFDOB'&&row.question_type==='date'&&
   Number.isSafeInteger(row.question_id)&&row.question_id>0&&
   (row.client_id===null||row.client_id===clientId)&&
   blank(row.answer_value)&&blank(row.answer_value_text)&&
   (row.answer_value_code===undefined||blank(row.answer_value_code))&&blank(row.date_effective);
}
const complete=(raw,rows)=>raw!=null&&!raw['@odata.nextLink']&&
 ['count','@odata.count'].every(key=>!Object.hasOwn(raw,key)||raw[key]===rows.length);
const answerDate=value=>{
 // Mobile returns both offsets. DOB uses the displayed calendar date, also checked against the client and UI.
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d-0[67]$/.test(value))fail('unexpected DOB answer format or timezone');
 return validateBirthDate(value.slice(0,10));
};
const effective=value=>{if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(value))fail('unexpected answer effective date');return instant(value+'Z');};

const historyError=(code,message,{cause,dobHistoryReason}={})=>Object.assign(new Error('Date of birth: '+message,{cause}),{
 code,nextAction:'staff-review',step:'birth-date',fields:['SVPPROFDOB'],
 ...(cause?.status?{status:cause.status}:{}),...(dobHistoryReason?{dobHistoryReason}:{}),
});
const conflict=message=>historyError('DOB_HISTORY_CONFLICT',message);
const unavailable=cause=>historyError('DOB_HISTORY_EVIDENCE_UNAVAILABLE','DOB evidence unavailable',{cause});
const blank=value=>value===null||value==='';
const blankDatedAnswer=row=>blank(row.answer_value)&&blank(row.date_effective)&&
 [row.answer_value_text,row.answer_value_code].every(value=>value===undefined||blank(value));

/** Calendar-date writer. New effective timestamps use REST;
 * collisions use the existing entry assessment UI without moving the timestamp. */
export function createDateOfBirth({api,ui,store,entryBackfill}){
 const tenantScope=apiScope(api,ui,entryBackfill);
 if(!ui?.read||!ui?.correctAtEntry||!ui?.validateRestDate||!store?.withLock||!store?.read||!store?.write)fail('REST API, DOB UI and durable store required');
 if(entryBackfill!==undefined&&(!entryBackfill||typeof entryBackfill.assessmentCode!=='string'||
    !/^[A-Za-z0-9_]+$/.test(entryBackfill.assessmentCode)||typeof entryBackfill.readEnrollment!=='function'||
    typeof api.enrollments?.updateEntryAssessment!=='function'))fail('entry assessment code, enrollment reader and writer required for backfill');
 const canBackfill=input=>entryBackfill?.assessmentCode===input.assessmentCode;
 const readEvidence=async input=>{
  const [clientsResult,answersResult]=await Promise.allSettled([
   api.clients.get({path:{clientId:input.clientId}}),
   api.assessmentsMobile.getAnswers({path:{clientId:input.clientId,assessmentCode:input.assessmentCode}}),
  ]);
  if(clientsResult.status==='rejected')throw clientsResult.reason;
  const rawClients=clientsResult.value,rows=toItems(rawClients);
  if(!complete(rawClients,rows)||rows.length!==1||rows[0].clientId!==input.clientId||rows[0].isActive===false)fail('active client readback unavailable');
  if(answersResult.status==='rejected')throw answersResult.reason;
  const client=rows[0],rawAnswers=answersResult.value,answers=toItems(rawAnswers);
  if(!complete(rawAnswers,answers))throw unavailable();
  const dob=answers.filter(q=>q.virt_field_name==='SVPPROFDOB');
  if(dob.length!==1||dob[0].question_type!=='date')fail('assessment must expose one DOB date question');
  const row=dob[0];
  if(row.client_id!=null&&row.client_id!==input.clientId)throw unavailable();
  const dateOfBirth=storedDate(client.svpprofdob),hasValue=row.answer_value!==null&&row.answer_value!==undefined&&row.answer_value!=='',hasAnswer=row.date_effective!==null&&row.date_effective!==undefined&&row.date_effective!=='';
  // WellSky's mobile projection omits the value for UI-created date answers.
  // Require matching current client + fresh UI values; use the answer only for its effective date.
  if(!hasAnswer&&(hasValue||dateOfBirth!==null))throw unavailable();
  if(hasValue&&answerDate(row.answer_value)!==dateOfBirth)throw conflict('client and assessment DOB disagree');
  const uiDate=await ui.read(input.clientId);
  if(uiDate!==dateOfBirth)throw conflict('client and UI DOB disagree');
  // Values and effective dates of every other exposed answer must survive the write.
  const protectedAnswers=answers.filter(q=>q.virt_field_name!=='SVPPROFDOB').map(q=>({field:q.virt_field_name,value:q.answer_value??null,text:q.answer_value_text??null,effective:q.date_effective??null,rows:q.sub_assessment_answer_list??null})).sort((a,b)=>String(a.field).localeCompare(String(b.field)));
  const blankQuestionId=client.isActive===true&&blank(client.svpprofdob)&&blankDobQuestion(row,input.clientId)?row.question_id:null;
  return {client,dateOfBirth,blankQuestionId,mobileValue:hasValue,questionId:row.question_id,effectiveDate:hasAnswer?effective(row.date_effective):null,protectedHash:hash({client:pick(client,protectedKeys),answers:protectedAnswers})};
 };
 const read=async input=>{
  try{return await readEvidence(input);}catch(cause){
   if(cause?.nextAction==='staff-review'||cause?.code==='SESSION_INTERRUPTED')throw cause;
   throw unavailable(cause);
  }
 };
 const datedDob=async(input,current)=>{
  try{
   const result=await api.assessments.get({path:{clientId:input.clientId,assessmentCode:input.assessmentCode},query:{dateEffective:input.effectiveDate}});
   const items=toItems(result);
   if(!complete(result,items))throw unavailable();
   const rows=items.filter(q=>q.virt_field_name==='SVPPROFDOB');
   if(rows.length!==1||rows[0].question_type!=='date')throw unavailable();
   const row=rows[0];
   if((row.client_id!=null&&row.client_id!==input.clientId)||
      (current.questionId!=null&&row.question_id!==current.questionId))throw unavailable();
   const historicalDate=blank(row.answer_value)?undefined:answerDate(row.answer_value);
   const historicalAt=historicalDate?effective(row.date_effective):null;
   if(historicalAt&&historicalAt>input.effectiveDate)throw unavailable();
   const otherAnswers=items.filter(q=>q.virt_field_name!=='SVPPROFDOB')
    .map(q=>({id:q.question_id,field:q.virt_field_name,value:q.answer_value??null,text:q.answer_value_text??null,code:q.answer_value_code??null,at:q.date_effective??null,rows:q.sub_assessment_answer_list??null}))
    .sort((a,b)=>String(a.field).localeCompare(String(b.field))||a.id-b.id);
   return {row,historicalDate,historicalAt,protectedHash:hash(otherAnswers)};
  }catch(cause){if(cause?.nextAction||cause?.code==='SESSION_INTERRUPTED')throw cause;throw unavailable(cause);}
 };
 // A dated read at the revision's own second can still show its predecessor.
 // Query once more without changing the effective timestamp required of the answer.
 const readBoundary=async(input,current,first)=>{
  if(!Number.isSafeInteger(current.questionId)||current.questionId<1||first.row.question_id!==current.questionId)throw unavailable();
  if(!first.historicalDate&&!blankDatedAnswer(first.row))throw unavailable();
  if(first.row.client_id!==input.clientId&&(first.historicalDate||first.row.client_id!==null))throw unavailable();
  const nextSecond=new Date(Date.parse(input.effectiveDate)+1000).toISOString();
  const next=await datedDob({...input,effectiveDate:nextSecond},current);
  if(next.historicalAt===input.effectiveDate){
   if(next.row.client_id!==input.clientId)throw unavailable();
   if(next.historicalDate!==input.dateOfBirth)throw conflict('dated and current DOB disagree');
   // Preserve other answers at the original query instant in the journal comparison.
   return {...next,protectedHash:first.protectedHash};
  }
  if(next.historicalAt!==first.historicalAt||next.historicalDate!==first.historicalDate||
     next.row.client_id!==first.row.client_id||!next.historicalDate&&!blankDatedAnswer(next.row))throw unavailable();
  return first;
 };
 const checkHistory=async(input,current,{expectedLater,expectedHistorical,allowEarlier=false,allowBlank=false}={})=>{
  if(current.dateOfBirth!==input.dateOfBirth)throw conflict('historical correction conflicts with current DOB');
  if(!current.effectiveDate||current.effectiveDate<=input.effectiveDate)throw unavailable();
  if(expectedLater&&current.effectiveDate!==expectedLater)throw conflict('later DOB revision changed');
  let evidence=await datedDob(input,current);
  const checkEntryBoundary=allowBlank||expectedHistorical===input.effectiveDate;
  if(checkEntryBoundary&&evidence.historicalAt!==input.effectiveDate){
   evidence=await readBoundary(input,current,evidence);
  }
  const {row,historicalDate,historicalAt}=evidence;
  if(!historicalDate){
   if(!blankDatedAnswer(row))throw unavailable();
   if(allowBlank&&!expectedHistorical&&current.client.isActive===true&&Number.isSafeInteger(current.questionId)&&current.questionId>0&&
      (row.client_id===null||row.client_id===input.clientId))return evidence;
   throw historyError('DOB_HISTORICAL_BACKFILL_UNSUPPORTED','historical correction requires staff to backfill the unanswered DOB',{
    dobHistoryReason:'blank-at-effective-date',
   });
  }
  if(historicalDate!==input.dateOfBirth)throw conflict('dated and current DOB disagree');
  if(expectedHistorical&&historicalAt!==expectedHistorical)throw conflict('historical DOB revision changed');
  // The mobile projection can omit UI-created values. For this broader path require
  // both reads to agree on the question ID in addition to the profile and fresh UI DOB.
  if((!current.mobileValue||historicalAt!==input.effectiveDate||checkEntryBoundary&&canBackfill(input))&&
     (row.client_id!==input.clientId||!Number.isSafeInteger(current.questionId)||current.questionId<1||row.question_id!==current.questionId))throw unavailable();
  if(historicalAt!==input.effectiveDate&&!allowEarlier){
   throw historyError('DOB_HISTORICAL_BACKFILL_UNSUPPORTED','historical correction requires staff to verify the requested effective instant',{
    dobHistoryReason:'exact-instant-required',
   });
  }
  return evidence;
 };
 const laterDobEvidence=async(input,current,pinIntervening=true)=>{
  const laterInput={...input,effectiveDate:current.effectiveDate};
  const later=await datedDob(laterInput,current);
  const between=later.historicalAt>input.effectiveDate&&later.historicalAt<current.effectiveDate;
  let intervening;
  if(between&&pinIntervening){
   const confirmed=await readBoundary(laterInput,current,later);
   if(confirmed.historicalAt!==current.effectiveDate)throw conflict('later DOB revision could not be confirmed at its effective timestamp');
   intervening={effectiveDate:later.historicalAt,dateOfBirth:later.historicalDate};
  }
  // The dated endpoint can omit a UI-created answer even though mobile identifies its
  // effective instant. In that case read() already verified the value in REST and the UI.
  if(!intervening&&later.historicalDate&&later.historicalDate!==input.dateOfBirth)throw conflict('later DOB read disagrees with the profile');
  if(later.historicalAt===current.effectiveDate&&later.row.client_id!==input.clientId)throw unavailable();
  return {effectiveDate:current.effectiveDate,mobileValue:current.mobileValue,dateOfBirth:current.dateOfBirth,
   exactDatedValue:later.historicalAt===current.effectiveDate,...(intervening?{intervening}:{})};
 };
 const backfillEvidence=async(input,current,entryTarget,history,pinIntervening)=>{
  const target={clientId:input.clientId,enrollmentId:input.entry.enrollmentId};
  const snapshot=await entryBackfill.readEnrollment(target);
  const exit=snapshot?.exits?.filter(row=>row.clientId===target.clientId&&row.enrollmentId===target.enrollmentId);
  if(snapshot?.source!=='gwt-rpc'||snapshot.tenant!==api.tenant||
     snapshot.clientId!==target.clientId||snapshot.enrollmentId!==target.enrollmentId||
     snapshot.providerId!==entryTarget.providerId||snapshot.enrollmentType!==entryTarget.type||
     parseRestInstant(snapshot.projectStartDate)!==Date.parse(input.effectiveDate)||
     exit?.length!==1||exit[0].projectExitDate!==null)throw conflict('the open enrollment does not match the historical DOB target');
  const later=await laterDobEvidence(input,current,pinIntervening);
  return hash({target,entryTarget,questionId:current.questionId,profile:current.protectedHash,entry:history.protectedHash,later});
 };
 const update=async raw=>{
  if(!raw||Object.keys(raw).some(k=>!['clientId','key','assessmentCode','dateOfBirth','effectiveDate','entry','laterEffectiveDate','historicalEffectiveDate','entryTarget'].includes(k)))fail('unknown update field');
  if(!Number.isSafeInteger(raw.clientId)||raw.clientId<1||typeof raw.key!=='string'||!raw.key.trim()||raw.key.length>200||typeof raw.assessmentCode!=='string'||!/^[A-Za-z0-9_]+$/.test(raw.assessmentCode))fail('client, stable key and assessment code required');
  const input={...structuredClone(raw),dateOfBirth:validateBirthDate(raw.dateOfBirth),effectiveDate:instant(raw.effectiveDate)};
  if(input.dateOfBirth>input.effectiveDate.slice(0,10))fail('birth date follows effective date');
  if(input.entry&&(!Number.isSafeInteger(input.entry.enrollmentId)||input.entry.enrollmentId<1||typeof input.entry.assessmentName!=='string'||!input.entry.assessmentName.trim()||Object.keys(input.entry).some(k=>!['enrollmentId','assessmentName'].includes(k))))fail('entry enrollment and assessment name required');
  const expectedLater=input.laterEffectiveDate===undefined?undefined:instant(input.laterEffectiveDate);
  const expectedHistorical=input.historicalEffectiveDate===undefined?undefined:instant(input.historicalEffectiveDate);
  if(expectedHistorical&&(!expectedLater||expectedHistorical>input.effectiveDate))fail('invalid historical DOB evidence');
  // Evidence is separate from durable mutation intent, including keys already used by 0.15.1.
  delete input.laterEffectiveDate;
  delete input.historicalEffectiveDate;
  const entryTarget=input.entryTarget;
  delete input.entryTarget;
  if(entryTarget!==undefined&&(!input.entry||!Number.isSafeInteger(entryTarget?.providerId)||entryTarget.providerId<1||
     Object.keys(entryTarget).some(key=>key!=='providerId'&&key!=='type')||
     typeof entryTarget.type!=='string'||!entryTarget.type.trim()))fail('verified enrollment context required for historical DOB');
  const scope=JSON.stringify([tenantScope,'client-profile',input.clientId]),keyHash=hash('dob:'+input.key),intentHash=hash(input);
  return store.withLock(scope,async()=>{
   const records=await store.read(scope);if(!Array.isArray(records))fail('invalid journal');
   let record=records.find(r=>r.keyHash===keyHash);
   if(records.filter(r=>r.keyHash===keyHash).length>1||record&&record.intentHash!==intentHash)fail('key conflicts with earlier intent');
   if(records.some(r=>r.keyHash!==keyHash&&r.stage!=='verified'))fail('another profile update is unresolved');
   if(record&&(record.version!==1||record.operation!=='dob'||!['planned','attempted','verified'].includes(record.stage)))fail('invalid journal stage');
   const wasVerified=record?.stage==='verified';
   const persist=async stage=>{record={...record,version:1,operation:'dob',keyHash,intentHash,stage};const index=records.findIndex(r=>r.keyHash===keyHash);if(index<0)records.push(record);else records[index]=record;await store.write(scope,structuredClone(records));};
   let current=await read(input);
   const matches=()=>current.dateOfBirth===input.dateOfBirth&&current.effectiveDate===input.effectiveDate;
   const backfill=canBackfill(input)&&!!input.entry&&!!entryTarget;
   const recordedBackfill=record?.method==='historical-entry';
   if(recordedBackfill&&!backfill)throw conflict('existing DOB write requires the original enrollment context');
   if(expectedLater&&record&&!['historical-read','historical-entry'].includes(record.method))throw conflict('existing DOB write requires reconciliation');
   if(record?.method==='historical-read'||recordedBackfill||expectedLater||!record&&current.effectiveDate>input.effectiveDate){
    if(expectedLater&&record&&expectedLater!==record.laterEffectiveDate)throw conflict('later DOB revision changed');
    if(record?.questionId!==undefined&&record.questionId!==current.questionId)throw unavailable();
    const recordedHistorical=record&&!recordedBackfill ? record.historicalEffectiveDate??input.effectiveDate : undefined;
    if(expectedHistorical&&recordedHistorical&&expectedHistorical!==recordedHistorical)throw conflict('historical DOB revision changed');
    const allowBlank=backfill&&!expectedHistorical&&(!record||recordedBackfill);
    let history=await checkHistory(input,current,{
     expectedLater:record?.laterEffectiveDate??expectedLater,
     expectedHistorical:recordedHistorical??expectedHistorical??(expectedLater&&!allowBlank?input.effectiveDate:undefined),
     allowEarlier:Boolean(input.entry)||Boolean(expectedHistorical),
     allowBlank,
    });
    if(recordedBackfill||!history.historicalAt){
     // Existing journals retain their original evidence digest and never reissue the save.
     const evidence=await backfillEvidence(input,current,entryTarget,history,!recordedBackfill||record.evidenceVersion===2);
     if(recordedBackfill){
      if(evidence!==record.evidence)throw conflict('enrollment, other answers or later DOB changed after the backfill attempt');
      if(history.historicalAt!==input.effectiveDate)throw unavailable();
     }else{
      await ui.validateRestDate(input.dateOfBirth);
      record={method:'historical-entry',laterEffectiveDate:current.effectiveDate,questionId:current.questionId,evidence,evidenceVersion:2};
      await persist('attempted');
      try{
       await api.enrollments.updateEntryAssessment({query:{enrollment_id:input.entry.enrollmentId},body:{
        providerId:entryTarget.providerId,type:entryTarget.type,projectStartDate:input.effectiveDate,assessmentCode:input.assessmentCode,
        assessmentQuestions:[{question_id:current.questionId,question_type:'date',virt_field_name:'SVPPROFDOB',answer_value:input.dateOfBirth+'T07:00:00Z'}],
       }});
      }catch{/* The authoritative reads decide whether WellSky saved the single attempted write. */}
      current=await read(input);
      history=await checkHistory(input,current,{expectedLater:record.laterEffectiveDate,expectedHistorical:input.effectiveDate});
      if(current.questionId!==record.questionId||evidence!==await backfillEvidence(input,current,entryTarget,history))
       throw conflict('enrollment, other answers or later DOB changed after the backfill attempt');
     }
    }
    const historicalEffectiveDate=history.historicalAt;
    record={...record,method:record?.method??'historical-read',laterEffectiveDate:current.effectiveDate,historicalEffectiveDate,questionId:current.questionId};await persist('verified');
    return {clientId:input.clientId,dateOfBirth:input.dateOfBirth,effectiveDate:input.effectiveDate,method:record.method,laterEffectiveDate:record.laterEffectiveDate,historicalEffectiveDate,outcome:wasVerified?'already-present':'verified'};
   }
   if(!record){
    const method=current.effectiveDate===input.effectiveDate?'ui':'rest';
    if(!matches()&&method==='rest')await ui.validateRestDate(input.dateOfBirth);
    if(!matches()&&method==='ui'&&!input.entry)fail('effective timestamp already exists; provide its entry assessment context for UI correction');
    record={method,protectedHash:current.protectedHash,beforeHash:hash({dob:current.dateOfBirth,effective:current.effectiveDate})};await persist('planned');
   }
   if(current.protectedHash!==record.protectedHash)fail('unrequested profile or assessment data changed');
   let retryBlank=false;
   if(!matches()&&record.stage==='attempted'&&record.method==='rest'&&
      record.blankRestRetry===undefined&&record.beforeHash===hash({dob:null,effective:null})&&
      current.blankQuestionId!==null&&Date.parse(input.effectiveDate)<=Date.now()){
    // Legacy journals also pin the before-state and every protected field. Check the same question
    // independently at the target instant, then re-read current REST + UI before another PUT.
    const rawHistory=await api.assessments.get({path:{clientId:input.clientId,assessmentCode:input.assessmentCode},query:{dateEffective:input.effectiveDate}});
    const history=toItems(rawHistory),rows=history.filter(row=>row?.virt_field_name==='SVPPROFDOB');
    if(complete(rawHistory,history)&&rows.length===1&&rows[0].question_id===current.blankQuestionId&&blankDobQuestion(rows[0],input.clientId)){
     const questionId=current.blankQuestionId;
     current=await read(input);
     if(current.protectedHash!==record.protectedHash)fail('unrequested profile or assessment data changed');
     retryBlank=current.blankQuestionId===questionId;
    }
   }
   if(!matches()){
    if(record.stage!=='planned'&&!retryBlank)fail('write unresolved or later value changed; refusing replay');
    if(hash({dob:current.dateOfBirth,effective:current.effectiveDate})!==record.beforeHash)fail('DOB changed before write');
    if(record.method==='rest'){
     await ui.validateRestDate(input.dateOfBirth);
     // The training server converts UTC to fixed -07 for DOB values, in winter and summer.
     // Keep this workaround scoped to this helper; never shift enrollment/effective dates.
     if(retryBlank)record.blankRestRetry=true;
     await persist('attempted');
     let error;try{await api.clients.update({path:{client_id:input.clientId},body:{...pick(current.client,coreKeys),svpprofdob:input.dateOfBirth+'T07:00:00Z',dateEffective:input.effectiveDate}});}catch(e){error=e;}
     current=await read(input);
     if(!matches()||current.protectedHash!==record.protectedHash)throw error??Error('Date of birth: REST verification failed; journal blocks replay');
    }else{
     await ui.correctAtEntry({...input,expectedDateOfBirth:current.dateOfBirth,beforeSave:()=>persist('attempted')});
     current=await read(input);
    }
   }
   if(!matches()||current.protectedHash!==record.protectedHash)fail('verification failed; journal blocks replay');
   await persist('verified');return {clientId:input.clientId,dateOfBirth:current.dateOfBirth,effectiveDate:current.effectiveDate,method:record.method,outcome:wasVerified?'already-present':'verified'};
  });
 };
 const inspectEvidence=async input=>{
  if(!input||Object.keys(input).some(k=>!['clientId','assessmentCode'].includes(k))||!Number.isSafeInteger(input.clientId)||input.clientId<1||typeof input.assessmentCode!=='string'||!/^[A-Za-z0-9_]+$/.test(input.assessmentCode))fail('client and assessment code required');
  return read(input);
 };
 const snapshot=(clientId,current)=>({clientId,dateOfBirth:current.dateOfBirth,effectiveDate:current.effectiveDate});
 const inspect=async input=>{
  return snapshot(input.clientId,await inspectEvidence(input));
 };
 const validate=async input=>{
  if(!input||Object.keys(input).some(k=>!['clientId','assessmentCode','dateOfBirth','effectiveDate','allowEntryCorrection'].includes(k))||input.allowEntryCorrection!==undefined&&typeof input.allowEntryCorrection!=='boolean')fail('invalid DOB validation input');
  const wanted=validateBirthDate(input.dateOfBirth),at=instant(input.effectiveDate);
  if(wanted>at.slice(0,10))fail('birth date follows effective date');
  const current=await inspectEvidence({clientId:input.clientId,assessmentCode:input.assessmentCode});
  if(current.effectiveDate>at){
   const history=await checkHistory({...input,effectiveDate:at},current,{
    allowEarlier:input.allowEntryCorrection,allowBlank:input.allowEntryCorrection===true&&canBackfill(input),
   });
   if(!history.historicalAt){
    await laterDobEvidence({...input,dateOfBirth:wanted,effectiveDate:at},current);
    return {...snapshot(input.clientId,current),historicalEntryBlank:true};
   }
   return {...snapshot(input.clientId,current),historicalEffectiveDate:history.historicalAt};
  }
  if(current.effectiveDate===at){if(current.dateOfBirth!==wanted&&!input.allowEntryCorrection)fail('existing effective timestamp requires matching entry context');}
  else await ui.validateRestDate(wanted);
  return snapshot(input.clientId,current);
 };
 const verify=async input=>{
  if(!input||Object.keys(input).some(k=>!['clientId','assessmentCode','dateOfBirth','effectiveDate','allowLater','laterEffectiveDate','historicalEffectiveDate'].includes(k))||input.allowLater!==undefined&&typeof input.allowLater!=='boolean')fail('invalid DOB verification input');
  const wanted=validateBirthDate(input.dateOfBirth),at=instant(input.effectiveDate),current=await inspectEvidence({clientId:input.clientId,assessmentCode:input.assessmentCode});
  if(input.laterEffectiveDate!==undefined){
   const target={...input,effectiveDate:at};
   const expectedHistorical=input.historicalEffectiveDate===undefined?at:instant(input.historicalEffectiveDate);
   await checkHistory(target,current,{
    expectedLater:instant(input.laterEffectiveDate),
    expectedHistorical,
    allowEarlier:input.historicalEffectiveDate!==undefined,
   });
   if(canBackfill(input)&&expectedHistorical===at)await laterDobEvidence(target,current);
   return {clientId:input.clientId,dateOfBirth:wanted,effectiveDate:at};
  }
  if(input.historicalEffectiveDate!==undefined)fail('later revision required for historical verification');
  if(current.dateOfBirth!==wanted||current.effectiveDate===null||(input.allowLater?Date.parse(current.effectiveDate)<Date.parse(at):current.effectiveDate!==at))fail('saved birth date changed or effective timestamp does not match');
  return snapshot(input.clientId,current);
 };
 return {update,read:inspect,validate,verify,...(entryBackfill?{historicalEntryBackfill:true}:{})};
}
