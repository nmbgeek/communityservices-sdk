const testTenant=process.env.WELLSKY_TEST_TENANT??'tenant-b';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDateOfBirth} from '@choiceapps/communityservices-sdk/browser';
import {createEnrollmentWorkflow} from '@choiceapps/communityservices-sdk/browser';
import {createMemberEntryDatePort} from '@choiceapps/communityservices-sdk/browser';
import {createFileGwtMutationStore} from '@choiceapps/communityservices-sdk/browser';
import {AsyncLocalStorage} from 'node:async_hooks';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const entryDate='2026-10-19T16:00:00Z',reviewDate='2026-10-22T16:00:00Z',exitDate='2026-10-23T16:00:00Z';
const question=(id,field,type,extra={})=>({questionId:id,fieldName:field,questionType:type,description:field,displayOrder:id,mandatory:false,showOnPrevious:true,picklistId:null,options:[],children:[],...extra});
const metadata=[question(1,'TOTAL','money'),question(2,'OPTIONAL','textbox'),question(3,'ROWS','sub_assessment',{children:[question(4,'TYPE','textbox'),question(5,'START','date'),question(6,'END','date')]})];
const row=(key,start=entryDate)=>({key,parentField:'ROWS',answers:{TYPE:{value:key},START:{value:start}}});
const assessment=(id)=>({answers:{TOTAL:{value:id}},notApplicable:{OPTIONAL:'Synthetic not applicable'},subassessments:[row('a'),row('b')]});
const entryInput=()=>({key:'entry',householdId:30,headClientId:1,providerId:2,type:'HUD',entryDate,members:[{clientId:1,assessment:assessment(1)},{clientId:2,assessment:assessment(2)}]});
const interimInput=()=>({key:'interim',enrollmentKey:'entry',headClientId:1,reviewDate,members:[1,2].map(clientId=>({clientId,assessment:{answers:{TOTAL:{value:clientId*100}},notApplicable:{OPTIONAL:'Synthetic not applicable'},carryForward:['ROWS']}}))});

/** The external server and durable store are simulated; discovery, encoding, coverage,
 * journal state, reconciliation and locking all run through the real workflow. */
function fixture(faults={},clientIds=[1,2,3,4]){
 const clients=new Map(clientIds.map(id=>[id,{rows:[],history:[],reviews:[]}])) ,entries=[],exits=new Map(),exitDetails=new Map(),exitCounts={validate:0,save:0,end:0},journal=new Map(),locks=new Map(),held=new Set();
 const counts={entry:0,attach:0,review:0,scalar:0,rows:0};let nextRow=100,reviewAttempted=false;const attachmentAttempts=new Set(),additionCounts={date:0};
 const household={householdId:30,isActive:true,clients:clientIds.map(clientId=>({clientId,headofhouseholdStatus:clientId===1,isActive:true,dateJoined:entryDate,dateLeft:null}))};
 const store={async withLock(scope,work){const previous=locks.get(scope)??Promise.resolve();let release;const gate=new Promise(resolve=>{release=resolve;});locks.set(scope,gate);await previous;held.add(scope);try{return await work();}finally{held.delete(scope);release();}},async read(scope){assert.ok(held.has(scope),'read requires exact scope lock');return structuredClone(journal.get(scope)??[]);},async write(scope,data){assert.ok(held.has(scope),'write requires exact scope lock');journal.set(scope,structuredClone(data));}};
 const readAnswers=(clientId,at)=>metadata.map(q=>{if(q.questionType==='sub_assessment')return {virt_field_name:q.fieldName,question_type:q.questionType,sub_assessment_answer_list:structuredClone(clients.get(clientId).rows)};const found=clients.get(clientId).history.filter(h=>h.field===q.fieldName&&(!at||Date.parse(h.date)<=Date.parse(at))).at(-1);return {virt_field_name:q.fieldName,question_type:q.questionType,answer_value:found?.value??null,date_effective:found?.date??null};});
 const api={tenant:testTenant,clients:{get:async({path})=>({clientId:path.clientId,isActive:true})},households:{get:async()=>structuredClone(household)},providers:{list:async()=>({count:1,values:[{providerId:2,providerName:'Synthetic program',active:true,operational:true,hudCompliant:true,parentProviderID:null,providerGrantType:null,dateAdded:'2026-01-01',dateUpdated:'2026-01-01'}]})},
  enrollments:{async listForClient({path}){if(entries.some(e=>e.grouped&&e.clientId===path.clientId)){const error=new Error('Grouped REST view unavailable');error.status=400;throw error;}const values=entries.filter(e=>e.clientId===path.clientId);return {count:values.length,values:structuredClone(values)};},async createEntryAssessment({body}){counts.entry++;entries.push({enrollmentId:50,clientId:body.clientId,enrollmentProvider:body.providerId,type:body.type,projectStartDate:body.projectStartDate,isActive:true});},async updateEntryAssessment({query,body}){assert.deepEqual(Object.keys(body),['projectStartDate']);additionCounts.date++;const target=entries.find(e=>e.enrollmentId===query.enrollment_id);assert.ok(target);if(faults.dateNoCommit||faults.dateNoCommitClient===target.clientId)throw Error('Entry date response lost before commit');target.projectStartDate=body.projectStartDate;if(faults.corruptOtherDate)entries.find(e=>e.clientId!==target.clientId).projectStartDate='2026-10-18T16:00:00Z';if(faults.corruptOtherExit)setExit(entries.find(e=>e.clientId!==target.clientId).clientId);if(faults.lostDateResponse)throw Error('Entry date response lost after commit');}},
  assessments:{getDefinition:async({assessmentCode,effectiveDate})=>({tenant:api.tenant,assessmentCode,effectiveDate,retrievedAt:new Date().toISOString(),picklistEffectiveDate:'current',questions:structuredClone(assessmentCode==='EXIT'&&faults.exitMetadata?faults.exitMetadata:metadata),unresolvedPicklists:[]}),get:async({path,query})=>readAnswers(path.clientId,query?.dateEffective)},
  assessmentsMobile:{async addAnswer({path,query,body}){const state=clients.get(path.clientId),isRows=body.some(q=>q.question_type==='sub_assessment');counts[isRows?'rows':'scalar']++;for(const q of body){if(q.question_type==='sub_assessment'){for(const row of q.subAssessmentQuestionAnswers){state.rows.push({recordset_id:nextRow++,sub_assessment_list:row.subAssessments.map(q=>({...q,answer_value:q.answer_value||null}))});if(faults.partialRowsClient===path.clientId)throw Error('Partial batch response lost');}}else{state.history.push({field:q.virt_field_name,value:q.answer_value,date:query.dateEffective});if(path.assessmentCode==='EXIT'&&faults.partialExitScalarsClient===path.clientId)throw Error('Partial scalar response lost');}}return {success:true};}},
  subassessments:{async setEndDate({clientId,recordsetId,endDateField,endDate}){exitCounts.end++;clients.get(clientId).rows.find(r=>r.recordset_id===recordsetId).sub_assessment_list.find(q=>q.virt_field_name===endDateField).answer_value=endDate;}},
 };
 // The fixture shares storage between the two routes. Workflow-specific tests below
 // can still override an individual writer to simulate a partial or lost response.
 const saveAnswers=api.assessmentsMobile.addAnswer;
 api.assessments.create=async request=>{
  const form=await api.assessments.getDefinition(request.path);
  const body=request.body.map(cell=>{
   const q=form.questions.find(q=>q.fieldName===cell.virt_field_name);
   if(q?.questionType!=='lookup'||!cell.answer_value)return cell;
   const option=q.options.find(o=>o.name===cell.answer_value);
   assert.ok(option,'standard lookup writes require a verified label');
   return {...cell,answer_value:String(option.id)};
  });
  return saveAnswers({...request,body});
 };
 const discovery={getProviderAssessments:async({providerId})=>({providerId,defaults:['entry','interim','exit'].map((phase,i)=>({location:['showHudEntry','showHudInterim','showHudExit'][i],resolution:'resolved',assessment:{assessmentId:i+1,code:phase.toUpperCase(),name:phase,assignedToAssessmentTab:true}}))})};
 const enrollmentSession={async readEnrollment(target){const e=entries.find(e=>e.enrollmentId===target.enrollmentId&&e.clientId===target.clientId);assert.ok(e,'authoritative target exists');return {source:'gwt-rpc',tenant:api.tenant,sessionId:'session',revision:'fresh',...target,providerId:e.enrollmentProvider,enrollmentType:e.type,projectStartDate:e.projectStartDate,householdClientIds:clientIds,members:entries.filter(member=>e.grouped?member.grouped:member.enrollmentId===e.enrollmentId).map(e=>({clientId:e.clientId,enrollmentId:e.enrollmentId})),reviews:structuredClone(clients.get(target.clientId).reviews),exits:entries.filter(member=>e.grouped?member.grouped:member.enrollmentId===e.enrollmentId).map(m=>structuredClone(exits.get(m.clientId)??{clientId:m.clientId,enrollmentId:m.enrollmentId,projectExitDate:null,destination:null,destinationCode:null,reasonForLeaving:null,reasonForLeavingCode:null,exitSubgroupId:null,clientIds:[m.clientId],enrollmentIds:[m.enrollmentId]})),...(faults.snapshot??{})};}};
 const attachMember=clientId=>{if(!entries.some(e=>e.clientId===clientId)){entries.push({...entries[0],clientId,enrollmentId:50+clientId,grouped:true});}entries[0].grouped=true;};
 const helpers={
  async addHouseholdMembers(input){if(!input.memberClientIds.every(id=>entries.some(e=>e.clientId===id))){const attempt=JSON.stringify([input.clientId,input.enrollmentId,[...input.memberClientIds].sort((a,b)=>a-b)]);if(attachmentAttempts.has(attempt))throw Error('uncertain attachment');attachmentAttempts.add(attempt);counts.attach++;for(const id of input.memberClientIds){attachMember(id);if(faults.partialAttachment)throw Error('partial attachment');}if(faults.corruptAttachmentDate)entries[0].projectStartDate='2026-10-18T16:00:00Z';if(faults.lostAttachmentResponse)throw Error('attachment response lost');}return {outcome:'reconciled',snapshot:await enrollmentSession.readEnrollment(input)};},
  async createInterimUpdate(input){const existing=clients.get(input.clientId).reviews.filter(r=>r.type==='Update'&&Date.parse(r.reviewDate)===Date.parse(input.reviewDate));if(!existing.length){if(reviewAttempted)throw Error('uncertain review');reviewAttempted=true;counts.review++;for(const id of input.clientIds)clients.get(id).reviews.push({reviewId:60+id,type:'Update',reviewDate:input.reviewDate,clientIds:[...input.clientIds]});}return {outcome:'reconciled',snapshot:await enrollmentSession.readEnrollment(input)};},
 };
 const setExit=(clientId,input=exitInput(),overrides={})=>{const member=entries.find(e=>e.clientId===clientId);assert.ok(member);const selected=input.clientIds??input.members?.map(m=>m.clientId)??[1,2];exits.set(clientId,{clientId,enrollmentId:member.enrollmentId,projectExitDate:input.exitDate,destination:input.destination,destinationCode:'RENTAL',reasonForLeaving:input.reasonForLeaving,reasonForLeavingCode:'COMPLETED',exitSubgroupId:selected.length===2&&selected.includes(1)&&selected.includes(2)?'exit-group-50':'exit-group-'+selected.join('-'),clientIds:[...selected],enrollmentIds:selected.map(id=>entries.find(e=>e.clientId===id).enrollmentId),...overrides});exitDetails.set(clientId,{destinationDetails:structuredClone(input.destinationDetails??null),reasonForLeavingOther:input.reasonForLeavingOther??null});};
 const exitUi={async readExitDetails(target){if(faults.exitDetailsReadFails)throw Error('Exit detail read unavailable');return structuredClone(exitDetails.get(target.clientId)??{destinationDetails:null,reasonForLeavingOther:null});},async validateExit(input){exitCounts.validate++;assert.ok(input.clientIds.length>0);assert.ok(input.clientIds.includes(input.clientId));assert.equal(entries.find(e=>e.clientId===input.clientId)?.enrollmentId,input.enrollmentId);if(faults.exitValidation)throw Error('Invalid UI exit option');},async saveExit(input){exitCounts.save++;if(faults.exitNoCommit)throw Error('Exit response lost before commit');for(const id of input.clientIds){setExit(id,input);if(faults.partialExit)throw Error('Partial exit response lost');}const excluded=entries.find(e=>!input.clientIds.includes(e.clientId));if(excluded&&faults.changeUnselectedEntryDate)excluded.projectStartDate='2026-10-20T16:00:00Z';if(excluded&&faults.changeUnselectedExit)setExit(excluded.clientId,{...input,clientIds:[excluded.clientId]});if(excluded&&faults.changeUnselectedDetails)exitDetails.get(excluded.clientId).reasonForLeavingOther='Unexpected changed reason';if(faults.lostExitResponse)throw Error('Exit response lost after commit');}};
 const memberEntryDatePort=createMemberEntryDatePort({api,enrollmentSession});
 return {writeLabel:(_q,o)=>o.name,api,store,discovery,helpers,enrollmentSession,memberEntryDatePort,additionCounts,exitUi,entries,exits,exitDetails,exitCounts,setExit,clients,journal,counts,household,attachMember,workflow:()=>createEnrollmentWorkflow({api,store,discovery,helpers,enrollmentSession,exitUi,memberEntryDatePort,writeLabel:(_q,o)=>o.name})};
}

test('household entry and review retain distinct member identities and member-specific answers',async()=>{
 const f=fixture(),entry=await f.workflow().createHouseholdEnrollment(entryInput()),interim=await f.workflow().createHouseholdInterim(interimInput());
 assert.deepEqual(entry.members.map(m=>m.enrollmentId),[50,52]);assert.deepEqual(interim.members.map(m=>m.reviewId),[61,62]);
 assert.equal(new Set(entry.members.flatMap(m=>Object.values(m.recordsetIds))).size,4);
 for(const id of [1,2]){assert.equal(f.clients.get(id).history[0].value,String(id));assert.equal(f.clients.get(id).history.at(-1).value,String(id*100));assert.equal(f.clients.get(id).rows.length,2);}
 assert.deepEqual(f.counts,{entry:1,attach:1,review:1,scalar:4,rows:2});
});

