import {blankTargets,emptyRowParents,hasPlannedRows,mobileRowPost,rejectedPost,standardAnswerPost,unsubmittedInterim} from './enrollment-workflow-recovery.mjs';
import {verifyConcurrentEntryRoles} from './concurrent-entry-role.mjs';
import {createFormMetadataCache, genericFormHash, genericStructureHash, isFormDrift} from './form-metadata.mjs';
import {formStructure,bindCatalogChoices,usesLookupChoices} from './enrollment-catalog.mjs';
import {apiScope} from './connection.mjs';
import {raceCategoryText,readRaceAnswer,raceAnswerMatches} from './race-ethnicity.mjs';
import {entryExitTypes} from './entry-exit-types.mjs';
import {MemberEntryDateInputError} from './member-entry-date.mjs';
import {validateBirthDate} from './date-of-birth.mjs';
import {expectedExitDetails} from './exit-details.mjs';
import {createEntryCorrector,correctionFailureDetails} from './entry-correction.mjs';
import {createEntryRowRegistrar} from './entry-row-registration.mjs';
import {coveredHousehold,householdSnapshot} from './households.mjs';
import {isNativeRejoinDate} from './household-rejoin.mjs';
import {createHouseholdEnrollmentDiscovery} from './household-enrollment-discovery.mjs';
import {workflowErrorCode} from './workflow-error-codes.mjs';
import {createHash} from 'node:crypto';
import {readProgramCatalog,flattenQuestions,createCatalogWriteLabelResolver,encodeAnswers,encodeNewSubassessmentRow,toItems,parseRestInstant} from '../dist/esm/index.js';

const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
async function mapConcurrent(items,limit,worker){
 const results=new Array(items.length),errors=new Array(items.length);let next=0,failed=false;
 const runWorker=async()=>{
  while(next<items.length){
   const index=next++;
   try{results[index]=await worker(items[index],index);}
   catch(error){errors[index]=error;failed=true;}
  }
 };
 await Promise.all(Array.from({length:Math.min(limit,items.length)},runWorker));
 if(failed)throw errors.find(error=>error!==undefined);
 return results;
}
const validGroupId=v=>positive(v)||typeof v==='string'&&/^[a-zA-Z0-9_-]+$/.test(v);
const canonical=v=>JSON.stringify(v,(_,x)=>object(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const hash=v=>createHash('sha256').update(canonical(v)).digest('hex');
function journalSchema({provider,entry,interim}, projectQuestions = questions => questions){
 const phase=({assessment,definition})=>({assessment,questions:projectQuestions(definition.questions)});
 return hash({providerId:provider.providerId,entry:phase(entry),interim:interim?phase(interim):null});
}
const staffReviewCodes=new Set(['DOB_HISTORY_CONFLICT','DOB_HISTORY_EVIDENCE_UNAVAILABLE','DOB_HISTORICAL_BACKFILL_UNSUPPORTED','HOUSEHOLD_MEMBERSHIP_AMBIGUOUS']);
const fail=(message,options)=>{throw new EnrollmentWorkflowError(message,{committed:false,...options});};
export class EnrollmentWorkflowError extends Error {
 constructor(reason,options){
  super(`Enrollment workflow: ${reason}`,options);this.name='EnrollmentWorkflowError';this.reason=reason;
  if(options?.step!==undefined)this.step=options.step;
  this.code=options?.code??workflowErrorCode(reason);
  this.committed=options?.committed??'unknown';
  if(options?.fields!==undefined)this.fields=[...options.fields];
  if(options?.competingClientIds)this.competingClientIds=[...options.competingClientIds];
  if(options?.competingEnrollmentIds)this.competingEnrollmentIds=[...options.competingEnrollmentIds];
  const status=options?.status??options?.cause?.status;
  if(Number.isInteger(status)&&status>=100&&status<=599)this.status=status;
 }
}
export class EnrollmentReadError extends EnrollmentWorkflowError {
 constructor({clientId,source,writeAttempted,cause}){
  super(cause instanceof EnrollmentWorkflowError?cause.reason:'enrollment list unavailable',{step:'enrollment-read',cause});this.name='EnrollmentReadError';this.code='ENROLLMENT_READ_FAILED';this.clientId=clientId;this.source=source;this.phase=writeAttempted?'reconciliation':'preflight';this.committed=writeAttempted?'unknown':false;
 }
}
function date(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.000)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value.slice(0,19)+'Z').toISOString().slice(0,19)!==value.slice(0,19))fail('timezone-qualified whole-second date required');
 return new Date(value).toISOString();
}
// REST scalar/enrollment timestamps are emitted as UTC without a suffix.
const restDate=parseRestInstant;
function key(value){if(typeof value!=='string'||!value.trim()||value.length>200)fail('stable key required');return value;}
function fields(value,allowed){if(!object(value)||Object.keys(value).some(k=>!allowed.includes(k)))fail('unknown or invalid input fields');}
function sameAnswer(expected,actual){
 if(expected.answer_value==='')return actual===null||actual===undefined||actual==='';
 if(expected.question_type==='date')return restDate(actual)===restDate(expected.answer_value);
 if(['money','int','provider'].includes(expected.question_type))return actual!==null&&actual!==''&&Number(actual)===Number(expected.answer_value);
 return String(actual)===expected.answer_value;
}
function questions(response){const rows=toItems(response);if(!Array.isArray(rows)||rows.some(q=>!object(q)||typeof q.virt_field_name!=='string')||new Set(rows.map(q=>q.virt_field_name)).size!==rows.length)fail('ambiguous assessment read');return rows;}
function compile(definition,input,{yesNoWrites,standardAnswers,standardRowFields,writeLabel}={}){
 fields(input,['answers','subassessments','endDates','rowWriteMode','notApplicable','carryForward','schemaRevision']);
 if(input.rowWriteMode!==undefined&&input.rowWriteMode!=='mobile-in-place')fail('invalid assessment row write mode',{code:'WORKFLOW_CONFIGURATION_INVALID',fields:['rowWriteMode']});
 const answers=input.answers??{},excluded=input.notApplicable??{},carry=input.carryForward??[],rows=input.subassessments??[],ends=input.endDates??[];
 if(!object(answers)||!object(excluded)||!Array.isArray(carry)||!Array.isArray(rows)||!Array.isArray(ends)||new Set(carry).size!==carry.length)fail('invalid assessment plan');
 // Generic reads return lookup IDs for both write endpoints.
 const readbackEncoding=standardAnswers?{endpoint:'standalone',writeLabel:(_q,option)=>String(option.id)}:{endpoint:'mobile'};
 const encoded=encodeAnswers(definition.questions,answers,readbackEncoding),index=new Map(definition.questions.map(q=>[q.fieldName,q]));
 // Mobile writes store empty yes/no values, so the standard endpoint can own them instead.
 const yesNo=yesNoWrites==='standard'?encoded.filter(q=>q.question_type==='yes_no'):[];
 const raceValue=encoded.find(q=>q.virt_field_name==='HUD_RACEETHNICITY'),scalar=encoded.filter(q=>!yesNo.includes(q)&&q!==raceValue);
 let race;
 if(raceValue){
  const question=index.get('HUD_RACEETHNICITY'),option=question.options.find(o=>String(o.id)===raceValue.answer_value);
  const [body]=encodeAnswers(definition.questions,{HUD_RACEETHNICITY:answers.HUD_RACEETHNICITY},{endpoint:'standalone',writeLabel});
  race={body,expected:raceValue,optionId:option.id,categoryText:raceCategoryText(option)};
 }
 for(const [field,reason]of Object.entries(excluded))if(!index.has(field)||typeof reason!=='string'||!reason.trim())fail('not-applicable explanation required');
 for(const field of carry)if(typeof field!=='string'||!index.has(field))fail('unknown carry-forward field');
 const keys=new Set(),semantics=new Set();
 const compiledRows=rows.map(row=>{
  fields(row,['key','parentField','answers']);key(row.key);if(keys.has(row.key))fail('duplicate subassessment key');keys.add(row.key);
  const parent=index.get(row.parentField);if(parent?.questionType!=='sub_assessment'||!object(row.answers)||Object.keys(row.answers).length===0)fail('invalid subassessment plan');
  const useStandard=standardRowFields===undefined?standardAnswers:standardRowFields.includes(row.parentField);
  const encoding=useStandard?{endpoint:'standalone',writeLabel:(_q,option)=>String(option.id)}:{endpoint:'mobile'};
  const encoded=encodeNewSubassessmentRow(parent,row.answers,encoding).subAssessments;
  const body=useStandard?encodeNewSubassessmentRow(parent,row.answers,{endpoint:'standalone',writeLabel}):undefined;
  for(const q of encoded)if(q.question_type==='date'&&q.answer_value)date(q.answer_value);
  const normalized=encoded.map(q=>({field:q.virt_field_name,type:q.question_type,value:q.answer_value===''?'':q.question_type==='date'?restDate(q.answer_value):['money','int'].includes(q.question_type)?Number(q.answer_value):q.answer_value})).sort((a,b)=>a.field.localeCompare(b.field));
  const signature=hash({parent:row.parentField,encoded:normalized});if(semantics.has(signature))fail('duplicate semantic subassessment rows');semantics.add(signature);
  return {key:row.key,parentField:row.parentField,questionId:parent.questionId,encoded,body};
 });
 const endKeys=new Set();const compiledEnds=ends.map(end=>{
  fields(end,['parentField','recordsetId','startDateField','endDateField','endDate']);const parent=index.get(end.parentField);
  if(parent?.questionType!=='sub_assessment'||!positive(end.recordsetId)||end.startDateField===end.endDateField||!parent.children.some(q=>q.fieldName===end.startDateField&&q.questionType==='date')||!parent.children.some(q=>q.fieldName===end.endDateField&&q.questionType==='date')||endKeys.has(end.recordsetId))fail('invalid or duplicate end-date target');endKeys.add(end.recordsetId);
  return {...end,endDate:date(end.endDate)};
 });
 const covered=new Set([...Object.keys(answers),...Object.keys(excluded),...carry,...compiledRows.map(r=>r.parentField),...compiledEnds.map(r=>r.parentField)]);
 for(const q of definition.questions){
  if(['blank','label'].includes(q.questionType))continue;
  if(!covered.has(q.fieldName))fail(`uncovered assessment field ${q.fieldName}`,{code:'ASSESSMENT_FIELD_UNCOVERED',fields:[q.fieldName??String(q.questionId)]});
  if((q.fieldName in excluded||carry.includes(q.fieldName))&&(q.fieldName in answers||compiledRows.some(r=>r.parentField===q.fieldName)||compiledEnds.some(r=>r.parentField===q.fieldName)))fail('conflicting field coverage');
  if(q.fieldName in excluded&&carry.includes(q.fieldName))fail('conflicting field coverage');
 }
 const birthDate=scalar.find(q=>q.virt_field_name==='SVPPROFDOB');
 if(birthDate){if(birthDate.question_type!=='date')fail('DOB question type changed');validateBirthDate(birthDate.answer_value);}
 for(const q of scalar)if(q.virt_field_name!=='SVPPROFDOB'&&q.question_type==='date'&&q.answer_value)date(q.answer_value);
 // The standard endpoint rejects a request that omits any mandatory answer, even one already
 // recorded at that date. Resolve every label now so no write precedes a missing label.
 const standardScalars=standardAnswers?scalar.filter(q=>q.virt_field_name!=='SVPPROFDOB'):[];
 const scalarAnswers=Object.fromEntries(standardScalars.map(q=>[q.virt_field_name,answers[q.virt_field_name]]));
 const standardBody=encodeAnswers(definition.questions,scalarAnswers,{endpoint:'standalone',writeLabel});
 const mandatory=[];
 if(yesNo.length||race||standardScalars.length||compiledRows.some(row=>row.body))for(const q of definition.questions){
  if(!q.mandatory||['blank','label','sub_assessment'].includes(q.questionType)||standardScalars.some(s=>s.virt_field_name===q.fieldName)||yesNo.some(y=>y.virt_field_name===q.fieldName)||race&&q.fieldName==='HUD_RACEETHNICITY')continue;
  // Only mandatory lookups were verified live; this also keeps DOB inside its own helper.
  if(q.questionType!=='lookup')fail(`standard yes/no writes support mandatory lookups only; ${q.fieldName} is ${q.questionType}`,{code:'UNSUPPORTED_MANDATORY_FIELD_TYPE',fields:[q.fieldName??String(q.questionId)]});
  const base={question_id:q.questionId,question_type:q.questionType,virt_field_name:q.fieldName};
  if(q.fieldName in answers){
   const [label]=encodeAnswers(definition.questions,{[q.fieldName]:answers[q.fieldName]},{endpoint:'standalone',writeLabel});
   const [stored]=encodeAnswers(definition.questions,{[q.fieldName]:answers[q.fieldName]},{endpoint:'mobile'});
   if(!label||!stored)fail(`mandatory answer ${q.fieldName} has no standard encoding`,{code:'ANSWER_ENCODING_UNAVAILABLE',fields:[q.fieldName??String(q.questionId)]});
   mandatory.push({...base,answer_value:label.answer_value,expected:stored.answer_value});
  }else if(q.fieldName in excluded)mandatory.push({...base,answer_value:'',expected:''});
  else if(carry.includes(q.fieldName))mandatory.push({...base,carry:true});
 }
 return {scalar:scalar.filter(q=>q.virt_field_name!=='SVPPROFDOB'),standardBody,yesNo,race,mandatory,dateOfBirth:birthDate?.answer_value,rows:compiledRows,ends:compiledEnds,carry,excluded};
}
async function enrollments(api,clientId,{enrollmentSession,writeAttempted=false}={}){
 const gwt=typeof enrollmentSession?.listEnrollments==='function';
 try{
 const all=[],ids=new Set();let count;
 for(let page=1;page<=100;page++){
  let result;
  if(gwt){result=await enrollmentSession.listEnrollments({clientId});if(result?.source!=='gwt-rpc'||result.tenant!==api.tenant||result.clientId!==clientId)fail('enrollment list context mismatch');}
  else try{result=await api.enrollments.listForClient({path:{clientId},query:{perPage:100,startPage:page,total_count:true}});}catch(e){if(page===1&&e.status===404)return [];throw e;}
  if(!Number.isSafeInteger(result?.count)||result.count<0||!Array.isArray(result.values)||count!==undefined&&count!==result.count)fail('enrollment count unavailable or changed');count=result.count;
  for(const row of result.values){if(!object(row)||!positive(row.enrollmentId)||row.clientId!==clientId||!positive(row.enrollmentProvider)||typeof row.type!=='string'||!row.type||!Number.isFinite(restDate(row.projectStartDate))||typeof row.isActive!=='boolean'||ids.has(row.enrollmentId)||(gwt||row.projectExitDate!==undefined)&&row.projectExitDate!==null&&!Number.isFinite(restDate(row.projectExitDate)))fail('invalid enrollment list');ids.add(row.enrollmentId);all.push(row);}
  if(all.length===count)return all;if(gwt||all.length>count||!result.values.length)fail('incomplete enrollment list');
 }fail('enrollment list exceeds limit');
 }catch(cause){throw new EnrollmentReadError({clientId,source:gwt?'gwt-rpc':'rest',writeAttempted,cause});}
}

/** Explicit orchestration for an existing client. All writers must share the durable store.
 * No automatic retries of uncertain REST writes. This is not a cross-system transaction. */
