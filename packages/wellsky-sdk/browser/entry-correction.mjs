import {createHash} from 'node:crypto';
import {raceCategoryText,readRaceAnswer} from './race-ethnicity.mjs';
import {createCatalogWriteLabelResolver,encodeAnswers,parseRestInstant,toItems} from '../dist/esm/index.js';

const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const canonical=v=>JSON.stringify(v,(_,x)=>object(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const hash=v=>createHash('sha256').update(canonical(v)).digest('hex');
const positive=v=>Number.isSafeInteger(v)&&v>0;
const scalarTypes=new Set(['lookup','yes_no','date','int','money','textbox','textarea']);
export function correctionFailureDetails(error){
 const failure={};
 if(Number.isInteger(error?.status)&&error.status>=100&&error.status<=599)failure.status=error.status;
 if(['http','auth','timeout','network','aborted','protocol','validation','throttled','cooldown'].includes(error?.kind))failure.kind=error.kind;
 return failure;
}

/** Internal correction writer. The workflow supplies its existing client locks and journal scopes. */
export function createEntryCorrector({api,store,enrollmentSession,writeLabel,discover,refreshAfter,changed,scope,reservationScope,makeError}){
 const fail=reason=>{throw makeError(reason);};
 const fields=(v,allowed)=>{if(!object(v)||Object.keys(v).some(k=>!allowed.includes(k)))fail('unknown or invalid correction fields');};
 const key=v=>{if(typeof v!=='string'||!v.trim()||v.length>200)fail('stable correction key required');};
 const value=(type,v)=>{
  if(v===null||v===undefined||v==='')return null;
  if(type==='date'){const n=parseRestInstant(v);if(!Number.isFinite(n))fail('invalid stored correction date');return n;}
  if(type==='int'||type==='money'){const n=Number(v);if(!Number.isFinite(n))fail('invalid stored correction number');return n;}
  return String(v);
 };
 const encode=(questions,answers,clear,endpoint,writeLabel)=>{
  if(!object(answers)||!Array.isArray(clear)||new Set(clear).size!==clear.length||clear.some(f=>typeof f!=='string'||Object.hasOwn(answers,f)))fail('invalid or conflicting correction answers and clears');
  const index=new Map(questions.map(q=>[q.fieldName,q]));
  const unsupportedClears=clear.filter(field=>index.get(field)?.questionType==='yes_no');
  if(unsupportedClears.length)throw makeError('yes/no answers cannot be cleared',{code:'UNSUPPORTED_YES_NO_CLEAR',fields:unsupportedClears});
  for(const field of [...Object.keys(answers),...clear]){
   const q=index.get(field);
   if(!q||!scalarTypes.has(q.questionType)||endpoint==='mobile'&&q.questionType==='yes_no')fail('unsupported correction field type');
   if(['SVPPROFDOB','HUD_RELATIONTOHOH'].includes(field))fail('DOB and household head corrections require their dedicated workflows');
  }
  const body=encodeAnswers(questions,answers,{endpoint,writeLabel});
  if(body.length!==Object.keys(answers).length)fail('correction answer could not be encoded');
  for(const q of body)if(q.question_type==='date'&&q.answer_value){const day=q.answer_value.slice(0,10);if(!Number.isFinite(parseRestInstant(q.answer_value))||!/^\d{4}-\d{2}-\d{2}$/.test(day)||new Date(day+'T00:00:00Z').toISOString().slice(0,10)!==day)fail('invalid correction date');}
  for(const field of clear){const q=index.get(field);body.push({question_id:q.questionId,question_type:q.questionType,virt_field_name:field,answer_value:''});}
  return body;
 };
 const expected=(questions,body,answers)=>body.map(q=>{
  if(q.question_type!=='lookup'||q.answer_value==='')return q;
  const encoded=encodeAnswers(questions,{[q.virt_field_name]:answers[q.virt_field_name]},{endpoint:'mobile'});
  if(encoded.length!==1)fail('correction lookup could not be resolved');return encoded[0];
 });
 const readQuestions=async(clientId,assessmentCode,at)=>{
  const rows=toItems(await api.assessments.get({path:{clientId,assessmentCode},query:{dateEffective:at}}));
  if(rows.some(q=>!object(q)||typeof q.virt_field_name!=='string')||new Set(rows.map(q=>q.virt_field_name)).size!==rows.length)fail('ambiguous correction assessment read');
  return rows;
 };
 const run=async(mode,raw,operation={attempted:false})=>{
  const resolving=mode==='resolve';
  fields(raw,resolving?['key','enrollmentKey','clientId','evidenceReference','confirmNotApplied']:['key','enrollmentKey','clientId','answers','clear','subassessments','rowWriteMode']);
  // Permissions are independent of the correction intent stored by earlier SDK versions.
  const {confirmNotApplied,rowWriteMode,...serializable}=raw;
  if(rowWriteMode!==undefined&&rowWriteMode!=='mobile-in-place')throw makeError('invalid entry correction rowWriteMode',{code:'WORKFLOW_CONFIGURATION_INVALID',fields:['rowWriteMode']});
  const input=structuredClone(serializable);key(input.key);key(input.enrollmentKey);
  if(resolving){key(input.evidenceReference);if(typeof confirmNotApplied!=='function')fail('independent non-application confirmation required');}
  if(!positive(input.clientId)||!Array.isArray(input.subassessments??[]))fail('invalid correction client or rows');
  if(typeof api.assessments?.create!=='function'||typeof enrollmentSession?.readEnrollment!=='function')fail('standard assessment writes and authoritative enrollment reader required for corrections');
  let refreshOnDrift;
  return store.withLock(scope(input.clientId),async()=>{
   const reservations=await store.withLock(reservationScope(input.clientId),()=>store.read(reservationScope(input.clientId)));
   if(!Array.isArray(reservations)||reservations.some(r=>r.stage!=='verified'))fail('unfinished household workflow must be reconciled first');
   if(!resolving)operation.attempted=true;
   const records=await store.read(scope(input.clientId));
   if(!Array.isArray(records)||records.some(r=>!object(r)||r.version!==1||!object(r.steps)))fail('invalid workflow journal');
   if(!resolving)operation.attempted=records.some(r=>r.key===input.key&&Object.keys(r.steps).length>0);
   if(records.some(r=>r.stage!=='verified'&&!(r.kind==='correction'&&r.stage==='rejected')&&r.key!==input.key))fail('another unfinished workflow must be reconciled first');
   const entries=records.filter(r=>r.kind==='entry'&&r.key===input.enrollmentKey&&r.stage==='verified');
   if(entries.length!==1)fail('verified enrollment workflow required');const entry=entries[0];
   const matches=records.filter(r=>r.key===input.key);if(matches.length>1)fail('duplicate correction journal keys');let record=matches[0];
   const intentHash=hash(input);
   if(resolving){
    if(!record||record.kind!=='correction'||record.enrollmentKey!==input.enrollmentKey)fail('matching correction journal required');
    if(record.stage==='verified')fail('verified correction cannot be rejected');
    if(record.stage==='rejected'){
     if(record.resolution?.evidenceReference!==input.evidenceReference)fail('resolution evidence reference changed');
     return {key:input.key,enrollmentKey:input.enrollmentKey,clientId:input.clientId,outcome:'already-rejected',resolution:structuredClone(record.resolution)};
    }
   }else{
    if(record?.kind==='correction'&&record.stage==='rejected')throw makeError('correction was resolved as not applied; use a new key for a corrected intent',{code:'ENTRY_CORRECTION_REJECTED'});
    if(record&&(record.kind!=='correction'||record.intentHash!==intentHash))fail('correction key conflicts with previous intent');
   }
   if(!record&&records.some(r=>r.enrollmentId===entry.enrollmentId&&!['entry','correction'].includes(r.kind)))fail('entry correction must precede interim or exit workflows');
   const {providerId,type,entryDate}=entry.context,at=new Date(parseRestInstant(entryDate)).toISOString(),readAt=new Date(parseRestInstant(at)+1000).toISOString();
   const target={clientId:input.clientId,enrollmentId:entry.enrollmentId};
   const verifyEnrollment=async()=>{
    const s=await enrollmentSession.readEnrollment(target);
    if(s?.source!=='gwt-rpc'||s.tenant!==api.tenant||s.clientId!==target.clientId||s.enrollmentId!==target.enrollmentId||s.providerId!==providerId||s.enrollmentType!==type||parseRestInstant(s.projectStartDate)!==parseRestInstant(at)||!Array.isArray(s.members)||s.members.filter(m=>m.clientId===target.clientId&&m.enrollmentId===target.enrollmentId).length!==1)fail('entry correction enrollment context mismatch');
    const exits=s.exits?.filter(e=>e.clientId===target.clientId&&e.enrollmentId===target.enrollmentId);
    if(exits?.length!==1||exits[0].projectExitDate!==null||!Array.isArray(s.reviews)||s.reviews.length)fail('entry correction requires an open enrollment without reviews');
   };
   await verifyEnrollment();
   const discoveryInput={clientId:input.clientId,providerId,type,entryDate:at};
   const currentForms=await discover(discoveryInput,false,{legacy:!entry.formSnapshot});
   refreshOnDrift=cause=>refreshAfter(discoveryInput,'entry',currentForms,cause);
   const frozen=record?.formSnapshot && record.formSnapshot.schemaRevision!==currentForms.schemaRevision;
   const discovered=frozen?record.formSnapshot:currentForms;
   const schemaHash=hash({providerId:discovered.provider.providerId,entry:{assessment:discovered.entry.assessment,questions:discovered.entry.definition.questions},interim:{assessment:discovered.interim.assessment,questions:discovered.interim.definition.questions}});
   if(schemaHash!==entry.schemaHash||record&&schemaHash!==record.schemaHash)fail('program assessment configuration changed');
   const definition=discovered.entry.definition,operationWriteLabel=writeLabel??(discovered.writeLabels||discovered.picklistOptions?createCatalogWriteLabelResolver(discovered.entry.definition,discovered.writeLabels??discovered.picklistOptions):undefined),code=definition.assessmentCode;
   const raceQuestion=definition.questions.find(q=>q.fieldName==='HUD_RACEETHNICITY');
   const checksRace=Object.hasOwn(input.answers??{},'HUD_RACEETHNICITY')||(input.clear??[]).includes('HUD_RACEETHNICITY')||raceQuestion?.mandatory;
   if((input.clear??[]).includes('HUD_RACEETHNICITY'))fail('Race and Ethnicity must use an explicit category or missing-answer state');
   if(checksRace&&record&&record.before.scalars.HUD_RACEETHNICITY?.categoryText===undefined)fail('legacy race correction requires explicit repair and reconciliation');
   if(checksRace&&parseRestInstant(at)>Date.now())fail('future Race and Ethnicity cannot be verified in Summary');
   const snapshot=async()=>{
    const raw=await readQuestions(input.clientId,code,readAt),current=await readQuestions(input.clientId,code,new Date(Math.max(Date.now(),parseRestInstant(readAt))).toISOString());
    const scalars={},rows={};
    for(const q of definition.questions){
     if(['blank','label'].includes(q.questionType))continue;
     if(q.questionType!=='sub_assessment'){
      const actual=raw.find(r=>r.virt_field_name===q.fieldName);if(!actual)fail('correction scalar read missing');
      const date=actual.date_effective?parseRestInstant(actual.date_effective):null;if(date!==null&&!Number.isFinite(date))fail('invalid correction effective date');
      scalars[q.fieldName]={type:q.questionType,value:value(q.questionType,actual.answer_value),date};
      if(checksRace&&q.fieldName==='HUD_RACEETHNICITY'){
       const stored=await readRaceAnswer(enrollmentSession,api.tenant,{clientId:input.clientId,questionId:q.questionId},at);
       scalars[q.fieldName].categoryText=stored?.categoryText??null;
      }
      continue;
     }
     const parent=current.find(r=>r.virt_field_name===q.fieldName);if(!parent||!Array.isArray(parent.sub_assessment_answer_list??[]))fail('correction subassessment read missing');
     rows[q.fieldName]={};
     for(const row of parent.sub_assessment_answer_list??[]){
      if(!positive(row.recordset_id)||Object.hasOwn(rows[q.fieldName],row.recordset_id)||!Array.isArray(row.sub_assessment_list))fail('ambiguous correction row');
      const cells={};
      for(const child of q.children){
       if(['label','blank'].includes(child.questionType))continue;
       const found=row.sub_assessment_list.filter(c=>c.virt_field_name===child.fieldName);if(found.length>1||found[0]&&found[0].question_type!==child.questionType)fail('ambiguous correction row cell');
       cells[child.fieldName]={type:child.questionType,value:value(child.questionType,found[0]?.answer_value)};
      }
      if(row.sub_assessment_list.some(c=>!q.children.some(child=>child.fieldName===c.virt_field_name)))fail('correction row metadata incomplete');
      rows[q.fieldName][row.recordset_id]=cells;
     }
    }
    return {raw,scalars,rows};
   };
   const observed=await snapshot();
   if(resolving){
    if(record.stage!=='pending'||!Object.values(record.steps).some(s=>s.state==='attempted'))fail('attempted correction required for resolution');
    const unchanged=state=>canonical({scalars:state.scalars,rows:state.rows})===canonical(record.before);
    if(!unchanged(observed))fail('correction state differs from its pre-write snapshot; non-application cannot be resolved');
    const evidence={clientId:input.clientId,enrollmentId:entry.enrollmentId,enrollmentKey:input.enrollmentKey,key:input.key,effectiveDate:at,matchesBefore:true,steps:Object.entries(record.steps).map(([name,s])=>({name,state:s.state,...(s.failure?{failure:correctionFailureDetails(s.failure)}:{})}))};
    if(await confirmNotApplied(evidence)!==true)fail('independent non-application confirmation required');
    await verifyEnrollment();if(!unchanged(await snapshot()))fail('correction state changed during resolution');
    record.resolution={kind:'not-applied',evidenceReference:input.evidenceReference,resolvedAt:new Date().toISOString()};record.stage='rejected';
    await store.write(scope(input.clientId),structuredClone(records));
    return {key:input.key,enrollmentKey:input.enrollmentKey,clientId:input.clientId,outcome:'rejected',resolution:structuredClone(record.resolution)};
   }
   const readOverrides=state=>{
    for(const q of Object.values(entry.correctedScalars??{})){
     const actual=state.scalars[q.virt_field_name];if(!actual||actual.value!==value(q.question_type,q.answer_value)||actual.value!==null&&actual.date!==parseRestInstant(at))fail('verified entry correction changed');
    }
    for(const [parent,group]of Object.entries(entry.correctedRows??{}))for(const [id,cells]of Object.entries(group))for(const q of Object.values(cells))if(state.rows[parent]?.[id]?.[q.virt_field_name]?.value!==value(q.question_type,q.answer_value))fail('verified row correction changed');
   };
   const result=outcome=>({key:input.key,enrollmentKey:input.enrollmentKey,outcome,clientId:input.clientId,enrollmentId:entry.enrollmentId,assessmentCode:code,effectiveDate:at,recordsetIds:structuredClone(entry.rows)});
   if(record?.stage==='verified'){readOverrides(observed);return result('already-present');}
   if(!record){
    readOverrides(observed);
    const answers=input.answers??{},clear=input.clear??[];
    const scalarBody=encode(definition.questions,answers,clear,'standalone',operationWriteLabel),scalarExpected=expected(definition.questions,scalarBody,answers);
    // The standard endpoint requires every mandatory scalar, even if this patch leaves it unchanged.
    if(scalarBody.length)for(const q of definition.questions.filter(q=>q.mandatory&&!['label','blank','sub_assessment'].includes(q.questionType)&&!scalarBody.some(c=>c.virt_field_name===q.fieldName))){
     if(q.fieldName==='SVPPROFDOB'||!scalarTypes.has(q.questionType))fail('unsupported mandatory correction field');
     const prior=observed.raw.find(r=>r.virt_field_name===q.fieldName);
     if(prior?.answer_value===null||prior?.answer_value===undefined||prior?.answer_value==='')fail('mandatory correction field requires an explicit answer or clear');
     let body;
     if(q.questionType==='lookup'){
      const options=q.options.filter(o=>String(o.id)===String(prior.answer_value)),label=options.length===1?operationWriteLabel?.(q,options[0]):undefined;
      if(!label)fail('mandatory correction lookup label unavailable');
      body=[{question_id:q.questionId,question_type:q.questionType,virt_field_name:q.fieldName,answer_value:label}];
     }else body=encodeAnswers([q],{[q.fieldName]:{value:prior.answer_value}},{endpoint:'standalone',writeLabel:operationWriteLabel});
     if(body.length!==1)fail('mandatory correction field could not be encoded');scalarBody.push(body[0]);
     scalarExpected.push({...body[0],answer_value:prior.answer_value});
    }
    const rowPlans=[],ids=new Set();
    for(const patch of input.subassessments??[]){
     fields(patch,['key','parentField','answers','clear']);key(patch.key);
     const id=entry.rows[patch.key],parent=definition.questions.find(q=>q.fieldName===patch.parentField&&q.questionType==='sub_assessment');
     if(!positive(id)||ids.has(id)||!parent||!observed.rows[parent.fieldName]?.[id]||entry.rowParents?.[patch.key]&&entry.rowParents[patch.key]!==patch.parentField)fail('correction requires an existing entry row key and matching parent');ids.add(id);
     const cells=encode(parent.children,patch.answers??{},patch.clear??[],'mobile',operationWriteLabel);if(!cells.length)fail('empty row correction');
     rowPlans.push({id,parentField:parent.fieldName,questionId:parent.questionId,cells});
    }
    if(rowPlans.length&&rowWriteMode!=='mobile-in-place'){
     throw makeError("editing an existing entry row requires rowWriteMode: 'mobile-in-place' because mobile writes can limit visibility to the writing provider",{code:'WORKFLOW_CONFIGURATION_INVALID',fields:['rowWriteMode']});
    }
    if(!scalarBody.length&&!rowPlans.length)fail('empty entry correction');
    record={version:1,key:input.key,kind:'correction',enrollmentKey:input.enrollmentKey,intentHash,schemaHash,...(discovered.schemaRevision?{formSnapshot:discovered}:{}),context:structuredClone(entry.context),enrollmentId:entry.enrollmentId,assessmentCode:code,stage:'pending',steps:{},rows:structuredClone(entry.rows),before:{scalars:observed.scalars,rows:observed.rows},scalarBody,scalarExpected,rowPlans};records.push(record);
   }
   const persist=()=>store.write(scope(input.clientId),structuredClone(records));await persist();
   const inspect=async(candidate,complete=false)=>{
    const state=await snapshot(),want=structuredClone(record.before);
    if(complete||candidate==='scalars'||record.steps.scalars?.state==='verified')for(const q of record.scalarExpected){
     want.scalars[q.virt_field_name]={type:q.question_type,value:value(q.question_type,q.answer_value),date:parseRestInstant(at)};
     if(checksRace&&q.virt_field_name==='HUD_RACEETHNICITY')want.scalars[q.virt_field_name].categoryText=raceCategoryText(raceQuestion.options.find(o=>String(o.id)===String(q.answer_value)));
    }
    for(const plan of record.rowPlans)if(complete||candidate==='row:'+plan.id||record.steps['row:'+plan.id]?.state==='verified')for(const q of plan.cells)want.rows[plan.parentField][plan.id][q.virt_field_name]={type:q.question_type,value:value(q.question_type,q.answer_value)};
    const scalarsMatch=Object.keys(state.scalars).length===Object.keys(want.scalars).length&&Object.entries(want.scalars).every(([field,e])=>{const a=state.scalars[field];return a&&a.type===e.type&&a.value===e.value&&(e.value===null||a.date===e.date)&&(!Object.hasOwn(e,'categoryText')||a.categoryText===e.categoryText);});
    return scalarsMatch&&canonical(state.rows)===canonical(want.rows);
   };
   const step=async(name,submit)=>{
    const uncertain=cause=>makeError('uncertain entry correction requires reconciliation',{step:name,code:'ENTRY_CORRECTION_UNCERTAIN',status:record.steps[name]?.failure?.status,...(cause===undefined?{}:{cause})});
    let found;try{found=await inspect(name);}catch(readError){if(record.steps[name])throw uncertain(readError);throw readError;}
    if(found){record.steps[name]={state:'verified'};await persist();return;}
    if(record.steps[name])throw uncertain();
    if(frozen)changed(currentForms);
    if(!await inspect(null))fail('entry changed since correction preflight');
    await verifyEnrollment();record.steps[name]={state:'attempted'};await persist();let cause;
    operation.attempted=true;try{await submit();}catch(e){
     cause=e;const failure=correctionFailureDetails(e);
     if(Object.keys(failure).length){record.steps[name].failure=failure;await persist();}
    }
    let saved;
    try{saved=await inspect(name);}catch(readError){throw uncertain(cause===undefined?readError:new AggregateError([cause,readError],'Correction write and reconciliation read failed'));}
    if(!saved)throw uncertain(cause);
    record.steps[name]={state:'verified'};await persist();
   };
   if(record.scalarBody.length)await step('scalars',()=>api.assessments.create({path:{clientId:input.clientId,assessmentCode:code},query:{dateEffective:at},body:record.scalarBody}));
   for(const plan of record.rowPlans)await step('row:'+plan.id,()=>api.assessmentsMobile.addAnswer({path:{clientId:input.clientId,assessmentCode:code},query:{dateEffective:at},body:[{question_id:plan.questionId,question_type:'sub_assessment',virt_field_name:plan.parentField,answer_value:'',subAssessmentQuestionAnswers:[{recordset_id:plan.id,isDeleted:false,subAssessments:plan.cells}]}]}));
   if(!await inspect(null,true))fail('entry correction did not verify');await verifyEnrollment();
   entry.correctedScalars??={};for(const q of record.scalarExpected)entry.correctedScalars[q.virt_field_name]=q;
   entry.correctedRows??={};for(const plan of record.rowPlans){entry.correctedRows[plan.parentField]??={};entry.correctedRows[plan.parentField][plan.id]??={};for(const q of plan.cells)entry.correctedRows[plan.parentField][plan.id][q.virt_field_name]=q;}
   record.stage='verified';await persist();return result('verified');
  }).catch(async error=>{
   if(refreshOnDrift)await refreshOnDrift(error);
   throw error;
  });
 };
 return {correctEntry:(raw,operation)=>run('correct',raw,operation),resolveEntryCorrection:raw=>run('resolve',raw)};
}