test('an unrelated provider added to a nested picklist permits household reviews and exits',async()=>{
 const f=fixture(),getDefinition=f.api.assessments.getDefinition;
 const provider=(id,name)=>({id,code:'P'+id,name,picklistId:42,picklistCode:'PROVIDERS',displayOrder:id,hudVisibility:null});
 const providers=[provider(101,'Original provider')];
 f.api.assessments.getDefinition=async input=>{
  const definition=await getDefinition(input);
  const parent=definition.questions.find(q=>q.fieldName==='ROWS');
  parent.children.push(question(7,'VERIFIED_BY','lookup',{picklistId:42,options:structuredClone(providers)}));
  return definition;
 };
 const worker=f.workflow();
 await worker.createHouseholdEnrollment(entryInput());
 providers.push(provider(102,'New provider'));
 const review=await worker.createHouseholdInterim(interimInput());
 assert.deepEqual(review.members.map(m=>m.reviewId),[61,62]);
 const exit=await worker.exitHousehold(exitInput());
 assert.deepEqual(exit.members.map(m=>m.enrollmentId),[50,52]);
 assert.equal((await worker.exitHousehold(exitInput())).outcome,'already-present');
 assert.equal(f.counts.review,1);
 assert.equal(f.exitCounts.save,1);
});

test('adopting a manual household preserves per-member dates and enables the existing exit workflow',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());f.entries.find(e=>e.clientId===2).projectStartDate=reviewDate;f.journal.clear();
 const input={key:'manual',householdId:30,headClientId:1,members:f.entries.map(({clientId,enrollmentId})=>({clientId,enrollmentId}))},before=structuredClone(f.counts);
 const result=await f.workflow().adoptHouseholdEnrollment(input);assert.deepEqual(f.counts,before);assert.equal(result.members.find(m=>m.clientId===2).effectiveDate,new Date(reviewDate).toISOString());
 assert.equal((await f.workflow().adoptHouseholdEnrollment({...input,members:[...input.members].reverse()})).outcome,'already-present');assert.deepEqual(f.counts,before);
 const exit=await f.workflow().exitHousehold({...exitInput(),enrollmentKey:'manual'});assert.equal(exit.members.length,2);assert.equal(f.exitCounts.save,1);assert.equal(f.entries.find(e=>e.clientId===2).projectStartDate,reviewDate);
 await f.workflow().exitHousehold({...exitInput(),enrollmentKey:'manual'});assert.equal(f.exitCounts.save,1);
});
test('manual household adoption rejects an incomplete cohort and orphaned head coverage without journaling',async()=>{
 for(const orphaned of [false,true]){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());f.journal.clear();
  if(orphaned)f.setExit(1,{...exitInput(),clientIds:[1]});
  const members=f.entries.map(({clientId,enrollmentId})=>({clientId,enrollmentId}));
  await assert.rejects(f.workflow().adoptHouseholdEnrollment({key:'manual',householdId:30,headClientId:1,members:orphaned?members:members.slice(0,1)}));assert.equal(f.journal.size,0);
 }
});
test('household discovery and adoption from a head target verify a unique household without writes',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());f.journal.clear();f.api.households.listForClient=async()=>({count:1,values:[structuredClone(f.household)]});const before=structuredClone(f.counts);
 const target={headClientId:1,headEnrollmentId:50},found=await f.workflow().discoverHouseholdEnrollment(target);assert.equal(found.householdId,30);assert.equal(found.householdSource,'verified-membership');assert.deepEqual(found.members,[{clientId:1,enrollmentId:50},{clientId:2,enrollmentId:52}]);
 const adopted=await f.workflow().adoptHouseholdEnrollment({key:'from-head',...target});assert.equal(adopted.householdId,30);assert.equal(adopted.members.length,2);assert.deepEqual(f.counts,before);
 assert.equal((await f.workflow().adoptHouseholdEnrollment({key:'from-head',...target})).outcome,'already-present');assert.deepEqual(f.counts,before);
});
test('household discovery refuses ambiguous, incomplete and date-incompatible membership matches',async()=>{
 for(const mode of ['ambiguous','incomplete','dates']){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());f.journal.clear();const h=structuredClone(f.household);
  if(mode==='dates')h.clients.find(c=>c.clientId===2).dateJoined='2026-10-25T16:00:00Z';
  f.api.households.listForClient=async()=>mode==='ambiguous'?{count:2,values:[h,{...h,householdId:31}]}:mode==='incomplete'?{count:2,values:[]}:{count:1,values:[h]};
  const code=mode==='ambiguous'?'HOUSEHOLD_DISCOVERY_AMBIGUOUS':mode==='incomplete'?'HOUSEHOLD_DISCOVERY_LIST_INCOMPLETE':'HOUSEHOLD_DISCOVERY_NOT_FOUND';
  await assert.rejects(f.workflow().adoptHouseholdEnrollment({key:'from-head',headClientId:1,headEnrollmentId:50}),e=>e.code===code&&e.committed===false);assert.equal(f.journal.size,0);
 }
});
test('adoption head mismatch has a stable code and a non-commit marker',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());f.journal.clear();
 await assert.rejects(f.workflow().adoptHouseholdEnrollment({key:'manual',householdId:30,headClientId:2,members:[{clientId:1,enrollmentId:50},{clientId:2,enrollmentId:52}]}),e=>e.code==='ADOPTION_HOUSEHOLD_HEAD_MISMATCH'&&e.committed===false);
});
test('adopted household keys support household interims and per-member scalar corrections',async()=>{
 for(const action of ['interim','correction']){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());f.journal.clear();
  const adopted=await f.workflow().adoptHouseholdEnrollment({key:'adopted',householdId:30,headClientId:1,members:f.entries.map(({clientId,enrollmentId})=>({clientId,enrollmentId}))});
  if(action==='interim'){const result=await f.workflow().createHouseholdInterim({...interimInput(),enrollmentKey:'adopted'});assert.equal(result.members.length,2);}
  else{f.api.assessments.create=async({path,body,query})=>{for(const q of body)f.clients.get(path.clientId).history.push({field:q.virt_field_name,value:q.answer_value||null,date:query.dateEffective});};await f.workflow().correctEntry({key:'correct',enrollmentKey:adopted.members.find(m=>m.clientId===2).key,clientId:2,answers:{TOTAL:{value:12}}});assert.equal(f.clients.get(2).history.at(-1).value,'12');}
  assert.equal(f.counts.entry,1);assert.equal(f.counts.attach,1);
 }
});

test('a household member can correct only their scalars and preserve a retry of the original household entry',async()=>{
 const f=fixture(),entry=await f.workflow().createHouseholdEnrollment(entryInput()),beforeRows=structuredClone([...f.clients].map(([id,c])=>[id,c.rows])),headHistory=structuredClone(f.clients.get(1).history);let standardWrites=0;
 f.api.assessments.create=async({path,body,query})=>{standardWrites++;for(const q of body)f.clients.get(path.clientId).history.push({field:q.virt_field_name,value:q.answer_value||null,date:query.dateEffective});};
 const member=entry.members.find(m=>m.clientId===2);
 await f.workflow().correctEntry({key:'member-path',enrollmentKey:member.key,clientId:2,answers:{TOTAL:{value:12}},clear:['OPTIONAL']});
 assert.equal(f.clients.get(2).history.filter(h=>h.field==='TOTAL').at(-1).value,'12');assert.deepEqual(f.clients.get(1).history,headHistory);assert.deepEqual([...f.clients].map(([id,c])=>[id,c.rows]),beforeRows);
 const before=structuredClone(f.counts);await f.workflow().createHouseholdEnrollment(entryInput());assert.deepEqual(f.counts,before);assert.equal(standardWrites,1);
});

function gwtCatalog(f,history=[]){
 let rest=0,reads=0;
 f.api.enrollments.listForClient=async()=>{rest++;const error=new Error('42703: grouped enrollment list unavailable');error.status=400;throw error;};
 f.enrollmentSession.listEnrollments=async({clientId})=>{
  reads++;const values=[...history,...f.entries.map(e=>({...e,projectExitDate:f.exits.get(e.clientId)?.projectExitDate??null}))].filter(e=>e.clientId===clientId);
  return {source:'gwt-rpc',tenant:testTenant,clientId,count:values.length,values:structuredClone(values)};
 };
 return {get rest(){return rest;},get reads(){return reads;}};
}
test('household re-enrollment after a verified exit uses GWT for the head and member preflight',async()=>{
 const old=fixture();await old.workflow().createHouseholdEnrollment(entryInput());await old.workflow().exitHousehold(exitInput());
 const history=old.entries.map(e=>({...e,enrollmentId:e.enrollmentId+1000,projectExitDate:old.exits.get(e.clientId).projectExitDate}));
 const f=fixture(),calls=gwtCatalog(f,history);
 for(const [scope,records]of old.journal)f.journal.set(scope,structuredClone(records));
 const input={...entryInput(),key:'reentry',entryDate:'2026-10-24T16:00:00Z'};
 const result=await f.workflow().createHouseholdEnrollment(input);assert.equal(result.members.length,2);assert.equal(calls.rest,0);assert.ok(calls.reads>=3);assert.equal(f.counts.entry,1);
 const before=structuredClone(f.counts);assert.equal((await f.workflow().createHouseholdEnrollment(input)).outcome,'already-present');assert.deepEqual(f.counts,before);
});
test('household first entry tolerates a prior household in another program through GWT',async()=>{
 const f=fixture(),calls=gwtCatalog(f,[{enrollmentId:100,clientId:1,enrollmentProvider:999,type:'HUD',projectStartDate:entryDate,projectExitDate:null,isActive:true},{enrollmentId:101,clientId:2,enrollmentProvider:999,type:'HUD',projectStartDate:entryDate,projectExitDate:null,isActive:true}]);
 await f.workflow().createHouseholdEnrollment(entryInput());assert.equal(calls.rest,0);assert.equal(f.counts.entry,1);assert.equal(f.counts.attach,1);
});
test('unreadable household preflight is a non-commit and an unreadable head create reconciliation is unknown',async()=>{
 const f=fixture();f.enrollmentSession.listEnrollments=async()=>{throw Error('Preflight list unavailable');};
 await assert.rejects(f.workflow().createHouseholdEnrollment(entryInput()),e=>e.code==='ENROLLMENT_READ_FAILED'&&e.committed===false);assert.equal(f.counts.entry,0);assert.equal(f.counts.attach,0);
 const g=fixture();gwtCatalog(g);const read=g.enrollmentSession.listEnrollments;
 g.enrollmentSession.listEnrollments=async input=>{if(g.counts.entry)throw Error('Reconciliation read unavailable');return read(input);};
 for(let retry=0;retry<2;retry++)await assert.rejects(g.workflow().createHouseholdEnrollment(entryInput()),e=>e.code==='ENROLLMENT_READ_FAILED'&&e.committed==='unknown');assert.equal(g.counts.entry,1);
});
test('reordered household input and new factory reconcile entry and interim with zero extra writes',async()=>{
 const f=fixture(),entry=await f.workflow().createHouseholdEnrollment(entryInput()),interim=await f.workflow().createHouseholdInterim(interimInput()),before=structuredClone(f.counts);
 const entryAgain=entryInput();entryAgain.members.reverse();const interimAgain=interimInput();interimAgain.members.reverse();
 assert.equal((await f.workflow().createHouseholdEnrollment(entryAgain)).outcome,'already-present');const result=await f.workflow().createHouseholdInterim(interimAgain);assert.equal(result.outcome,'already-present');assert.deepEqual(result.members,interim.members.map(member=>({...member,outcome:'already-present'})));assert.deepEqual(f.counts,before);assert.equal(entry.members.length,2);
});
test('lost household attachment response reconciles linked IDs without replaying writes',async()=>{
 const f=fixture({lostAttachmentResponse:true});await assert.rejects(f.workflow().createHouseholdEnrollment(entryInput()),/response lost/);const result=await f.workflow().createHouseholdEnrollment(entryInput());assert.equal(result.members.length,2);assert.equal(f.counts.attach,1);assert.equal(f.counts.entry,1);
});
test('partial household attachment blocks retry until authoritative membership reconciles',async()=>{
 const f=fixture({partialAttachment:true}),input=entryInput();input.members.push({clientId:3,assessment:assessment(3)});
 await assert.rejects(f.workflow().createHouseholdEnrollment(input),/partial attachment/);await assert.rejects(f.workflow().createHouseholdEnrollment(input),/uncertain attachment/);assert.equal(f.counts.attach,1);
 f.attachMember(3);const result=await f.workflow().createHouseholdEnrollment(input);assert.deepEqual(result.members.map(m=>m.enrollmentId),[50,52,53]);assert.equal(f.counts.attach,1);
});
test('partial member verification batch blocks resend and unrelated client workflows',async()=>{
 const f=fixture({partialRowsClient:2});await assert.rejects(f.workflow().createHouseholdEnrollment(entryInput()),/uncertain write/);const before=structuredClone(f.counts);await assert.rejects(f.workflow().createHouseholdEnrollment(entryInput()),/uncertain write/);assert.deepEqual(f.counts,before);
 await assert.rejects(f.workflow().createEnrollment({key:'other',clientId:1,providerId:2,type:'HUD',entryDate,assessment:assessment(1)}),/unfinished household/);
 const second=structuredClone(f.clients.get(2).rows[0]);second.recordset_id=999;second.sub_assessment_list.find(q=>q.virt_field_name==='TYPE').answer_value='b';f.clients.get(2).rows.push(second);
 await f.workflow().createHouseholdEnrollment(entryInput());assert.deepEqual(f.counts,before);
});
test('household stable keys reject changed members or assessment intent without writes',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const before=structuredClone(f.counts);
 for(const change of [input=>input.members.push({clientId:3,assessment:assessment(3)}),input=>{input.members[1].assessment.answers.TOTAL={value:99};}]){const input=entryInput();change(input);await assert.rejects(f.workflow().createHouseholdEnrollment(input),/conflicts/);}
 const interim=interimInput();interim.members.push({clientId:3,assessment:assessment(3)});await assert.rejects(f.workflow().createHouseholdInterim(interim),/identical members/);assert.deepEqual(f.counts,before);
});
test('every member assessment is preflighted before creating any enrollment',async()=>{
 for(const change of [input=>{delete input.members[1].assessment.notApplicable;},input=>{input.members[1].assessment.subassessments=[];},input=>{input.members[1].assessment.carryForward=['OPTIONAL'];delete input.members[1].assessment.notApplicable;}]){const f=fixture(),input=entryInput();change(input);await assert.rejects(f.workflow().createHouseholdEnrollment(input));assert.deepEqual(f.counts,{entry:0,attach:0,review:0,scalar:0,rows:0});}
});
test('authoritative enrollment context mismatch stops attachment and member writes',async()=>{
 for(const snapshot of [{providerId:99},{enrollmentType:'VA'},{projectStartDate:'2026-10-20T16:00:00Z'}]){const f=fixture({snapshot});await assert.rejects(f.workflow().createHouseholdEnrollment(entryInput()),/context mismatch/);assert.equal(f.counts.attach,0);assert.equal(f.counts.scalar,0);assert.equal(f.counts.rows,0);assert.equal(f.clients.get(2).rows.length,0);}
});
test('an adopted head enrollment with unexpected members is rejected before changing answers',async()=>{
 const f=fixture({snapshot:{members:[{clientId:1,enrollmentId:50},{clientId:3,enrollmentId:53}]}});
 f.entries.push({enrollmentId:50,clientId:1,enrollmentProvider:2,type:'HUD',projectStartDate:entryDate,isActive:true});
 await assert.rejects(f.workflow().createHouseholdEnrollment(entryInput()),/enrollment members changed/);
 assert.deepEqual(f.counts,{entry:0,attach:0,review:0,scalar:0,rows:0});
});
test('concurrent household calls serialize both entry and interim',async()=>{
 const f=fixture(),results=await Promise.all([f.workflow().createHouseholdEnrollment(entryInput()),f.workflow().createHouseholdEnrollment(entryInput())]);assert.deepEqual(results.map(r=>r.outcome),['verified','already-present']);
 const reviews=await Promise.all([f.workflow().createHouseholdInterim(interimInput()),f.workflow().createHouseholdInterim(interimInput())]);assert.deepEqual(reviews.map(r=>r.outcome),['verified','already-present']);assert.deepEqual(f.counts,{entry:1,attach:1,review:1,scalar:4,rows:2});
});
test('existing independent member interim prevents household review creation',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());f.clients.get(2).reviews.push({reviewId:999,type:'Update',reviewDate,clientIds:[2]});const before=structuredClone(f.counts);
 await assert.rejects(f.workflow().createHouseholdInterim(interimInput()));assert.deepEqual(f.counts,before);
});
test('every interim plan is validated before shared review creation',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const input=interimInput();input.members[1].assessment.endDates=[{parentField:'ROWS',recordsetId:999,startDateField:'START',endDateField:'END',endDate:'2026-10-21T16:00:00Z'}];input.members[1].assessment.carryForward=[];
 await assert.rejects(f.workflow().createHouseholdInterim(input),/target missing/);assert.equal(f.counts.review,0);
});
test('real durable file store supports household scope locks and restarted workflow retry',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'wellsky-household-workflow-'));
 try{
  const f=fixture(),workflow=()=>createEnrollmentWorkflow({api:f.api,discovery:f.discovery,helpers:f.helpers,enrollmentSession:f.enrollmentSession,store:createFileGwtMutationStore(directory)});
  const entry=await workflow().createHouseholdEnrollment(entryInput()),interim=await workflow().createHouseholdInterim(interimInput()),before=structuredClone(f.counts);
  assert.equal((await workflow().createHouseholdEnrollment(entryInput())).outcome,'already-present');assert.equal((await workflow().createHouseholdInterim(interimInput())).outcome,'already-present');assert.deepEqual(f.counts,before);
  assert.deepEqual(entry.members.map(m=>m.enrollmentId),[50,52]);assert.deepEqual(interim.members.map(m=>m.reviewId),[61,62]);
 }finally{await rm(directory,{recursive:true,force:true});}
});