export function createEnrollmentWorkflow({api,discovery,helpers,store,enrollmentSession,exitUi,memberEntryDatePort,birthDates,assessmentLocations={},metadataCache,readLegacyFormSnapshot,yesNoWrites:requestedYesNoWrites,standardAssessmentWrites,standardSubassessmentFields,writeLabel,verifyReplacementVisibility,activeMembershipsOnly=false,requireNativeHouseholdForAddition=false,allowConcurrentMemberEnrollments=false}){
 let tenantScope;try{tenantScope=apiScope(api, discovery, helpers, enrollmentSession, exitUi, writeLabel, verifyReplacementVisibility);}catch(cause){throw new EnrollmentWorkflowError(cause instanceof Error?cause.message:'invalid workflow configuration',{code:'WORKFLOW_CONFIGURATION_INVALID',committed:false,cause});}
 const execute=async(operation,action)=>{
  const state={attempted:false};
  try{return await action(state);}catch(cause){
   const staffReview=cause?.nextAction==='staff-review'&&staffReviewCodes.has(cause.code);
   const error=cause instanceof EnrollmentWorkflowError?cause:new EnrollmentWorkflowError(cause instanceof Error?cause.message:'upstream workflow operation failed',{
    code:staffReview?cause.code:cause?.code==='SESSION_INTERRUPTED'?'SESSION_INTERRUPTED':cause?.kind==='validation'?'WORKFLOW_VALIDATION_FAILED':'WORKFLOW_UPSTREAM_FAILURE',...(typeof cause?.step==='string'?{step:cause.step}:{}),...(Array.isArray(cause?.fields)&&cause.fields.every(f=>typeof f==='string')?{fields:cause.fields}:{}),cause});
   if(cause?.code==='SESSION_INTERRUPTED')error.reauthenticated=cause.reauthenticated;
   if(staffReview){
    error.nextAction='staff-review';
    if(cause.code==='DOB_HISTORICAL_BACKFILL_UNSUPPORTED'&&
       (cause.dobHistoryReason==='blank-at-effective-date'||cause.dobHistoryReason==='exact-instant-required')){
     error.dobHistoryReason=cause.dobHistoryReason;
    }
   }
   error.operation=operation;
   error.committed=state.attempted||cause instanceof EnrollmentReadError&&cause.committed==='unknown'||cause?.code==='ENTRY_CORRECTION_UNCERTAIN'?'unknown':false;
   if(operation==='resolveEntryCorrection')error.originalCommitted='unknown';
   throw error;
  }
 };
 if(typeof discovery?.getProviderAssessments!=='function'||typeof helpers?.createInterimUpdate!=='function'||!store)fail('REST API, discovery, enrollment helpers and durable store required');
 if(requestedYesNoWrites!==undefined&&!['mobile','standard'].includes(requestedYesNoWrites))fail('invalid yesNoWrites option',{code:'WORKFLOW_CONFIGURATION_INVALID'});
 if(verifyReplacementVisibility!==undefined&&typeof verifyReplacementVisibility!=='function')fail('verifyReplacementVisibility must be a function',{code:'WORKFLOW_CONFIGURATION_INVALID',fields:['verifyReplacementVisibility']});
 if(standardAssessmentWrites!==undefined&&typeof standardAssessmentWrites!=='boolean')fail('invalid standardAssessmentWrites option',{code:'WORKFLOW_CONFIGURATION_INVALID'});
 if(standardSubassessmentFields!==undefined&&(!Array.isArray(standardSubassessmentFields)||standardSubassessmentFields.some(field=>typeof field!=='string'||!field)))fail('invalid standard subassessment fields',{code:'WORKFLOW_CONFIGURATION_INVALID'});
 if(standardAssessmentWrites===true&&requestedYesNoWrites==='mobile')fail('standard assessment answers require standard yes/no writes',{code:'WORKFLOW_CONFIGURATION_INVALID'});
 if([activeMembershipsOnly,requireNativeHouseholdForAddition,allowConcurrentMemberEnrollments].some(flag=>typeof flag!=='boolean'))fail('invalid household enrollment options',{code:'WORKFLOW_CONFIGURATION_INVALID'});
 if(standardAssessmentWrites===false&&requestedYesNoWrites==='standard'&&typeof writeLabel!=='function'&&typeof enrollmentSession?.readPicklistOptions!=='function')fail('standard yes/no writes require a writeLabel resolver',{code:'WORKFLOW_CONFIGURATION_INVALID'});
 if(!object(assessmentLocations))fail('assessment locations must be a map by Entry/Exit type');
 for(const [type,locations]of Object.entries(assessmentLocations)){
  if(!entryExitTypes.includes(type))fail('unsupported Entry/Exit type in assessment locations');
  fields(locations,['entry','interim','exit']);
  if(['entry','interim'].some(phase=>typeof locations[phase]!=='string'||!locations[phase].trim())||Object.values(locations).some(location=>typeof location!=='string'||!location.trim()))fail('entry and interim assessment locations required; exit location must be nonempty when supplied');
 }
 const locationsByType={HUD:{entry:'showHudEntry',interim:'showHudInterim',exit:'showHudExit'},VA:{entry:'showVaEntry',interim:'showVaInterim',exit:'showVaExit'},...structuredClone(assessmentLocations)};
 const originalForms=async(record,kind='entry')=>{
  let snapshot=record.formSnapshot??record.catalogSnapshot;
  if(!snapshot&&readLegacyFormSnapshot){
   snapshot=await readLegacyFormSnapshot({...record.context,schemaHash:record.schemaHash,...(kind==='exit'?{exitSchemaHash:record.exitSchemaHash}:{})});
  }
  if(!snapshot)return;
  if(snapshot.provider?.providerId!==record.context.providerId||snapshot.entry?.definition?.tenant!==api.tenant||
     (snapshot.interim&&snapshot.interim.definition?.tenant!==api.tenant)||journalSchema(snapshot)!==record.schemaHash||
     kind==='interim'&&!snapshot.interim||
     kind==='exit'&&(!snapshot.exit||snapshot.exit.definition.tenant!==api.tenant||
       hash({assessment:snapshot.exit.assessment,questions:snapshot.exit.definition.questions})!==record.exitSchemaHash))fail('program assessment configuration changed');
  return snapshot;
 };
 const formCache=metadataCache===undefined?undefined:createFormMetadataCache({config:metadataCache,api,discovery,enrollmentSession,writeLabel,tenantScope,locationsByType,hash,date,fail});
 // Keep the catalog's shape checks, normalization and system-provider exclusion
 // for the single-provider route. Only list-only adapters need pagination.
 const programFor=(providerId,runCache)=>{
  const load=async()=>{
   let reader=api;
   if(typeof api.providers.get==='function'){
    const response=await api.providers.get({path:{providerId}});
    const values=toItems(response);
    if(values.length!==1||values[0]?.providerId!==providerId||object(response)&&'count' in response&&response.count!==1)fail('active operational program required');
    reader={providers:{list:async()=>({count:1,values})}};
   }
   const catalog=await readProgramCatalog(reader);
   const providers=catalog.providers.filter(p=>p.providerId===providerId);
   if(providers.length!==1)fail('active operational program required');
   return providers[0];
  };
  if(!runCache)return load();
  let pending=runCache.providers.get(providerId);
  if(!pending){pending=load().catch(error=>{runCache.providers.delete(providerId);throw error;});runCache.providers.set(providerId,pending);}
  return pending;
 };
 const activeClientFor=async(clientId,runCache)=>{
  const load=async()=>{
   const client=toItems(await api.clients.get({path:{clientId}}));
   if(client.length!==1||client[0].clientId!==clientId||client[0].isActive===false)fail('active client required');
   return client[0];
  };
  if(!runCache?.clients)return load();
  let pending=runCache.clients.get(clientId);
  if(!pending){pending=load().catch(error=>{runCache.clients.delete(clientId);throw error;});runCache.clients.set(clientId,pending);}
  return pending;
 };
 const discover=async(input,includeExit=false,{refreshPhase,legacy=false,runCache,requireInterim=false}={})=>{
  fields(input,['clientId','providerId','type','entryDate']);if(!positive(input.clientId)||!positive(input.providerId)||!entryExitTypes.includes(input.type))fail('client, provider and supported Entry/Exit type required');const at=date(input.entryDate);
  const locations=locationsByType[input.type];if(!locations||includeExit&&!locations.exit)fail(`assessment locations required for ${input.type}${includeExit?' including exit':''}`,{code:'ASSESSMENT_LOCATIONS_REQUIRED'});
  await activeClientFor(input.clientId,runCache);
  const provider=await programFor(input.providerId,runCache);
  if(formCache&&!legacy){
   const phases=includeExit?['entry','interim','exit']:['entry','interim'];
   const resolveForms=()=>formCache.resolve(input,phases,refreshPhase);
   if(runCache?.formResolutions&&!refreshPhase){
    const cacheKey=JSON.stringify([input.providerId,input.type,at,phases]);
    let pending=runCache.formResolutions.get(cacheKey);
    if(!pending){pending=resolveForms().catch(error=>{runCache.formResolutions.delete(cacheKey);throw error;});runCache.formResolutions.set(cacheKey,pending);}
    return {provider,...await pending};
   }
   return {provider,...await resolveForms()};
  }
  const configuration=await discovery.getProviderAssessments({providerId:input.providerId});if(configuration.providerId!==input.providerId)fail('provider discovery mismatch');
  const resolved={},definitions=new Map();
  for(const phase of ['entry','interim',...(includeExit?['exit']:[])]){
   const matches=configuration.defaults.filter(d=>d.location===locations[phase]);
   if(phase==='interim'&&!requireInterim&&matches.length===1&&matches[0].resolution==='unset'){
    resolved.interim=null;
    continue;
   }
   if(matches.length!==1||matches[0].resolution!=='resolved'||!matches[0].assessment?.code)fail('program assessment default unresolved');
   const assessment=matches[0].assessment;const definition=definitions.get(assessment.code)??await api.assessments.getDefinition({clientId:input.clientId,assessmentCode:assessment.code,effectiveDate:at,refresh:true});
   definitions.set(assessment.code,definition);
   if(definition.tenant!==api.tenant||definition.assessmentCode!==assessment.code)fail('assessment metadata incomplete');
   resolved[phase]={assessment,definition};
  }
  let picklistOptions;
  if(writeLabel===undefined&&typeof enrollmentSession?.readPicklistOptions==='function'){
   const resolvedForms=Object.values(resolved).filter(Boolean);
   const optionIds=[...new Set(resolvedForms.flatMap(({definition})=>flattenQuestions(definition.questions).filter(({question})=>question.questionType==='lookup').flatMap(({question})=>question.options.map(o=>o.id))))];
   picklistOptions=await enrollmentSession.readPicklistOptions({clientId:input.clientId,optionIds});
   if(picklistOptions?.clientId!==input.clientId)fail('picklist catalog client mismatch',{code:'PICKLIST_CATALOG_CONTEXT_MISMATCH'});
   for(const {definition}of resolvedForms)createCatalogWriteLabelResolver(definition,picklistOptions);
  }
  return {provider,...resolved,...(picklistOptions?{picklistOptions}:{})};
 };
 const changed=(refreshed,cause)=>{
  const error=new EnrollmentWorkflowError('assessment form changed; rebuild the plan from the refreshed discovery',{code:'FORM_REVISION_CHANGED',cause});
  error.discovery=refreshed;
  throw error;
 };
 const refreshAfter=async(input,phase,original,cause)=>{
  if(!original.schemaRevision || !isFormDrift(cause))return;
  const refreshed=await discover(input,phase==='exit',{refreshPhase:phase});
  if(refreshed.schemaRevision!==original.schemaRevision)changed(refreshed,cause);
 };
 const scope=clientId=>JSON.stringify([tenantScope,'enrollment-workflow',clientId]);
 const reservationScope=clientId=>JSON.stringify([tenantScope,'household-workflow-reservation',clientId]);
 const {correctEntry,resolveEntryCorrection}=createEntryCorrector({api,store,journalSchema,enrollmentSession,writeLabel,verifyReplacementVisibility,listEnrollments:(clientId,writeAttempted)=>enrollments(api,clientId,{enrollmentSession,writeAttempted}),discover,refreshAfter,changed,scope,reservationScope,makeError:(reason,options)=>new EnrollmentWorkflowError(reason,options)});
 const registerEntryRows=createEntryRowRegistrar({api,store,enrollmentSession,discover,scope,reservationScope,makeError:(reason,options)=>new EnrollmentWorkflowError(reason,options)});
 const discoverHouseholdEnrollment=createHouseholdEnrollmentDiscovery({api,enrollmentSession,makeError:(reason,options)=>new EnrollmentWorkflowError(reason,options)});
 const run=async(kind,raw,internal={})=>{
  const operation=internal.operation??{attempted:false};
  const standaloneExit=kind==='exit'&&internal.standaloneExit===true;
  fields(raw,kind==='entry'?['key','clientId','providerId','type','entryDate','assessment']:['key','enrollmentKey','clientId',kind==='exit'?'exitDate':'reviewDate','assessment',...(kind==='interim'?['amendReview']:[]),...(standaloneExit?['destination','reasonForLeaving','destinationDetails','reasonForLeavingOther']:[])]);
  const input=structuredClone(raw);key(input.key);if(!positive(input.clientId))fail('client ID required');
  if(kind==='entry'){if(!positive(input.providerId)||!entryExitTypes.includes(input.type))fail('program and supported Entry/Exit type required');input.entryDate=date(input.entryDate);}else{key(input.enrollmentKey);if(kind==='addition')input.entryDate=date(input.entryDate);else if(kind==='exit')input.exitDate=date(input.exitDate);else input.reviewDate=date(input.reviewDate);}
  if(!object(input.assessment))fail('assessment plan required');
  if(standaloneExit&&(typeof enrollmentSession?.readEnrollment!=='function'||typeof exitUi?.validateExit!=='function'||typeof exitUi?.saveExit!=='function'))fail('exit UI and authoritative enrollment session required');
  if(standaloneExit&&['destination','reasonForLeaving'].some(field=>typeof input[field]!=='string'||!input[field].trim()))fail('destination and reason for leaving required');
  const exitDetails=standaloneExit?expectedExitDetails(input):null;
  if(standaloneExit&&(exitDetails.destinationDetails||exitDetails.reasonForLeavingOther)&&typeof exitUi.readExitDetails!=='function')fail('authoritative exit details reader required');
  const locked=internal.locked?async(_scope,work)=>work():store.withLock.bind(store);
  let refreshOnDrift;
  return locked(scope(input.clientId),async()=>{
   const reservations=await store.withLock(reservationScope(input.clientId),()=>store.read(reservationScope(input.clientId)));
   if(!Array.isArray(reservations)||reservations.some(r=>r.stage!=='verified'&&r.owner!==internal.owner))fail('unfinished household workflow must be reconciled first');
   const inheritedAttempt=operation.attempted;operation.attempted=true;
   const records=await store.read(scope(input.clientId));if(!Array.isArray(records)||records.some(r=>!object(r)||r.version!==1||!object(r.steps)))fail('invalid workflow journal');
   operation.attempted=inheritedAttempt||records.some(r=>r.key===input.key&&Object.keys(r.steps).length>0);
   if(records.some(r=>r.stage!=='verified'&&!(r.kind==='correction'&&r.stage==='rejected')&&r.key!==input.key))fail('another unfinished workflow must be reconciled first');
   const matches=records.filter(r=>r.key===input.key);if(matches.length>1)fail('duplicate journal keys');let record=matches[0];
   const intentHash=hash({kind,input,...(internal.owner?{household:internal.owner}:{})});
   const changedIntent=Boolean(record&&record.intentHash!==intentHash);
   const entry=kind!=='entry'?records.find(r=>r.key===input.enrollmentKey&&r.kind==='entry'&&r.stage==='verified'):null;
   if(changedIntent && !(internal.recoverUnsubmitted===true && kind==='interim' && !internal.owner &&
      await unsubmittedInterim({record,entry,input,session:enrollmentSession,helpers,store,tenant:api.tenant}))){
    fail('key conflicts with previous intent');
   }
   // Old journals have mobile scalar and row steps, including journals with a separate standard yes/no step.
   const newStandardMode=standardAssessmentWrites??(requestedYesNoWrites!=='mobile');
   const patchedStandard=record?.standardAssessmentWrites===true||record?.standardEntryAnswers===true;
   const standardAnswers=record?record.answerWriteRoute==='standard'||patchedStandard:newStandardMode;
   const standardRowFields=record
    ? (record.standardSubassessmentFields??(record.answerWriteRoute?undefined:[]))
    : (standardAnswers?undefined:standardSubassessmentFields);
   const yesNoWrites=record?(record.yesNoWrites??'mobile'):(requestedYesNoWrites??(standardAnswers?'standard':'mobile'));
   if(record&&record.stage!=='verified'&&requestedYesNoWrites!==undefined&&yesNoWrites!==requestedYesNoWrites)fail('yes/no write mode changed since this workflow started');

   if(kind!=='entry'&&!entry)fail('verified enrollment workflow required');
   const context=kind==='entry'?input:kind==='addition'?{...entry.context,entryDate:input.entryDate}:entry.context;
   if(kind!=='entry'&&Date.parse(input.exitDate??input.reviewDate)<Date.parse(context.entryDate))fail('review precedes entry');
   const exitTarget=standaloneExit?{clientId:input.clientId,enrollmentId:entry.enrollmentId}:null;
   const inspectStandaloneExit=async()=>{
    const snapshot=await enrollmentSession.readEnrollment(exitTarget);
    if(snapshot?.source!=='gwt-rpc'||snapshot.tenant!==api.tenant||snapshot.clientId!==input.clientId||snapshot.enrollmentId!==entry.enrollmentId||snapshot.providerId!==context.providerId||snapshot.enrollmentType!==context.type||restDate(snapshot.projectStartDate)!==restDate(context.entryDate))fail('individual enrollment context mismatch');
    if(!Array.isArray(snapshot.members)||snapshot.members.length!==1||snapshot.members[0].clientId!==input.clientId||snapshot.members[0].enrollmentId!==entry.enrollmentId)fail('linked household enrollment requires exitHousehold');
    if(!Array.isArray(snapshot.reviews)||snapshot.reviews.some(r=>!Number.isFinite(restDate(r.reviewDate))||restDate(r.reviewDate)>restDate(input.exitDate)))fail('exit precedes an existing review');
    if(!Array.isArray(snapshot.exits)||snapshot.exits.length!==1)fail('authoritative individual exit read required');
    const exit=snapshot.exits[0];
    if(exit.clientId!==input.clientId||exit.enrollmentId!==entry.enrollmentId||canonical(exit.clientIds)!==canonical([input.clientId])||canonical(exit.enrollmentIds)!==canonical([entry.enrollmentId]))fail('individual exit membership mismatch');
    if(exit.projectExitDate===null){
     if([exit.destination,exit.reasonForLeaving,exit.exitSubgroupId].some(v=>v!==null))fail('incomplete existing exit metadata');
     return {found:false};
    }
    const label=value=>typeof value==='string'?value.replace(/\s*\(HUD\)\s*$/,'').trim():value;
    if(restDate(exit.projectExitDate)!==restDate(input.exitDate)||label(exit.destination)!==label(input.destination)||label(exit.reasonForLeaving)!==label(input.reasonForLeaving)||exit.exitSubgroupId!==null&&(typeof exit.exitSubgroupId!=='string'||!exit.exitSubgroupId))fail('existing exit conflicts with requested exit');
    if(record&&Object.hasOwn(record,'exitSubgroupId')&&record.exitSubgroupId!==exit.exitSubgroupId)fail('exit identity changed');
    if(record?.steps.exit?.state==='verified'&&record.steps.exit.value.exitSubgroupId!==exit.exitSubgroupId)fail('exit identity changed');
    if(typeof exitUi.readExitDetails==='function'){
     const storedDetails=exit.exitDetails!==undefined?exit.exitDetails:await exitUi.readExitDetails(exitTarget);
     if(canonical(storedDetails)!==canonical(exitDetails))fail('stored exit details conflict with requested exit');
    }
    const {exitDetails:_ed,...storedExit}=exit;
    return {found:true,value:storedExit};
   };
   const exitInput=standaloneExit?{...exitTarget,clientIds:[input.clientId],exitDate:input.exitDate,destination:input.destination,reasonForLeaving:input.reasonForLeaving,...(input.destinationDetails?{destinationDetails:input.destinationDetails}:{}),...(input.reasonForLeavingOther?{reasonForLeavingOther:input.reasonForLeavingOther}:{})}:null;
   const discoveryInput={clientId:input.clientId,providerId:context.providerId,type:context.type,entryDate:kind==='entry'?input.entryDate:(input.exitDate??input.reviewDate)};
   const phases=kind==='exit'?['entry','interim','exit']:['entry','interim'];
   let currentForms, cachedForms, unavailable;
   try{
    currentForms=await discover(discoveryInput,kind==='exit',{legacy:Boolean(record&&!record.formSnapshot),runCache:internal.runCache});
    // Only the current form period can be repopulated from the live UI. Check
    // catalogs before resolving choices for a new write, including carried values.
    if(currentForms.schemaRevision && usesLookupChoices(currentForms[kind].definition,input.assessment) && formCache.isCurrent(discoveryInput)){
     cachedForms=currentForms;
     // Same discovery, client, provider and instant. Refresh the live choices only.
     // Drift recovery and the next member/phase still run full discovery.
     const resolveCatalog=()=>formCache.resolve(discoveryInput,phases,'catalog-'+kind);
     let refreshed;
     if(internal.runCache){
      const cacheKey=JSON.stringify([discoveryInput.providerId,discoveryInput.type,discoveryInput.entryDate,kind,phases]);
      let pending=internal.runCache.catalogRefreshes.get(cacheKey);
      if(!pending){pending=resolveCatalog().catch(error=>{internal.runCache.catalogRefreshes.delete(cacheKey);throw error;});internal.runCache.catalogRefreshes.set(cacheKey,pending);}
      refreshed=await pending;
     }else{
      refreshed=await resolveCatalog();
     }
     currentForms={provider:cachedForms.provider,...refreshed};
    }
    refreshOnDrift=cause=>refreshAfter(discoveryInput,kind,currentForms,cause);
   }catch(error){
    if(error.code!=='FORM_REVISION_UNAVAILABLE'||!record?.formSnapshot)throw error;
    unavailable=error;
    currentForms=record.formSnapshot;
   }
   // Read back an attempted operation using the same definition and labels that encoded it.
   const expectedRevision=input.assessment.schemaRevision??internal.expectedRevision;
   const saved=!changedIntent&&(record?.formSnapshot??record?.catalogSnapshot??internal.memberForms)||undefined;
   const pinnedCache=expectedRevision&&cachedForms?.schemaRevision===expectedRevision?cachedForms:undefined;
   const needsLegacy=record&&!changedIntent&&!saved&&(journalSchema(currentForms)!==record.schemaHash||
     kind==='exit'&&hash({assessment:currentForms.exit.assessment,questions:currentForms.exit.definition.questions})!==record.exitSchemaHash);
   let baseline=saved??(needsLegacy?await originalForms(record,kind):undefined)??pinnedCache;
   // Older household exits pin the child's exit digest before its individual journal exists.
   if(!baseline&&!record&&entry&&internal.expectedExitHash&&
      internal.expectedExitHash!==hash({assessment:currentForms.exit.assessment,questions:currentForms.exit.definition.questions})){
    baseline=await originalForms({context:entry.context,schemaHash:entry.schemaHash,exitSchemaHash:internal.expectedExitHash},'exit');
   }
   const sameLayout=baseline&&baseline.formRevision===currentForms.formRevision&&
    formStructure(baseline,phases,hash)===formStructure(currentForms,phases,hash);
   const frozen=baseline&&!sameLayout;
   if(frozen&&!baseline.schemaRevision){
    if(internal.owner&&internal.pinSchema)fail('additional member assessment configuration changed');
    if(kind==='exit')fail('exit assessment configuration changed');
    fail('program assessment configuration changed');
   }
   const discovered=baseline??currentForms;
   let datedFormChanged=false;
   const requireCurrent=()=>{
    if(unavailable)throw unavailable;
    if(frozen)changed(currentForms);
    if(datedFormChanged)fail('dated assessment fields changed',{code:'FORM_FIELDS_CHANGED'});
   };
   if(expectedRevision!==undefined && expectedRevision!==discovered.schemaRevision)changed(currentForms);
   const schemaHash=journalSchema(discovered);
   let legacyEntrySchemaHash=record?.legacyEntrySchemaHash, priorEntryForms;
   if(legacyEntrySchemaHash!==undefined && legacyEntrySchemaHash!==entry?.schemaHash)fail('program assessment configuration changed');
   if(record&&record.schemaHash!==schemaHash){
    // An adopted entry can predate optional groups that first appear in an unsubmitted review.
    // Removing only the allowlisted optional parents must reproduce the complete original schema.
    const allowed=internal.addedSubassessments;
    if(!changedIntent||!entry?.adopted||record.schemaHash!==entry.schemaHash||!Array.isArray(allowed)||
       !allowed.length||allowed.some(field=>typeof field!=='string'||!field))fail('program assessment configuration changed');
    const previous=phase=>({assessment:phase.assessment,questions:phase.definition.questions.filter(q=>
     !(q.questionType==='sub_assessment'&&q.mandatory===false&&allowed.includes(q.fieldName)))});
    if(hash({providerId:context.providerId,entry:previous(discovered.entry),interim:discovered.interim?previous(discovered.interim):null})!==record.schemaHash)
     fail('program assessment configuration changed');
   }else if(entry&&entry.schemaHash!==schemaHash){
    const original=await originalForms(entry);priorEntryForms=original;
    if(original&&(!original.formRevision||original.formRevision===discovered.formRevision)&&formStructure(original,['entry','interim'],hash)===formStructure(discovered,['entry','interim'],hash)){
     if(!entry.formSnapshot&&!entry.catalogSnapshot)legacyEntrySchemaHash=entry.schemaHash;
    }else if(entry.formSnapshot){
     // A later, explicitly dated standards revision can apply to a new review or exit.
     if(!discovered.formRevision || discovered.formRevision===entry.formSnapshot.formRevision ||
        journalSchema(entry.formSnapshot)!==entry.schemaHash)fail('program assessment configuration changed');
     if(input.assessment.schemaRevision!==discovered.schemaRevision)changed(discovered);
    }else if(!legacyEntrySchemaHash){
     if(!['interim','exit'].includes(kind)||record||!formCache||!discovered.schemaRevision||input.assessment.schemaRevision!==discovered.schemaRevision ||
        entry.context.clientId!==input.clientId||entry.assessmentCode!==discovered.entry.assessment.code)fail('program assessment configuration changed');
     const evidence=await formCache.reconstructLegacyEntry(entry,discovered);
     if(evidence?.refresh){
      // Refresh both defaults and definitions once. Only the caller can rebuild its plan.
      refreshOnDrift=undefined;
      const refreshed=await discover(discoveryInput,kind==='exit',{refreshPhase:'all'});
      if(refreshed.schemaRevision!==discovered.schemaRevision)changed(refreshed);
     }
     if(!evidence?.legacy||journalSchema(evidence.legacy)!==entry.schemaHash&&!(original&&
        formStructure(original,['entry','interim'],hash)===formStructure(evidence.legacy,['entry','interim'],hash)))fail('program assessment configuration changed');
     legacyEntrySchemaHash=entry.schemaHash;
    }
   }
   if(!discovered[kind])fail('program assessment default unresolved');
   const definition=discovered[kind].definition,code=definition.assessmentCode,at=kind==='entry'?input.entryDate:(input.exitDate??input.reviewDate);
   const exitSchemaHash=kind==='exit'?hash({assessment:discovered.exit.assessment,questions:definition.questions}):undefined;
   if(record&&kind==='exit'&&record.exitSchemaHash!==exitSchemaHash)fail('exit assessment configuration changed');
   const resolver=forms=>writeLabel??(forms.writeLabels||forms.picklistOptions?createCatalogWriteLabelResolver(forms[kind].definition,forms.writeLabels??forms.picklistOptions):undefined);
   const priorDefinition=priorEntryForms?.[kind]?.definition??cachedForms?.[kind]?.definition;
   const comparablePrior=priorDefinition?.assessmentCode===code?priorDefinition:undefined;
   let catalog,plan;
   try{
    catalog=bindCatalogChoices({original:definition,current:frozen?definition:currentForms[kind].definition,input:input.assessment,
     previousLabel:resolver(discovered),currentLabel:resolver(frozen?discovered:currentForms),compare:Boolean(sameLayout&&baseline!==currentForms),
     previousDefinition:!record&&!expectedRevision?comparablePrior:undefined,fail});
    plan=compile(definition,input.assessment,{yesNoWrites,standardAnswers,standardRowFields,writeLabel:catalog.writeLabel});
   }catch(error){
    if(error.kind==='unknown_picklist_value')fail('select a current picklist choice',{code:'PICKLIST_CHOICE_REQUIRED',fields:[error.field]});
    throw error;
   }
   const operationWriteLabel=catalog.writeLabel;
   if(!record)catalog.checkAll();
   if((plan.yesNo.length||plan.race||standardAnswers&&plan.scalar.length||plan.rows.some(r=>r.body))&&typeof api.assessments?.create!=='function')fail('standard assessment writer required',{code:'WORKFLOW_CONFIGURATION_INVALID'});
   const raceQuestion=definition.questions.find(q=>q.fieldName==='HUD_RACEETHNICITY');
   const raceTarget=raceQuestion?{clientId:input.clientId,questionId:raceQuestion.questionId}:null;
   const correctedRace=kind==='entry'?record?.correctedScalars?.HUD_RACEETHNICITY:undefined;
   const correctedRaceOption=correctedRace?raceQuestion?.options.find(o=>String(o.id)===correctedRace.answer_value):undefined;
   const expectedRace=correctedRace?{optionId:correctedRaceOption?.id,categoryText:raceCategoryText(correctedRaceOption)}:plan.race;
   if(plan.race||plan.carry.includes('HUD_RACEETHNICITY')){
    if(plan.race&&Date.parse(at)>Date.now())fail('future Race and Ethnicity cannot be verified in Summary',{code:'FUTURE_RACE_ETHNICITY_UNSUPPORTED'});
    if(typeof enrollmentSession?.readRaceEthnicity!=='function'||typeof api.assessments.create!=='function')fail('Race and Ethnicity requires a standard writer and authoritative reader',{code:'RACE_ETHNICITY_READER_REQUIRED',fields:['HUD_RACEETHNICITY']});
    const stored=await readRaceAnswer(enrollmentSession,api.tenant,raceTarget,at);
    if(plan.race&&record&&!changedIntent&&!record.raceWrites&&!raceAnswerMatches(stored,expectedRace,at))fail('repair legacy Race and Ethnicity with its existing effective date before resuming',{code:'RACE_ETHNICITY_REPAIR_REQUIRED',fields:['HUD_RACEETHNICITY']});
   }
   const carriesBirthDate=plan.carry.includes('SVPPROFDOB'),hasBirthDate=plan.dateOfBirth!==undefined||carriesBirthDate;
   let carriedBirthDate;
   let historicalDobAt=record?.historicalDobAt??internal.historicalDobAt;
   let historicalDobFrom=record?.historicalDobFrom??internal.historicalDobFrom;
   const historicalDobEvidence=()=>({
    ...(historicalDobAt?{laterEffectiveDate:historicalDobAt}:{}),
    ...(historicalDobFrom?{historicalEffectiveDate:historicalDobFrom}:{}),
   });
   const dobContext={clientId:input.clientId,assessmentCode:code};
   const verifyKnownBirthDate=step=>birthDates.verify({
    ...dobContext,dateOfBirth:step.value.dateOfBirth,effectiveDate:step.value.effectiveDate,allowLater:true,
    ...(step.laterEffectiveDate?{laterEffectiveDate:step.laterEffectiveDate}:{}),
    ...(step.historicalEffectiveDate?{historicalEffectiveDate:step.historicalEffectiveDate}:{}),
   });
   if(hasBirthDate){
    if(!birthDates||['update','read','validate','verify'].some(method=>typeof birthDates[method]!=='function'))fail('DOB helper required for birth-date answers and carry-forward');
    if(record?.steps.birthDate?.state==='verified')carriedBirthDate=await verifyKnownBirthDate(record.steps.birthDate);
    else if(plan.dateOfBirth!==undefined){
     if(historicalDobAt)await birthDates.verify({...dobContext,dateOfBirth:plan.dateOfBirth,effectiveDate:at,...historicalDobEvidence()});
     else{
      const dobKey=JSON.stringify([input.clientId,code,plan.dateOfBirth,at,kind==='entry']);
      const cachedChecked=!internal.preflight?internal.runCache?.dobValidated?.get(dobKey):undefined;
      const checked=cachedChecked!==undefined?cachedChecked:await birthDates.validate({...dobContext,dateOfBirth:plan.dateOfBirth,effectiveDate:at,allowEntryCorrection:kind==='entry'});
      if(internal.preflight&&internal.runCache?.dobValidated)internal.runCache.dobValidated.set(dobKey,checked);
      if(!checked?.historicalEntryBlank&&checked?.effectiveDate&&restDate(checked.effectiveDate)>restDate(at)){
       historicalDobAt=checked.effectiveDate;
       if(checked.historicalEffectiveDate&&restDate(checked.historicalEffectiveDate)<restDate(at))historicalDobFrom=checked.historicalEffectiveDate;
      }
     }
    }
    else{
     const carryKey=JSON.stringify([input.clientId,code]);
     const cachedCarry=!internal.preflight?internal.runCache?.dobCarried?.get(carryKey):undefined;
     carriedBirthDate=cachedCarry!==undefined?cachedCarry:await birthDates.read(dobContext);
     if(internal.preflight&&internal.runCache?.dobCarried)internal.runCache.dobCarried.set(carryKey,carriedBirthDate);
     if(!carriedBirthDate.dateOfBirth||!carriedBirthDate.effectiveDate||restDate(carriedBirthDate.effectiveDate)>restDate(at))fail('carry-forward birth date is empty or follows assessment date');
     const expected=entry?.steps.birthDate?.value;
     if(expected&&expected.dateOfBirth!==carriedBirthDate.dateOfBirth)fail('carry-forward birth date changed since enrollment');
    }
   }
   // Enrollment head identity is fixed. A different UI/RPC target is not a new head.
   const headQuestion=definition.questions.find(q=>q.fieldName==='HUD_RELATIONTOHOH'),expectedHead=internal.headClientId??input.clientId;
   const checkHeadAnswer=value=>{
    if(!headQuestion)return;
    const self=headQuestion.options.filter(o=>o.code==='RELATIONHOH_SELF');
    if(self.length!==1)fail('head of household assessment option unresolved');
    if(value===null||value===undefined||value==='')fail('invalid enrollment data: head of household relationship is missing or cleared');
    if((String(value)===String(self[0].id))!==(input.clientId===expectedHead))fail('head of household change is a red flag; use a separate retroactive correction for a member with the same first entry date, or exit all enrollments and create a fresh enrollment');
   };
   const proposedHead=plan.scalar.find(q=>q.virt_field_name==='HUD_RELATIONTOHOH');
   if(proposedHead){
    checkHeadAnswer(proposedHead.answer_value);
    if(headQuestion?.options.some(option=>String(option.id)===String(proposedHead.answer_value)))internal.recordEntryRole?.();
   }
   if(allowConcurrentMemberEnrollments&&kind==='entry'&&!record&&!internal.findEnrollment&&(!internal.preflight||internal.checkConcurrent)){
    const catalog=await enrollments(api,input.clientId,{enrollmentSession,writeAttempted:operation.attempted});
    const program=catalog.filter(row=>row.enrollmentProvider===context.providerId&&row.type===context.type&&row.isActive);
    const open=program.filter(row=>row.projectExitDate==null);
    const conflict=(reason,details,enrollmentId,fields=['HUD_RELATIONTOHOH'])=>fail(reason,{...details,fields,competingClientIds:[input.clientId],competingEnrollmentIds:[enrollmentId]});
    const self=headQuestion?.options.find(option=>option.code==='RELATIONHOH_SELF');
    for(const other of open){
     const otherAt=restDate(other.projectStartDate);
     if(!self||!api.enrollments?.getAssessment||!Number.isFinite(otherAt)||program.filter(row=>restDate(row.projectStartDate)===otherAt).length!==1){
      conflict('Unable to resolve the role of an independent Entry',{code:'CONCURRENT_ENTRY_ROLE_UNAVAILABLE'},other.enrollmentId);
     }
     const rows=questions(await api.enrollments.getAssessment({
      path:{clientId:input.clientId,assessmentCode:code},
      query:{dataCollectionPoint:'entry',providerName:discovered.provider.providerName,enrollmentType:context.type,startDate:other.projectStartDate},
     }));
     const role=rows.find(row=>row.virt_field_name==='HUD_RELATIONTOHOH');
     if(!role||role.client_id!==input.clientId||role.question_id!==headQuestion.questionId||role.question_type!=='lookup'||
        !Number.isFinite(restDate(role.date_effective))||restDate(role.date_effective)>otherAt||
        !headQuestion.options.some(option=>String(option.id)===String(role.answer_value))){
      conflict('Unable to resolve the role of an independent Entry',{code:'CONCURRENT_ENTRY_ROLE_UNAVAILABLE'},other.enrollmentId);
     }
     if(expectedHead===input.clientId&&String(role.answer_value)===String(self.id)){
      conflict('Client already has an open Entry as Self',{code:'CONCURRENT_ENTRY_SELF_CONFLICT'},other.enrollmentId);
     }
     if(otherAt!==restDate(at))continue;
     if(!proposedHead||String(proposedHead.answer_value)!==String(role.answer_value)){
      conflict('The independent Entry has a different relationship at the same effective time',{code:'MEMBER_ENTRY_RELATIONSHIP_SHARED_INSTANT'},other.enrollmentId);
     }
     // A standard write at a shared instant cannot target one person's form on just one Entry.
     const explicit=[...plan.scalar,...plan.yesNo,...(plan.race?[plan.race.expected]:[])];
     const different=explicit.filter(answer=>{
      const row=rows.find(question=>question.question_id===answer.question_id&&question.virt_field_name===answer.virt_field_name);
      return !row||row.client_id!==input.clientId||row.question_type!==answer.question_type||
       !Number.isFinite(restDate(row.date_effective))||restDate(row.date_effective)>otherAt||!sameAnswer(answer,row.answer_value);
     }).map(answer=>answer.virt_field_name);
     different.push(...plan.rows.map(row=>row.parentField),...plan.ends.map(row=>row.parentField));
     if(different.length)conflict('The independent Entry shares this assessment effective time',{code:'CONCURRENT_ENTRY_ANSWERS_SHARED_INSTANT'},other.enrollmentId,different);
    }
   }
   if(plan.ends.length&&(kind==='entry'||plan.ends.some(e=>Date.parse(e.endDate)>=Date.parse(at)||Date.parse(e.endDate)<Date.parse(context.entryDate))))fail('row closure must fall between entry and assessment');
   const path={clientId:input.clientId,assessmentCode:code};
   const persist=()=>store.write(scope(input.clientId),structuredClone(records));
   const mobileRows=plan.rows.filter(row=>!row.body);
   const standardTargets=[...plan.scalar,...plan.yesNo,...(plan.race?[plan.race.expected]:[]),...plan.mandatory];
   const observe=async response=>{
    const pendingRows=record?.steps.rows, pendingAnswers=record?.steps.standardAnswers;
    if(kind==='entry'&&pendingRows?.rejected401&&!pendingRows.rowsObserved&&hasPlannedRows(response,mobileRows)){
     pendingRows.rowsObserved=true;await persist();
    }
    if(kind==='entry'&&pendingAnswers?.state==='attempted'&&!pendingAnswers.observedAnswers&&
       (pendingAnswers.rejected401||internal.priorStandardAnswersUnauthorized===true)&&
       !blankTargets(response,standardTargets,input.clientId)){
     pendingAnswers.observedAnswers=true;await persist();
    }
    return response;
   };
   const generic=async dateEffective=>observe(await api.assessments.get({path,query:{dateEffective}}));
   // An undated read omits rows dated after the server's current time, which can include this
   // assessment's own rows. Read at the later of now and the assessment instant.
   const currentInstant=()=>new Date(Math.max(Date.now(),Date.parse(at)+1000)).toISOString().slice(0,19)+'Z';
   const currentResponse=()=>generic(currentInstant());
   const readCurrent=async()=>questions(await currentResponse());
   // A generic read at exactly the effective instant returns null for yes/no answers saved at
   // that instant; one second later returns them. Scalar preflight and verification use this.
   const savedResponse=()=>generic(new Date(Date.parse(at)+1000).toISOString());
   const readSaved=async()=>questions(await savedResponse());
   // An amendment has a new intent key, but can only target a verified, still-open
   // enrollment and the original Update. Never invoke the review creation helper.
   const amendment=input.amendReview;
   const previous=new Map();
   const verifyAmendment=snapshot=>{
    const selected=snapshot?.reviews?.filter(r=>r.type==='Update'&&restDate(r.reviewDate)===restDate(at));
    const exits=snapshot?.exits?.filter(e=>e.clientId===input.clientId&&e.enrollmentId===amendment.enrollmentId);
    if(snapshot?.source!=='gwt-rpc'||snapshot.tenant!==api.tenant||snapshot.clientId!==input.clientId||
       snapshot.enrollmentId!==amendment.enrollmentId||snapshot.providerId!==context.providerId||
       snapshot.enrollmentType!==context.type||restDate(snapshot.projectStartDate)!==restDate(context.entryDate)||
       exits?.length!==1||exits[0].projectExitDate!==null||selected?.length!==1||
       selected[0].reviewId!==amendment.reviewId||!Array.isArray(selected[0].clientIds)||
       canonical([...selected[0].clientIds].sort((a,b)=>a-b))!==canonical(internal.reviewClients??[input.clientId])||
       (!internal.owner&&(selected[0].clientIds.length!==1||snapshot.grouped===true||snapshot.members?.length!==1||
        snapshot.members[0].clientId!==input.clientId||snapshot.members[0].enrollmentId!==amendment.enrollmentId)))
     fail('existing interim review changed',{code:'INTERIM_TARGET_CHANGED'});
    return {snapshot};
   };
   const readAmendment=async()=>verifyAmendment(await enrollmentSession.readEnrollment({clientId:input.clientId,enrollmentId:amendment.enrollmentId}));
   if(amendment!==undefined){
    fields(amendment,['reviewId','enrollmentId','previousAnswers']);
    if(!standardAnswers||yesNoWrites!=='standard'||!positive(amendment.reviewId)||!positive(amendment.enrollmentId)||
       amendment.enrollmentId!==entry?.enrollmentId||typeof enrollmentSession?.readEnrollment!=='function'||
       !records.some(r=>r.stage==='verified'&&r.kind==='interim'&&r.key!==input.key&&
         r.enrollmentId===amendment.enrollmentId&&r.reviewId===amendment.reviewId))
     fail('verified standard interim target required',{code:'INTERIM_TARGET_CHANGED'});
    await readAmendment();
    for(const prior of encodeAnswers(definition.questions,amendment.previousAnswers??{},{endpoint:'standalone',writeLabel:(_q,o)=>String(o.id)}))
     previous.set(prior.virt_field_name,prior);
   }
   const assertStandardWritable=saved=>{
    const incompatible=[...plan.scalar,...plan.yesNo,...(plan.race?[plan.race.expected]:[])].filter(expected=>{
     const row=saved.find(q=>q.virt_field_name===expected.virt_field_name);
     if(!row||row.question_type!==expected.question_type||row.question_id!=null&&row.question_id!==expected.question_id)return true;
     if(row.date_effective==null)return row.answer_value!=null&&row.answer_value!=='';
     const when=restDate(row.date_effective);
     const prior=previous.get(expected.virt_field_name);
     const canReplace=prior&&expected!==plan.race?.expected&&sameAnswer(prior,row.answer_value);
     return !Number.isFinite(when)||when>restDate(at)||when===restDate(at)&&!sameAnswer(expected,row.answer_value)&&!canReplace;
    });
    if(incompatible.length)fail('standard assessment answers conflict with stored answers at the requested time',{code:'STANDARD_ASSESSMENT_ANSWER_CONFLICT',step:'standardAnswers',fields:incompatible.map(q=>q.virt_field_name)});
   };
   const assertScalarInsertable=saved=>{
    const existing=plan.scalar.map(q=>({q,row:saved.find(r=>r.virt_field_name===q.virt_field_name)}));
    const complete=existing.every(({q,row})=>row&&row.question_type===q.question_type&&sameAnswer(q,row.answer_value)&&restDate(row.date_effective)===restDate(at));
    if(!complete){
     const unavailable=existing.filter(({q,row})=>!row||row.question_type!==q.question_type||row.date_effective!=null&&(!Number.isFinite(restDate(row.date_effective))||restDate(row.date_effective)>restDate(at))||row.date_effective==null&&row.answer_value!=null&&row.answer_value!=='').map(({q})=>q.virt_field_name);
     if(unavailable.length)fail('mobile scalar preflight unavailable',{code:'MOBILE_PREFLIGHT_UNAVAILABLE',step:'scalars',fields:unavailable});
     const collisions=existing.filter(({row})=>restDate(row.date_effective)===restDate(at)).map(({q})=>q.virt_field_name);
     if(collisions.length)fail('mobile scalar answer already exists at the effective date',{code:'MOBILE_ANSWER_EXISTS',step:'scalars',fields:collisions});
    }
   };
   const now=currentInstant();
   const needsSavedValidation=(!record||changedIntent)&&((standardAnswers&&(plan.scalar.length||plan.yesNo.length||plan.race))||(!standardAnswers&&plan.scalar.length));
   const needsSeparateCurrent=Date.parse(now)!==Date.parse(at)+1000;
   let initialResponse,preflightSaved,preflightCurrent;
   if(!record){
    const [initResult,savedResult,currResult]=await Promise.allSettled([
     generic(at),
     needsSavedValidation?readSaved():Promise.resolve(undefined),
     needsSeparateCurrent?generic(now).then(questions):Promise.resolve(undefined),
    ]);
    if(initResult.status==='rejected')throw initResult.reason;
    initialResponse=initResult.value;
    if(savedResult.status==='fulfilled')preflightSaved=savedResult.value;
    else if(needsSavedValidation)preflightSaved=Promise.reject(savedResult.reason);
    if(currResult.status==='fulfilled')preflightCurrent=currResult.value;
    else if(needsSeparateCurrent)preflightCurrent=Promise.reject(currResult.reason);
    if(preflightSaved instanceof Promise)preflightSaved.catch(()=>{});
    if(preflightCurrent instanceof Promise)preflightCurrent.catch(()=>{});
   }else{
    initialResponse=await generic(at);
   }
   const activeForm=sameLayout?currentForms[kind]:discovered[kind];
   datedFormChanged=Boolean(activeForm.genericSchema && genericFormHash(initialResponse,hash)!==activeForm.genericSchema);
   if(datedFormChanged&&formCache?.isCurrent(discoveryInput)&&
      (!activeForm.genericStructure||activeForm.genericStructure===genericStructureHash(initialResponse,hash))){
    const refreshed=await discover(discoveryInput,kind==='exit',{refreshPhase:'catalog-'+kind});
    if(formStructure(refreshed,phases,hash)!==formStructure(currentForms,phases,hash)||
       usesLookupChoices(activeForm.definition,input.assessment))changed(refreshed);
    datedFormChanged=refreshed[kind].genericSchema!==genericFormHash(initialResponse,hash);
   }
   if(!record||changedIntent)requireCurrent();
   const initial=questions(initialResponse);
   // This cache ends at preflight. Never share a read with reconciliation or verification.
   const savedForValidation=()=>preflightSaved??=readSaved();
   if((!record||changedIntent)&&standardAnswers&&(plan.scalar.length||plan.yesNo.length||plan.race))assertStandardWritable(await savedForValidation());
   if((!record||changedIntent)&&!standardAnswers&&plan.scalar.length)assertScalarInsertable(await savedForValidation());
   const current=needsSeparateCurrent?(preflightCurrent!==undefined?await preflightCurrent:questions(await generic(now))):await savedForValidation();
   const roleFrom=rows=>rows.find(q=>q.virt_field_name==='HUD_RELATIONTOHOH');
   const initialRole=roleFrom(initial),currentHead=roleFrom(current);
   const carriesRole=allowConcurrentMemberEnrollments && entry && headQuestion &&
    plan.mandatory.some(m=>m.virt_field_name==='HUD_RELATIONTOHOH');
   const savedRole=carriesRole?roleFrom(await savedForValidation()):undefined;
   const inherited=await verifyConcurrentEntryRoles({
    clientId:input.clientId,expectedHeadClientId:expectedHead,entry:allowConcurrentMemberEnrollments?entry:null,providerName:discovered.provider.providerName,
    question:headQuestion,observations:[{row:initialRole,asOf:restDate(at)},{row:currentHead,asOf:Math.max(Date.now(),restDate(at))},{row:savedRole,asOf:restDate(at)+1000}],
    reviewDate:at,explicitRole:proposedHead,list:()=>enrollments(api,input.clientId,{enrollmentSession,writeAttempted:operation.attempted}),
    readEntry:api.enrollments?.getAssessment,readTime:restDate,toItems,fail,
   });
   // Standard mandatory answers are written at the person/form/effective instant. A read at
   // that exact instant can omit an already-saved answer. Never send an older inherited value
   // over a different role visible one second later.
   if(inherited.size && carriesRole){
    const stored=savedRole;
    if(!stored || stored.question_id!==headQuestion.questionId || stored.question_type!=='lookup' ||
       stored.client_id!==input.clientId || !Number.isFinite(restDate(stored.date_effective)) ||
       restDate(stored.date_effective)>restDate(at) ||
       restDate(stored.date_effective)===restDate(at) && String(stored.answer_value)!==String(initialRole?.answer_value)){
     fail('The carried role cannot be verified at the requested review instant',
      {code:'CONCURRENT_CE_ROLE_WRITE_CONFLICT',fields:['HUD_RELATIONTOHOH']});
    }
   }
   const checkObservedRole=value=>{if(!inherited.has(String(value)))checkHeadAnswer(value);};
   if(expectedHead===input.clientId&&headQuestion)checkObservedRole(proposedHead?.answer_value??initialRole?.answer_value);
   for(const field of plan.carry.filter(field=>field!=='SVPPROFDOB')){if(kind==='entry'&&record?.correctedScalars?.[field])continue;const q=initial.find(q=>q.virt_field_name===field);if(!q||(q.question_type==='sub_assessment'?!q.sub_assessment_answer_list?.length:!q.answer_value))fail('carry-forward field is empty');}
   if(plan.carry.includes('HUD_RACEETHNICITY')){
    const prior=initial.find(q=>q.virt_field_name==='HUD_RACEETHNICITY'),option=raceQuestion.options.find(o=>String(o.id)===String(prior?.answer_value));
    const stored=await readRaceAnswer(enrollmentSession,api.tenant,raceTarget,at);
    if(!option||!raceAnswerMatches(stored,{optionId:option.id,categoryText:raceCategoryText(option)},prior.date_effective))fail('carried Race and Ethnicity requires repair',{code:'RACE_ETHNICITY_REPAIR_REQUIRED',fields:['HUD_RACEETHNICITY']});
   }
   // Resend mandatory answers with the standard yes/no write. A blank write must not hide a recorded value.
   const mandatory=plan.mandatory.map(m=>{
    const corrected=kind==='entry'?record?.correctedScalars?.[m.virt_field_name]:undefined;
    if(corrected)return {...m,expected:corrected.answer_value};
    const recorded=initial.find(q=>q.virt_field_name===m.virt_field_name)?.answer_value;
    if(m.carry||standardAnswers&&m.expected===''&&recorded!=null&&recorded!==''){
     const question=definition.questions.find(q=>q.fieldName===m.virt_field_name),options=question.options.filter(o=>String(o.id)===String(recorded));
     const previous=!record&&comparablePrior?.questions.find(q=>q.questionId===question.questionId&&q.fieldName===question.fieldName)
      ?.options.find(o=>String(o.id)===String(recorded));
     if(options.length!==1||previous&&['code','picklistId','picklistCode'].some(field=>previous[field]!==options[0][field])){
      fail('select a current picklist choice',{code:'PICKLIST_CHOICE_REQUIRED',fields:[m.virt_field_name]});
     }
     const label=operationWriteLabel?.(question,options[0]);
     if(!label)fail(`carried mandatory answer ${m.virt_field_name} has no verified write label`,{code:'LOOKUP_WRITE_LABEL_UNAVAILABLE',fields:[m.virt_field_name]});
     if(m.virt_field_name==='HUD_RELATIONTOHOH')checkObservedRole(recorded);
     return {question_id:m.question_id,question_type:m.question_type,virt_field_name:m.virt_field_name,answer_value:label,expected:String(recorded)};
    }
    if(m.expected===''&&recorded!==null&&recorded!==undefined&&recorded!=='')fail(`not-applicable mandatory field ${m.virt_field_name} has a recorded value; answer it explicitly`,{code:'MANDATORY_CLEAR_CONFLICT',fields:[m.virt_field_name]});
    return m;
   });
   if(!record)catalog.checkAll();
   // Validate closure targets before creating enrollment/review or submitting any answers.
   if(kind==='entry'&&record?.correctedScalars){
    const saved=await readSaved();
    for(const q of Object.values(record.correctedScalars)){const actual=saved.find(r=>r.virt_field_name===q.virt_field_name);if(!actual||!sameAnswer(q,actual.answer_value)||q.answer_value!==''&&restDate(actual.date_effective)!==restDate(at))fail('verified entry correction changed');}
   }
   // A fresh entry may establish a different relationship from a prior enrollment.
   if(kind!=='entry'&&currentHead?.answer_value!==null&&currentHead?.answer_value!==undefined&&currentHead.answer_value!=='')checkObservedRole(currentHead.answer_value);
   for(const end of plan.ends){
    const group=current.find(q=>q.virt_field_name===end.parentField),targets=group?.sub_assessment_answer_list?.filter(r=>r.recordset_id===end.recordsetId)??[];
    if(targets.length!==1)fail('end-date target missing');
    const children=targets[0].sub_assessment_list??[],start=children.filter(q=>q.virt_field_name===end.startDateField&&q.question_type==='date'),through=children.filter(q=>q.virt_field_name===end.endDateField&&q.question_type==='date');
    if(start.length!==1||through.length!==1||!Number.isFinite(restDate(start[0].answer_value)))fail('end-date target interval missing');
    if(restDate(end.endDate)<restDate(start[0].answer_value))fail('end date precedes record start');
    if(through[0].answer_value&&restDate(through[0].answer_value)!==restDate(end.endDate))fail('record already has a different end date');
    if((!record||changedIntent)&&standardAnswers&&input.assessment.rowWriteMode!=='mobile-in-place'){
     fail("ending an existing row in place requires rowWriteMode: 'mobile-in-place' because mobile writes can limit provider visibility",{code:'WORKFLOW_CONFIGURATION_INVALID',fields:['rowWriteMode']});
    }
   }
   if(standaloneExit){
    const observed=await inspectStandaloneExit();
    if(!observed.found&&!record?.steps.exit)await exitUi.validateExit(exitInput);
   }
   if(internal.preflight){requireCurrent();internal.captureForms?.(discovered);}
   if(internal.preflight)return {assessmentCode:code,...(historicalDobAt?{historicalDobAt}:{}),...(historicalDobFrom?{historicalDobFrom}:{}),...(discovered.schemaRevision?{schemaRevision:discovered.schemaRevision}:{}),...(internal.pinSchema?{schemaHash}:{}),...(exitSchemaHash?{exitSchemaHash}:{})};
   if(changedIntent){
    if(record.assessmentCode!==code)fail('program assessment configuration changed');
    if(record.schemaHash!==schemaHash){
     // The same verified additive change applies to later reviews of the adopted entry.
     for(const journal of [entry,record]){
      journal.previousSchemaHashes=[...(journal.previousSchemaHashes??[]),journal.schemaHash];
      journal.schemaHash=schemaHash;
      if(journal.catalogSnapshot)journal.catalogSnapshot=discovered;
     }
    }
    record.previousIntentHashes=[...(record.previousIntentHashes??[]),record.intentHash];
    record.intentHash=intentHash;record.ends=plan.ends;
    if(plan.race)record.raceWrites='standard';else delete record.raceWrites;
   }
   const wasVerified=record?.stage==='verified';
   if(record&&historicalDobAt)record.historicalDobAt=historicalDobAt;
   if(record&&historicalDobFrom)record.historicalDobFrom=historicalDobFrom;
   if(!record){record={version:1,key:input.key,kind,intentHash,schemaHash,...(historicalDobAt?{historicalDobAt}:{}),...(historicalDobFrom?{historicalDobFrom}:{}),...(legacyEntrySchemaHash?{legacyEntrySchemaHash}:{}),...(discovered.schemaRevision?{formSnapshot:discovered}:{catalogSnapshot:discovered}),...(exitSchemaHash?{exitSchemaHash}:{}),context:{clientId:input.clientId,providerId:context.providerId,type:context.type,entryDate:context.entryDate},assessmentCode:code,...(plan.race?{raceWrites:'standard'}:{}),...(yesNoWrites==='standard'?{yesNoWrites}:{}),answerWriteRoute:standardAnswers?'standard':'mobile',...(standardRowFields?{standardSubassessmentFields:[...standardRowFields]}:{}),stage:'pending',steps:{},rows:{},ends:plan.ends};records.push(record);}
   if(kind==='interim'&&!internal.owner&&!record.reviewTarget&&(!matches.length||changedIntent)){
    record.reviewTarget={enrollmentKey:input.enrollmentKey,reviewDate:input.reviewDate};
   }
   await persist();
   const stableEnrollmentId=record.steps.enrollment?.state==='verified'&&record.steps.enrollment.value===record.enrollmentId
    ?record.enrollmentId:null;
   const receipt=operation=>({operation,status:401,clientId:input.clientId,enrollmentId:record.enrollmentId,assessmentCode:code,effectiveDate:at,intentHash});
   const mayRetry=async(previous,result,recovery)=>{
    if(!recovery||wasVerified||kind!=='entry'||record.stage!=='pending'||!positive(stableEnrollmentId)||
       record.enrollmentId!==stableEnrollmentId||record.assessmentCode!==code||!result.blank||
       previous.state!=='attempted'||'value' in previous||'replay401Attempted' in previous||previous.observedAnswers||previous.rowsObserved||
       record.correctedScalars||record.correctedRows||record.rowRegistrations||!object(record.rows)||Object.keys(record.rows).length||
       Date.now()<Date.parse(at)+1000)return false;
    const legacy=recovery.operation===standardAnswerPost&&internal.priorStandardAnswersUnauthorized===true&&
     !internal.findEnrollment&&Object.keys(previous).length===1;
    if(!legacy&&canonical(previous.rejected401)!==canonical(receipt(recovery.operation)))return false;
    const entries=await enrollments(api,input.clientId,{enrollmentSession,writeAttempted:true});
    const matching=entries.filter(e=>e.enrollmentProvider===context.providerId&&e.type===context.type&&e.isActive&&
     restDate(e.projectStartDate)===restDate(context.entryDate));
    if(matching.length!==1||matching[0].enrollmentId!==stableEnrollmentId||matching[0].projectExitDate!==null)return false;
    return recovery.verifyBlank();
   };
   const step=async(name,inspect,submit,recovery,checkChoices)=>{
    let result=await inspect();const previous=record.steps[name];
    if(result.found){record.steps[name]={state:'verified',value:result.value};await persist();return result.value;}
    if(!previous&&wasVerified)throw new EnrollmentWorkflowError('verified step changed',{step:name});
    if(previous&&!await mayRetry(previous,result,recovery))throw new EnrollmentWorkflowError(previous.state==='verified'?'verified step changed':'uncertain write requires reconciliation',{step:name});
    requireCurrent();
    checkChoices?.(result);
    record.steps[name]=previous?{...previous,replay401Attempted:true}:{state:'attempted',...(recovery?.operation===standardAnswerPost?{checkedStandardAnswers:true}:{})};
    await persist();
    let writeError, mobileRejection;
    operation.attempted=true;
    try{await submit(result);}catch(error){
     writeError=error;
     if(!previous&&recovery&&result.blank&&rejectedPost(error,recovery.operation)){
      if(recovery.operation===mobileRowPost)mobileRejection=receipt(mobileRowPost);
      else{record.steps[name].rejected401=receipt(recovery.operation);await persist();}
     }
    }
    // A write response alone never establishes success or absence. Preserve its
    // diagnostic cause in memory while reconciliation remains authoritative.
    try{result=await inspect();}catch(readError){
     if(writeError===undefined)throw readError;
     throw new EnrollmentWorkflowError(readError instanceof EnrollmentWorkflowError?readError.reason:'uncertain write requires reconciliation',{step:name,cause:new AggregateError([writeError,readError],'Write and reconciliation failed')});
    }
    if(!result.found){
     if(mobileRejection&&result.blank){record.steps[name].rejected401=mobileRejection;await persist();}
     throw new EnrollmentWorkflowError('uncertain write requires reconciliation',{step:name,...(writeError===undefined?{}:{cause:writeError})});
    }
    record.steps[name]={state:'verified',value:result.value};await persist();return result.value;
   };
   const findEnrollment=async()=>{
    const knownId=record.enrollmentId??record.steps.enrollment?.value??entry?.enrollmentId;
    if(internal.findEnrollment)return internal.findEnrollment({knownId,context,writeAttempted:Object.keys(record.steps).length>0});
    if(standaloneExit){await inspectStandaloneExit();return {found:true,value:entry.enrollmentId};}
    const list=await enrollments(api,input.clientId,{enrollmentSession,writeAttempted:Object.keys(record.steps).length>0}),matching=list.filter(e=>e.enrollmentProvider===context.providerId&&e.type===context.type&&restDate(e.projectStartDate)===restDate(context.entryDate)&&e.isActive!==false);
    const open=matching.filter(e=>e.projectExitDate==null);if(open.length>1&&(!allowConcurrentMemberEnrollments||!knownId))fail('duplicate matching enrollments');
    const found=knownId?matching.filter(e=>e.enrollmentId===knownId):open;
    if(found.length>1)fail('duplicate matching enrollments');
    const id=record.enrollmentId??record.steps.enrollment?.value??entry?.enrollmentId;if(id&&(!found[0]||found[0].enrollmentId!==id))fail('saved enrollment missing or changed');
    return {found:found.length===1,value:found[0]?.enrollmentId};
   };
   let memberSnapshot;
   if(kind==='entry')record.enrollmentId=await step('enrollment',findEnrollment,()=>api.enrollments.createEntryAssessment({body:{clientId:input.clientId,providerId:input.providerId,type:input.type,projectStartDate:input.entryDate}}));
   else {const found=await findEnrollment();if(!found.found)fail('saved enrollment missing');record.enrollmentId=entry.enrollmentId;memberSnapshot=found.snapshot;}
   await persist();
   if(kind==='interim'){
    if(!internal.readReview){requireCurrent();operation.attempted=true;}
    // The GWT helper has its own journal and authoritative reads; it owns uncertain-write reconciliation.
    const review=internal.readReview?await internal.readReview({clientId:input.clientId,enrollmentId:record.enrollmentId},memberSnapshot):
     amendment?await readAmendment():await helpers.createInterimUpdate({clientId:input.clientId,enrollmentId:record.enrollmentId,clientIds:[input.clientId],reviewDate:at});
    if(amendment)verifyAmendment(review.snapshot);
    const matches=review.snapshot.reviews.filter(r=>r.type==='Update'&&restDate(r.reviewDate)===restDate(at)&&r.clientIds.includes(input.clientId));if(matches.length!==1||record.reviewId&&record.reviewId!==matches[0].reviewId)fail('interim did not verify');record.reviewId=matches[0].reviewId;await persist();
   }
   if(kind==='exit'){
    const exit=standaloneExit?await step('exit',inspectStandaloneExit,()=>exitUi.saveExit(exitInput)):await internal.readExit({clientId:input.clientId,enrollmentId:record.enrollmentId},memberSnapshot);
    if(Object.hasOwn(record,'exitSubgroupId')&&record.exitSubgroupId!==exit.exitSubgroupId)fail('exit identity changed');
    record.projectExitDate=exit.projectExitDate;record.exitSubgroupId=exit.exitSubgroupId;await persist();
   }
   for(const end of plan.ends){
    record.endSnapshots??={};
    if(!record.endSnapshots[end.recordsetId]){
     const source=await readCurrent(),rows=source.find(q=>q.virt_field_name===end.parentField)?.sub_assessment_answer_list;
     if(!Array.isArray(rows)||new Set(rows.map(r=>r.recordset_id)).size!==rows.length)fail('ambiguous closure snapshot');
     record.endSnapshots[end.recordsetId]=rows.map(r=>({recordsetId:r.recordset_id,fields:r.sub_assessment_list.filter(q=>!['label','blank'].includes(q.question_type)).map(q=>({virt_field_name:q.virt_field_name,question_type:q.question_type,answer_value:q.answer_value??''}))}));await persist();
    }
    await step('end:'+end.recordsetId,async()=>{
     const source=await readCurrent(),rows=source.find(q=>q.virt_field_name===end.parentField)?.sub_assessment_answer_list??[];
     const found=record.endSnapshots[end.recordsetId].every(before=>{
      const matches=rows.filter(r=>r.recordset_id===before.recordsetId);if(matches.length!==1)return false;
      return before.fields.every(q=>{
       const later=records.flatMap(r=>(r.ends??[]).filter(e=>e.recordsetId===before.recordsetId&&e.endDateField===q.virt_field_name&&r.steps['end:'+e.recordsetId]?.state==='verified'));
       const expected=before.recordsetId===end.recordsetId&&q.virt_field_name===end.endDateField?{...q,answer_value:end.endDate}:later.length?{...q,answer_value:later[0].endDate}:q;
       const fields=matches[0].sub_assessment_list?.filter(c=>c.virt_field_name===q.virt_field_name)??[];
       return fields.length===1&&fields[0].question_type===q.question_type&&sameAnswer(expected,fields[0].answer_value);
      });
     });return {found,value:end.recordsetId};
    },()=>api.subassessments.setEndDate({clientId:input.clientId,assessmentCode:code,effectiveDate:at,parentField:end.parentField,recordsetId:end.recordsetId,endDateField:end.endDateField,endDate:end.endDate}));
   }
   if(!standardAnswers&&plan.scalar.length)await step('scalars',async()=>{
    const source=await readSaved();
    const found=plan.scalar.every(original=>{const q=kind==='entry'?record.correctedScalars?.[original.virt_field_name]??original:original,r=source.find(r=>r.virt_field_name===q.virt_field_name);return r&&r.question_type===q.question_type&&sameAnswer(q,r.answer_value)&&(q.answer_value===''||restDate(r.date_effective)===restDate(at));});
    // Enrollment/review creation or another writer can populate shared questions after
    // initial preflight. Refuse a known collision before journaling this first attempt.
    // Prior attempts remain reconciliation-only, even when only part of a batch saved.
    if(!found&&!record.steps.scalars)assertScalarInsertable(source);
    return {found,value:plan.scalar.map(q=>q.virt_field_name)};
   },()=>api.assessmentsMobile.addAnswer({path:{clientId:input.clientId,assessmentCode:code},query:{dateEffective:at},body:plan.scalar}),undefined,()=>catalog.check(plan.scalar));
   // Race needs the standard endpoint's category text as well as its combination lookup.
   const mandatoryBody=mandatory.map(({expected,...q})=>q);
   const requiredFields=new Set(definition.questions.filter(q=>q.mandatory).map(q=>q.fieldName));
   const explicitStandardBody=[...plan.yesNo,...(plan.race?[plan.race.body]:[]),...plan.standardBody];
   const rowRequiredBody=[...mandatoryBody,...explicitStandardBody.filter(q=>requiredFields.has(q.virt_field_name))];
   const preserved=mandatory.map(({expected,...q})=>({...q,answer_value:expected}));
   const requiredExpected=[...preserved,...[...plan.scalar,...plan.yesNo,...(plan.race?[plan.race.expected]:[])].filter(q=>requiredFields.has(q.virt_field_name))];
   const checkPreserved=(source,expected)=>{
    for(const original of expected){
     const q=kind==='entry'?record.correctedScalars?.[original.virt_field_name]??original:original;
     const row=source.find(r=>r.virt_field_name===q.virt_field_name);
     if(!row||row.question_type!==q.question_type||(row.question_id!=null&&row.question_id!==q.question_id)||
        (row.date_effective!=null&&!(restDate(row.date_effective)<=restDate(at)))||!sameAnswer(q,row.answer_value)){
      fail('required standard assessment answer changed before submission',{code:'STANDARD_ASSESSMENT_ANSWER_CONFLICT',fields:[q.virt_field_name]});
     }
    }
   };
   if(plan.yesNo.length||plan.race||plan.standardBody.length){
    const expected=[...(standardAnswers?plan.scalar:[]),...plan.yesNo,...(plan.race?[plan.race.expected]:[]),...mandatory.map(({expected,...q})=>({...q,answer_value:expected}))];
    const name=standardAnswers&&plan.standardBody.length
     ? (record.standardEntryAnswers?'standardEntryAnswers':'standardAnswers')
     : plan.yesNo.length?'yesno':'raceEthnicity';
    const recovery=kind==='entry'&&name==='standardAnswers'?{operation:standardAnswerPost,verifyBlank:async()=>{
     if(typeof api.enrollments?.getAssessment!=='function')return false;
     const scoped=await observe(await api.enrollments.getAssessment({path,query:{dataCollectionPoint:'entry',providerName:discovered.provider.providerName,enrollmentType:context.type,startDate:context.entryDate}}));
     return blankTargets(scoped,expected,input.clientId)&&blankTargets(await currentResponse(),expected,input.clientId)&&
      blankTargets(await savedResponse(),expected,input.clientId);
    }}:undefined;
    await step(name,async()=>{
     const response=await savedResponse(),source=questions(response);
     const matches=original=>{
      const q=kind==='entry'?record.correctedScalars?.[original.virt_field_name]??original:original;
      const r=source.find(row=>row.virt_field_name===q.virt_field_name);
      return r&&r.question_type===q.question_type&&(r.question_id==null||r.question_id===q.question_id)&&sameAnswer(q,r.answer_value)&&(q.answer_value===''||restDate(r.date_effective)===restDate(at));
     };
     let found=expected.every(matches),blank=Boolean(recovery&&blankTargets(response,expected,input.clientId));
     if(plan.race){
      const stored=await readRaceAnswer(enrollmentSession,api.tenant,raceTarget,at);
      found=raceAnswerMatches(stored,expectedRace,at)&&found;
      blank=blank&&(!stored||restDate(stored.effectiveDate)<restDate(at));
      if(!blank&&!found&&record.steps[name]?.rejected401&&!record.steps[name].observedAnswers){
       record.steps[name].observedAnswers=true;await persist();
      }
     }
     if(standardAnswers&&!found&&!record.steps[name]){
      assertStandardWritable(source);
      checkPreserved(source,preserved);
     }
     const matchedOptional=new Set(plan.scalar.filter(q=>!requiredFields.has(q.virt_field_name)&&matches(q)).map(q=>q.virt_field_name));
     const body=[...explicitStandardBody.filter(q=>!matchedOptional.has(q.virt_field_name)),...mandatoryBody];
     return {found,blank,body,value:expected.map(q=>q.virt_field_name)};
    },({body})=>api.assessments.create({path,query:{dateEffective:at},body}),recovery,({body})=>catalog.check(expected.filter(q=>body.some(cell=>cell.question_id===q.question_id))));
   }
   // Group rows into one creation request. Partial success blocks resubmission until all rows reconcile.
   const writeRows=async(rows,standard)=>{
    if(!rows.length)return {};
    const name=standard?'standardRows':'rows';
    const recovery=!standard&&kind==='entry'?{operation:mobileRowPost,verifyBlank:async()=>{
     if(typeof api.assessmentsMobile?.getAnswers!=='function')return false;
     return emptyRowParents(await savedResponse(),rows,input.clientId)&&emptyRowParents(await currentResponse(),rows,input.clientId)&&
      emptyRowParents(await observe(await api.assessmentsMobile.getAnswers({path})),rows,input.clientId)&&
      emptyRowParents(await currentResponse(),rows,input.clientId);
    }}:undefined;
    return step(name,async()=>{
    const response=await currentResponse(), source=questions(response),matched=Object.create(null),missing=[],matchedIds=new Set();
    for(const row of rows){
     const parent=source.find(q=>q.virt_field_name===row.parentField);if(!Array.isArray(parent?.sub_assessment_answer_list))fail('subassessment read missing');
     const known=record.steps[name]?.value?.[row.key];
     const expected=row.encoded.map(original=>{const q=kind==='entry'?record.correctedRows?.[row.parentField]?.[known]?.[original.virt_field_name]??original:original;const overrides=records.flatMap(r=>(r.ends??[]).filter(e=>e.recordsetId===known&&r.steps['end:'+e.recordsetId]?.state==='verified'&&e.endDateField===q.virt_field_name));if(overrides.length>1)fail('multiple end-date overrides');return overrides.length?{...q,answer_value:overrides[0].endDate}:q;});
     const candidates=parent.sub_assessment_answer_list.filter(r=>(!known||r.recordset_id===known)&&expected.every(q=>{const fields=r.sub_assessment_list?.filter(c=>c.virt_field_name===q.virt_field_name)??[];return fields.length===0&&q.answer_value===''&&(standard||record.correctedRows?.[row.parentField]?.[known]?.[q.virt_field_name])||fields.length===1&&fields[0].question_type===q.question_type&&sameAnswer(q,fields[0].answer_value);}));
     if(candidates.length>1)fail('duplicate matching subassessment rows');if(candidates.length){if(!positive(candidates[0].recordset_id)||matchedIds.has(candidates[0].recordset_id))fail('invalid or reused subassessment ID');matchedIds.add(candidates[0].recordset_id);matched[row.key]=candidates[0].recordset_id;}else missing.push(row);
    }
    if(standard&&requiredExpected.length){
     const saved=await readSaved();
     checkPreserved(saved,preserved);
     if(!missing.length||!record.steps[name])checkPreserved(saved,requiredExpected);
    }
    return {found:missing.length===0,value:matched,missing,blank:Boolean(recovery&&emptyRowParents(response,rows,input.clientId))};
   },({missing})=>{
    const grouped=new Map();for(const row of missing){let parent=grouped.get(row.parentField);if(!parent){parent={question_id:row.questionId,question_type:'sub_assessment',virt_field_name:row.parentField,answer_value:'',subAssessmentQuestionAnswers:[]};grouped.set(row.parentField,parent);}parent.subAssessmentQuestionAnswers.push(standard?row.body:{recordset_id:0,isDeleted:false,subAssessments:row.encoded});}
    if(standard){
     const body=[...rowRequiredBody,...grouped.values()];
     return api.assessments.create({path:{clientId:input.clientId,assessmentCode:code},query:{dateEffective:at},body});
    }
    return api.assessmentsMobile.addAnswer({path:{clientId:input.clientId,assessmentCode:code},query:{dateEffective:at},body:[...grouped.values()]});
   },recovery,({missing})=>catalog.check([...missing.flatMap(row=>row.encoded),...(standard?requiredExpected:[])]));
   };
   if(plan.rows.length)record.rows={...record.rows,...await writeRows(mobileRows,false),...await writeRows(plan.rows.filter(r=>r.body),true)};
   // DOB owns its own durable attempt journal. Run last so later assessment writes
   // do not invalidate its preservation check during recovery of an unfinished step.
   if(hasBirthDate){
    let result;
    if(record.steps.birthDate?.state==='verified'){
     result=await verifyKnownBirthDate(record.steps.birthDate);
    }else if(plan.dateOfBirth!==undefined){
     requireCurrent();operation.attempted=true;result=await birthDates.update({...dobContext,key:'enrollment-dob:'+hash({key:input.key,kind,clientId:input.clientId}),dateOfBirth:plan.dateOfBirth,effectiveDate:at,...historicalDobEvidence(),...(kind==='entry'?{entry:{enrollmentId:record.enrollmentId,assessmentName:discovered.entry.assessment.name},...(birthDates.historicalEntryBackfill?{entryTarget:{providerId:context.providerId,type:context.type}}:{})}:{})});
    }else result=await birthDates.verify({...dobContext,dateOfBirth:carriedBirthDate.dateOfBirth,effectiveDate:carriedBirthDate.effectiveDate,allowLater:true});
    const laterEffectiveDate=result.laterEffectiveDate??record.steps.birthDate?.laterEffectiveDate;
    const historicalEffectiveDate=result.historicalEffectiveDate??record.steps.birthDate?.historicalEffectiveDate;
    record.steps.birthDate={state:'verified',...(laterEffectiveDate?{laterEffectiveDate}:{}),...(historicalEffectiveDate?{historicalEffectiveDate}:{}),value:{clientId:input.clientId,dateOfBirth:result.dateOfBirth,effectiveDate:result.effectiveDate}};await persist();
   }
   record.stage='verified';await persist();
   return {key:input.key,outcome:wasVerified?'already-present':'verified',...(record.legacyEntrySchemaHash?{legacyEntrySchemaVerified:true}:{}),clientId:input.clientId,enrollmentId:record.enrollmentId,...(record.reviewId?{reviewId:record.reviewId}:{}),...(record.projectExitDate?{projectExitDate:record.projectExitDate,exitSubgroupId:record.exitSubgroupId}:{}),assessmentCode:code,recordsetIds:structuredClone(record.rows),effectiveDate:at,...(record.steps.birthDate?{birthDate:structuredClone(record.steps.birthDate.value)}:{})};
  }).catch(async error=>{
   if(refreshOnDrift)await refreshOnDrift(error);
   throw error;
  });
 };
 const householdScope=headClientId=>JSON.stringify([tenantScope,'household-enrollment-workflow',headClientId]);
 const memberKey=(key,clientId)=>'household:'+hash({key,clientId});
 const withClients=(ids,work,index=0)=>index===ids.length?work():store.withLock(scope(ids[index]),()=>withClients(ids,work,index+1));
 const adopt=async(household,raw)=>{
  if(household&&raw&&Object.hasOwn(raw,'headEnrollmentId')){
   fields(raw,['key','headClientId','headEnrollmentId']);key(raw.key);
   const found=await discoverHouseholdEnrollment({headClientId:raw.headClientId,headEnrollmentId:raw.headEnrollmentId});
   raw={key:raw.key,headClientId:found.headClientId,householdId:found.householdId,members:found.members};
  }
  fields(raw,household?['key','householdId','headClientId','members','prepareStandaloneHead']:['key','clientId','enrollmentId']);
  const input=structuredClone(raw);key(input.key);
  const standalone=household&&input.prepareStandaloneHead===true;
  if(input.prepareStandaloneHead!==undefined&&!standalone)fail('invalid standalone household preparation',{code:'STANDALONE_HEAD_PREPARATION_CONFLICT'});
  if(typeof enrollmentSession?.readEnrollment!=='function')fail('authoritative enrollment session required for adoption');
  const targets=household?input.members:[{clientId:input.clientId,enrollmentId:input.enrollmentId}];
  if(!Array.isArray(targets)||!targets.length)fail('explicit enrollment targets required');
  for(const target of targets){fields(target,['clientId','enrollmentId']);if(!positive(target.clientId)||!positive(target.enrollmentId))fail('explicit enrollment targets required');}
  targets.sort((a,b)=>a.clientId-b.clientId);const ids=targets.map(t=>t.clientId);
  if(new Set(ids).size!==ids.length||new Set(targets.map(t=>t.enrollmentId)).size!==targets.length)fail('duplicate adoption targets');
  if(household&&(!positive(input.householdId)||!positive(input.headClientId)||!ids.includes(input.headClientId)))fail('household, original head and complete enrollment cohort required');
  if(standalone&&targets.length!==1)fail('standalone household preparation requires only the head enrollment',{code:'STANDALONE_HEAD_PREPARATION_CONFLICT'});
  const owner=hash({adoption:true,input}),intentHash=hash(input);
  return withClients(ids,async()=>{
   const locked=household?work=>store.withLock(householdScope(input.headClientId),work):work=>work();
   return locked(async()=>{
    const groups=household?await store.read(householdScope(input.headClientId)):[];
    if(!Array.isArray(groups)||groups.some(r=>r.stage!=='verified'&&r.key!==input.key))fail('another unfinished household workflow must be reconciled first');
    const groupMatches=groups.filter(r=>r.key===input.key);if(groupMatches.length>1)fail('duplicate household journal keys');let group=groupMatches[0];
    if(group&&(!group.adopted||group.intentHash!==intentHash))fail('adoption key conflicts with previous intent');
    const journals=new Map(),prior=new Map(),originalHeadEntries=new Map();
    for(const target of targets){
     const reservations=await store.withLock(reservationScope(target.clientId),()=>store.read(reservationScope(target.clientId)));
     if(!Array.isArray(reservations)||reservations.some(r=>r.stage!=='verified'&&r.owner!==owner))fail('unfinished household workflow must be reconciled first');
     const records=await store.read(scope(target.clientId)),member=household?memberKey(input.key,target.clientId):input.key;
     if(!Array.isArray(records)||records.some(r=>r.version!==1||!object(r.steps)))fail('invalid workflow journal');
     if(records.some(r=>r.stage!=='verified'&&!(r.kind==='correction'&&r.stage==='rejected')&&r.key!==member))fail('another unfinished workflow must be reconciled first');
     const previousEntries=records.filter(r=>r.kind==='entry'&&r.enrollmentId===target.enrollmentId&&r.key!==member);
     if(previousEntries.length){
      const original=previousEntries[0];
      if(!household||target.clientId!==input.headClientId||previousEntries.length!==1||original.key!==input.key||original.stage!=='verified')fail('enrollment already journaled; use its existing entry key');
      originalHeadEntries.set(target.clientId,original);
     }
     const matches=records.filter(r=>r.key===member);if(matches.length>1)fail('duplicate journal keys');
     if(matches[0]&&(!matches[0].adopted||matches[0].intentHash!==intentHash))fail('adoption key conflicts with previous intent');
     journals.set(target.clientId,records);prior.set(target.clientId,matches[0]);
    }
    const snapshots=[];
    for(const target of targets){
     const s=await enrollmentSession.readEnrollment(target);
     if(s?.source!=='gwt-rpc'||s.tenant!==api.tenant||s.clientId!==target.clientId||s.enrollmentId!==target.enrollmentId||!positive(s.providerId)||!entryExitTypes.includes(s.enrollmentType)||!Number.isFinite(restDate(s.projectStartDate)))fail('adoption enrollment context mismatch');
     if(!Array.isArray(s.members)||canonical([...s.members].sort((a,b)=>a.clientId-b.clientId))!==canonical(targets))fail(household?'adoption requires the complete linked enrollment cohort':'linked household enrollment requires adoptHouseholdEnrollment');
     const exits=s.exits?.filter(e=>e.clientId===target.clientId&&e.enrollmentId===target.enrollmentId);
     if(exits?.length!==1||exits[0].projectExitDate!==null&&!Number.isFinite(restDate(exits[0].projectExitDate)))fail('authoritative adoption exit date required');
     const start=restDate(s.projectStartDate),end=exits[0].projectExitDate===null?Infinity:restDate(exits[0].projectExitDate);if(end<start)fail('adoption exit precedes entry');
     const original=originalHeadEntries.get(target.clientId);
     if(original&&(original.context?.clientId!==target.clientId||original.context.providerId!==s.providerId||original.context.type!==s.enrollmentType||restDate(original.context.entryDate)!==start))fail('the original individual enrollment changed',{code:'STANDALONE_HEAD_PREPARATION_CONFLICT'});
     if(standalone&&(s.grouped!==false||s.groupId!=null||(s.householdId!=null&&s.householdId!==input.householdId)||end!==Infinity))fail('an open standalone head enrollment is required',{code:'STANDALONE_HEAD_PREPARATION_CONFLICT'});
     snapshots.push({target,s,start,end});
    }
    const head=snapshots.find(r=>r.target.clientId===(household?input.headClientId:input.clientId));
    if(snapshots.some(r=>r.s.providerId!==head.s.providerId||r.s.enrollmentType!==head.s.enrollmentType||r.start<head.start||r.end>head.end))fail('invalid enrollment data: adopted members require matching program and head coverage');
    const native=household&&!standalone&&snapshots.some(r=>r.s.householdId!==undefined);
    if(native){
     if(snapshots.some(r=>r.s.householdId!==input.householdId))fail('adoption household differs from enrollment association',{code:'ADOPTION_ENROLLMENT_HOUSEHOLD_MISMATCH'});
     if(!validGroupId(head.s.groupId)||snapshots.some(r=>r.s.groupId!==head.s.groupId||r.s.grouped===false)||group?.context.groupId!==undefined&&group.context.groupId!==head.s.groupId)fail('adoption enrollment group changed',{code:'ADOPTION_ENROLLMENT_GROUP_MISMATCH'});
    }
    if(household&&!native){
     if(typeof api.households?.get!=='function')fail('household, original head and complete enrollment cohort required');
     const found=toItems(await api.households.get({path:{householdId:input.householdId}}));
     if(found.length!==1||found[0].householdId!==input.householdId||found[0].isActive===false||!Array.isArray(found[0].clients))fail('active household required for adoption');
     const members=found[0].clients,heads=members.filter(m=>m.headofhouseholdStatus&&m.isActive!==false&&!m.dateLeft);
     if(heads.length!==1||heads[0].clientId!==input.headClientId)fail('adoption household head mismatch');
     for(const r of snapshots){const membersForClient=members.filter(m=>m.clientId===r.target.clientId);if(membersForClient.length!==1||membersForClient[0].isActive===false||membersForClient[0].dateLeft||!Number.isFinite(restDate(membersForClient[0].dateJoined))||restDate(membersForClient[0].dateJoined)>r.start||!Array.isArray(r.s.householdClientIds)||ids.some(id=>!r.s.householdClientIds.includes(id)))fail('adoption household membership mismatch');}
    }
    const prepared=[];
    let identifiedHead=false,hasBlankMember=false;
    for(const r of snapshots){
     const context={clientId:r.target.clientId,providerId:r.s.providerId,type:r.s.enrollmentType,entryDate:new Date(r.start).toISOString()};
     const existing=prior.get(r.target.clientId);
     // A pending adoption already chose a mode for members it has yet to journal.
     const pins=group?.memberRevisions;
     const legacy=existing?!existing.formSnapshot:pins!==undefined&&!pins[r.target.clientId];
     const discovered=await discover(context,false,{legacy}),schemaHash=journalSchema(discovered);
     if(!existing&&pins?.[r.target.clientId]&&pins[r.target.clientId]!==discovered.schemaRevision){
      if(!discovered.schemaRevision)fail('durable discovery required to resume household adoption',{code:'FORM_REVISION_UNAVAILABLE'});
      changed(discovered);
     }
     const headQuestion=discovered.entry.definition.questions.find(q=>q.fieldName==='HUD_RELATIONTOHOH');
     if((native||standalone)&&!headQuestion&&group?.stage!=='verified')fail('household adoption requires original entry head relationship evidence',{code:'ADOPTION_HEAD_EVIDENCE_REQUIRED'});
     if(headQuestion){
      const self=headQuestion.options.filter(o=>o.code==='RELATIONHOH_SELF');
      const path={clientId:r.target.clientId,assessmentCode:discovered.entry.assessment.code};
      const scoped=allowConcurrentMemberEnrollments||standalone;
      if(scoped&&typeof api.enrollments?.getAssessment!=='function')fail('Scoped Entry role reader required',{code:'CONCURRENT_ENTRY_ROLE_UNAVAILABLE'});
      const answers=questions(scoped
       ? await api.enrollments.getAssessment({path,query:{dataCollectionPoint:'entry',providerName:discovered.provider.providerName,enrollmentType:context.type,startDate:context.entryDate}})
       : await api.assessments.get({path,query:{dateEffective:context.entryDate}}));
      const relationship=answers.find(q=>q.virt_field_name==='HUD_RELATIONTOHOH'),answer=relationship?.answer_value;
      const isHead=r.target.clientId===head.target.clientId;
      const identified=relationship?.question_id===headQuestion.questionId&&relationship.question_type==='lookup'&&
       answers.filter(row=>row.question_id===headQuestion.questionId).length===1;
      if(native&&(relationship?.question_id!=null&&!identified||
         relationship?.client_id!=null&&relationship.client_id!==r.target.clientId||
         relationship?.date_effective!=null&&!(restDate(relationship.date_effective)<=r.start)))
       fail('adoption requires the original enrollment head relationship');
      const blankMember=native&&!isHead&&r.end===Infinity&&identified&&(answer===null||answer==='')&&
       [relationship.answer_value_text,relationship.answer_value_code].every(value=>value==null||value==='');
      if(scoped){
       const clientMatches=relationship?.client_id===r.target.clientId;
       const effective=restDate(relationship?.date_effective);
       if(!identified||!(clientMatches||blankMember&&relationship.client_id===null)||
          !(Number.isFinite(effective)&&effective<=r.start||blankMember&&relationship.date_effective===null))
        fail('adoption requires the original enrollment head relationship');
      }
      if(self.length!==1||!blankMember&&(!headQuestion.options.some(o=>String(o.id)===String(answer))||(String(answer)===String(self[0].id))!==isHead))fail('adoption requires the original enrollment head relationship');
      if(isHead)identifiedHead=identified;
      if(blankMember)hasBlankMember=true;
     }
     if(existing&&(existing.enrollmentId!==r.target.enrollmentId||canonical(existing.context)!==canonical(context)||existing.schemaHash!==schemaHash))fail('adopted enrollment identity or configuration changed');
     prepared.push(existing??{version:1,key:household?memberKey(input.key,r.target.clientId):input.key,kind:'entry',adopted:true,intentHash,schemaHash,...(discovered.schemaRevision?{formSnapshot:discovered}:{catalogSnapshot:discovered}),context,enrollmentId:r.target.enrollmentId,assessmentCode:discovered.entry.assessment.code,stage:'verified',steps:{enrollment:{state:'verified',value:r.target.enrollmentId}},rows:{},ends:[]});
    }
    if(hasBlankMember&&!identifiedHead)fail('adoption requires the original enrollment head relationship');
    const wasVerified=household?group?.stage==='verified':prior.get(input.clientId)?.stage==='verified';
    const results=prepared.map(r=>({key:r.key,outcome:wasVerified?'already-present':'verified',clientId:r.context.clientId,enrollmentId:r.enrollmentId,assessmentCode:r.assessmentCode,effectiveDate:r.context.entryDate,recordsetIds:structuredClone(r.rows)}));
    if(household){
     if(!group){
      const memberRevisions={};
      for(const member of prepared){
       if(member.formSnapshot?.schemaRevision)memberRevisions[member.context.clientId]=member.formSnapshot.schemaRevision;
      }
      group={version:1,key:input.key,kind:'entry',adopted:true,intentHash,context:{householdId:input.householdId,headClientId:input.headClientId,providerId:head.s.providerId,type:head.s.enrollmentType,entryDate:new Date(head.start).toISOString(),...(standalone?{preparedStandaloneHead:true}:{})},clientIds:ids,stage:'pending',members:{},memberRevisions,attached:!standalone};
      groups.push(group);
     }
     if(native){group.context.groupId=head.s.groupId;group.context.householdSource='native-enrollment';}
     await store.write(householdScope(input.headClientId),structuredClone(groups));
     for(const clientId of ids)await store.withLock(reservationScope(clientId),()=>store.write(reservationScope(clientId),[{owner,stage:'pending'}]));
    }
    for(const r of prepared){if(!prior.get(r.context.clientId))journals.get(r.context.clientId).push(r);await store.write(scope(r.context.clientId),structuredClone(journals.get(r.context.clientId)));}
    if(household){group.members=Object.fromEntries(results.map(r=>[r.clientId,r]));group.stage='verified';await store.write(householdScope(input.headClientId),structuredClone(groups));for(const clientId of ids)await store.withLock(reservationScope(clientId),()=>store.write(reservationScope(clientId),[{owner,stage:'verified'}]));return {key:input.key,outcome:wasVerified?'already-present':'verified',householdId:input.householdId,...(native?{groupId:head.s.groupId,householdSource:'native-enrollment'}:{}),headClientId:input.headClientId,members:results};}
    return results[0];
   });
  });
 };
 const householdRun=async(kind,raw,operation={attempted:false})=>{
  if(typeof enrollmentSession?.readEnrollment!=='function'||['entry','addition'].includes(kind)&&(typeof helpers.addHouseholdMembers!=='function'||typeof api.households?.get!=='function'))fail('household API and authoritative enrollment session required');
  fields(raw,kind==='addition'?['key','enrollmentKey','headClientId','entryDate','members']:kind==='entry'?['key','householdId','headClientId','providerId','type','entryDate','members']:['key','enrollmentKey','headClientId',kind==='exit'?'exitDate':'reviewDate','members',...(kind==='exit'?['destination','reasonForLeaving','destinationDetails','reasonForLeavingOther']:[])]);
  const input=structuredClone(raw);key(input.key);
  if(kind==='exit'&&(typeof exitUi?.saveExit!=='function'||typeof exitUi?.validateExit!=='function'||typeof input.destination!=='string'||!input.destination.trim()||typeof input.reasonForLeaving!=='string'||!input.reasonForLeaving.trim()))fail('exit UI, destination and reason for leaving required');
  const details=kind==='exit'?expectedExitDetails(input):null;
  if(kind==='exit'&&(details.destinationDetails||details.reasonForLeavingOther)&&typeof exitUi.readExitDetails!=='function')fail('authoritative exit details reader required');
  if(!positive(input.headClientId)||!Array.isArray(input.members)||input.members.length<(kind==='entry'?2:1))fail('head and household members required');
  for(const member of input.members){fields(member,['clientId','assessment',...(kind==='interim'?['amendReview']:[])]);if(!positive(member.clientId)||!object(member.assessment))fail('member client and assessment required');}
  const amending=kind==='interim'&&input.members.some(m=>m.amendReview!==undefined);
  if(amending&&input.members.some(m=>!object(m.amendReview)))fail('amendment requires every selected review',{code:'INTERIM_TARGET_CHANGED'});
  input.members.sort((a,b)=>a.clientId-b.clientId);const ids=input.members.map(m=>m.clientId);
  if(new Set(ids).size!==ids.length||kind==='entry'&&!ids.includes(input.headClientId))fail('unique members including head required');
  if(kind==='entry'){if(!positive(input.householdId)||!positive(input.providerId)||!entryExitTypes.includes(input.type))fail('household, program and supported Entry/Exit type required');input.entryDate=date(input.entryDate);}
  else{key(input.enrollmentKey);if(kind==='addition')input.entryDate=date(input.entryDate);else if(kind==='exit')input.exitDate=date(input.exitDate);else input.reviewDate=date(input.reviewDate);}
  // Read the cohort under its journal lock, then acquire all client locks in order.
  // Recheck under both locks so concurrent membership growth cannot escape protection.
  operation.attempted=true;
  const prior=await store.withLock(householdScope(input.headClientId),()=>store.read(householdScope(input.headClientId)));
  if(!Array.isArray(prior))fail('invalid household journal');
  operation.attempted=prior.some(r=>r.key===input.key);
  const lockedIds=[...new Set([input.headClientId,...ids,...prior.flatMap(r=>r.clientIds??[])])].sort((a,b)=>a-b);
  return withClients(lockedIds,()=>store.withLock(householdScope(input.headClientId),async()=>{
   const records=await store.read(householdScope(input.headClientId));
   if(!Array.isArray(records)||records.some(r=>r.version!==1||!['entry','addition','interim','exit'].includes(r.kind)))fail('invalid household journal');
   if(records.some(r=>r.clientIds.some(id=>!lockedIds.includes(id))))fail('household membership changed while acquiring locks; retry');
   if(records.some(r=>r.stage!=='verified'&&r.key!==input.key))fail('another unfinished household workflow must be reconciled first');
   const matches=records.filter(r=>r.key===input.key);if(matches.length>1)fail('duplicate household journal keys');let record=matches[0];
   const intentHash=hash({kind,input}),owner=hash({headClientId:input.headClientId,key:input.key});
   if(record&&record.intentHash!==intentHash)fail('household key conflicts with previous intent');
   const entry=kind!=='entry'?records.find(r=>r.kind==='entry'&&r.key===input.enrollmentKey&&r.stage==='verified'):null;
   if(kind!=='entry'&&!entry)fail('verified household entry required');
   const awaitingFirstMember=entry?.context.preparedStandaloneHead===true&&entry.context.groupId===undefined;
   if(awaitingFirstMember&&kind!=='addition')fail('first household member must be attached before using the group',{code:'STANDALONE_HEAD_PREPARATION_CONFLICT'});
   const base=entry??record;
   const catalog={};
   for(const group of [base,...records.filter(r=>r.kind==='addition'&&r.stage==='verified'&&r.enrollmentKey===(entry?.key??input.key))].filter(Boolean)){
    for(const clientId of group.clientIds){if(catalog[clientId])fail('duplicate household member enrollment');catalog[clientId]={...group.members[clientId],entryDate:group.members[clientId]?.effectiveDate??group.context.entryDate,entryKey:group.key};}
   }
   if(kind==='addition'){
    if(typeof memberEntryDatePort?.validateMemberEntryDatePlan!=='function'||typeof memberEntryDatePort?.validateMemberEntryDate!=='function'||typeof memberEntryDatePort?.saveMemberEntryDate!=='function')fail('member entry date port required');
    if(ids.some(id=>catalog[id]&&catalog[id].entryKey!==input.key)||ids.includes(input.headClientId))fail('addition requires new household members');
    if(restDate(input.entryDate)<=restDate(entry.context.entryDate))fail('additional member entry must follow original entry');
   }else if(kind!=='entry'&&ids.some(id=>!catalog[id]))fail('verified household entry with identical members required; unknown selected member');
   const cohortIds=[...new Set([...Object.keys(catalog).map(Number),...ids])].sort((a,b)=>a-b);
   const context=kind==='entry'?{householdId:input.householdId,headClientId:input.headClientId,providerId:input.providerId,type:input.type,entryDate:input.entryDate}:kind==='addition'?{...entry.context,entryDate:input.entryDate}:entry.context;
   if(kind==='addition'){
    try{await memberEntryDatePort.validateMemberEntryDatePlan({providerId:context.providerId,type:context.type,entryDate:input.entryDate,memberClientIds:[...ids],cohortClientIds:[...cohortIds]});}
    catch(cause){throw new EnrollmentWorkflowError('member entry date plan rejected',{code:cause instanceof MemberEntryDateInputError?cause.code:'MEMBER_ENTRY_DATE_PREFLIGHT_FAILED',step:'member-entry-date-preflight',...(Array.isArray(cause?.fields)&&cause.fields.every(f=>typeof f==='string')?{fields:cause.fields}:{}),cause});}
   }
   if(!['entry','addition'].includes(kind)&&ids.some(id=>restDate(input.exitDate??input.reviewDate)<restDate(catalog[id].entryDate)))fail('review precedes entry');
   let nativeGroupId,anchorSnapshot;
   if(kind!=='entry'){
    const anchor=await enrollmentSession.readEnrollment({clientId:input.headClientId,enrollmentId:catalog[input.headClientId]?.enrollmentId});
    anchorSnapshot=anchor;
    const stillStandalone=awaitingFirstMember&&anchor?.grouped===false&&anchor.groupId==null&&(anchor.householdId==null||anchor.householdId===context.householdId);
    if(!stillStandalone&&((kind==='addition'&&requireNativeHouseholdForAddition)||anchor?.householdId!==undefined||entry.context.groupId!==undefined||record?.context.groupId!==undefined)){
     if(!positive(anchor?.householdId)||anchor.householdId!==context.householdId||!validGroupId(anchor?.groupId)||anchor.grouped===false||entry.context.groupId!==undefined&&entry.context.groupId!==anchor.groupId||record?.context.groupId!==undefined&&record.context.groupId!==anchor.groupId)fail('native enrollment household or group changed',{code:'HOUSEHOLD_NATIVE_LINK_CHANGED'});
     nativeGroupId=anchor.groupId;
    }
   }
   if(kind==='addition'||nativeGroupId===undefined){
    if(typeof api.households?.get!=='function')fail('household API and authoritative enrollment session required');
    const household=toItems(await api.households.get({path:{householdId:context.householdId}}));
    if(household.length!==1||household[0].householdId!==context.householdId||household[0].isActive===false||!Array.isArray(household[0].clients))fail('active household required');
    const people=activeMembershipsOnly?household[0].clients.filter(p=>p?.isActive!==false):household[0].clients;
    if(new Set(people.map(p=>p.clientId)).size!==people.length){
     const requested=ids.map(clientId=>({clientId,dateJoined:catalog[clientId]?.entryDate??context.entryDate}));
     // A native date-only rejoin can read back later than an Entry on that day.
     // Only admit the earlier Entry when a prior interval and the native join are known.
     const additionDate = restDate(context.entryDate);
     const requestedDate = new Date(additionDate).toISOString();
     const membershipScope = JSON.stringify([tenantScope, 'household-management']);
     const membershipRecords = kind === 'addition'
      ? await store.withLock(membershipScope, () => store.read(membershipScope)) : [];
     const clients = kind !== 'addition' ? people : people.map(person => {
      if (!ids.includes(person.clientId) || person.dateLeft || person.isActive !== true) return person;
      const joined = restDate(person.dateJoined);
      if (!Number.isFinite(joined) || joined <= additionDate ||
       !isNativeRejoinDate(membershipRecords, context.householdId, person.clientId, new Date(joined).toISOString(), requestedDate,
        () => householdSnapshot(household[0], false).members)) return person;
      const hadEarlierMembership = people.some(prior =>
       prior.clientId === person.clientId && prior.isActive === true && prior.dateLeft && restDate(prior.dateLeft) < additionDate
      );
      return hadEarlierMembership ? {...person, dateJoined: context.entryDate} : person;
     });
     if(!coveredHousehold({...household[0],clients},input.headClientId,requested,undefined,{activeMembershipsOnly,matchRelationships:false}))fail('member is not active in household at entry');
    }else{
     const heads=people.filter(p=>p.headofhouseholdStatus&&p.isActive!==false&&!p.dateLeft);
     if(heads.length===0)fail('invalid enrollment data: household has no active head of household');
     if(heads.length!==1||heads[0].clientId!==input.headClientId)fail('household head mismatch; head changes are a red flag and require separate retroactive correction or a fresh enrollment');
     for(const clientId of ids){const p=people.find(p=>p.clientId===clientId);if(!p||p.isActive===false||p.dateLeft||!Number.isFinite(restDate(p.dateJoined))||restDate(p.dateJoined)>restDate(catalog[clientId]?.entryDate??context.entryDate))fail('member is not active in household at entry');}
    }
   }
   for(const clientId of cohortIds){const reservations=await store.withLock(reservationScope(clientId),()=>store.read(reservationScope(clientId)));if(!Array.isArray(reservations)||reservations.some(r=>r.stage!=='verified'&&r.owner!==owner))fail('unfinished household workflow must be reconciled first');}
   const validateSnapshot=(snapshot,target,{partial=false}={})=>{
    if(snapshot?.source!=='gwt-rpc'||snapshot.tenant!==api.tenant||snapshot.clientId!==target.clientId||snapshot.enrollmentId!==target.enrollmentId||snapshot.providerId!==context.providerId||snapshot.enrollmentType!==context.type||restDate(snapshot.projectStartDate)!==restDate(catalog[target.clientId]?.entryDate??context.entryDate))fail('household enrollment context mismatch');
    const members=snapshot.members;
    if(Array.isArray(members)&&!members.some(m=>m.clientId===input.headClientId))fail('invalid enrollment data: enrollment has no head of household');
    if(!Array.isArray(members)||members.some(m=>!positive(m.clientId)||!positive(m.enrollmentId))||new Set(members.map(m=>m.clientId)).size!==members.length||new Set(members.map(m=>m.enrollmentId)).size!==members.length||!members.some(m=>m.clientId===target.clientId&&m.enrollmentId===target.enrollmentId))fail('invalid household enrollment members');
    const actual=members.map(m=>m.clientId).sort((a,b)=>a-b);
    if(partial?actual.some(id=>!cohortIds.includes(id)):canonical(actual)!==canonical(cohortIds))fail('household enrollment members changed');
    const pinnedGroup=nativeGroupId??context.groupId;
    if(pinnedGroup!==undefined){if(snapshot.householdId!==context.householdId||snapshot.groupId!==pinnedGroup||snapshot.grouped===false)fail('native enrollment household or group changed',{code:'HOUSEHOLD_NATIVE_LINK_CHANGED'});}
    if(nativeGroupId===undefined&&(!Array.isArray(snapshot.householdClientIds)||cohortIds.some(id=>!snapshot.householdClientIds.includes(id))))fail('household members unavailable');
    for(const m of members){const known=record?.members[m.clientId]?.enrollmentId??catalog[m.clientId]?.enrollmentId;if(known&&known!==m.enrollmentId)fail('household enrollment identity changed');}
    return snapshot;
   };
   const readTarget=async(target,options)=>validateSnapshot(await enrollmentSession.readEnrollment(target),target,options);
   const readTargets=async(targets,options)=>{
    if(targets.length>1&&typeof enrollmentSession.readEnrollmentCohort==='function'){
     const snapshots=await enrollmentSession.readEnrollmentCohort(targets);
     if(!Array.isArray(snapshots)||snapshots.length!==targets.length)fail('household enrollment context mismatch');
     return snapshots.map((snapshot,i)=>validateSnapshot(snapshot,targets[i],options));
    }
    const results=[];
    for(const target of targets)results.push(await readTarget(target,options));
    return results;
   };
   // The original head must cover every member's enrollment interval. A household
   // designation alone is insufficient once that person's program enrollment ends.
   const validateHeadCoverage=async(checkProjection=false,initialSnapshot=undefined)=>{
    const enrollmentId=catalog[input.headClientId]?.enrollmentId??record?.members[input.headClientId]?.enrollmentId;
    if(!enrollmentId){if(kind==='entry')return;fail('invalid enrollment data: enrollment has no head of household');}
    const target={clientId:input.headClientId,enrollmentId};
    const opts={partial:!record?.attached&&(kind==='entry'||kind==='addition')};
    const snapshot=initialSnapshot?validateSnapshot(initialSnapshot,target,opts):await readTarget(target,opts);
    if(kind!=='entry'&&Object.keys(catalog).some(id=>!snapshot.members.some(m=>m.clientId===Number(id))))fail('household enrollment members changed');
    const intervals=snapshot.members.map(member=>{
     const exits=snapshot.exits?.filter(e=>e.clientId===member.clientId&&e.enrollmentId===member.enrollmentId);
     if(exits?.length!==1||exits[0].projectExitDate!==null&&!Number.isFinite(restDate(exits[0].projectExitDate)))fail('authoritative head of household exit dates required');
     return {clientId:member.clientId,start:restDate(catalog[member.clientId]?.entryDate??context.entryDate),end:exits[0].projectExitDate===null?Infinity:restDate(exits[0].projectExitDate)};
    });
    const assertCoverage=()=>{
     const head=intervals.find(m=>m.clientId===input.headClientId);
     if(intervals.some(m=>m.start<head.start||m.end>head.end))fail('invalid enrollment data: member enrollment would exist without an enrolled head of household; the original head must remain enrolled through every member exit; reconcile the data or exit all members and create a fresh enrollment');
    };
    assertCoverage();
    if(!checkProjection)return;
    if(kind==='exit')for(const member of intervals)if(ids.includes(member.clientId))member.end=restDate(input.exitDate);
    if(kind==='addition')for(const clientId of ids)if(!intervals.some(m=>m.clientId===clientId))intervals.push({clientId,start:restDate(input.entryDate),end:Infinity});
    if(kind==='exit'||kind==='addition')assertCoverage();
   };
   await validateHeadCoverage(true,anchorSnapshot);
   const runCache={providers:new Map(),clients:new Map(),formResolutions:new Map(),catalogRefreshes:new Map(),dobValidated:new Map(),dobCarried:new Map()};
   const toMember=m=>['entry','addition'].includes(kind)?{key:memberKey(input.key,m.clientId),clientId:m.clientId,providerId:context.providerId,type:context.type,entryDate:context.entryDate,assessment:m.assessment}:{key:memberKey(input.key,m.clientId),enrollmentKey:memberKey(catalog[m.clientId].entryKey,m.clientId),clientId:m.clientId,...(kind==='exit'?{exitDate:input.exitDate}:{reviewDate:input.reviewDate,...(amending?{amendReview:m.amendReview}:{})}),assessment:m.assessment};
   // Validate every member before any record mutation. The same client locks cover
   // preflight and execution, including overlaps with the single-client workflow.
   const memberForms={...record?.memberForms};
   const expectedExits=new Map(ids.map((id,i)=>[id,record?.exitSchemas?.[i]?.exitSchemaHash]));
   const memberEvidence=clientId=>({memberForms:memberForms[clientId],expectedExitHash:expectedExits.get(clientId),expectedRevision:record?.memberRevisions?.[clientId],historicalDobAt:record?.memberDobHistory?.[clientId],historicalDobFrom:record?.memberDobFrom?.[clientId]});
   const entryRoles=new Set();
   const preflight=await mapConcurrent(input.members,4,async member=>{
    const memberOp={attempted:operation.attempted};
    try{
     return await run(kind==='addition'?'entry':kind,toMember(member),{locked:true,owner,operation:memberOp,headClientId:input.headClientId,preflight:true,reviewClients:ids,runCache,captureForms:forms=>{memberForms[member.clientId]=forms;},checkConcurrent:!record?.attachmentAttempted,recordEntryRole:()=>entryRoles.add(member.clientId),...memberEvidence(member.clientId),...(kind==='addition'?{pinSchema:true}:{})});
    }finally{if(memberOp.attempted)operation.attempted=true;}
   });
   const memberDobHistory=Object.fromEntries(input.members.flatMap((member,i)=>preflight[i].historicalDobAt?[[member.clientId,preflight[i].historicalDobAt]]:[]));
   const memberDobFrom=Object.fromEntries(input.members.flatMap((member,i)=>preflight[i].historicalDobFrom?[[member.clientId,preflight[i].historicalDobFrom]]:[]));
   const memberRevisions=Object.fromEntries(input.members.flatMap((member,i)=>preflight[i].schemaRevision?[[member.clientId,preflight[i].schemaRevision]]:[]));
   if(kind==='addition'&&record?.entrySchemas&&canonical(record.entrySchemas)!==canonical(preflight))fail('additional member assessment configuration changed');
   if(kind==='exit'&&record?.exitSchemas&&canonical(record.exitSchemas)!==canonical(preflight))fail('exit assessment configuration changed');
   if(nativeGroupId!==undefined){context.groupId=nativeGroupId;context.householdSource='native-enrollment';entry.context.groupId=nativeGroupId;entry.context.householdSource='native-enrollment';if(record){record.context.groupId=nativeGroupId;record.context.householdSource='native-enrollment';}}
   const wasVerified=record?.stage==='verified';
   if(!record){record={version:1,key:input.key,kind,intentHash,context,...(input.enrollmentKey?{enrollmentKey:input.enrollmentKey}:{}),clientIds:ids,stage:'pending',members:{},memberForms,...(Object.keys(memberRevisions).length?{memberRevisions}:{}),...(kind==='exit'?{exitSchemas:preflight}:kind==='addition'?{entrySchemas:preflight}:{})};records.push(record);}
   record.memberForms=memberForms;
   if(Object.keys(memberDobHistory).length)record.memberDobHistory=memberDobHistory;
   if(Object.keys(memberDobFrom).length)record.memberDobFrom=memberDobFrom;
   const persist=()=>store.write(householdScope(input.headClientId),structuredClone(records));await persist();
   let persistChain=Promise.resolve();
   const saveMemberResult=(clientId,result)=>{
    persistChain=persistChain.then(()=>{record.members[clientId]=result;return persist();});
    return persistChain;
   };
   for(const clientId of cohortIds)await store.withLock(reservationScope(clientId),()=>store.write(reservationScope(clientId),[{owner,stage:'pending'}]));
   const writeAttempted=async()=>{
    if(Object.keys(record.members).length>0||record.attachmentAttempted===true)return true;
    // The head's creation can commit before its result reaches the household journal.
    // Its per-client attempt marker remains authoritative on the next household retry.
    for(const clientId of ids){
     const entries=await store.read(scope(clientId));if(!Array.isArray(entries))fail('invalid workflow journal');
     if(entries.some(r=>r.key===memberKey(input.key,clientId)&&r.steps&&Object.keys(r.steps).length>0))return true;
    }
    return false;
   };
   const findMember=(clientId,prefetchedSnapshot)=>async({knownId,writeAttempted:memberWriteAttempted=false})=>{
    const expected=record.members[clientId]?.enrollmentId??catalog[clientId]?.enrollmentId??knownId;
    if(expected){
     if(knownId&&knownId!==expected)fail('household enrollment identity changed');
     const cached=prefetchedSnapshot?.get(clientId);
     if(cached){prefetchedSnapshot.delete(clientId);return {found:true,value:expected,snapshot:cached};}
     const snapshot=await readTarget({clientId,enrollmentId:expected},{partial:kind==='entry'&&clientId===input.headClientId&&!record.attached});
     return {found:true,value:expected,snapshot};
    }
    if(clientId!==input.headClientId)fail('member enrollment has not been attached');
    const found=(await enrollments(api,clientId,{enrollmentSession,writeAttempted:memberWriteAttempted||await writeAttempted()})).filter(e=>e.enrollmentProvider===context.providerId&&e.type===context.type&&e.isActive&&e.projectExitDate==null&&restDate(e.projectStartDate)===restDate(context.entryDate));
    if(found.length>1)fail('duplicate matching enrollments');
    if(found[0])await readTarget({clientId,enrollmentId:found[0].enrollmentId},{partial:!record.attached});
    return {found:found.length===1,value:found[0]?.enrollmentId};
   };
   const readPreserved=async()=>{
    const result=[];
    for(const clientId of cohortIds.filter(id=>!ids.includes(id))){
     const enrollmentId=catalog[clientId].enrollmentId,snapshot=await readTarget({clientId,enrollmentId},{partial:kind==='addition'&&!record.attached});
     const exits=snapshot.exits?.filter(e=>e.clientId===clientId&&e.enrollmentId===enrollmentId);if(exits?.length!==1)fail('unselected member exit identity missing');
     const exit=exits[0],details=exit.projectExitDate&&typeof exitUi?.readExitDetails==='function'?(exit.exitDetails!==undefined?exit.exitDetails:await exitUi.readExitDetails({clientId,enrollmentId})):null;
     const {exitDetails:_ed,...storedExit}=exit;
     result.push({clientId,enrollmentId,entryDate:snapshot.projectStartDate,exit:storedExit,details,reviews:snapshot.reviews});
    }return result;
   };
   const preserve=async()=>{
    if(wasVerified)return;
    const observed=await readPreserved();if(record.preserved&&canonical(record.preserved)!==canonical(observed))fail('unselected household member changed');
    if(!record.preserved){record.preserved=observed;await persist();}
   };
   if(kind==='exit'||kind==='addition')await preserve();
   const checkIndependentEnrollments=async(memberIds,sameStartDate,targetMembers=[])=>{
    const competingClientIds=[],separate=[];
    for(const clientId of memberIds){
     const existing=await enrollments(api,clientId,{enrollmentSession,writeAttempted:await writeAttempted()});
     const targetId=targetMembers.find(m=>m.clientId===clientId)?.enrollmentId;
     const open=existing.filter(e=>e.enrollmentId!==targetId&&e.enrollmentProvider===context.providerId&&e.type===context.type&&e.isActive&&e.projectExitDate==null);
     if(!allowConcurrentMemberEnrollments){
      if(open.some(e=>!sameStartDate||restDate(e.projectStartDate)===restDate(context.entryDate)))competingClientIds.push(clientId);
      continue;
     }
     if(!open.length)continue;
     const hasRole=entryRoles.has(clientId);
     // The compiled Entry assessment already verified this person's proposed option against Self.
     if(clientId===input.headClientId||!hasRole){
      competingClientIds.push(clientId);
      continue;
     }
     for(const other of open){
      const baseline=await enrollmentSession.readEnrollment({clientId,enrollmentId:other.enrollmentId});
      if(baseline?.source!=='gwt-rpc'||baseline.tenant!==api.tenant||baseline.clientId!==clientId||baseline.enrollmentId!==other.enrollmentId||
         baseline.providerId!==context.providerId||baseline.enrollmentType!==context.type||restDate(baseline.projectStartDate)!==restDate(other.projectStartDate)||
         !baseline.exits?.some(e=>e.clientId===clientId&&e.enrollmentId===other.enrollmentId&&e.projectExitDate===null)||
         !baseline.members?.some(m=>m.clientId===clientId&&m.enrollmentId===other.enrollmentId)){
       fail('Unable to verify the separate enrollment before attachment',{code:'MEMBER_SEPARATE_ENROLLMENT_CHANGED',competingClientIds:[clientId],competingEnrollmentIds:[other.enrollmentId]});
      }
      separate.push({clientId,enrollmentId:other.enrollmentId,entryDate:other.projectStartDate,groupId:baseline.groupId,householdId:baseline.householdId,
       members:baseline.members.map(m=>({clientId:m.clientId,enrollmentId:m.enrollmentId})).sort((a,b)=>a.clientId-b.clientId)});
     }
    }
    if(competingClientIds.length)fail(sameStartDate?'member already has an independent matching enrollment':'additional member already has an independent enrollment',{competingClientIds});
    // Persist the other IDs with the attachment intent so a resumed job cannot adopt one by mistake.
    if(separate.length||record.separateEnrollments)record.separateEnrollments=separate;
   };
   const verifySeparateEnrollments=async snapshot=>{
    for(const other of record.separateEnrollments??[]){
     const target=snapshot.members.find(m=>m.clientId===other.clientId);
     if(!target||target.enrollmentId===other.enrollmentId)fail('attachment did not establish a distinct member enrollment',{code:'MEMBER_ENROLLMENT_ID_CONFLICT',competingClientIds:[other.clientId],competingEnrollmentIds:[other.enrollmentId]});
     if(wasVerified)continue;
     const current=await enrollmentSession.readEnrollment({clientId:other.clientId,enrollmentId:other.enrollmentId});
     const exit=current?.exits?.filter(e=>e.clientId===other.clientId&&e.enrollmentId===other.enrollmentId);
     const membershipChanged=other.members&&(current?.groupId!==other.groupId||current?.householdId!==other.householdId||
      !Array.isArray(current?.members)||canonical(current.members.map(m=>({clientId:m.clientId,enrollmentId:m.enrollmentId})).sort((a,b)=>a.clientId-b.clientId))!==canonical(other.members));
     if(membershipChanged||current?.source!=='gwt-rpc'||current.tenant!==api.tenant||current.clientId!==other.clientId||current.enrollmentId!==other.enrollmentId||current.providerId!==context.providerId||current.enrollmentType!==context.type||restDate(current.projectStartDate)!==restDate(other.entryDate)||exit?.length!==1||exit[0].projectExitDate!==null)fail('the separate member enrollment could not be verified open with its original Entry date',{code:'MEMBER_SEPARATE_ENROLLMENT_CHANGED',competingClientIds:[other.clientId],competingEnrollmentIds:[other.enrollmentId]});
    }
   };
   let finalHeadSnapshot;
   if(kind==='entry'){
    // Before attachment, an independently matching member enrollment is ambiguous.
    // Once any attachment was attempted, only the GWT journal can reconcile it.
    if(!record.attachmentAttempted)await checkIndependentEnrollments(ids.filter(id=>id!==input.headClientId),true);
    const head=input.members.find(m=>m.clientId===input.headClientId);
    const result=await run('entry',toMember(head),{locked:true,owner,operation,headClientId:input.headClientId,runCache,...memberEvidence(head.clientId),findEnrollment:findMember(head.clientId)});record.members[head.clientId]=result;await persist();
    // Reject unexpected members before the attachment helper is allowed to write.
    await readTarget({clientId:head.clientId,enrollmentId:result.enrollmentId},{partial:!record.attached});
    record.attachmentAttempted=true;await persist();
    operation.attempted=true;const attached=await helpers.addHouseholdMembers({clientId:head.clientId,enrollmentId:result.enrollmentId,memberClientIds:ids.filter(id=>id!==head.clientId),householdId:context.householdId});
    const snapshot=validateSnapshot(attached.snapshot,{clientId:head.clientId,enrollmentId:result.enrollmentId});
    await verifySeparateEnrollments(snapshot);
    for(const m of snapshot.members)record.members[m.clientId]??={clientId:m.clientId,enrollmentId:m.enrollmentId};record.attached=true;await persist();
    const otherMembers=input.members.filter(m=>m.clientId!==head.clientId);
    const prefetchedEntry=new Map();
    if(otherMembers.length>1&&typeof enrollmentSession.readEnrollmentCohort==='function'){
     const fetched=await readTargets(otherMembers.map(m=>({clientId:m.clientId,enrollmentId:record.members[m.clientId].enrollmentId})));
     otherMembers.forEach((m,i)=>prefetchedEntry.set(m.clientId,fetched[i]));
    }
    await mapConcurrent(otherMembers,4,async member=>{
     const memberResult=await run('entry',toMember(member),{locked:true,owner,operation,headClientId:input.headClientId,runCache,...memberEvidence(member.clientId),findEnrollment:findMember(member.clientId,prefetchedEntry)});
     await saveMemberResult(member.clientId,memberResult);
    });
   }else if(kind==='addition'){
    if(!record.anchor){
     for(const clientId of Object.keys(catalog).map(Number).sort((a,b)=>a-b)){
      const enrollmentId=catalog[clientId].enrollmentId,snapshot=await readTarget({clientId,enrollmentId},{partial:true});
      const exit=snapshot.exits?.find(e=>e.clientId===clientId&&e.enrollmentId===enrollmentId);
      if(exit?.projectExitDate===null&&restDate(snapshot.projectStartDate)<=restDate(input.entryDate)){record.anchor={clientId,enrollmentId};break;}
     }
     if(!record.anchor)fail('open household enrollment required to add a member');await persist();
    }
    if(!record.attachmentAttempted){
     const target=await readTarget(record.anchor,{partial:true});
     if(allowConcurrentMemberEnrollments&&target.members.some(member=>ids.includes(member.clientId))){
      const competing=target.members.filter(member=>ids.includes(member.clientId));
      fail('The target already includes members before this attachment attempt',{code:'MEMBER_ALREADY_ATTACHED',competingClientIds:competing.map(member=>member.clientId),competingEnrollmentIds:competing.map(member=>member.enrollmentId)});
     }
     await checkIndependentEnrollments(ids,false,target.members);
    }
    record.attachmentAttempted=true;await persist();
    operation.attempted=true;const attached=await helpers.addHouseholdMembers({...record.anchor,memberClientIds:ids,householdId:context.householdId});
    if(awaitingFirstMember){
     const snapshot=attached.snapshot;
     if(snapshot?.householdId!==context.householdId||snapshot.grouped!==true||!validGroupId(snapshot.groupId)||nativeGroupId!==undefined&&nativeGroupId!==snapshot.groupId)fail('the first addition did not establish the expected native household group',{code:'HOUSEHOLD_NATIVE_LINK_CHANGED'});
     nativeGroupId=snapshot.groupId;
     for(const target of [entry.context,context,record.context]){
      target.groupId=nativeGroupId;target.householdSource='native-enrollment';
     }
     entry.attached=true;
    }
    validateSnapshot(attached.snapshot,record.anchor);
    await verifySeparateEnrollments(attached.snapshot);
    for(const clientId of ids){const found=attached.snapshot.members.find(m=>m.clientId===clientId);if(record.members[clientId]?.enrollmentId&&record.members[clientId].enrollmentId!==found.enrollmentId)fail('added enrollment identity changed');record.members[clientId]??={clientId,enrollmentId:found.enrollmentId};}
    record.attached=true;await persist();await preserve();
    record.entryDates??={};record.entryDateInputs??={};
    for(const clientId of ids){
     const target={clientId,enrollmentId:record.members[clientId].enrollmentId},snapshot=await enrollmentSession.readEnrollment(target);
     let writeError;
     const uncertainDate=cause=>new EnrollmentWorkflowError('uncertain member entry date requires reconciliation',{
      step:'memberEntryDate',status:record.entryDateWriteStatus?.[clientId],cause,
     });
     if(restDate(snapshot.projectStartDate)!==restDate(input.entryDate)){
      if(record.entryDates[clientId])throw uncertainDate();
      const cohort=[];
      for(const id of cohortIds){
       const enrollmentId=catalog[id]?.enrollmentId??record.members[id].enrollmentId,current=await enrollmentSession.readEnrollment({clientId:id,enrollmentId});
       const matching=current.exits?.filter(e=>e.clientId===id&&e.enrollmentId===enrollmentId);if(matching?.length!==1)fail('member exit identity missing');
       cohort.push({clientId:id,enrollmentId,entryDate:current.projectStartDate,exit:matching[0]});
      }
      const change={...target,providerId:context.providerId,type:context.type,entryDate:input.entryDate,cohort};
      await memberEntryDatePort.validateMemberEntryDate(change);
      record.entryDates[clientId]='attempted';record.entryDateInputs[clientId]=change;await persist();
      operation.attempted=true;
      try{await memberEntryDatePort.saveMemberEntryDate(change);}
      catch(error){
       writeError=error;
       const {status}=correctionFailureDetails(error);
       if(status!==undefined){(record.entryDateWriteStatus??={})[clientId]=status;await persist();}
      }
     }
     let fresh;
     try{
      if(record.entryDates[clientId]==='attempted'&&record.entryDateInputs[clientId])await memberEntryDatePort.validateMemberEntryDate(record.entryDateInputs[clientId]);
      fresh=await readTarget(target);
     }catch(readError){
      if(writeError)throw uncertainDate(new AggregateError([writeError,readError],'Member entry date write and verification failed'));
      throw readError;
     }
     if(!wasVerified&&fresh.exits?.filter(e=>e.clientId===clientId&&e.enrollmentId===target.enrollmentId&&e.projectExitDate===null).length!==1)fail('new member must remain enrolled');
     await preserve();record.entryDates[clientId]='verified';await persist();
    }
    await mapConcurrent(input.members,4,async member=>{
     const memberResult=await run('entry',toMember(member),{locked:true,owner,operation,headClientId:input.headClientId,runCache,...memberEvidence(member.clientId),findEnrollment:findMember(member.clientId)});
     await saveMemberResult(member.clientId,memberResult);
    });
   }else if(kind==='interim'){
    // Verify all linked enrollments before making the single household review call.
    const existingReviews=[];
    const preReviewSnapshots=await readTargets(ids.map(clientId=>({clientId,enrollmentId:catalog[clientId].enrollmentId})));
    for(let i=0;i<ids.length;i++){
     const clientId=ids[i],snapshot=preReviewSnapshots[i];
     if(!Array.isArray(snapshot.reviews))fail('household reviews unavailable');
     if(snapshot.exits?.some(e=>e.clientId===clientId&&e.projectExitDate&&restDate(e.projectExitDate)<restDate(input.reviewDate)))fail('review follows project exit');
     const matching=snapshot.reviews.filter(r=>r.type==='Update'&&restDate(r.reviewDate)===restDate(input.reviewDate));
     if(matching.length>1||matching.some(r=>!positive(r.reviewId)||!Array.isArray(r.clientIds)||canonical([...r.clientIds].sort((a,b)=>a-b))!==canonical(ids)))fail('existing household review conflict');
     existingReviews.push(matching[0]);
    }
    if(existingReviews.some(Boolean)&&existingReviews.some(r=>!r))fail('partial household review requires reconciliation');
    if(existingReviews[0]&&new Set(existingReviews.map(r=>r.reviewId)).size!==ids.length)fail('duplicate household review IDs');
    const target={clientId:ids[0],enrollmentId:catalog[ids[0]].enrollmentId};
    let createdReviewSnapshot;
    if(amending){
     if(existingReviews.some((r,i)=>!r||r.reviewId!==input.members[i].amendReview.reviewId))fail('existing household review changed',{code:'INTERIM_TARGET_CHANGED'});
    }else{
     operation.attempted=true;const review=await helpers.createInterimUpdate({...target,clientIds:ids,reviewDate:input.reviewDate});createdReviewSnapshot=validateSnapshot(review.snapshot,target);
    }
    const readReview=async(target,providedSnapshot)=>{
     const snapshot=providedSnapshot??await readTarget(target),reviews=snapshot.reviews.filter(r=>r.type==='Update'&&restDate(r.reviewDate)===restDate(input.reviewDate));
     if(reviews.length!==1||!positive(reviews[0].reviewId)||canonical([...reviews[0].clientIds].sort((a,b)=>a-b))!==canonical(ids))fail('household review membership mismatch');
     if(amending&&reviews[0].reviewId!==input.members.find(m=>m.clientId===target.clientId).amendReview.reviewId)fail('existing household review changed',{code:'INTERIM_TARGET_CHANGED'});
     const known=record.members[target.clientId]?.reviewId;if(known&&known!==reviews[0].reviewId)fail('household review identity changed');
     return {snapshot};
    };
    // Pin every member's distinct review ID before writing any member's answers.
    const postReviewByClient=new Map();
    if(createdReviewSnapshot)postReviewByClient.set(target.clientId,createdReviewSnapshot);
    const missingPinIds=ids.filter(cid=>!postReviewByClient.has(cid));
    if(missingPinIds.length){
     const fetched=await readTargets(missingPinIds.map(clientId=>({clientId,enrollmentId:catalog[clientId].enrollmentId})));
     missingPinIds.forEach((cid,i)=>postReviewByClient.set(cid,fetched[i]));
    }
    for(const clientId of ids){const enrollmentId=catalog[clientId].enrollmentId,{snapshot}=await readReview({clientId,enrollmentId},postReviewByClient.get(clientId));record.members[clientId]??={clientId,enrollmentId};record.members[clientId].reviewId=snapshot.reviews.find(r=>r.type==='Update'&&restDate(r.reviewDate)===restDate(input.reviewDate)).reviewId;await persist();}
    if(new Set(ids.map(id=>record.members[id].reviewId)).size!==ids.length)fail('duplicate household review IDs');
    const prefetchedInterim=new Map(postReviewByClient);
    await mapConcurrent(input.members,4,async member=>{
     const memberResult=await run('interim',toMember(member),{locked:true,owner,operation,headClientId:input.headClientId,runCache,...memberEvidence(member.clientId),reviewClients:ids,findEnrollment:findMember(member.clientId,prefetchedInterim),readReview});
     await saveMemberResult(member.clientId,memberResult);
    });
   }else if(kind==='exit'){
    const target={clientId:ids[0],enrollmentId:catalog[ids[0]].enrollmentId};
    const normalizeLabel=value=>typeof value==='string'?value.replace(/\s*\(HUD\)\s*$/,'').trim():value;
    const exitFor=(snapshot,clientId)=>{
      const enrollmentId=catalog[clientId].enrollmentId;
      const matches=snapshot.exits.filter(e=>e.clientId===clientId&&e.enrollmentId===enrollmentId);if(matches.length!==1)fail('exit identity missing');
      const exit=matches[0];
      if(exit.projectExitDate!==null){
       if(restDate(exit.projectExitDate)!==restDate(input.exitDate)||normalizeLabel(exit.destination)!==normalizeLabel(input.destination)||normalizeLabel(exit.reasonForLeaving)!==normalizeLabel(input.reasonForLeaving)||exit.exitSubgroupId===null||exit.exitSubgroupId===undefined)fail('existing exit conflicts with requested exit');
       if(!Array.isArray(exit.clientIds)||!Array.isArray(exit.enrollmentIds)||canonical([...exit.clientIds].sort((a,b)=>a-b))!==canonical(ids)||canonical([...exit.enrollmentIds].sort((a,b)=>a-b))!==canonical(ids.map(id=>catalog[id].enrollmentId).sort((a,b)=>a-b)))fail('exit subgroup membership mismatch');
       if(record.exitSubgroupId!==undefined&&record.exitSubgroupId!==exit.exitSubgroupId)fail('exit subgroup identity changed');
      }else if([exit.destination,exit.reasonForLeaving,exit.exitSubgroupId].some(v=>v!==null))fail('incomplete existing exit metadata');
      return exit;
    };
    const inspectMember=async(clientId,snapshot)=>{
      const enrollmentId=catalog[clientId].enrollmentId;
      if(!Array.isArray(snapshot.reviews)||snapshot.reviews.some(r=>!Number.isFinite(restDate(r.reviewDate))||restDate(r.reviewDate)>restDate(input.exitDate)))fail('exit precedes an existing review');
      if(!Array.isArray(snapshot.exits))fail('authoritative exit read required');
      const exit=exitFor(snapshot,clientId);
      if(exit.projectExitDate!==null&&typeof exitUi.readExitDetails==='function'){
       const storedDetails=exit.exitDetails!==undefined?exit.exitDetails:await exitUi.readExitDetails({clientId,enrollmentId});
       if(canonical(storedDetails)!==canonical(details))fail('stored exit details conflict with requested exit');
      }
      return exit;
    };
    const inspect=async()=>{
     const exits=[];let headSnapshot,targetSnapshot;
     const snapshotsByClient=new Map();
     const snapshots=await readTargets(ids.map(clientId=>({clientId,enrollmentId:catalog[clientId].enrollmentId})));
     for(let i=0;i<ids.length;i++){
      const clientId=ids[i],snapshot=snapshots[i];
      snapshotsByClient.set(clientId,snapshot);
      if(clientId===input.headClientId)headSnapshot=snapshot;
      if(clientId===target.clientId)targetSnapshot=snapshot;
      exits.push(await inspectMember(clientId,snapshot));
     }
     const saved=exits.filter(e=>e.projectExitDate!==null);
     if(saved.length&&new Set(saved.map(e=>e.exitSubgroupId)).size!==1)fail('household exits are not linked');
     return {found:saved.length===ids.length,partial:saved.length>0,exits,headSnapshot,targetSnapshot,snapshotsByClient};
    };
    let observed=await inspect();
    if(!observed.found){
     if(record.exitStep)fail(record.exitStep==='verified'?'verified exit missing':'uncertain household exit requires reconciliation');
     if(observed.partial)fail('partial existing household exit requires reconciliation');
     const exitInput={...target,clientIds:ids,exitDate:input.exitDate,destination:input.destination,reasonForLeaving:input.reasonForLeaving,...(input.destinationDetails?{destinationDetails:input.destinationDetails}:{}),...(input.reasonForLeavingOther?{reasonForLeavingOther:input.reasonForLeavingOther}:{})};
     if(exitUi.supportsBeforeSave===true||exitUi.saveExit?.supportsBeforeSave===true){
      let attempted=false,failure;
      try{
       await exitUi.saveExit(exitInput,async()=>{
        if(attempted)fail('uncertain household exit requires reconciliation');
        record.exitStep='attempted';await persist();
        operation.attempted=true;attempted=true;
       },{snapshot:observed.targetSnapshot});
      }catch(error){failure=error;}
      if(!attempted)throw failure??new EnrollmentWorkflowError('uncertain household exit requires reconciliation');
     }else{
      await exitUi.validateExit(exitInput);
      record.exitStep='attempted';await persist();
      operation.attempted=true;try{await exitUi.saveExit(exitInput);}catch{/* Only authoritative readback establishes success. Never replay an uncertain save. */}
     }
     observed=await inspect();if(!observed.found)fail('uncertain household exit requires reconciliation');
    }
    await validateHeadCoverage(false,observed.headSnapshot);await preserve();
    record.exitStep='verified';record.exitSubgroupId=observed.exits[0].exitSubgroupId;await persist();
    const readExit=async(target,snapshot)=>{
     // findMember just validated this member's live enrollment and roster. Check
     // every linked exit in that response, then open only this member's details.
     if(!snapshot||snapshot.clientId!==target.clientId||snapshot.enrollmentId!==target.enrollmentId||!Array.isArray(snapshot.exits))fail('authoritative exit read required');
     if(snapshot.exits.length===1&&ids.length>1){
      // Some readers expose only the target exit. Keep full verification there.
      const result=await inspect();if(!result.found)fail('verified exit missing');
      return result.exits.find(e=>e.clientId===target.clientId&&e.enrollmentId===target.enrollmentId);
     }
     for(const id of ids)if(exitFor(snapshot,id).projectExitDate===null)fail('verified exit missing');
     return inspectMember(target.clientId,snapshot);
    };
    for(const member of input.members){record.members[member.clientId]=await run('exit',toMember(member),{locked:true,owner,operation,headClientId:input.headClientId,runCache,...memberEvidence(member.clientId),findEnrollment:findMember(member.clientId),readExit});await persist();}
    // Catch changes to earlier members' reviews or UI-only details during later
    // assessments. A mismatch blocks completion, never a second exit save.
    if(ids.length>1){
     const finalObserved=await inspect();
     if(!finalObserved.found)fail('verified exit missing');
     finalHeadSnapshot=finalObserved.headSnapshot;
    }
   }
   if(kind==='exit'||kind==='addition')await preserve();
   await validateHeadCoverage(false,finalHeadSnapshot);
   if(!wasVerified&&record.separateEnrollments?.length)await verifySeparateEnrollments({members:Object.values(record.members)});
   record.stage='verified';await persist();for(const clientId of cohortIds)await store.withLock(reservationScope(clientId),()=>store.write(reservationScope(clientId),[{owner,stage:'verified'}]));
   return {key:input.key,outcome:wasVerified?'already-present':'verified',householdId:context.householdId,...(context.groupId!==undefined?{groupId:context.groupId,householdSource:context.householdSource}:{}),headClientId:input.headClientId,members:ids.map(id=>structuredClone(record.members[id]))};
  }));
 };
 return {
  correctEntry:input=>execute('correctEntry',operation=>correctEntry(input,operation)),
  registerEntryRows:input=>execute('registerEntryRows',()=>registerEntryRows(input)),
  discoverHouseholdEnrollment:input=>execute('discoverHouseholdEnrollment',()=>discoverHouseholdEnrollment(input)),
  resolveEntryCorrection:input=>execute('resolveEntryCorrection',()=>resolveEntryCorrection(input)),
  adoptEnrollment:input=>execute('adoptEnrollment',()=>adopt(false,input)),adoptHouseholdEnrollment:input=>execute('adoptHouseholdEnrollment',()=>adopt(true,input)),
  addHouseholdMembers:input=>execute('addHouseholdMembers',operation=>householdRun('addition',input,operation)),
  createHouseholdEnrollment:input=>execute('createHouseholdEnrollment',operation=>householdRun('entry',input,operation)),createHouseholdInterim:input=>execute('createHouseholdInterim',operation=>householdRun('interim',input,operation)),exitHousehold:input=>execute('exitHousehold',operation=>householdRun('exit',input,operation)),
  invalidateMetadata:async input=>{
   if(!formCache)fail('durable form metadata is disabled',{code:'FORM_METADATA_DISABLED'});
   await formCache.invalidate(input);
  },
  discoverExit:input=>execute('discoverExit',()=>discover(input,true)),
  async getHouseholdStatus(input){
   return execute('getHouseholdStatus',async()=>{
    fields(input,['headClientId','key']);if(!positive(input.headClientId))fail('head client ID required');key(input.key);
    let adoptionIntent;
    const status=await store.withLock(householdScope(input.headClientId),async()=>{
     const records=await store.read(householdScope(input.headClientId));if(!Array.isArray(records))fail('invalid household journal');
     const matches=records.filter(r=>r.key===input.key);if(matches.length>1)fail('duplicate household journal keys');const record=matches[0];if(!record)return null;
     if(record.version!==1||!object(record.members))fail('invalid household journal');
     if(record.adopted&&record.memberRevisions===undefined)adoptionIntent=record.intentHash;
     return {key:record.key,kind:record.kind,stage:record.stage,householdId:record.context.householdId,
      ...(record.kind==='entry'&&record.context.entryDate?{entryDate:record.context.entryDate}:{}),
      ...(record.kind==='entry'&&record.stage==='verified'&&record.context.preparedStandaloneHead===true?{preparedStandaloneHead:true}:{}),
      ...(Object.keys(record.memberRevisions??{}).length?{durableDiscovery:true}:{}),
      ...(record.context.groupId!==undefined?{groupId:record.context.groupId,householdSource:record.context.householdSource}:{}),
      headClientId:input.headClientId,members:record.clientIds.map(clientId=>({clientId,key:memberKey(input.key,clientId),...structuredClone(record.members[clientId]??{})}))};
    });
    // Read active row bindings after releasing the household lock. Writers take client locks first.
    if(status&&['entry','addition'].includes(status.kind)){
     let pinned=Boolean(adoptionIntent)&&status.members.length>0;
     for(const member of status.members){
      if(!adoptionIntent&&!member.recordsetIds)continue;
      const individual=await store.withLock(scope(member.clientId),async()=>{
       const records=await store.read(scope(member.clientId));if(!Array.isArray(records))fail('invalid workflow journal');
       const matches=records.filter(r=>r.key===member.key);if(matches.length>1)fail('duplicate journal keys');
       return matches[0];
      });
      if(individual?.version===1&&individual.kind==='entry'&&individual.stage==='verified'&&individual.enrollmentId===member.enrollmentId){
       member.recordsetIds=structuredClone(individual.rows);
      }
      if(!individual?.adopted||individual.intentHash!==adoptionIntent||!individual.formSnapshot?.schemaRevision)pinned=false;
     }
     if(pinned)status.durableDiscovery=true;
    }
    return status;
   });
  },
  discover:input=>execute('discover',()=>discover(input)),createEnrollment:(input,options)=>execute('createEnrollment',operation=>run('entry',input,{operation,priorStandardAnswersUnauthorized:options?.priorStandardAnswersUnauthorized})),createInterim:(input,options)=>execute('createInterim',operation=>run('interim',input,{operation,recoverUnsubmitted:options?.recoverUnsubmitted,addedSubassessments:options?.addedSubassessments})),exitEnrollment:input=>execute('exitEnrollment',operation=>run('exit',input,{standaloneExit:true,operation})),
  async getStatus(input){
   return execute('getStatus',async()=>{
   fields(input,['clientId','key']);if(!positive(input.clientId))fail('client ID required');key(input.key);
   return store.withLock(scope(input.clientId),async()=>{
    const records=await store.read(scope(input.clientId));if(!Array.isArray(records))fail('invalid workflow journal');
    const matches=records.filter(r=>r.key===input.key);if(matches.length>1)fail('duplicate journal keys');const r=matches[0];if(!r)return null;
    if(r.version!==1||!object(r.steps))fail('invalid workflow journal');
    return {key:r.key,kind:r.kind,stage:r.stage,assessmentCode:r.assessmentCode,
     ...(r.kind==='entry'&&r.context?.entryDate?{entryDate:r.context.entryDate}:{}),
     ...(r.kind==='correction'&&r.rowWriteMode==='standard'?{rowReplacements:r.rowPlans.filter(plan=>plan.replacementId).map(plan=>({
      key:plan.key,parentField:plan.parentField,originalRecordsetId:plan.id,replacementRecordsetId:plan.replacementId,
      deactivation:r.steps['deactivate:'+plan.id]?.state??'pending',
     }))}:{}),
     ...(r.formSnapshot?.schemaRevision?{durableDiscovery:true}:{}),
     ...(r.enrollmentId?{enrollmentId:r.enrollmentId}:{}),...(r.reviewId?{reviewId:r.reviewId}:{}),...(r.projectExitDate?{projectExitDate:r.projectExitDate,exitSubgroupId:r.exitSubgroupId}:{}),...(r.resolution?{resolution:structuredClone(r.resolution)}:{}),recordsetIds:structuredClone(r.rows),steps:Object.entries(r.steps).map(([name,step])=>({name,state:step.state,...(step.failure?{failure:correctionFailureDetails(step.failure)}:{})}))};
   });
   });
  },
 };
}
