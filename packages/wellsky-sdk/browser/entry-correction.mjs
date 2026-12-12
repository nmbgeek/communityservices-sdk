import {createHash} from 'node:crypto';
import {questionStructure} from './enrollment-catalog.mjs';
import {raceCategoryText,readRaceAnswer} from './race-ethnicity.mjs';
import {applyEntryRowReplacements,readReplacementViews} from './entry-row-replacement.mjs';
import {completeQuestions} from './enrollment-workflow-recovery.mjs';
import {createCatalogWriteLabelResolver,encodeAnswers,encodeNewSubassessmentRow,flattenQuestions,parseRestInstant,toItems} from '../dist/esm/index.js';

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
export function createEntryCorrector({api,store,journalSchema,enrollmentSession,writeLabel,verifyReplacementVisibility,listEnrollments,discover,refreshAfter,changed,scope,reservationScope,makeError}){
 const fail=(reason,options)=>{throw makeError(reason,options);};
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
 const readQuestions=async(clientId,assessmentCode,at,requireComplete)=>{
  const response=await api.assessments.get({path:{clientId,assessmentCode},query:{dateEffective:at}});
  const rows=requireComplete?completeQuestions(response,true):toItems(response);
  if(rows.some(q=>!object(q)||typeof q.virt_field_name!=='string')||new Set(rows.map(q=>q.virt_field_name)).size!==rows.length)fail('ambiguous correction assessment read');
  return rows;
 };
 const run=async(mode,raw,operation={attempted:false})=>{
  const resolving=mode==='resolve';
  fields(raw,resolving?['key','enrollmentKey','clientId','evidenceReference','confirmNotApplied']:['key','enrollmentKey','clientId','answers','clear','subassessments','rowWriteMode']);
  // Permissions are independent of the correction intent stored by earlier SDK versions.
  const {confirmNotApplied,rowWriteMode,...serializable}=raw;
  if(rowWriteMode!==undefined&&!['standard','mobile-in-place'].includes(rowWriteMode))throw makeError('invalid entry correction rowWriteMode',{code:'WORKFLOW_CONFIGURATION_INVALID',fields:['rowWriteMode']});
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
   const standardCorrection=record?record.rowWriteMode==='standard':Boolean(input.subassessments?.length)&&rowWriteMode!=='mobile-in-place';
   // A consumer predating replacement support must reject this intent before an in-place write.
   const intentHash=hash(standardCorrection?{...input,rowWriteMode:'standard'}:input);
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
    if(standardCorrection){
     // The scoped assessment reader identifies an Entry by program, type and start time.
     const list=await listEnrollments(input.clientId,operation.attempted);
     const matching=list.filter(row=>row.enrollmentProvider===providerId&&row.type===type&&parseRestInstant(row.projectStartDate)===parseRestInstant(at));
     if(matching.length!==1||matching[0].enrollmentId!==target.enrollmentId)fail('Entry assessment scope does not identify a unique enrollment',{code:'ENTRY_REPLACEMENT_CONFLICT'});
    }
    const exits=s.exits?.filter(e=>e.clientId===target.clientId&&e.enrollmentId===target.enrollmentId);
    if(exits?.length!==1||exits[0].projectExitDate!==null||!Array.isArray(s.reviews)||s.reviews.length)fail('entry correction requires an open enrollment without reviews');
   };
   await verifyEnrollment();
   const discoveryInput={clientId:input.clientId,providerId,type,entryDate:at};
   const currentForms=await discover(discoveryInput,false,{legacy:!entry.formSnapshot});
   refreshOnDrift=cause=>refreshAfter(discoveryInput,'entry',currentForms,cause);
   const frozen=record?.formSnapshot && record.formSnapshot.schemaRevision!==currentForms.schemaRevision;
   const discovered=frozen?record.formSnapshot:currentForms;
   // A provider catalog on an unrelated subassessment can change between Entry
   // and correction. Pin all scalar choices and every edited parent in full,
   // including choices carried into a replacement row.
   const patches=record?.rowPlans??input.subassessments??[];
   const editedParents=new Set(patches.map(p=>p.parentField));
   const relevantQuestions=questions=>questions.map(q=>
    q.questionType==='sub_assessment'&&!editedParents.has(q.fieldName)
     ? {...q,children:questionStructure(q.children)} : q);
   const schemaHash=journalSchema(discovered);
   const compatible=source=>{
    const saved=source.formSnapshot??source.catalogSnapshot;
    if(!saved)return source.schemaHash===schemaHash;
    if(saved.formRevision!==discovered.formRevision||source.formSnapshot&&!saved.formRevision||
       !['entry','interim'].every(phase=>{
        const prior=saved[phase]?.definition,live=discovered[phase].definition;
        return prior?.tenant===api.tenant&&prior.assessmentCode===live.assessmentCode&&
         Array.isArray(prior.questions)&&saved[phase].assessment?.code===prior.assessmentCode;
       })||saved.provider?.providerId!==providerId||journalSchema(saved)!==source.schemaHash)return false;
    if(source.schemaHash===schemaHash)return true;
    // Uncached discovery binds both definitions to the original effective instant.
    const sameRevision=saved.formRevision||['entry','interim'].every(phase=>
     [saved,discovered].every(forms=>parseRestInstant(forms[phase].definition.effectiveDate)===parseRestInstant(at)));
    return sameRevision&&journalSchema(saved,relevantQuestions)===journalSchema(discovered,relevantQuestions);
   };
   if(!compatible(entry)||record&&!compatible(record))fail('program assessment configuration changed');
   const definition=discovered.entry.definition,operationWriteLabel=writeLabel??(discovered.writeLabels||discovered.picklistOptions?createCatalogWriteLabelResolver(discovered.entry.definition,discovered.writeLabels??discovered.picklistOptions):undefined),code=definition.assessmentCode;
   if(record?.rowWriteMode==='standard'&&record.stage==='pending'&&
      (record.enrollmentKey!==entry.key||record.enrollmentId!==target.enrollmentId||record.assessmentCode!==code||canonical(record.context)!==canonical(entry.context)||
       record.rowPlans.some(plan=>record.rows?.[plan.key]!==plan.id||entry.rows?.[plan.key]!==plan.id))){
    fail('pending replacement no longer matches its enrollment or original row binding',{code:'ENTRY_REPLACEMENT_CONFLICT'});
   }
   const raceQuestion=definition.questions.find(q=>q.fieldName==='HUD_RACEETHNICITY');
   const checksRace=Object.hasOwn(input.answers??{},'HUD_RACEETHNICITY')||(input.clear??[]).includes('HUD_RACEETHNICITY')||raceQuestion?.mandatory;
   if((input.clear??[]).includes('HUD_RACEETHNICITY'))fail('Race and Ethnicity must use an explicit category or missing-answer state');
   if(checksRace&&record&&record.before.scalars.HUD_RACEETHNICITY?.categoryText===undefined)fail('legacy race correction requires explicit repair and reconciliation');
   if(checksRace&&parseRestInstant(at)>Date.now())fail('future Race and Ethnicity cannot be verified in Summary');
   const path={clientId:input.clientId,assessmentCode:code};
   const declared=flattenQuestions(definition.questions).map(({question})=>question);
   const declaredIds=new Set(declared.map(q=>q.questionId));
   const declaredNames=new Set(declared.map(q=>q.fieldName));
   const normalizeRows=(questions,view='current')=>{
    if(questions.some(q=>!object(q)||q.client_id!=null&&q.client_id!==target.clientId))fail('row correction read returned another client',{code:'ENTRY_REPLACEMENT_CONFLICT'});
    const rows={};
    for(const q of definition.questions.filter(q=>q.questionType==='sub_assessment')){
     const parents=questions.filter(r=>r?.virt_field_name===q.fieldName),parent=parents[0];if(parents.length!==1||parent.question_type!=='sub_assessment'||parent.question_id!=null&&parent.question_id!==q.questionId||!Array.isArray(parent.sub_assessment_answer_list??[]))fail('correction subassessment read missing');
     rows[q.fieldName]={};
     const children=new Map(q.children.map(child=>[child.fieldName,child]));
     for(const row of parent.sub_assessment_answer_list??[]){
      if(!positive(row.recordset_id)||Object.hasOwn(rows[q.fieldName],row.recordset_id)||!Array.isArray(row.sub_assessment_list))fail('ambiguous correction row');
      const id=row.recordset_id;
      const edited=patches.some(p=>p.parentField===q.fieldName&&
       (id===entry.rows[p.key]||id===p.id||id===p.replacementId));
      // A just-appended row has no journaled ID yet. Only pre-existing neighbors
      // in this particular view qualify for the historical lookup exception.
      const baseline=view==='current'?record?.before.rows:record?.rowBaselines?.[view];
      const newRow=record?.stage==='pending'&&standardCorrection&&editedParents.has(q.fieldName)&&
       baseline&&!Object.hasOwn(baseline[q.fieldName],id);
      const byName=new Map(),seenIds=new Set();
      for(const cell of row.sub_assessment_list){
       if(!object(cell))fail('correction row metadata incomplete');
       const {question_id,virt_field_name,answer_value}=cell;
       if(typeof virt_field_name!=='string'||!virt_field_name||virt_field_name.trim()!==virt_field_name||
          byName.has(virt_field_name)||question_id!=null&&seenIds.has(question_id))fail('correction row metadata incomplete');
       byName.set(virt_field_name,cell);
       seenIds.add(question_id);
       const child=children.get(virt_field_name);
       if(child){
        if(cell.question_type!==child.questionType||question_id!=null&&question_id!==child.questionId)
         fail('ambiguous correction row cell');
        if((edited||newRow)&&!['label','blank'].includes(child.questionType)&&
           (question_id!==child.questionId||answer_value===undefined))fail('correction row metadata incomplete');
       }else if(edited||newRow||cell.question_type!=='lookup'||!positive(question_id)||
                declaredIds.has(question_id)||declaredNames.has(virt_field_name)||
                (answer_value!==null&&answer_value!=='')||
                [cell.answer_value_text,cell.answer_value_code].some(v=>v!=null&&v!=='')){
        fail('correction row metadata incomplete');
       }
      }
      const cells={};
      for(const child of q.children){
       if(['label','blank'].includes(child.questionType))continue;
       cells[child.fieldName]={type:child.questionType,value:value(child.questionType,byName.get(child.fieldName)?.answer_value)};
      }
      rows[q.fieldName][row.recordset_id]=cells;
     }
    }
    return rows;
   };
   const otherRowViews=datedQuestions=>readReplacementViews({api,path,at,readAt,providerName:discovered.provider.providerName,type,normalizeRows,datedQuestions});
   const snapshot=async()=>{
    const raw=await readQuestions(input.clientId,code,readAt,standardCorrection),current=await readQuestions(input.clientId,code,new Date(Math.max(Date.now(),parseRestInstant(readAt))).toISOString(),standardCorrection);
    const scalars={};
    for(const q of definition.questions){
     if(['label','blank','sub_assessment'].includes(q.questionType))continue;
      const actual=raw.find(r=>r.virt_field_name===q.fieldName);if(!actual)fail('correction scalar read missing');
      const date=actual.date_effective?parseRestInstant(actual.date_effective):null;if(date!==null&&!Number.isFinite(date))fail('invalid correction effective date');
      scalars[q.fieldName]={type:q.questionType,value:value(q.questionType,actual.answer_value),date};
      if(checksRace&&q.fieldName==='HUD_RACEETHNICITY'){
       const stored=await readRaceAnswer(enrollmentSession,api.tenant,{clientId:input.clientId,questionId:q.questionId},at);
       scalars[q.fieldName].categoryText=stored?.categoryText??null;
      }
    }
    return {raw,scalars,rows:normalizeRows(current)};
   };
   const observed=await snapshot();
   if(resolving){
    if(record.stage!=='pending'||!Object.values(record.steps).some(s=>s.state==='attempted'))fail('attempted correction required for resolution');
    const unchanged=state=>canonical({scalars:state.scalars,rows:state.rows})===canonical(record.before);
    const unchangedViews=async()=>!record.rowBaselines||canonical(await otherRowViews())===canonical(record.rowBaselines);
    if(!unchanged(observed)||!await unchangedViews())fail('correction state differs from its pre-write snapshot; non-application cannot be resolved');
    const evidence={clientId:input.clientId,enrollmentId:entry.enrollmentId,enrollmentKey:input.enrollmentKey,key:input.key,effectiveDate:at,matchesBefore:true,steps:Object.entries(record.steps).map(([name,s])=>({name,state:s.state,...(s.failure?{failure:correctionFailureDetails(s.failure)}:{})}))};
    if(await confirmNotApplied(evidence)!==true)fail('independent non-application confirmation required');
    await verifyEnrollment();if(!unchanged(await snapshot())||!await unchangedViews())fail('correction state changed during resolution');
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
   const priorReplacements=records.filter(r=>r.kind==='correction'&&r.stage==='verified'&&r.enrollmentKey===entry.key&&r.rowWriteMode==='standard').flatMap(r=>r.rowPlans);
   const verifyBindings=async()=>{
    readOverrides(observed);
    if(!priorReplacements.length)return;
    const views=await otherRowViews(observed.raw);
    for(const group of [observed.rows,views.dated,views.scoped]){
     for(const plan of priorReplacements){
      const active=entry.rows[plan.key],rows=group[plan.parentField];
      if(!rows?.[active]||(!plan.unchanged&&rows[plan.id])||canonical(rows[active])!==canonical(observed.rows[plan.parentField][active]))fail('verified replacement row binding changed',{code:'ENTRY_REPLACEMENT_CONFLICT'});
     }
    }
   };
   if(record?.stage==='verified'){await verifyBindings();return result('already-present');}
   if(!record){
    await verifyBindings();
    const answers=input.answers??{},clear=input.clear??[];
    const scalarBody=encode(definition.questions,answers,clear,'standalone',operationWriteLabel),scalarExpected=expected(definition.questions,scalarBody,answers);
    const hasScalarPatch=scalarBody.length>0;
    const mandatoryFields=new Set(definition.questions.filter(q=>q.mandatory).map(q=>q.fieldName));
    const requiredRowBody=scalarBody.filter(q=>mandatoryFields.has(q.virt_field_name));
    // Both standard endpoints require the mandatory scalars on every submission.
    if(hasScalarPatch||standardCorrection)for(const q of definition.questions.filter(q=>q.mandatory&&!['label','blank','sub_assessment'].includes(q.questionType)&&!scalarBody.some(c=>c.virt_field_name===q.fieldName))){
     if(q.fieldName==='SVPPROFDOB'||!scalarTypes.has(q.questionType))fail('unsupported mandatory correction field');
     const prior=observed.raw.find(r=>r.virt_field_name===q.fieldName);
     if(prior?.answer_value===null||prior?.answer_value===undefined||prior?.answer_value==='')fail('mandatory correction field requires an explicit answer or clear');
     let body;
     if(q.questionType==='lookup'){
      const options=q.options.filter(o=>String(o.id)===String(prior.answer_value)),label=options.length===1?operationWriteLabel?.(q,options[0]):undefined;
      if(!label)fail('mandatory correction lookup label unavailable');
      body=[{question_id:q.questionId,question_type:q.questionType,virt_field_name:q.fieldName,answer_value:label}];
     }else body=encodeAnswers([q],{[q.fieldName]:{value:prior.answer_value}},{endpoint:'standalone',writeLabel:operationWriteLabel});
     if(body.length!==1)fail('mandatory correction field could not be encoded');
     requiredRowBody.push(body[0]);
     if(hasScalarPatch){
      scalarBody.push(body[0]);
      scalarExpected.push({...body[0],answer_value:prior.answer_value});
     }
    }
    const rowPlans=[],ids=new Set();
    for(const patch of input.subassessments??[]){
     fields(patch,['key','parentField','answers','clear']);key(patch.key);
     const id=entry.rows[patch.key],parent=definition.questions.find(q=>q.fieldName===patch.parentField&&q.questionType==='sub_assessment');
     if(!positive(id)||ids.has(id)||!parent||!observed.rows[parent.fieldName]?.[id]||entry.rowParents?.[patch.key]&&entry.rowParents[patch.key]!==patch.parentField)fail('correction requires an existing entry row key and matching parent');ids.add(id);
     const cells=encode(parent.children,patch.answers??{},patch.clear??[],'mobile',operationWriteLabel);if(!cells.length)fail('empty row correction');
     rowPlans.push({key:patch.key,id,parentField:parent.fieldName,questionId:parent.questionId,cells});
    }
    let rowBaselines;
    if(standardCorrection){
     if(typeof api.enrollments?.updateEntryAssessment!=='function'||typeof api.enrollments?.getAssessment!=='function'||typeof api.assessmentsMobile?.getAnswers!=='function'||typeof api.assessmentsMobile?.addAnswer!=='function')fail('enrollment assessment and mobile deactivation operations required',{code:'WORKFLOW_CONFIGURATION_INVALID'});
     rowBaselines=await otherRowViews(observed.raw);
     for(const plan of rowPlans){
      const parent=definition.questions.find(q=>q.fieldName===plan.parentField);
      const original=observed.rows[plan.parentField][plan.id];
      for(const view of Object.values(rowBaselines)){
       if(canonical(view[plan.parentField]?.[plan.id])!==canonical(original))fail('selected Entry row differs across current, dated or enrollment reads',{code:'ENTRY_REPLACEMENT_CONFLICT'});
      }
      plan.expectedRow=structuredClone(original);
      for(const cell of plan.cells)plan.expectedRow[cell.virt_field_name]={type:cell.question_type,value:value(cell.question_type,cell.answer_value)};
      if(canonical(plan.expectedRow)===canonical(original)){
       plan.unchanged=true;
       continue;
      }
      const answers={};
      for(const child of parent.children){
       const stored=plan.expectedRow[child.fieldName];
       if(!stored)continue;
       if(stored.value===null){
        if(child.mandatory)fail('mandatory replacement row cell is blank',{code:'ENTRY_REPLACEMENT_CONFLICT'});
        continue;
       }
       if(child.questionType==='lookup'){
        const options=child.options.filter(option=>String(option.id)===stored.value);
        if(options.length!==1)fail('stored replacement lookup is not in the Entry definition',{code:'ENTRY_REPLACEMENT_CONFLICT'});
        const {code,name}=options[0];
        answers[child.fieldName]={option:code==null?{name}:{code,name}};
       }else answers[child.fieldName]={value:child.questionType==='date'?new Date(stored.value).toISOString():stored.value};
      }
      plan.body=encodeNewSubassessmentRow(parent,answers,{endpoint:'enrollment',writeLabel:operationWriteLabel});
     }
    }
    if(!scalarBody.length&&!rowPlans.length)fail('empty entry correction');
    record={version:1,key:input.key,kind:'correction',enrollmentKey:input.enrollmentKey,intentHash,schemaHash,...(discovered.schemaRevision?{formSnapshot:discovered}:{catalogSnapshot:discovered}),context:structuredClone(entry.context),enrollmentId:entry.enrollmentId,assessmentCode:code,stage:'pending',steps:{},rows:structuredClone(entry.rows),before:{scalars:observed.scalars,rows:observed.rows},scalarBody,scalarExpected,rowPlans,...(standardCorrection?{rowWriteMode:'standard',rowBaselines,requiredRowBody}:{})};records.push(record);
   }
   const persist=()=>store.write(scope(input.clientId),structuredClone(records));await persist();
   const scalarsMatch=(state,candidate,complete)=>{
    const want=structuredClone(record.before.scalars);
    if(complete||candidate==='scalars'||record.steps.scalars?.state==='verified')for(const q of record.scalarExpected){
     want[q.virt_field_name]={type:q.question_type,value:value(q.question_type,q.answer_value),date:parseRestInstant(at)};
     if(checksRace&&q.virt_field_name==='HUD_RACEETHNICITY')want[q.virt_field_name].categoryText=raceCategoryText(raceQuestion.options.find(o=>String(o.id)===String(q.answer_value)));
    }
    return Object.entries(want).every(([field,e])=>{
     const a=state.scalars[field];
     const carried=record.requiredRowBody?.some(q=>q.virt_field_name===field)&&record.rowPlans.some(p=>record.steps['append:'+p.id]);
     return a&&a.type===e.type&&a.value===e.value&&(e.value===null||a.date===e.date||carried&&a.date===parseRestInstant(at))&&(!Object.hasOwn(e,'categoryText')||a.categoryText===e.categoryText);
    });
   };
   const replacing=record.rowWriteMode==='standard';
   const inspect=async(candidate,complete=false)=>{
    const state=await snapshot();
    if(!scalarsMatch(state,candidate,complete))return false;
    // A pending replacement has its own per-view checks, including both IDs between writes.
    if(replacing)return canonical(state.rows)===canonical(record.before.rows)||record.rowPlans.some(p=>record.steps['append:'+p.id]);
    const rows=structuredClone(record.before.rows);
    for(const plan of record.rowPlans)if(complete||candidate==='row:'+plan.id||record.steps['row:'+plan.id]?.state==='verified')for(const q of plan.cells)rows[plan.parentField][plan.id][q.virt_field_name]={type:q.question_type,value:value(q.question_type,q.answer_value)};
    return canonical(state.rows)===canonical(rows);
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
   if(replacing){
    const readViews=async()=>{
     const current=await snapshot();
     if(!scalarsMatch(current,null,true))fail('Entry scalar answers changed during row replacement',{code:'ENTRY_REPLACEMENT_CONFLICT'});
     return {current:current.rows,...await otherRowViews(current.raw)};
    };
    await applyEntryRowReplacements({api,path,target,at,providerId,type,record,verifyReplacementVisibility,readViews,persist,verifyEnrollment,
     ensureCurrent:()=>{if(frozen)changed(currentForms);},markAttempted:()=>{operation.attempted=true;},makeError,failureDetails:correctionFailureDetails});
   }else for(const plan of record.rowPlans)await step('row:'+plan.id,()=>api.assessmentsMobile.addAnswer({path:{clientId:input.clientId,assessmentCode:code},query:{dateEffective:at},body:[{question_id:plan.questionId,question_type:'sub_assessment',virt_field_name:plan.parentField,answer_value:'',subAssessmentQuestionAnswers:[{recordset_id:plan.id,isDeleted:false,subAssessments:plan.cells}]}]}));
   if(!await inspect(null,true))fail('entry correction did not verify');await verifyEnrollment();
   entry.correctedScalars??={};for(const q of record.scalarExpected)entry.correctedScalars[q.virt_field_name]=q;
   entry.correctedRows??={};
   for(const plan of record.rowPlans){
    const group=entry.correctedRows[plan.parentField]??={};
    if(replacing&&!plan.unchanged){
     const id=plan.replacementId;
     if(!positive(id))fail('replacement row ID was not verified',{code:'WORKFLOW_JOURNAL_INVALID'});
     entry.rows[plan.key]=id;
     delete group[plan.id];
     group[id]=Object.fromEntries(Object.entries(plan.expectedRow).map(([field,cell])=>[field,{
      virt_field_name:field,question_type:cell.type,answer_value:cell.value===null?'':cell.type==='date'?new Date(cell.value).toISOString():String(cell.value),
     }]));
     for(const name of ['standardRows','rows']){
      const receipt=entry.steps[name]?.value;
      if(receipt?.[plan.key]===plan.id)receipt[plan.key]=id;
     }
    }else{
     group[plan.id]??={};
     for(const q of plan.cells)group[plan.id][q.virt_field_name]=q;
    }
   }
   record.rows=structuredClone(entry.rows);
   record.stage='verified';await persist();return result('verified');
  }).catch(async error=>{
   if(refreshOnDrift)await refreshOnDrift(error);
   throw error;
  });
 };
 return {correctEntry:(raw,operation)=>run('correct',raw,operation),resolveEntryCorrection:raw=>run('resolve',raw)};
}