function exitInput(){return {key:'exit',enrollmentKey:'entry',headClientId:1,exitDate,destination:'Rental by client (HUD)',reasonForLeaving:'Completed program',members:[1,2].map(clientId=>({clientId,assessment:{answers:{TOTAL:{value:clientId*1000},OPTIONAL:{value:'Exit answer '+clientId}},carryForward:['ROWS']}}))};}
for(const type of ['Basic','Standard','RHY','Basic Center Program Entry/Exit','PATH','Quick Call','Transitional Living Program Entry/Exit']){
 test(`${type} household entry, interim and exit retain type and reconcile without repeated writes`,async()=>{
  const f=fixture(),locations={entry:'syntheticEntry',interim:'syntheticInterim',exit:'syntheticExit'},get=f.discovery.getProviderAssessments;
  f.discovery.getProviderAssessments=async input=>{const result=await get(input);return {...result,defaults:result.defaults.map((d,i)=>({...d,location:Object.values(locations)[i]}))};};
  const options={...f,assessmentLocations:{[type]:locations}},input={...entryInput(),type},workflow=createEnrollmentWorkflow(options);
  await workflow.createHouseholdEnrollment(input);
  assert.deepEqual(f.entries.map(e=>e.type),[type,type]);
  await workflow.createHouseholdInterim(interimInput());
  await workflow.exitHousehold(exitInput());
  const before={...f.counts,...f.exitCounts};
  const resumed=createEnrollmentWorkflow(options);
  assert.equal((await resumed.createHouseholdEnrollment(input)).outcome,'already-present');
  assert.equal((await resumed.createHouseholdInterim(interimInput())).outcome,'already-present');
  assert.equal((await resumed.exitHousehold(exitInput())).outcome,'already-present');
  assert.deepEqual({...f.counts,...f.exitCounts},before);
 });
}

test('household exits populate every member and reordered retries perform no writes',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().createHouseholdInterim(interimInput());
 const result=await f.workflow().exitHousehold(exitInput());assert.equal(result.outcome,'verified');assert.deepEqual(result.members.map(m=>m.enrollmentId),[50,52]);
 for(const member of result.members){assert.equal(member.assessmentCode,'EXIT');assert.equal(Date.parse(member.projectExitDate),Date.parse(exitDate));assert.equal(member.exitSubgroupId,'exit-group-50');assert.equal(f.clients.get(member.clientId).history.at(-2).value,String(member.clientId*1000));}
 const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts}),again=exitInput();again.members.reverse();
 assert.equal((await f.workflow().exitHousehold(again)).outcome,'already-present');assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);
});
test('all exit member plans preflight before the shared exit or assessment writes',async()=>{
 for(const change of [input=>{delete input.members[1].assessment.answers.OPTIONAL;},input=>{input.members[1].assessment.endDates=[{parentField:'ROWS',recordsetId:999,startDateField:'START',endDateField:'END',endDate:reviewDate}];input.members[1].assessment.carryForward=[];}]){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const before=structuredClone(f.counts),input=exitInput();change(input);await assert.rejects(f.workflow().exitHousehold(input));assert.equal(f.exitCounts.save,0);assert.equal(f.exitCounts.validate,0);assert.deepEqual(f.counts,before);
 }
});
test('existing mixed exit dates, subgroup IDs, labels or memberships fail without writes',async()=>{
 for(const overrides of [{projectExitDate:reviewDate},{exitSubgroupId:'different-group'},{clientIds:[1,2,3],enrollmentIds:[50,52,53]},{clientIds:[2],enrollmentIds:[52]},{destination:'Emergency shelter'},{reasonForLeaving:'Other'},{exitSubgroupId:null}]){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());f.setExit(1);f.setExit(2,exitInput(),overrides);const before=structuredClone(f.counts);
  await assert.rejects(f.workflow().exitHousehold(exitInput()));assert.equal(f.exitCounts.save,0);assert.deepEqual(f.counts,before);
 }
});
test('fully committed exit with a lost response reconciles without a second save',async()=>{
 const f=fixture({lostExitResponse:true});await f.workflow().createHouseholdEnrollment(entryInput());assert.equal((await f.workflow().exitHousehold(exitInput())).outcome,'verified');await f.workflow().exitHousehold(exitInput());assert.equal(f.exitCounts.save,1);
});
test('partial exit save is never retried and can resume after external reconciliation',async()=>{
 const f=fixture({partialExit:true});await f.workflow().createHouseholdEnrollment(entryInput());const before=structuredClone(f.counts);
 await assert.rejects(f.workflow().exitHousehold(exitInput()),/uncertain household exit/);await assert.rejects(f.workflow().exitHousehold(exitInput()),/without an enrolled head of household/);assert.equal(f.exitCounts.save,1);assert.deepEqual(f.counts,before);
 f.setExit(2);assert.equal((await f.workflow().exitHousehold(exitInput())).outcome,'verified');assert.equal(f.exitCounts.save,1);
});
test('an exit save with no observed commit blocks retry and a changed operation key',async()=>{
 const faults={exitNoCommit:true},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());
 await assert.rejects(f.workflow().exitHousehold(exitInput()),/uncertain household exit/);faults.exitNoCommit=false;
 await assert.rejects(f.workflow().exitHousehold(exitInput()),/uncertain household exit/);const different=exitInput();different.key='different';await assert.rejects(f.workflow().exitHousehold(different),/unfinished household/);assert.equal(f.exitCounts.save,1);
});
test('exit UI validation failure permits corrected same-intent retry before any save attempt',async()=>{
 const faults={exitValidation:true},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());const before=structuredClone(f.counts);
 await assert.rejects(f.workflow().exitHousehold(exitInput()),/Invalid UI/);assert.equal(f.exitCounts.save,0);assert.deepEqual(f.counts,before);faults.exitValidation=false;await f.workflow().exitHousehold(exitInput());assert.equal(f.exitCounts.save,1);
});
test('partial member exit answers require reconciliation and preserve the completed member',async()=>{
 const faults={partialExitScalarsClient:2},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());
 await assert.rejects(f.workflow().exitHousehold(exitInput()),/uncertain write/);assert.equal(f.clients.get(1).history.at(-1).value,'Exit answer 1');const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});
 await assert.rejects(f.workflow().exitHousehold(exitInput()),/uncertain write/);assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);
 f.clients.get(2).history.push({field:'OPTIONAL',value:'Exit answer 2',date:exitDate});assert.equal((await f.workflow().exitHousehold(exitInput())).outcome,'verified');assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);
});
test('exit preceding an existing review and interim after a stored exit are rejected',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().createHouseholdInterim(interimInput());const early=exitInput();early.exitDate='2026-10-21T16:00:00Z';const before=structuredClone(f.counts);
 await assert.rejects(f.workflow().exitHousehold(early),/precedes an existing review/);assert.equal(f.exitCounts.save,0);assert.deepEqual(f.counts,before);
 const other=fixture();await other.workflow().createHouseholdEnrollment(entryInput());await other.workflow().exitHousehold(exitInput());const late=interimInput();late.reviewDate='2026-10-24T16:00:00Z';await assert.rejects(other.workflow().createHouseholdInterim(late),/review follows project exit/);assert.equal(other.counts.review,0);
});
test('entry retry after exit verification replacement recognizes the closed original rows',async()=>{
 const f=fixture(),entry=await f.workflow().createHouseholdEnrollment(entryInput()),input=exitInput();
 for(const member of input.members){const original=entry.members.find(m=>m.clientId===member.clientId);member.assessment.carryForward=[];member.assessment.rowWriteMode='mobile-in-place';member.assessment.endDates=[{parentField:'ROWS',recordsetId:original.recordsetIds.a,startDateField:'START',endDateField:'END',endDate:reviewDate}];member.assessment.subassessments=[row('replacement-'+member.clientId,exitDate)];}
 const result=await f.workflow().exitHousehold(input);assert.equal(f.exitCounts.end,2);assert.equal(new Set(result.members.flatMap(m=>Object.values(m.recordsetIds))).size,2);
 const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});assert.equal((await f.workflow().createHouseholdEnrollment(entryInput())).outcome,'already-present');assert.equal((await f.workflow().exitHousehold(input)).outcome,'already-present');assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);for(const id of [1,2])assert.equal(f.clients.get(id).rows.length,3);
});
test('exit definition drift and changed stable-key intent cannot mutate a verified exit',async()=>{
 const faults={},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(exitInput());const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});
 const changed=exitInput();changed.members[1].assessment.answers.TOTAL={value:12};await assert.rejects(f.workflow().exitHousehold(changed),/key conflicts/);
 faults.exitMetadata=structuredClone(metadata);faults.exitMetadata[0].description='Changed exit question';await assert.rejects(f.workflow().exitHousehold(exitInput()),/configuration changed/);assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);
});
test('exit status exposes each member identity and never consults external services',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(exitInput());
 f.enrollmentSession.readEnrollment=async()=>{throw Error('Unexpected server read');};f.api.households.get=async()=>{throw Error('Unexpected household read');};
 const status=await f.workflow().getHouseholdStatus({headClientId:1,key:'exit'});assert.equal(status.kind,'exit');assert.equal(status.stage,'verified');assert.deepEqual(status.members.map(m=>[m.clientId,m.enrollmentId,m.projectExitDate,m.exitSubgroupId]),[[1,50,new Date(exitDate).toISOString(),'exit-group-50'],[2,52,new Date(exitDate).toISOString(),'exit-group-50']]);
 for(const member of status.members){const individual=await f.workflow().getStatus({clientId:member.clientId,key:member.key});assert.equal(individual.kind,'exit');assert.equal(individual.stage,'verified');assert.equal(individual.exitSubgroupId,'exit-group-50');}
});
test('stored exits missing, unlinked or reidentified after verification are not repaired by writes',async()=>{
 for(const mutation of [f=>f.exits.delete(2),f=>f.exits.get(2).exitSubgroupId='different',f=>{for(const e of f.exits.values())e.exitSubgroupId='replaced';}]){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(exitInput());const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});mutation(f);await assert.rejects(f.workflow().exitHousehold(exitInput()));assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);
 }
});
test('partial exit verification rows block replay until the complete member batch is visible',async()=>{
 const faults={},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());faults.partialRowsClient=2;const input=exitInput();for(const member of input.members){member.assessment.carryForward=[];member.assessment.subassessments=[row('exit-a',exitDate),row('exit-b',exitDate)];}
 await assert.rejects(f.workflow().exitHousehold(input),/uncertain write/);const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});await assert.rejects(f.workflow().exitHousehold(input),/uncertain write/);assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);
 const remaining=structuredClone(f.clients.get(2).rows.at(-1));remaining.recordset_id=999;remaining.sub_assessment_list.find(q=>q.virt_field_name==='TYPE').answer_value='exit-b';f.clients.get(2).rows.push(remaining);
 await f.workflow().exitHousehold(input);assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);for(const id of [1,2])assert.equal(f.clients.get(id).rows.length,4);
});
test('concurrent household exit requests serialize one shared save and one assessment per member',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const input=exitInput(),reordered=exitInput();reordered.members.reverse();
 const results=await Promise.all([f.workflow().exitHousehold(input),f.workflow().exitHousehold(reordered)]);assert.deepEqual(results.map(r=>r.outcome),['verified','already-present']);assert.equal(f.exitCounts.save,1);assert.equal(f.counts.scalar,4);
});
test('real durable store resumes a household exit through a new factory without another write',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'wellsky-household-exit-'));
 try{const f=fixture(),workflow=()=>createEnrollmentWorkflow({api:f.api,discovery:f.discovery,helpers:f.helpers,enrollmentSession:f.enrollmentSession,exitUi:f.exitUi,store:createFileGwtMutationStore(directory)});await workflow().createHouseholdEnrollment(entryInput());await workflow().exitHousehold(exitInput());const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});assert.equal((await workflow().exitHousehold(exitInput())).outcome,'already-present');assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);}finally{await rm(directory,{recursive:true,force:true});}
});

const rentalDestination='Rental by client, with ongoing housing subsidy';
function subsidyExit(){return {...exitInput(),destination:rentalDestination,destinationDetails:{kind:'rental-subsidy',rentalSubsidyType:'HUD-VASH'}};}
function otherExit(){return {...exitInput(),destination:'Other (HUD)',destinationDetails:{kind:'other',explanation:'Synthetic destination explanation'},reasonForLeaving:'Other',reasonForLeavingOther:'Synthetic reason explanation'};}

test('household subsidy and separate Other exit details persist for every member and repeat without writes',async()=>{
 for(const input of [subsidyExit(),otherExit()]){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(input);
  for(const id of [1,2])assert.deepEqual(f.exitDetails.get(id),{destinationDetails:input.destinationDetails,reasonForLeavingOther:input.reasonForLeavingOther??null});
  const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});input.members.reverse();assert.equal((await f.workflow().exitHousehold(input)).outcome,'already-present');assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);
 }
});
test('exit details reject missing, irrelevant, mismatched or invalid text before writes',async()=>{
 const bad=[{...subsidyExit(),destinationDetails:undefined},{...otherExit(),destinationDetails:undefined},{...otherExit(),reasonForLeavingOther:undefined},{...exitInput(),destinationDetails:{kind:'other',explanation:'Irrelevant'}},{...exitInput(),reasonForLeavingOther:'Irrelevant'},{...subsidyExit(),destinationDetails:{kind:'other',explanation:'Wrong shape'}},{...otherExit(),destinationDetails:{kind:'rental-subsidy',rentalSubsidyType:'HUD-VASH'}},{...otherExit(),destinationDetails:{kind:'other',explanation:'Details',unexpected:true}}];
 for(const text of ['', ' ', ' leading','trailing ', 'a\nb','a\rb','a\tb','a\u0085b','a\u0000b','x'.repeat(101)]){bad.push({...otherExit(),destinationDetails:{kind:'other',explanation:text}});bad.push({...otherExit(),reasonForLeavingOther:text});}
 for(const input of bad){const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const before=structuredClone(f.counts);await assert.rejects(f.workflow().exitHousehold(input));assert.deepEqual(f.counts,before);assert.equal(f.exitCounts.save,0);assert.equal(f.exitCounts.validate,0);}
});
test('extra exit details require an authoritative details reader before saving',async()=>{
 const f=fixture();delete f.exitUi.readExitDetails;await f.workflow().createHouseholdEnrollment(entryInput());await assert.rejects(f.workflow().exitHousehold(subsidyExit()));assert.equal(f.exitCounts.save,0);
});
test('lost exit response reconciles exact extra details without replaying the save',async()=>{
 const f=fixture({lostExitResponse:true});await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(otherExit());assert.equal(f.exitCounts.save,1);await f.workflow().exitHousehold(otherExit());assert.equal(f.exitCounts.save,1);
});
test('existing and retried household exits reject per-member detail drift without writes',async()=>{
 for(const input of [subsidyExit(),otherExit()])for(const alreadyVerified of [false,true]){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());if(alreadyVerified)await f.workflow().exitHousehold(input);else for(const id of [1,2])f.setExit(id,input);
  f.exitDetails.get(2).destinationDetails=input.destinationDetails.kind==='other'?{kind:'other',explanation:'Changed explanation'}:{kind:'rental-subsidy',rentalSubsidyType:'Other subsidy'};
  const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});await assert.rejects(f.workflow().exitHousehold(input));assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);
 }
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(otherExit());f.exitDetails.get(2).reasonForLeavingOther='Changed reason';const before=structuredClone(f.counts);await assert.rejects(f.workflow().exitHousehold(otherExit()));assert.deepEqual(f.counts,before);assert.equal(f.exitCounts.save,1);
});
test('unexpected stored detail fields and failed detail reads block reconciliation',async()=>{
 const faults={},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(exitInput());f.exitDetails.get(2).reasonForLeavingOther='Unexpected hidden text';const before=structuredClone(f.counts);await assert.rejects(f.workflow().exitHousehold(exitInput()));assert.deepEqual(f.counts,before);
 f.exitDetails.get(2).reasonForLeavingOther=null;faults.exitDetailsReadFails=true;await assert.rejects(f.workflow().exitHousehold(exitInput()),/detail read/);assert.deepEqual(f.counts,before);assert.equal(f.exitCounts.save,1);
});
test('durable restart retains subsidy exit intent and prevents another write',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'wellsky-household-subsidy-exit-'));
 try{const f=fixture(),workflow=()=>createEnrollmentWorkflow({api:f.api,discovery:f.discovery,helpers:f.helpers,enrollmentSession:f.enrollmentSession,exitUi:f.exitUi,store:createFileGwtMutationStore(directory)});await workflow().createHouseholdEnrollment(entryInput());await workflow().exitHousehold(subsidyExit());const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});assert.equal((await workflow().exitHousehold(subsidyExit())).outcome,'already-present');assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);const changed=subsidyExit();changed.destinationDetails.rentalSubsidyType='Different subsidy';await assert.rejects(workflow().exitHousehold(changed),/key conflicts/);}finally{await rm(directory,{recursive:true,force:true});}
});

function selectedExit(ids,key='selected-exit',at=exitDate){const value=exitInput();return {...value,key,exitDate:at,members:value.members.filter(m=>ids.includes(m.clientId))};}
test('a singleton exit may exclude the head while preserving every unselected record',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const untouched=structuredClone({entry:f.entries.find(e=>e.clientId===1),client:f.clients.get(1)}),result=await f.workflow().exitHousehold(selectedExit([2]));
 assert.deepEqual(result.members.map(m=>m.clientId),[2]);assert.equal(result.members[0].enrollmentId,52);assert.deepEqual(f.exits.get(2).clientIds,[2]);assert.equal(f.exits.has(1),false);assert.deepEqual({entry:f.entries.find(e=>e.clientId===1),client:f.clients.get(1)},untouched);const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});assert.equal((await f.workflow().exitHousehold(selectedExit([2]))).outcome,'already-present');assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);
});
test('staggered singleton exits retain separate dates and groups and each retry writes nothing',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const first=selectedExit([2],'member-exit','2026-10-22T16:00:00Z'),second=selectedExit([1],'head-exit','2026-10-23T16:00:00Z');await f.workflow().exitHousehold(first);const preserved=structuredClone({entry:f.entries.find(e=>e.clientId===2),exit:f.exits.get(2),details:f.exitDetails.get(2),client:f.clients.get(2)});await f.workflow().exitHousehold(second);assert.deepEqual({entry:f.entries.find(e=>e.clientId===2),exit:f.exits.get(2),details:f.exitDetails.get(2),client:f.clients.get(2)},preserved);assert.notEqual(f.exits.get(1).exitSubgroupId,f.exits.get(2).exitSubgroupId);const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});await f.workflow().exitHousehold(first);await f.workflow().exitHousehold(second);assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);assert.equal(f.exitCounts.save,2);
});
test('selected exits preserve the complete known cohort and reject unknown or duplicate members',async()=>{
 for(const ids of [[],[3],[2,2]]){const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const input=selectedExit([2]);input.members=ids.map(clientId=>({clientId,assessment:exitInput().members[1].assessment}));const before=structuredClone(f.counts);await assert.rejects(f.workflow().exitHousehold(input));assert.deepEqual(f.counts,before);assert.equal(f.exitCounts.save,0);}
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());f.attachMember(3);const before=structuredClone(f.counts);await assert.rejects(f.workflow().exitHousehold(selectedExit([2])));assert.deepEqual(f.counts,before);assert.equal(f.exitCounts.save,0);
});
test('an exit that changes an unselected enrollment date or exit fails closed without replay',async()=>{
 for(const fault of ['changeUnselectedEntryDate','changeUnselectedExit']){const faults={[fault]:true},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());const before=structuredClone(f.counts);await assert.rejects(f.workflow().exitHousehold(selectedExit([2])));assert.deepEqual(f.counts,before);assert.equal(f.exitCounts.save,1);faults[fault]=false;await assert.rejects(f.workflow().exitHousehold(selectedExit([2])));assert.deepEqual(f.counts,before);assert.equal(f.exitCounts.save,1);}
});
test('a later selected exit refuses drift in an excluded members stored conditional details',async()=>{
 const faults={},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());const first={...otherExit(),key:'other-member-exit',members:[otherExit().members[1]]};await f.workflow().exitHousehold(first);faults.changeUnselectedDetails=true;const before=structuredClone(f.counts);await assert.rejects(f.workflow().exitHousehold(selectedExit([1],'later-head-exit')));assert.deepEqual(f.counts,before);assert.equal(f.exitCounts.save,2);
});
test('selected exit duplicate protection covers a lost response, stable membership and restarted journal',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'wellsky-selected-exit-'));
 try{const f=fixture({lostExitResponse:true}),workflow=()=>createEnrollmentWorkflow({api:f.api,discovery:f.discovery,helpers:f.helpers,enrollmentSession:f.enrollmentSession,exitUi:f.exitUi,store:createFileGwtMutationStore(directory)});await workflow().createHouseholdEnrollment(entryInput());await workflow().exitHousehold(selectedExit([2]));const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});assert.equal((await workflow().exitHousehold(selectedExit([2]))).outcome,'already-present');assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);await assert.rejects(workflow().exitHousehold(selectedExit([1])),/key conflicts/);assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);}finally{await rm(directory,{recursive:true,force:true});}
});

const childEntryDate='2026-10-21T16:00:00Z';
function additionInput(ids=[3]){return {key:'later-members',enrollmentKey:'entry',headClientId:1,entryDate:childEntryDate,members:ids.map(clientId=>({clientId,assessment:{...assessment(clientId),subassessments:[row('a',childEntryDate),row('b',childEntryDate)]}}))};}
function childExit(at=exitDate){return {...exitInput(),key:'child-exit',exitDate:at,members:[{clientId:3,assessment:{answers:{TOTAL:{value:3000},OPTIONAL:{value:'Child exit'}},carryForward:['ROWS']}}]};}
test('later child entry attaches once, applies only its date and preserves existing exits and answers',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(selectedExit([2],'early-exit','2026-10-20T16:00:00Z'));f.household.clients.find(c=>c.clientId===3).dateJoined=childEntryDate;
 const preserved=structuredClone({entries:f.entries,exits:[...f.exits],details:[...f.exitDetails],clients:[f.clients.get(1),f.clients.get(2)]});
 const result=await f.workflow().addHouseholdMembers(additionInput());assert.equal(result.outcome,'verified');assert.deepEqual(result.members.map(m=>[m.clientId,m.enrollmentId]),[[3,53]]);assert.equal(Date.parse(result.members[0].effectiveDate),Date.parse(childEntryDate));assert.equal(f.additionCounts.date,1);assert.equal(f.counts.entry,1);assert.equal(f.counts.attach,2);assert.equal(f.clients.get(3).rows.length,2);assert.deepEqual({entries:f.entries.filter(e=>e.clientId!==3),exits:[...f.exits],details:[...f.exitDetails],clients:[f.clients.get(1),f.clients.get(2)]},preserved);
 const status=await f.workflow().getHouseholdStatus({headClientId:1,key:'later-members'});assert.equal(status.kind,'addition');assert.equal(status.stage,'verified');assert.deepEqual(status.members.map(m=>m.clientId),[3]);assert.equal((await f.workflow().getStatus({clientId:3,key:status.members[0].key})).kind,'entry');
});
test('membership growth preserves addition, original entry and earlier selected-exit retries without writes',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const early=selectedExit([2],'early-exit','2026-10-20T16:00:00Z');await f.workflow().exitHousehold(early);await f.workflow().addHouseholdMembers(additionInput());const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts,additionCounts:f.additionCounts});
 assert.equal((await f.workflow().addHouseholdMembers(additionInput())).outcome,'already-present');assert.equal((await f.workflow().createHouseholdEnrollment(entryInput())).outcome,'already-present');assert.equal((await f.workflow().exitHousehold(early)).outcome,'already-present');assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts,additionCounts:f.additionCounts},before);
});
test('selected later-child exit uses the addition entry key and rejects an earlier date',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().addHouseholdMembers(additionInput());const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts});await assert.rejects(f.workflow().exitHousehold(childExit('2026-10-20T16:00:00Z')),/precedes entry/);assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts},before);
 const result=await f.workflow().exitHousehold(childExit());assert.deepEqual(result.members.map(m=>[m.clientId,m.enrollmentId]),[[3,53]]);assert.equal(f.exits.has(1),false);assert.equal(f.exits.has(2),false);
 const after=structuredClone({counts:f.counts,exitCounts:f.exitCounts,additionCounts:f.additionCounts});await f.workflow().exitHousehold(childExit());await f.workflow().addHouseholdMembers(additionInput());assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts,additionCounts:f.additionCounts},after);
});
test('later entry refuses invalid plans, existing members, root dates and unavailable date ports before attachment',async()=>{
 for(const change of [value=>value.members=[{clientId:1,assessment:assessment(1)}],value=>value.members=[{clientId:2,assessment:assessment(2)}],value=>value.entryDate=entryDate,value=>delete value.members[0].assessment.notApplicable]){const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const before=structuredClone(f.counts),input=additionInput();change(input);await assert.rejects(f.workflow().addHouseholdMembers(input));assert.deepEqual(f.counts,before);assert.equal(f.additionCounts.date,0);}
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const workflow=createEnrollmentWorkflow({api:f.api,store:f.store,discovery:f.discovery,helpers:f.helpers,enrollmentSession:f.enrollmentSession,exitUi:f.exitUi});await assert.rejects(workflow.addHouseholdMembers(additionInput()),/date port/);assert.equal(f.counts.attach,1);
});
test('lost successful entry-date response reconciles once and a noncommitted date never retries',async()=>{
 for(const commits of [true,false]){const faults=commits?{lostDateResponse:true}:{dateNoCommit:true},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());if(commits){await f.workflow().addHouseholdMembers(additionInput());await f.workflow().addHouseholdMembers(additionInput());}else{await assert.rejects(f.workflow().addHouseholdMembers(additionInput()));const before=structuredClone(f.counts);faults.dateNoCommit=false;await assert.rejects(f.workflow().addHouseholdMembers(additionInput()),/uncertain member entry date/);assert.deepEqual(f.counts,before);f.entries.find(e=>e.clientId===3).projectStartDate=childEntryDate;await f.workflow().addHouseholdMembers(additionInput());}assert.equal(f.additionCounts.date,1);assert.equal(f.counts.attach,2);assert.equal(f.clients.get(3).rows.length,2);}
});
test('an unverified member date preserves the original HTTP failure across a restart without replay',async()=>{
 const f=fixture();
 await f.workflow().createHouseholdEnrollment(entryInput());
 const denied=Object.assign(new Error('private upstream detail'),{status:401,kind:'auth'});let attempts=0;
 f.api.enrollments.updateEntryAssessment=async()=>{attempts++;throw denied;};
 const check=error=>error.code==='UNCERTAIN_MEMBER_ENTRY_DATE_REQUIRES_RECONCILIATION'&&
  error.committed==='unknown'&&error.status===401&&error.step==='memberEntryDate';
 await assert.rejects(f.workflow().addHouseholdMembers(additionInput()),error=>check(error)&&error.cause.errors[0]===denied);
 await assert.rejects(f.workflow().addHouseholdMembers(additionInput()),check);
 assert.equal(attempts,1);
 assert.equal(JSON.stringify([...f.journal.values()]).includes(denied.message),false);
});
test('a partial multi-member date stage preserves the completed date and blocks replay of the uncertain one',async()=>{
 const faults={dateNoCommitClient:4},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());await assert.rejects(f.workflow().addHouseholdMembers(additionInput([3,4])));assert.equal(Date.parse(f.entries.find(e=>e.clientId===3).projectStartDate),Date.parse(childEntryDate));assert.equal(Date.parse(f.entries.find(e=>e.clientId===4).projectStartDate),Date.parse(entryDate));assert.equal(f.clients.get(3).rows.length,0);assert.equal(f.additionCounts.date,2);
 await assert.rejects(f.workflow().addHouseholdMembers(additionInput([3,4])),/uncertain member entry date/);assert.equal(f.additionCounts.date,2);f.entries.find(e=>e.clientId===4).projectStartDate=childEntryDate;const result=await f.workflow().addHouseholdMembers(additionInput([3,4]));assert.deepEqual(result.members.map(m=>m.clientId),[3,4]);assert.equal(f.additionCounts.date,2);assert.equal(f.counts.attach,2);
});
test('addition rejects changes to an existing member at attachment or date-write time and never resends',async()=>{
 for(const fault of ['corruptAttachmentDate','corruptOtherDate','corruptOtherExit']){const faults={},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());faults[fault]=true;const before=structuredClone({scalar:f.counts.scalar,rows:f.counts.rows});await assert.rejects(f.workflow().addHouseholdMembers(additionInput()));assert.deepEqual({scalar:f.counts.scalar,rows:f.counts.rows},before);const after=structuredClone({counts:f.counts,additionCounts:f.additionCounts});faults[fault]=false;await assert.rejects(f.workflow().addHouseholdMembers(additionInput()));assert.deepEqual({counts:f.counts,additionCounts:f.additionCounts},after);}
});
test('durable later-member intent survives a new factory and rejects changed input under the same key',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'wellsky-member-addition-'));
 try{const f=fixture(),workflow=()=>createEnrollmentWorkflow({api:f.api,discovery:f.discovery,helpers:f.helpers,enrollmentSession:f.enrollmentSession,exitUi:f.exitUi,memberEntryDatePort:f.memberEntryDatePort,store:createFileGwtMutationStore(directory)});await workflow().createHouseholdEnrollment(entryInput());await workflow().addHouseholdMembers(additionInput());const before=structuredClone({counts:f.counts,additionCounts:f.additionCounts});assert.equal((await workflow().addHouseholdMembers(additionInput())).outcome,'already-present');assert.deepEqual({counts:f.counts,additionCounts:f.additionCounts},before);const changed=additionInput();changed.entryDate='2026-10-22T16:00:00Z';await assert.rejects(workflow().addHouseholdMembers(changed),/key conflicts/);assert.deepEqual({counts:f.counts,additionCounts:f.additionCounts},before);}finally{await rm(directory,{recursive:true,force:true});}
});
test('partial later-member attachment never resends and resumes after all requested members appear',async()=>{
 const faults={},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());faults.partialAttachment=true;
 await assert.rejects(f.workflow().addHouseholdMembers(additionInput([3,4])),/partial attachment/);assert.equal(f.counts.attach,2);assert.equal(f.additionCounts.date,0);await assert.rejects(f.workflow().addHouseholdMembers(additionInput([3,4])),/uncertain attachment/);assert.equal(f.counts.attach,2);
 f.attachMember(4);const result=await f.workflow().addHouseholdMembers(additionInput([3,4]));assert.deepEqual(result.members.map(m=>m.clientId),[3,4]);assert.equal(f.counts.attach,2);assert.equal(f.additionCounts.date,2);
});
test('later addition requires an open anchor and does not reopen exited enrollments',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(exitInput());const before=structuredClone({counts:f.counts,exitCounts:f.exitCounts,exits:[...f.exits]});await assert.rejects(f.workflow().addHouseholdMembers(additionInput()),/without an enrolled head of household/);assert.deepEqual({counts:f.counts,exitCounts:f.exitCounts,exits:[...f.exits]},before);assert.equal(f.additionCounts.date,0);
});
test('selected later-child interim respects its own entry date while the original head remains enrolled',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().addHouseholdMembers(additionInput());await f.workflow().exitHousehold(selectedExit([2],'other-member-before-child-review',childEntryDate));
 const review={key:'child-interim',enrollmentKey:'entry',headClientId:1,reviewDate,members:[{clientId:3,assessment:{answers:{TOTAL:{value:333}},notApplicable:{OPTIONAL:'Not applicable'},carryForward:['ROWS']}}]};const before=structuredClone(f.counts);await assert.rejects(f.workflow().createHouseholdInterim({...review,reviewDate:'2026-10-20T16:00:00Z'}),/precedes entry/);assert.deepEqual(f.counts,before);
 const result=await f.workflow().createHouseholdInterim(review);assert.deepEqual(result.members.map(m=>[m.clientId,m.enrollmentId,m.reviewId]),[[3,53,63]]);assert.deepEqual(f.clients.get(3).reviews[0].clientIds,[3]);assert.equal(f.clients.get(1).reviews.length,0);const after=structuredClone(f.counts);assert.equal((await f.workflow().createHouseholdInterim(review)).outcome,'already-present');assert.deepEqual(f.counts,after);
});
test('pending addition pins assessment metadata before the first child assessment journal exists',async()=>{
 const faults={dateNoCommit:true},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());await assert.rejects(f.workflow().addHouseholdMembers(additionInput()));
 const pending=await f.workflow().getHouseholdStatus({headClientId:1,key:'later-members'});assert.equal(pending.stage,'pending');assert.equal(await f.workflow().getStatus({clientId:3,key:pending.members[0].key}),null);assert.equal(f.clients.get(3).history.length,0);assert.equal(f.clients.get(3).rows.length,0);
 // The date becomes visible after an uncertain response, while the provider's entry metadata changes.
 faults.dateNoCommit=false;f.entries.find(e=>e.clientId===3).projectStartDate=childEntryDate;
 const definition=f.api.assessments.getDefinition;f.api.assessments.getDefinition=async request=>{const result=await definition(request);if(request.assessmentCode==='ENTRY')result.questions[0].description='Changed provider entry question';return result;};
 const before=structuredClone({counts:f.counts,additionCounts:f.additionCounts,exitCounts:f.exitCounts});await assert.rejects(f.workflow().addHouseholdMembers(additionInput()),/additional member assessment configuration changed/);assert.deepEqual({counts:f.counts,additionCounts:f.additionCounts,exitCounts:f.exitCounts},before);assert.equal(f.clients.get(3).history.length,0);assert.equal(f.clients.get(3).rows.length,0);
});

function headFixture(){
 const f=fixture(),getDefinition=f.api.assessments.getDefinition,get=f.api.assessments.get;
 const headQuestion=question(20,'HUD_RELATIONTOHOH','lookup',{picklistId:8,options:[{id:10,code:'RELATIONHOH_SELF',name:'Self (head of household)',picklistId:8,picklistCode:'HUD_RELATIONHOH',displayOrder:1},{id:11,code:'RELATIONHOH_HEAD_CHILD',name:"Head of household's child",picklistId:8,picklistCode:'HUD_RELATIONHOH',displayOrder:2}]});
 f.api.assessments.getDefinition=async input=>{const definition=await getDefinition(input);definition.questions.push(headQuestion);return definition;};
 f.api.assessments.get=async input=>{const found=f.clients.get(input.path.clientId).history.filter(h=>h.field==='HUD_RELATIONTOHOH'&&(!input.query?.dateEffective||Date.parse(h.date)<=Date.parse(input.query.dateEffective))).at(-1);return [...await get(input),{virt_field_name:'HUD_RELATIONTOHOH',question_type:'lookup',answer_value:found?.value??null,date_effective:found?.date??null}];};
 const entry=entryInput();for(const m of entry.members)m.assessment.answers.HUD_RELATIONTOHOH={option:{code:m.clientId===1?'RELATIONHOH_SELF':'RELATIONHOH_HEAD_CHILD'}};
 return {...f,entry};
}
test('a fresh enrollment can establish head relationships different from prior assessment history',async()=>{
 const f=headFixture();f.clients.get(1).history.push({field:'HUD_RELATIONTOHOH',value:'11',date:'2026-10-01T16:00:00Z'});f.clients.get(2).history.push({field:'HUD_RELATIONTOHOH',value:'10',date:'2026-10-01T16:00:00Z'});await f.workflow().createHouseholdEnrollment(f.entry);assert.equal(f.clients.get(1).history.filter(h=>h.field==='HUD_RELATIONTOHOH').at(-1).value,'10');assert.equal(f.clients.get(2).history.filter(h=>h.field==='HUD_RELATIONTOHOH').at(-1).value,'11');
});
test('household assessment cannot promote another member or demote the enrollment head',async()=>{
 for(const clientId of [1,2]){const f=headFixture();await f.workflow().createHouseholdEnrollment(f.entry);const input=interimInput();for(const m of input.members)m.assessment.carryForward.push('HUD_RELATIONTOHOH');const member=input.members.find(m=>m.clientId===clientId);member.assessment.carryForward=member.assessment.carryForward.filter(f=>f!=='HUD_RELATIONTOHOH');member.assessment.answers.HUD_RELATIONTOHOH={option:{code:clientId===1?'RELATIONHOH_HEAD_CHILD':'RELATIONHOH_SELF'}};const before=structuredClone(f.counts);await assert.rejects(f.workflow().createHouseholdInterim(input),/head of household change is a red flag/);assert.deepEqual(f.counts,before);}
});
test('later entrant cannot become enrollment head and no implicit retroactive correction is allowed',async()=>{
 const f=headFixture();await f.workflow().createHouseholdEnrollment(f.entry);const input={key:'child',enrollmentKey:'entry',headClientId:1,entryDate:reviewDate,members:[{clientId:3,assessment:assessment(3)}]};input.members[0].assessment.answers.HUD_RELATIONTOHOH={option:{code:'RELATIONHOH_SELF'}};const before=structuredClone(f.counts);await assert.rejects(f.workflow().addHouseholdMembers(input),/head of household change is a red flag/);assert.deepEqual(f.counts,before);
 f.household.clients[0].headofhouseholdStatus=false;f.household.clients[1].headofhouseholdStatus=true;
 await assert.rejects(f.workflow().createHouseholdInterim(interimInput()),/household head mismatch/);assert.deepEqual(f.counts,before);
});
test('stored assessment head drift is a red flag even when the new plan carries it forward',async()=>{
 const f=headFixture();await f.workflow().createHouseholdEnrollment(f.entry);f.clients.get(2).history.push({field:'HUD_RELATIONTOHOH',value:'10',date:reviewDate});const input=interimInput();for(const m of input.members)m.assessment.carryForward.push('HUD_RELATIONTOHOH');const before=structuredClone(f.counts);await assert.rejects(f.workflow().createHouseholdInterim(input),/head of household change is a red flag/);assert.deepEqual(f.counts,before);
});
test('unchanged head relationships carry forward and a selected RPC target is never promoted',async()=>{
 const f=headFixture();await f.workflow().createHouseholdEnrollment(f.entry);const input=interimInput();input.members=input.members.filter(m=>m.clientId===2);input.members[0].assessment.carryForward.push('HUD_RELATIONTOHOH');await f.workflow().createHouseholdInterim(input);assert.equal(f.household.clients.find(m=>m.headofhouseholdStatus).clientId,1);assert.equal(f.clients.get(2).history.find(h=>h.field==='HUD_RELATIONTOHOH').value,'11');
});

const mutationState=f=>structuredClone({counts:f.counts,exits:f.exitCounts,dates:f.additionCounts,journal:[...f.journal]});
test('a missing household head is an explicit data error before entry or further writes',async()=>{
 for(const existing of [false,true]){const f=fixture();if(existing)await f.workflow().createHouseholdEnrollment(entryInput());f.household.clients[0].headofhouseholdStatus=false;const before=mutationState(f);await assert.rejects(existing?f.workflow().createHouseholdInterim(interimInput()):f.workflow().createHouseholdEnrollment(entryInput()),/invalid enrollment data: household has no active head of household/);assert.deepEqual(mutationState(f),before);}
});
test('missing head enrollment in an authoritative group is an explicit data error',async()=>{
 const faults={},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());faults.snapshot={members:[{clientId:2,enrollmentId:52}]};const before=mutationState(f);await assert.rejects(f.workflow().createHouseholdInterim(interimInput()),/invalid enrollment data: enrollment has no head of household/);assert.deepEqual(mutationState(f),before);
});
test('head relationship cannot be omitted as not applicable for household or standalone entry',async()=>{
 for(const household of [false,true]){const f=headFixture(),plan=f.entry.members[0].assessment;delete plan.answers.HUD_RELATIONTOHOH;plan.notApplicable.HUD_RELATIONTOHOH='No head';const before=mutationState(f);await assert.rejects(household?f.workflow().createHouseholdEnrollment(f.entry):f.workflow().createEnrollment({key:'standalone',clientId:1,providerId:2,type:'HUD',entryDate,assessment:plan}),/invalid enrollment data: head of household relationship is missing/);assert.deepEqual(mutationState(f),before);}
});
test('head exit cannot strand another member and rejected intent leaves no reservation',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const headExit=selectedExit([1],'head-exit',reviewDate),before=mutationState(f);await assert.rejects(f.workflow().exitHousehold(headExit),/without an enrolled head of household/);assert.deepEqual(mutationState(f),before);
 // The member may exit separately at the same instant, then the head may exit.
 await f.workflow().exitHousehold(selectedExit([2],'member-exit',reviewDate));await f.workflow().exitHousehold(headExit);const saved=structuredClone({counts:f.counts,exits:f.exitCounts,dates:f.additionCounts});assert.equal((await f.workflow().exitHousehold(headExit)).outcome,'already-present');assert.deepEqual({counts:f.counts,exits:f.exitCounts,dates:f.additionCounts},saved);
});
test('a backdated head exit cannot precede an already recorded member exit',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(selectedExit([2],'member-exit',exitDate));const before=mutationState(f);await assert.rejects(f.workflow().exitHousehold(selectedExit([1],'head-exit',reviewDate)),/without an enrolled head of household/);assert.deepEqual(mutationState(f),before);
});
test('later child enrollment also prevents the head from exiting alone',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());await f.workflow().exitHousehold(selectedExit([2],'other-exit',reviewDate));await f.workflow().addHouseholdMembers(additionInput());const before=mutationState(f);await assert.rejects(f.workflow().exitHousehold(selectedExit([1],'head-exit',exitDate)),/without an enrolled head of household/);assert.deepEqual(mutationState(f),before);
 await f.workflow().exitHousehold(childExit());await f.workflow().exitHousehold(selectedExit([1],'head-exit',exitDate));const saved=structuredClone({counts:f.counts,exits:f.exitCounts,dates:f.additionCounts});await f.workflow().addHouseholdMembers(additionInput());await f.workflow().exitHousehold(childExit());await f.workflow().exitHousehold(selectedExit([1],'head-exit',exitDate));assert.deepEqual({counts:f.counts,exits:f.exitCounts,dates:f.additionCounts},saved);
});
test('existing orphaned enrollment blocks entry retries, additions, reviews and exits without writes',async()=>{
 for(const laterExit of [false,true])for(const operation of ['entry','addition','interim','exit']){const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());f.setExit(1,selectedExit([1],'external-head-exit',reviewDate));if(laterExit)f.setExit(2,selectedExit([2],'external-member-exit',exitDate));const before=mutationState(f);const attempt=()=>operation==='entry'?f.workflow().createHouseholdEnrollment(entryInput()):operation==='addition'?f.workflow().addHouseholdMembers(additionInput()):operation==='interim'?f.workflow().createHouseholdInterim(interimInput()):f.workflow().exitHousehold(selectedExit([2]));await assert.rejects(attempt(),/without an enrolled head of household/);assert.deepEqual(mutationState(f),before);}
});
test('missing or invalid authoritative head exit data cannot silently count as enrolled',async()=>{
 for(const exits of [[],[{clientId:1,enrollmentId:50,projectExitDate:'invalid'}]]){const faults={},f=fixture(faults);await f.workflow().createHouseholdEnrollment(entryInput());faults.snapshot={exits};const before=mutationState(f);await assert.rejects(f.workflow().createHouseholdInterim(interimInput()),/authoritative head of household exit dates required/);assert.deepEqual(mutationState(f),before);}
});

function householdBirthFixture(){
 const f=fixture(),births=new Map(),writes=new Map(),getDefinition=f.api.assessments.getDefinition;
 f.api.assessments.getDefinition=async args=>{const d=await getDefinition(args);d.questions.push(question(99,'SVPPROFDOB','date'));return d;};
 const get=f.api.assessments.get;f.api.assessments.get=async args=>[...await get(args),{virt_field_name:'SVPPROFDOB',question_type:'date',answer_value:'',date_effective:births.get(args.path.clientId)?.effectiveDate.replace(/\.000Z$/,'')??null}];
 f.api.assessmentsMobile.getAnswers=args=>f.api.assessments.get(args);
 f.api.clients.get=async({path})=>({clientId:path.clientId,isActive:true,svpprofdob:births.get(path.clientId)?.dateOfBirth??null});
 f.api.clients.update=async({path,body})=>{const id=path.client_id;writes.set(id,(writes.get(id)??0)+1);births.set(id,{dateOfBirth:body.svpprofdob.slice(0,10),effectiveDate:body.dateEffective});};
 const add=f.api.assessments.create;f.api.assessments.create=async args=>{assert.ok(!args.body.some(q=>q.virt_field_name==='SVPPROFDOB'));return add(args);};
 const ui={read:async id=>births.get(id)?.dateOfBirth??null,validateRestDate:async()=>{},correctAtEntry:async()=>{throw Error('Unexpected correction');}};
 const birthDates=createDateOfBirth({api:f.api,store:f.store,ui});
 const entry=entryInput();for(const member of entry.members)member.assessment.answers.SVPPROFDOB={value:member.clientId===1?'1984-02-29':'1992-07-03'};
 return {...f,births,writes,entry,birthDates,workflow:()=>createEnrollmentWorkflow({...f,birthDates})};
}
test('household DOB validation checks every member before enrollment or attachment',async()=>{
 const f=householdBirthFixture();f.entry.members[1].assessment.answers.SVPPROFDOB={value:'1999-02-29'};await assert.rejects(f.workflow().createHouseholdEnrollment(f.entry));assert.equal(f.counts.entry,0);assert.equal(f.counts.attach,0);assert.equal(f.writes.size,0);
});
test('household DOB values survive member-specific entry, later child addition, interim and reordered retries',async()=>{
 const f=householdBirthFixture();await f.workflow().createHouseholdEnrollment(f.entry);
 const child=additionInput();child.members[0].assessment.answers.SVPPROFDOB={value:'2026-10-20'};await f.workflow().addHouseholdMembers(child);
 const review=interimInput();review.members.push({clientId:3,assessment:{answers:{TOTAL:{value:300}},notApplicable:{OPTIONAL:'Synthetic not applicable'},carryForward:['ROWS']}});for(const member of review.members)member.assessment.carryForward.push('SVPPROFDOB');
 await f.workflow().createHouseholdInterim(review);const before=structuredClone({counts:f.counts,dates:f.additionCounts,writes:[...f.writes]});
 f.entry.members.reverse();review.members.reverse();assert.equal((await f.workflow().createHouseholdEnrollment(f.entry)).outcome,'already-present');assert.equal((await f.workflow().addHouseholdMembers(child)).outcome,'already-present');assert.equal((await f.workflow().createHouseholdInterim(review)).outcome,'already-present');
 assert.deepEqual({counts:f.counts,dates:f.additionCounts,writes:[...f.writes]},before);assert.deepEqual([...f.writes],[[1,1],[2,1],[3,1]]);assert.equal(f.births.get(1).dateOfBirth,'1984-02-29');assert.equal(f.births.get(2).dateOfBirth,'1992-07-03');assert.equal(f.births.get(3).dateOfBirth,'2026-10-20');assert.equal(f.births.get(3).effectiveDate,new Date(childEntryDate).toISOString());
});

test('household members retain distinct DOB-quality-only answers through entry and interim retries',async()=>{
 const f=fixture(),getDefinition=f.api.assessments.getDefinition,get=f.api.assessments.get;
 const extras=[question(99,'SVPPROFDOB','date'),question(100,'SVPPROFDOBTYPE','lookup',{options:[{id:91,code:'DOBTYPE_DONTKNOW',name:"Client doesn't know"},{id:92,code:'DOBTYPE_REFUSED',name:'Client prefers not to answer'}]})];
 f.api.assessments.getDefinition=async args=>{const d=await getDefinition(args);d.questions.push(...structuredClone(extras));return d;};
 f.api.assessments.get=async args=>[...await get(args),...extras.map(q=>{const h=f.clients.get(args.path.clientId).history.filter(h=>h.field===q.fieldName&&(!args.query?.dateEffective||Date.parse(h.date)<=Date.parse(args.query.dateEffective))).at(-1);return {virt_field_name:q.fieldName,question_type:q.questionType,answer_value:h?.value??null,date_effective:h?.date??null};})];
 f.api.enrollments.getComplete=async()=>assert.fail('Do not depend on complete enrollment reads');f.api.clients.update=async()=>assert.fail('Do not invent a DOB');
 const i=entryInput(),review=interimInput();for(const m of i.members){m.assessment.answers.SVPPROFDOBTYPE={option:{code:m.clientId===1?'DOBTYPE_DONTKNOW':'DOBTYPE_REFUSED'}};m.assessment.notApplicable.SVPPROFDOB='No DOB supplied';}
 for(const m of review.members){m.assessment.notApplicable.SVPPROFDOB='Still no DOB supplied';m.assessment.carryForward.push('SVPPROFDOBTYPE');}
 const first=await f.workflow().createHouseholdEnrollment(i),interim=await f.workflow().createHouseholdInterim(review);assert.ok([...first.members,...interim.members].every(m=>m.birthDate===undefined));
 const before=structuredClone(f.counts);i.members.reverse();review.members.reverse();assert.equal((await f.workflow().createHouseholdEnrollment(i)).outcome,'already-present');assert.equal((await f.workflow().createHouseholdInterim(review)).outcome,'already-present');assert.deepEqual(f.counts,before);
 for(const id of [1,2]){const history=f.clients.get(id).history;assert.equal(history.filter(h=>h.field==='SVPPROFDOB').length,0);assert.deepEqual(history.filter(h=>h.field==='SVPPROFDOBTYPE').map(h=>h.value),[id===1?'91':'92']);}
});

function nativeHouseholdFixture(){
 const f=headFixture(),read=f.enrollmentSession.readEnrollment;
 f.enrollmentSession.readEnrollment=async target=>({...await read(target),householdId:30,groupId:50,grouped:true});
 const withHead=input=>({...input,members:input.members.map(m=>({...m,assessment:{...m.assessment,carryForward:[...(m.assessment.carryForward??[]),'HUD_RELATIONTOHOH']}}))});
 return {...f,withHead};
}
test('native household discovery and adoption use the enrollment link without current household reads',async()=>{
 const f=nativeHouseholdFixture();await f.workflow().createHouseholdEnrollment(f.entry);f.journal.clear();
 f.api.households={get:async()=>assert.fail('Current household is not historical enrollment identity'),listForClient:async()=>assert.fail('Do not infer a household')};
 const input={key:'native-adopt',headClientId:1,headEnrollmentId:50},before=structuredClone(f.counts);
 const d=await f.workflow().discoverHouseholdEnrollment({headClientId:1,headEnrollmentId:50});assert.equal(d.householdId,30);assert.equal(d.groupId,50);assert.equal(d.householdSource,'native-enrollment');
 const adopted=await f.workflow().adoptHouseholdEnrollment(input);assert.equal(adopted.householdId,30);assert.equal(adopted.groupId,50);assert.deepEqual(f.counts,before);
 assert.equal((await f.workflow().adoptHouseholdEnrollment(input)).outcome,'already-present');assert.deepEqual(f.counts,before);
 const review=f.withHead({...interimInput(),enrollmentKey:input.key});await f.workflow().createHouseholdInterim(review);const reviewed=structuredClone(f.counts);await f.workflow().createHouseholdInterim(review);assert.deepEqual(f.counts,reviewed);
 const exit=f.withHead({...exitInput(),enrollmentKey:input.key});await f.workflow().exitHousehold(exit);const after=structuredClone({counts:f.counts,exits:f.exitCounts});await f.workflow().exitHousehold(exit);assert.deepEqual({counts:f.counts,exits:f.exitCounts},after);
});
test('native household and group mismatches refuse adoption before journaling or mutation',async()=>{
 for(const mode of ['null','different-household','different-group','missing-native-member']){
  const f=nativeHouseholdFixture();await f.workflow().createHouseholdEnrollment(f.entry);f.journal.clear();const read=f.enrollmentSession.readEnrollment;
  f.enrollmentSession.readEnrollment=async target=>{const s=await read(target);if(mode==='null')s.householdId=null;if(target.clientId===2){if(mode==='different-household')s.householdId=31;if(mode==='different-group')s.groupId=99;if(mode==='missing-native-member')delete s.householdId;}return s;};
  const before=structuredClone(f.counts);await assert.rejects(f.workflow().adoptHouseholdEnrollment({key:'native-adopt',headClientId:1,headEnrollmentId:50}),e=>e.committed===false);assert.equal(f.journal.size,0);assert.deepEqual(f.counts,before);
 }
});
test('explicit adoption cannot override the enrollment household, and native adoption needs original head evidence',async()=>{
 const f=nativeHouseholdFixture();await f.workflow().createHouseholdEnrollment(f.entry);f.journal.clear();const members=f.entries.map(({clientId,enrollmentId})=>({clientId,enrollmentId}));
 await assert.rejects(f.workflow().adoptHouseholdEnrollment({key:'wrong-household',householdId:31,headClientId:1,members}),e=>e.code==='ADOPTION_ENROLLMENT_HOUSEHOLD_MISMATCH'&&e.committed===false);
 await assert.rejects(f.workflow().adoptHouseholdEnrollment({key:'wrong-head',headClientId:2,headEnrollmentId:52}),/original enrollment head relationship|head coverage/);
 const g=fixture();await g.workflow().createHouseholdEnrollment(entryInput());g.journal.clear();const read=g.enrollmentSession.readEnrollment;g.enrollmentSession.readEnrollment=async t=>({...await read(t),householdId:30,groupId:50,grouped:true});
 await assert.rejects(g.workflow().adoptHouseholdEnrollment({key:'no-head-proof',headClientId:1,headEnrollmentId:50}),e=>e.code==='ADOPTION_HEAD_EVIDENCE_REQUIRED'&&e.committed===false);assert.equal(g.journal.size,0);
});
test('native lifecycle reads preserve legacy journal keys and no longer require current membership',async()=>{
 const f=headFixture();await f.workflow().createHouseholdEnrollment(f.entry);f.journal.clear();
 const explicit={key:'legacy',householdId:30,headClientId:1,members:f.entries.map(({clientId,enrollmentId})=>({clientId,enrollmentId}))};await f.workflow().adoptHouseholdEnrollment(explicit);
 const read=f.enrollmentSession.readEnrollment;f.enrollmentSession.readEnrollment=async target=>({...await read(target),householdId:30,groupId:50,grouped:true,householdClientIds:[target.clientId]});delete f.api.households;
 const before=structuredClone(f.counts);assert.equal((await f.workflow().adoptHouseholdEnrollment({key:'legacy',headClientId:1,headEnrollmentId:50})).outcome,'already-present');assert.deepEqual(f.counts,before);
 const review={...interimInput(),enrollmentKey:'legacy'};for(const m of review.members)m.assessment.carryForward.push('HUD_RELATIONTOHOH');await f.workflow().createHouseholdInterim(review);
 assert.equal((await f.workflow().getHouseholdStatus({headClientId:1,key:'legacy'})).groupId,50);
 const prior=structuredClone(f.counts);f.enrollmentSession.readEnrollment=async target=>({...await read(target),householdId:30,groupId:51,grouped:true});await assert.rejects(f.workflow().createHouseholdInterim({...review,key:'changed-group'}),e=>e.code==='HOUSEHOLD_NATIVE_LINK_CHANGED');assert.deepEqual(f.counts,prior);
});
test('existing native enrollment journals support reviews after household changes, but additions still require current membership',async()=>{
 const f=nativeHouseholdFixture();await f.workflow().createHouseholdEnrollment(f.entry);f.household.isActive=false;
 await f.workflow().createHouseholdInterim(f.withHead(interimInput()));assert.equal(f.counts.review,1);
 const before=structuredClone(f.counts);await assert.rejects(f.workflow().addHouseholdMembers({key:'additional',enrollmentKey:'entry',headClientId:1,entryDate:'2026-10-24T16:00:00Z',members:[{clientId:3,assessment:assessment(3)}]}));assert.deepEqual(f.counts,before);
});

const uiEntryExitTypes=['Basic','Basic Center Program Entry/Exit','HUD','PATH','Quick Call','RHY','Standard','Transitional Living Program Entry/Exit','VA'];
function typeWorkflow(f,type){return createEnrollmentWorkflow({...f,assessmentLocations:{[type]:{entry:'showHudEntry',interim:'showHudInterim',exit:'showHudExit'}}});}
for(const type of uiEntryExitTypes)test(`all lifecycle stages and later member dates support ${type}`,async()=>{
 const f=headFixture(),workflow=typeWorkflow(f,type);f.entry.type=type;
 const headPlan=input=>({...input,members:input.members.map(m=>({...m,assessment:{...m.assessment,carryForward:[...(m.assessment.carryForward??[]),'HUD_RELATIONTOHOH']}}))});
 await workflow.createHouseholdEnrollment(f.entry);
 const firstExit=headPlan({...exitInput(),key:'first-exit',members:exitInput().members.filter(m=>m.clientId===2)});await workflow.exitHousehold(firstExit);const exited=structuredClone(f.exits.get(2));
 const addition={key:'later',enrollmentKey:'entry',headClientId:1,entryDate:'2026-10-24T16:00:00Z',members:[{clientId:3,assessment:assessment(3)}]};
 addition.members[0].assessment.answers.HUD_RELATIONTOHOH={option:{code:'RELATIONHOH_HEAD_CHILD'}};for(const row of addition.members[0].assessment.subassessments)row.answers.START.value=addition.entryDate;
 await workflow.addHouseholdMembers(addition);assert.equal(f.additionCounts.date,1);assert.deepEqual(f.exits.get(2),exited);assert.equal(f.entries.find(e=>e.clientId===1).type,type);
 const review=headPlan({...interimInput(),reviewDate:'2026-10-25T16:00:00Z',members:interimInput().members.filter(m=>m.clientId===1)});await workflow.createHouseholdInterim(review);assert.deepEqual(f.clients.get(1).reviews[0].clientIds,[1]);assert.equal(f.clients.get(3).reviews.length,0);
 const after=structuredClone({counts:f.counts,dates:f.additionCounts,exits:f.exitCounts});await workflow.addHouseholdMembers(addition);await workflow.createHouseholdInterim(review);assert.deepEqual({counts:f.counts,dates:f.additionCounts,exits:f.exitCounts},after);
 const end=headPlan({...exitInput(),key:'remaining-exit',exitDate:'2026-10-26T16:00:00Z',members:[1,3].map(clientId=>({clientId,assessment:{answers:{TOTAL:{value:0}},notApplicable:{OPTIONAL:'Synthetic not applicable'},carryForward:['ROWS']}}))});await workflow.exitHousehold(end);const completed=structuredClone({counts:f.counts,dates:f.additionCounts,exits:f.exitCounts});await workflow.exitHousehold(end);assert.deepEqual({counts:f.counts,dates:f.additionCounts,exits:f.exitCounts},completed);assert.deepEqual(f.exits.get(2),exited);
});
test('member date plan refusal and legacy custom ports fail before attachment or new journal state',async()=>{
 for(const missing of [false,true]){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());const original=structuredClone([...f.journal]),before=structuredClone({counts:f.counts,dates:f.additionCounts});
  if(missing)delete f.memberEntryDatePort.validateMemberEntryDatePlan;else f.memberEntryDatePort.validateMemberEntryDatePlan=()=>{throw Error('Custom input-only refusal');};
  await assert.rejects(f.workflow().addHouseholdMembers(additionInput()),e=>e.code===(missing?'MEMBER_ENTRY_DATE_PORT_REQUIRED':'MEMBER_ENTRY_DATE_PREFLIGHT_FAILED')&&e.committed===false);
  assert.deepEqual({counts:f.counts,dates:f.additionCounts},before);assert.deepEqual([...f.journal],original);
 }
});
test('same-key Standard addition resumes a legacy after-attachment failure without duplicate attachment',async()=>{
 const f=fixture(),type='Standard',workflow=typeWorkflow(f,type);await workflow.createHouseholdEnrollment({...entryInput(),type});await workflow.exitHousehold({...exitInput(),key:'exit-child',members:exitInput().members.filter(m=>m.clientId===2)});
 const input=additionInput(),validate=f.memberEntryDatePort.validateMemberEntryDate;f.memberEntryDatePort.validateMemberEntryDate=async()=>{throw Error('Member entry date: program and complete household cohort required');};
 await assert.rejects(workflow.addHouseholdMembers(input),e=>e.committed==='unknown');const attached=f.entries.find(e=>e.clientId===3);assert.ok(attached);const id=attached.enrollmentId,attachments=f.counts.attach;
 assert.equal(f.additionCounts.date,0);f.memberEntryDatePort.validateMemberEntryDate=validate;
 await workflow.addHouseholdMembers(input);assert.equal(f.entries.find(e=>e.clientId===3).enrollmentId,id);assert.equal(f.counts.attach,attachments);assert.equal(f.additionCounts.date,1);
 const before=structuredClone({counts:f.counts,dates:f.additionCounts});assert.equal((await workflow.addHouseholdMembers(input)).outcome,'already-present');assert.deepEqual({counts:f.counts,dates:f.additionCounts},before);
});
for(const type of uiEntryExitTypes)test(`${type}: an attempted uncertain member-date write is never replayed`,async()=>{
 const f=fixture({dateNoCommit:true}),workflow=typeWorkflow(f,type);await workflow.createHouseholdEnrollment({...entryInput(),type});
 for(let i=0;i<2;i++)await assert.rejects(workflow.addHouseholdMembers(additionInput()),e=>e.committed==='unknown');
 assert.equal(f.additionCounts.date,1);assert.equal(f.entries.filter(e=>e.clientId===3).length,1);
});

function cachedHouseholdWorker(f){
 const counts={catalog:0,mobile:0}, original=f.discovery.getProviderAssessments;
 f.discovery.getProviderAssessments=async input=>{counts.catalog++;return original(input);};
 const raw=metadata.map(function convert(q){
  return {question_id:q.questionId,virt_field_name:q.fieldName,question_type:q.questionType,sub_assessment_question_list:q.children.map(convert)};
 });
 f.api.assessmentsMobile.getAnswers=async()=>{counts.mobile++;return structuredClone(raw);};
 const get=f.api.assessments.get;
 f.api.assessments.get=async args=>{
  const rows=await get(args);
  return rows.map((row,i)=>({...raw[i],...row}));
 };
 const worker=createEnrollmentWorkflow({...f,metadataCache:{store:f.store,revisions:[{id:'v1',effectiveFrom:'2020-01-01T00:00:00Z'}]}});
 return {worker,counts};
}

test('household member preflight and execution share configured forms while keeping member answers separate',async()=>{
 const f=fixture(),{worker,counts}=cachedHouseholdWorker(f);
 const result=await worker.createHouseholdEnrollment(entryInput());
 assert.deepEqual(counts,{catalog:1,mobile:2});
 assert.deepEqual(result.members.map(m=>m.clientId),[1,2]);
 assert.equal(new Set(result.members.flatMap(m=>Object.values(m.recordsetIds))).size,4);
});

test('household status reports the original mode and entry instant before the first member receipt',async()=>{
 for(const durable of [false,true]){
  const f=fixture(),{worker}=cachedHouseholdWorker(f);
  const writer=durable?worker:f.workflow(),reader=durable?f.workflow():worker;
  const write=f.store.write;
  let stopped=false;
  f.store.write=async(scope,records)=>{
   await write(scope,records);
   if(!stopped && records.some(r=>r.key==='entry'&&r.stage==='pending')){
    stopped=true;throw Error('worker interrupted after household preflight');
   }
  };
  await assert.rejects(writer.createHouseholdEnrollment(entryInput()),/worker interrupted/);
  const get=()=>reader.getHouseholdStatus({headClientId:1,key:'entry'});
  const pending=await get();
  assert.equal(pending.stage,'pending');
  assert.ok(pending.members.every(m=>m.enrollmentId===undefined));
  assert.equal(pending.entryDate,new Date(entryDate).toISOString());
  assert.equal(Object.hasOwn(pending,'durableDiscovery'),durable);
  if(durable)assert.equal(pending.durableDiscovery,true);
  f.store.write=write;
  await writer.createHouseholdEnrollment(entryInput());
  const verified=await get();
  assert.equal(verified.stage,'verified');
  assert.equal(verified.entryDate,pending.entryDate);
  assert.equal(verified.durableDiscovery,pending.durableDiscovery);
  assert.equal(await reader.getHouseholdStatus({headClientId:1,key:'absent'}),null);
 }
});

test('adoption status uses the first group write and can read older member evidence without migrating it',async()=>{
 const f=fixture(),{worker}=cachedHouseholdWorker(f);
 await worker.createHouseholdEnrollment(entryInput());
 f.entries.find(e=>e.clientId===2).projectStartDate=reviewDate;
 f.journal.clear();
 const input={key:'manual',householdId:30,headClientId:1,members:f.entries.map(({clientId,enrollmentId})=>({clientId,enrollmentId}))};
 const read=()=>f.workflow().getHouseholdStatus({headClientId:1,key:input.key});
 const write=f.store.write;
 f.store.write=async(scope,records)=>{
  await write(scope,records);
  if(records.some(r=>r.key===input.key&&r.stage==='pending'))throw Error('worker interrupted during adoption');
 };
 await assert.rejects(worker.adoptHouseholdEnrollment(input),/worker interrupted/);
 assert.equal((await read()).durableDiscovery,true);
 f.store.write=write;
 await assert.rejects(f.workflow().adoptHouseholdEnrollment(input),e=>e.code==='FORM_REVISION_UNAVAILABLE');
 assert.equal((await read()).stage,'pending');
 await worker.adoptHouseholdEnrollment(input);
 const group=[...f.journal.values()].flat().find(r=>r.key===input.key);
 delete group.memberRevisions; // 0.14.1 wrote revisions only in adopted members' snapshots.
 const before=structuredClone(f.journal);
 const status=await read();
 assert.equal(status.durableDiscovery,true);
 assert.equal(status.entryDate,new Date(entryDate).toISOString());
 assert.equal((await f.workflow().getStatus({key:status.members[1].key,clientId:2})).entryDate,new Date(reviewDate).toISOString());
 assert.deepEqual(f.journal,before);
 const memberRecords=[...f.journal.values()].find(records=>Array.isArray(records)&&records.some(r=>r.key===status.members[1].key));
 const member=memberRecords.pop();
 group.stage='pending';
 assert.equal(Object.hasOwn(await read(),'durableDiscovery'),false);
 memberRecords.push({...member,intentHash:'different-adoption'});
 assert.equal(Object.hasOwn(await read(),'durableDiscovery'),false);
 memberRecords[0]=member;
 delete member.formSnapshot;
 assert.equal(Object.hasOwn(await read(),'durableDiscovery'),false);
});

test('a verified blank DOB blocks the entire household until a staff correction verifies on a same-key retry',async()=>{
 const f=householdBirthFixture();
 f.births.set(1,{dateOfBirth:'1984-02-29',effectiveDate:new Date(entryDate).toISOString()});
 let staffCorrected=false;
 f.births.set(2,{dateOfBirth:'1992-07-03',effectiveDate:new Date(reviewDate).toISOString()});
 const get=f.api.assessments.get;
 f.api.assessments.get=async args=>{
  const rows=await get(args),dob=rows.find(q=>q.virt_field_name==='SVPPROFDOB');
  if(args.path.clientId===2){
   if(!args.query)dob.answer_value='1992-07-03 00:00:00-07';
   else if(Date.parse(args.query.dateEffective)<Date.parse(reviewDate)){
    const corrected=staffCorrected&&Date.parse(args.query.dateEffective)>=Date.parse(entryDate);
    Object.assign(dob,{answer_value:corrected?'1992-07-03 00:00:00-07':null,date_effective:corrected?entryDate.slice(0,19):null});
   }
  }
  return rows;
 };
 const attempt=()=>f.workflow().createHouseholdEnrollment(f.entry);
 const blank={code:'DOB_HISTORICAL_BACKFILL_UNSUPPORTED',dobHistoryReason:'blank-at-effective-date',nextAction:'staff-review',committed:false,step:'birth-date'};
 for(let i=0;i<2;i++)await assert.rejects(attempt(),blank);
 assert.equal(f.counts.entry,0);assert.equal(f.counts.attach,0);assert.equal(f.writes.size,0);assert.equal(f.journal.size,0);
 staffCorrected=true;
 assert.equal((await attempt()).members.length,2);
 assert.equal((await attempt()).outcome,'already-present');
 assert.equal(f.counts.entry,1);assert.equal(f.counts.attach,1);assert.equal(f.writes.size,0);
 assert.equal(f.births.get(2).effectiveDate,new Date(reviewDate).toISOString());
});
test('entry assessment checks its own head answer while household membership uses dates and head flags',async()=>{
 const f=headFixture();f.household.householdType=null;
 for(const m of f.household.clients)m.headofhouseholdRelationship=m.clientId===1?'Self':'Other relative';
 const prior={...f.household.clients[1],headofhouseholdRelationship:'Grandson',dateJoined:'2026-01-01T00:00:00Z',dateLeft:entryDate,isActive:false};
 f.household.clients.push(prior);
 await assert.rejects(f.workflow().createHouseholdEnrollment(f.entry),e=>e.code==='HOUSEHOLD_MEMBERSHIP_AMBIGUOUS'&&e.committed===false);
 assert.equal(f.counts.entry,0);
 prior.dateLeft='2026-03-01T00:00:00Z';
 const invalid=structuredClone(f.entry);
 invalid.members[1].assessment.answers.HUD_RELATIONTOHOH={option:{code:'RELATIONHOH_SELF'}};
 await assert.rejects(f.workflow().createHouseholdEnrollment(invalid),/head of household change is a red flag/);
 assert.equal(f.counts.entry,0);
 assert.equal((await f.workflow().createHouseholdEnrollment(f.entry)).members.length,2);
 assert.equal(f.clients.get(1).history.find(answer=>answer.field==='HUD_RELATIONTOHOH').value,'10');
 assert.equal(f.clients.get(2).history.find(answer=>answer.field==='HUD_RELATIONTOHOH').value,'11');
});

test('household entry pins the earlier DOB revision for each member before enrollment writes',async()=>{
 const f=householdBirthFixture();
 f.births.set(1,{dateOfBirth:'1984-02-29',effectiveDate:new Date(reviewDate).toISOString()});
 f.births.set(2,{dateOfBirth:'1992-07-03',effectiveDate:new Date(reviewDate).toISOString()});
 const read=f.api.assessments.get;
 let earlier='2026-10-17T16:00:00';
 f.api.assessments.get=async args=>{
  const rows=await read(args),dob=rows.find(q=>q.virt_field_name==='SVPPROFDOB');
  const clientId=args.path.clientId;
  Object.assign(dob,{question_id:99,client_id:clientId});
  if(args.query?.dateEffective&&Date.parse(args.query.dateEffective)<Date.parse(reviewDate)){
   Object.assign(dob,{answer_value:f.births.get(clientId).dateOfBirth+' 00:00:00-07',date_effective:clientId===2?earlier:'2026-10-17T16:00:00'});
  }
  return rows;
 };
 const run=()=>f.workflow().createHouseholdEnrollment(f.entry);
 assert.equal((await run()).members.length,2);
 assert.equal((await run()).outcome,'already-present');
 earlier='2026-10-18T16:00:00';
 await assert.rejects(run(),{code:'DOB_HISTORY_CONFLICT'});
 assert.equal(f.counts.entry,1);assert.equal(f.counts.attach,1);assert.equal(f.writes.size,0);
});


test('an earlier member Entry on the native rejoin day accepts the exact journaled interval',async()=>{
 const entryAt='2026-11-30T09:00:00Z',storedJoin='2026-11-30T17:00:00.000Z';
 for(const [joined,receipt,permitted] of [
  [storedJoin,storedJoin,true],
  ['2026-11-30T12:00:00.000Z',undefined,true],
  [storedJoin,undefined,false],
  [storedJoin,'2026-11-29T17:00:00.000Z',false],
 ]){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());
  const current=f.household.clients.find(c=>c.clientId===3);
  f.household.clients.push({...current,dateLeft:'2026-11-25T17:00:00Z'});
  current.dateJoined=joined;
  if(receipt)f.journal.set(JSON.stringify([testTenant,'household-management']),[{householdId:30,finished:[3],rejoinedAt:{3:receipt}}]);
  const plan=additionInput();plan.entryDate=entryAt;
  plan.members[0].assessment.subassessments=[row('a',entryAt),row('b',entryAt)];
  if(permitted){
   const result=await f.workflow().addHouseholdMembers(plan);
   assert.equal(result.members[0].effectiveDate,new Date(entryAt).toISOString());
  }else{
   const before=structuredClone(f.counts);
   await assert.rejects(f.workflow().addHouseholdMembers(plan),/member is not active in household at entry/);
   assert.deepEqual(f.counts,before);
  }
 }
});

test('an earlier CE member Entry can use a verified legacy roster when its saved membership intervals still match',async()=>{
 const entryAt='2026-11-30T09:00:00Z',joined='2026-11-30T17:00:00.000Z';
 for(const drift of [false,true]){
  const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());
  const current=f.household.clients.find(client=>client.clientId===3);
  const prior={...current,dateLeft:'2026-11-25T17:00:00Z'};
  f.household.clients.push(prior);
  current.dateJoined=joined;
  const target={householdId:30,householdType:null,members:f.household.clients.map(person=>({
   clientId:person.clientId,isActive:person.isActive,head:person.headofhouseholdStatus,relationship:person.headofhouseholdRelationship??null,
   dateJoined:new Date(person.dateJoined).toISOString(),dateEnded:person.dateLeft?new Date(person.dateLeft).toISOString():null,
  }))};
  f.journal.set(JSON.stringify([testTenant,'household-management']),[{version:1,stage:'verified',householdId:30,headClientId:1,finished:[3],target}]);
  if(drift)prior.dateLeft='2026-11-23T17:00:00Z';
  const plan=additionInput();plan.entryDate=entryAt;
  plan.members[0].assessment.subassessments=[row('a',entryAt),row('b',entryAt)];
  if(drift){
   const before=structuredClone(f.counts);
   await assert.rejects(f.workflow().addHouseholdMembers(plan),/member is not active in household at entry/);
   assert.deepEqual(f.counts,before);
  }else{
   const result=await f.workflow().addHouseholdMembers(plan);
   assert.equal(result.members[0].effectiveDate,new Date(entryAt).toISOString());
  }
 }
});

for(const scenario of ['active blank','scoped blank','blank head','missing question','wrong question','missing scoped client',
 'different scoped client','future scoped date','unresolved role text','unresolved role code','duplicate question ID','child Self','already exited']){
 test('native group adoption with '+scenario+' relationship evidence',async()=>{
  const f=nativeHouseholdFixture();await f.workflow().createHouseholdEnrollment(f.entry);f.journal.clear();
  const read=f.api.assessments.get,scoped=scenario.includes('scoped');
  const answers=async request=>{
   const result=await read(request);
   const role=result.find(row=>row.virt_field_name==='HUD_RELATIONTOHOH');
   const head=request.path.clientId===1;
   role.question_id=20;role.client_id=head?1:null;
   if(!head||scenario==='blank head'){role.answer_value=null;role.date_effective=null;}
   if(!head&&scenario==='unresolved role text')role.answer_value_text='Self';
   if(!head&&scenario==='unresolved role code')role.answer_value_code='RELATIONHOH_SELF';
   if(head&&scenario==='missing question')delete role.question_id;
   if(head&&scenario==='wrong question')role.question_id=100;
   if(!head&&scenario==='missing scoped client')delete role.client_id;
   if(!head&&scenario==='different scoped client')role.client_id=1;
   if(!head&&scenario==='future scoped date')role.date_effective=reviewDate;
   if(!head&&scenario==='duplicate question ID')result.push({...role,virt_field_name:'DIFFERENT'});
   if(!head&&scenario==='child Self'){role.answer_value='10';role.date_effective=entryDate;}
   return result;
  };
  f.api.assessments.get=answers;
  if(scoped)f.api.enrollments.getAssessment=({path,query})=>answers({path,query:{dateEffective:query.startDate}});
  if(scenario==='already exited')f.setExit(2,{exitDate,destination:'Rental',reasonForLeaving:'Completed',clientIds:[2]});
  const workflow=createEnrollmentWorkflow({...f,allowConcurrentMemberEnrollments:scoped});
  const adopt=()=>workflow.adoptHouseholdEnrollment({key:'saved-native-group',headClientId:1,headEnrollmentId:50});
  const before=structuredClone(f.counts);
  if(scenario==='active blank'||scenario==='scoped blank'){
   assert.equal((await adopt()).outcome,'verified');
   assert.equal((await adopt()).outcome,'already-present');
  }else await assert.rejects(adopt(),/original enrollment head relationship/);
  assert.deepEqual(f.counts,before);
 });
}

test('a legacy household exit can prove its saved member exit hashes after the native save',async()=>{
 const faults={exitMetadata:structuredClone(metadata)},f=fixture(faults);
 const providers=[];
 faults.exitMetadata[2].children.push(question(7,'VERIFIED_BY','lookup',{picklistId:20,options:providers}));
 const provider=id=>({id,code:'P'+id,name:'Provider '+id,picklistId:20,picklistCode:'PROVIDERS',displayOrder:id,hudVisibility:null});
 providers.push(provider(71));
 await f.workflow().createHouseholdEnrollment(entryInput());
 const snapshots=new Map();
 for(const clientId of [1,2])snapshots.set(clientId,await f.workflow().discoverExit({clientId,providerId:2,type:'HUD',entryDate:exitDate}));
 faults.exitDetailsReadFails=true;
 await assert.rejects(f.workflow().exitHousehold(exitInput()));
 assert.equal(f.exitCounts.save,1);
 const group=[...f.journal.values()].flat().find(j=>j.kind==='exit'&&j.exitSchemas);
 assert.equal(group.exitStep,'attempted');
 assert.deepEqual(group.members,{});
 // 0.18.2 saved only the exit digest per member at group preflight.
 for(const record of [...f.journal.values()].flat()){delete record.memberForms;delete record.catalogSnapshot;}
 faults.exitDetailsReadFails=false;
 providers.push(provider(72));
 const before=structuredClone(f.counts);
 await assert.rejects(f.workflow().exitHousehold(exitInput()),/exit assessment configuration changed/);
 const requested=[];
 const worker=createEnrollmentWorkflow({...f,readLegacyFormSnapshot:async lookup=>{
  requested.push(lookup);return snapshots.get(lookup.clientId);
 }});
 const result=await worker.exitHousehold(exitInput());
 assert.deepEqual(result.members.map(m=>m.enrollmentId),[50,52]);
 assert.deepEqual(requested.map(r=>r.exitSchemaHash),group.exitSchemas.map(s=>s.exitSchemaHash));
 assert.equal(f.exitCounts.save,1);
 assert.equal(f.counts.scalar,before.scalar+2);
 const after=structuredClone(f.counts);
 assert.equal((await worker.exitHousehold(exitInput())).outcome,'already-present');
 assert.deepEqual(f.counts,after);
 assert.equal(f.exitCounts.save,1);
});

test('amend a verified household review without creating another or accepting a partial selection',async()=>{
 const f=fixture(),w=f.workflow();
 await w.createHouseholdEnrollment(entryInput());
 const first=await w.createHouseholdInterim(interimInput());
 f.helpers.createInterimUpdate=async()=>assert.fail('must not create a review');
 const change={...interimInput(),key:'amend',members:interimInput().members.map((m,i)=>({
  clientId:m.clientId,amendReview:{enrollmentId:first.members[i].enrollmentId,reviewId:first.members[i].reviewId,previousAnswers:m.assessment.answers},
  assessment:{...m.assessment,answers:{TOTAL:{value:900+i}}}
 }))};
 const before=structuredClone(f.counts);
 await assert.rejects(w.createHouseholdInterim({...change,members:change.members.slice(0,1)}));
 assert.deepEqual(f.counts,before);
 const result=await w.createHouseholdInterim(change);
 assert.deepEqual(result.members.map(m=>m.reviewId),first.members.map(m=>m.reviewId));
 assert.equal(f.counts.review,1);
 assert.equal(f.counts.scalar,before.scalar+2);
});

test('current and projected coverage share one head snapshot and a later attempt reads again',async()=>{
 const f=fixture();await f.workflow().createHouseholdEnrollment(entryInput());
 const read=f.enrollmentSession.readEnrollment;let heads=0;
 f.enrollmentSession.readEnrollment=async target=>{if(target.clientId===1)heads++;return read(target);};
 const before=mutationState(f);
 for(let attempt=1;attempt<=2;attempt++){
  await assert.rejects(f.workflow().exitHousehold(selectedExit([1],'head-exit',reviewDate)),/without an enrolled head/);
  assert.equal(heads,attempt); // One shared anchor and coverage snapshot.
  assert.deepEqual(mutationState(f),before);
 }
});

for(const size of [4,6])test(size+' linked exits use three linear detail passes and a retry does not save again',async()=>{
 const ids=Array.from({length:size},(_,i)=>i+1);
 const f=fixture({},ids),wf=f.workflow(),read=f.exitUi.readExitDetails,seen=[];
 f.exitUi.readExitDetails=async t=>{seen.push(t.clientId);return read(t);};
 const start=entryInput(),end=exitInput();
 for(const clientId of ids.slice(2)){
  start.members.push({clientId,assessment:assessment(clientId)});
  end.members.push({...structuredClone(end.members[1]),clientId});
 }
 await wf.createHouseholdEnrollment(start);
 const result=await wf.exitHousehold(end);
 assert.equal(result.members.length,size);assert.equal(seen.length,3*size);
 for(const id of ids)assert.equal(seen.filter(v=>v===id).length,3);
 assert.equal((await wf.exitHousehold(end)).outcome,'already-present');
 assert.equal(f.exitCounts.save,1);
});

test('a linked exit changing during member processing prevents an assessment write',async()=>{
 const f=fixture(),wf=f.workflow(),read=f.enrollmentSession.readEnrollment;
 await wf.createHouseholdEnrollment(entryInput());
 const count=f.counts.scalar;
 let details=0;
 const get=f.exitUi.readExitDetails;
 f.exitUi.readExitDetails=async t=>{details++;return get(t);};
 f.enrollmentSession.readEnrollment=async t=>{
  const snapshot=await read(t);
  if(details>=2&&t.clientId===1)snapshot.exits.find(e=>e.clientId===2).destination='Different';
  return snapshot;
 };
 await assert.rejects(wf.exitHousehold(exitInput()),/existing exit conflicts/);
 assert.equal(f.counts.scalar,count);assert.equal(f.exitCounts.save,1);
});

test('final verification catches late detail drift and never replays a committed exit',async()=>{
 const f=fixture(),wf=f.workflow(),read=f.exitUi.readExitDetails;let n=0;
 await wf.createHouseholdEnrollment(entryInput());
 f.exitUi.readExitDetails=async t=>{
  if(t.clientId===1&&++n>=3)return {destinationDetails:null,reasonForLeavingOther:'changed'};
  return read(t);
 };
 await assert.rejects(wf.exitHousehold(exitInput()),/stored exit details conflict/);
 await assert.rejects(wf.exitHousehold(exitInput()),/stored exit details conflict/);
 assert.equal(f.exitCounts.save,1);
});

test('multi-member household workflows with metadataCache never re-lock shared form-metadata scopes on strict non-reentrant stores',async()=>{
 const f=fixture({},[1,2,3]);
 const als=new AsyncLocalStorage();
 const data=new Map();
 const strictStore={
  async withLock(scope,work){
   const parent=als.getStore();
   const held=parent??new Set();
   if(held.has(scope))throw Error('Journal scope is already locked by this operation');
   held.add(scope);
   try{
    await new Promise(resolve=>setTimeout(resolve,5));
    return await als.run(held,work);
   }finally{
    held.delete(scope);
   }
  },
  async read(scope){return structuredClone(data.get(scope)??[]);},
  async write(scope,records){data.set(scope,structuredClone(records));},
 };
 let discoveryCalls=0;
 const origDiscover=f.discovery.getProviderAssessments;
 f.discovery.getProviderAssessments=async args=>{discoveryCalls++;return origDiscover(args);};
 const origGet=f.api.assessments.get;
 f.api.assessments.get=async args=>(await origGet(args)).map(q=>({
  ...q,question_id:metadata.find(m=>m.fieldName===q.virt_field_name)?.questionId,
 }));
 f.api.assessmentsMobile.getAnswers=async()=>metadata.map(q=>({
  question_id:q.questionId,virt_field_name:q.fieldName,question_type:q.questionType,description:q.description,
  ...(q.children?.length?{sub_assessment_question_list:q.children.map(c=>({question_id:c.questionId,virt_field_name:c.fieldName,question_type:c.questionType,description:c.description}))}:{}),
 }));
 const wf=createEnrollmentWorkflow({
  api:f.api,store:strictStore,discovery:f.discovery,helpers:f.helpers,
  enrollmentSession:f.enrollmentSession,exitUi:f.exitUi,memberEntryDatePort:f.memberEntryDatePort,
  writeLabel:f.writeLabel,
  metadataCache:{store:strictStore,revisions:[{id:'p1',effectiveFrom:'2026-01-01T00:00:00Z'}]},
 });
 const start=entryInput();
 start.members.push({clientId:3,assessment:assessment(3)});
 const enrolled=await wf.createHouseholdEnrollment(start);
 assert.equal(enrolled.members.length,3);
 assert.equal(discoveryCalls,1);
 const rev=interimInput();
 rev.members.push({clientId:3,assessment:{answers:{TOTAL:{value:300}},notApplicable:{OPTIONAL:'Synthetic not applicable'},carryForward:['ROWS']}});
 const interim=await wf.createHouseholdInterim(rev);
 assert.equal(interim.members.length,3);
 const end=exitInput();
 end.members.push({...structuredClone(end.members[1]),clientId:3});
 const exited=await wf.exitHousehold(end);
 assert.equal(exited.members.length,3);
});
