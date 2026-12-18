const testTenant=process.env.WELLSKY_TEST_TENANT??'tenant-b';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createEnrollmentWorkflow,createFileGwtMutationStore} from '@choiceapps/communityservices-sdk/browser';
import {AuthError} from '@choiceapps/communityservices-sdk';
import {createRequire} from 'node:module';
import {createDateOfBirth} from '@choiceapps/communityservices-sdk/browser';

const entryDate='2026-10-19T16:00:00Z',reviewDate='2026-10-22T16:00:00Z';
const option=(id,code)=>({id,code,name:code,picklistId:1,picklistCode:'TEST',displayOrder:id,hudVisibility:null});
const question=(questionId,fieldName,questionType,extra={})=>({questionId,fieldName,questionType,description:fieldName,displayOrder:questionId,mandatory:false,showOnPrevious:true,picklistId:null,options:[],children:[],...extra});
const definition=()=>[
  question(1,'TOTAL','money'),question(2,'OPTIONAL','textbox'),
  question(3,'ROWS','sub_assessment',{children:[
    question(4,'TYPE','lookup',{options:[option(11,'A'),option(12,'B')]}),
    question(5,'RECEIVING','lookup',{options:[option(21,'NO'),option(22,'YES')]}),
    question(6,'START','date'),question(7,'END','date'),question(8,'AMOUNT','money'),
  ]}),
];
const row=(key,type,start=entryDate,receiving='NO')=>({key,parentField:'ROWS',answers:{TYPE:{option:{code:type}},RECEIVING:{option:{code:receiving}},START:{value:start},...(receiving==='YES'?{AMOUNT:{value:1000}}:{})}});
const entryInput=()=>({key:'entry-1',clientId:1,providerId:2,type:'HUD',entryDate,assessment:{answers:{TOTAL:{value:0}},notApplicable:{OPTIONAL:'Not applicable to this synthetic scenario'},subassessments:[row('a','A'),row('b','B')]}});

const exitInput=()=>({key:'exit-1',enrollmentKey:'entry-1',clientId:1,exitDate:'2026-10-24T16:00:00Z',destination:'Rental by client',reasonForLeaving:'Completed program',assessment:{answers:{TOTAL:{value:500}},carryForward:['ROWS'],notApplicable:{OPTIONAL:'Not applicable'}}});

/** Only external storage/API behavior is simulated; encoding, discovery, coverage,
 * semantic matching, journal stages, and workflow recovery use the real SDK. */
function fixture(faults={}) {
  const entries=[],reviews=[],rows=[],history=[],journal=new Map(),locks=new Map();
  const counts={enrollment:0,scalars:0,rows:0,endDates:0,review:0};let nextRow=100;
  const metadata=definition();
  const store={
    async withLock(scope,work){const previous=locks.get(scope)??Promise.resolve();let release;const gate=new Promise(resolve=>{release=resolve;});locks.set(scope,gate);await previous;try{return await work();}finally{release();}},
    async read(scope){return structuredClone(journal.get(scope)??[]);},
    async write(scope,records){journal.set(scope,structuredClone(records));},
  };
  const readAnswers=at=>metadata.map(q=>{
    if(q.questionType==='sub_assessment')return {virt_field_name:q.fieldName,question_type:q.questionType,sub_assessment_answer_list:structuredClone(rows.filter(r=>r.parentField===q.fieldName||!r.parentField&&q.fieldName==='ROWS'))};
    // Live generic reads omit yes/no answers saved at exactly the queried instant.
    const found=history.filter(h=>h.field===q.fieldName&&(!at||(q.questionType==='yes_no'?Date.parse(h.date)<Date.parse(at):Date.parse(h.date)<=Date.parse(at)))).at(-1);
    return {virt_field_name:q.fieldName,question_type:q.questionType,answer_value:found?.value??null,date_effective:found?.date.replace(/Z$/,'')??null};
  });
  const api={
    tenant:testTenant,
    clients:{async get(){return {clientId:1,isActive:true};}},
    providers:{async list(){return {count:1,values:[{providerId:2,providerName:'Synthetic program',active:true,operational:true,hudCompliant:true,parentProviderID:null,providerGrantType:null,dateAdded:'2026-01-01',dateUpdated:'2026-01-01'}]};}},
    enrollments:{
      async listForClient(){return {count:entries.length,values:structuredClone(entries)};},
      async createEntryAssessment({body}){counts.enrollment++;if(faults.noEnrollmentCommit)throw Error('Connection failed before acknowledgement');entries.push({enrollmentId:50,clientId:body.clientId,enrollmentProvider:body.providerId,type:body.type,projectStartDate:body.projectStartDate,projectExitDate:null,isActive:true});if(faults.lostEnrollmentResponse)throw Error('Response lost after commit');return entries[0];},
    },
    assessments:{
      async getDefinition({assessmentCode,effectiveDate}){return {tenant:api.tenant,assessmentCode,effectiveDate,retrievedAt:new Date().toISOString(),picklistEffectiveDate:'current',questions:structuredClone(metadata),unresolvedPicklists:[]};},
      async get({query}){return readAnswers(query?.dateEffective);},
      async create({body,query}){
        counts.standard=(counts.standard??0)+1;if(faults.noStandardCommit)throw Error('Standard write failed without acknowledgement');
        if(body.some(q=>q.question_type==='yes_no'&&q.answer_value===''))throw Object.assign(new Error('Provided answer for yes/no question is invalid'),{status:400,kind:'http'});
        const missing=metadata.filter(q=>q.mandatory&&!body.some(b=>b.virt_field_name===q.fieldName));if(missing.length)throw Error('All mandatory answers are not provided');
        for(const q of body){const meta=metadata.find(m=>m.fieldName===q.virt_field_name),value=q.answer_value===''?null:meta.questionType==='lookup'?String(meta.options.find(o=>o.name===q.answer_value).id):q.answer_value;history.push({field:q.virt_field_name,value,date:query.dateEffective});}
        if(faults.lostStandardResponse)throw Error('Response lost after commit');return {success:true};
      },
    },
    assessmentsMobile:{async addAnswer({body,query}){
      const isRows=body.some(q=>q.question_type==='sub_assessment');counts[isRows?'rows':'scalars']++;
      if(isRows&&faults.noRowsCommit)throw Error('Rows failed without acknowledgement');
      for(const q of body){
        if(q.question_type==='sub_assessment')for(const r of q.subAssessmentQuestionAnswers){
         if(r.recordset_id>0){
          const existing=rows.find(row=>row.recordset_id===r.recordset_id);assert.ok(existing,'update targets an existing row');assert.equal(r.isDeleted,false);
          for(const c of r.subAssessments){const cell=existing.sub_assessment_list.find(v=>v.virt_field_name===c.virt_field_name);assert.ok(cell);Object.assign(cell,c,{answer_value:c.answer_value||null});if(faults.partialCorrection)throw Error('Only one corrected cell committed');}
         }else rows.push({recordset_id:nextRow++,parentField:q.virt_field_name,sub_assessment_list:r.subAssessments.map(c=>({...c,answer_value:c.answer_value||null,date_effective:query.dateEffective.replace(/Z$/,'')}))});
         if(faults.partialRows)throw Error('Only first row committed');
        }
        else history.push({field:q.virt_field_name,value:q.answer_value,date:query.dateEffective});
      }
      if(isRows&&faults.lostRowsResponse||!isRows&&faults.lostScalarResponse)throw Error('Response lost after commit');
      return {success:true};
    }},
    subassessments:{async setEndDate({recordsetId,endDateField,endDate}){counts.endDates++;const record=rows.find(r=>r.recordset_id===recordsetId),cell=record?.sub_assessment_list.find(q=>q.virt_field_name===endDateField);assert.ok(cell);cell.answer_value=endDate;if(faults.lostEndResponse)throw Error('End response lost');return {status:'verified'};}},
  };
  const discovery={async getProviderAssessments({providerId}){return {providerId,defaults:['entry','interim'].map((phase,index)=>({location:index?'showHudInterim':'showHudEntry',resolution:'resolved',assessment:{assessmentId:index+1,code:phase.toUpperCase(),name:phase,assignedToAssessmentTab:true}}))};}};
  const helpers={async createInterimUpdate(input){if(!reviews.some(r=>r.reviewDate===input.reviewDate)){counts.review++;reviews.push({reviewId:60,type:'Update',reviewDate:input.reviewDate,clientIds:[input.clientId]});}return {outcome:'reconciled',snapshot:{reviews:structuredClone(reviews)}};}};
  return {standardAssessmentWrites:false,api,store,discovery,helpers,entries,reviews,rows,history,journal,counts,metadata,workflow:(options={})=>createEnrollmentWorkflow({api,store,discovery,helpers,standardAssessmentWrites:false,...options})};
}

function exitFixture(faults={}) {
 const f=fixture(faults),discover=f.discovery.getProviderAssessments;
 f.discovery.getProviderAssessments=async input=>{const catalog=await discover(input);catalog.defaults.push({location:'showHudExit',resolution:'resolved',assessment:{assessmentId:3,code:'EXIT',name:'exit',assignedToAssessmentTab:true}});return catalog;};
 const exit={clientId:1,enrollmentId:50,projectExitDate:null,destination:null,reasonForLeaving:null,exitSubgroupId:null,clientIds:[1],enrollmentIds:[50]};
 const details={destinationDetails:null,reasonForLeavingOther:null},counts={saves:0,validations:0};
 const enrollmentSession={async readEnrollment(target){
  assert.deepEqual(target,{clientId:1,enrollmentId:50});
  const snapshot={source:'gwt-rpc',tenant:testTenant,...target,providerId:2,enrollmentType:'HUD',projectStartDate:entryDate,members:[target],householdClientIds:[1],exits:[structuredClone(exit)],reviews:structuredClone(f.reviews)};
  faults.changeSnapshot?.(snapshot);return snapshot;
 }};
 const exitUi={
  async validateExit(){counts.validations++;if(faults.validationFailure)throw Error('Exit choice unavailable');},
  async readExitDetails(){return structuredClone(details);},
  async saveExit(input){
   counts.saves++;
   assert.ok([...f.journal.values()].flat().some(r=>r.key==='exit-1'&&r.steps.exit?.state==='attempted'),'journal precedes save');
   assert.deepEqual(input.clientIds,[1]);
   if(faults.noExitCommit)throw Error('Exit not acknowledged');
   Object.assign(exit,{projectExitDate:input.exitDate,destination:input.destination,reasonForLeaving:input.reasonForLeaving,exitSubgroupId:faults.subgroup??null});
   Object.assign(details,{destinationDetails:input.destinationDetails??null,reasonForLeavingOther:input.reasonForLeavingOther??null});
   if(faults.lostExitResponse)throw Error('Exit response lost');
  },
 };
 return {...f,exit,details,exitCounts:counts,enrollmentSession,exitUi,workflow:(options={})=>f.workflow({enrollmentSession,exitUi,...options})};
}

test('an individual exit accepts unrelated nested lookup catalog changes and replays without another exit',async()=>{
 const f=exitFixture(),workflow=f.workflow();
 await workflow.createEnrollment(entryInput());
 const lookup=f.metadata.find(q=>q.fieldName==='ROWS').children.find(q=>q.fieldName==='TYPE');
 lookup.options.push(option(99,'UNUSED'));
 const result=await workflow.exitEnrollment(exitInput());
 assert.equal(result.enrollmentId,50);
 lookup.options.at(-1).name='Renamed unused option';
 assert.equal((await workflow.exitEnrollment(exitInput())).outcome,'already-present');
 assert.equal(f.exitCounts.saves,1);
});

test('a hash-only 0.15.4 Entry can exit after catalog drift using its matching saved discovery',async()=>{
 const f=exitFixture(),{clientId,providerId,type,entryDate}=entryInput();
 const saved=await f.workflow().discover({clientId,providerId,type,entryDate});
 await f.workflow().createEnrollment(entryInput());
 const scope=JSON.stringify([f.api.tenant,'enrollment-workflow',clientId]);
 const entry=JSON.parse(await readFile(new URL('./fixtures/v0.15.4-catalog-entry.json',import.meta.url),'utf8'));
 f.journal.set(scope,[structuredClone(entry)]);
 const lookup=f.metadata.find(q=>q.fieldName==='ROWS').children.find(q=>q.fieldName==='TYPE');
 lookup.options.push(option(99,'UNUSED'));
 const changed=await f.workflow().discover({clientId,providerId,type,entryDate});
 const mismatch=f.workflow({readLegacyFormSnapshot:async()=>changed});
 await assert.rejects(mismatch.exitEnrollment(exitInput()),{code:'PROGRAM_ASSESSMENT_CONFIGURATION_CHANGED'});
 assert.equal(f.exitCounts.saves,0);
 const worker=f.workflow({readLegacyFormSnapshot:async target=>{
  assert.equal(target.clientId,clientId);
  assert.equal(target.schemaHash,entry.schemaHash);
  return structuredClone(saved);
 }});
 const previousPicklist=lookup.picklistId;
 lookup.picklistId=42;
 await assert.rejects(worker.exitEnrollment(exitInput()),{code:'PROGRAM_ASSESSMENT_CONFIGURATION_CHANGED'});
 assert.equal(f.exitCounts.saves,0);
 lookup.picklistId=previousPicklist;
 const result=await worker.exitEnrollment(exitInput());
 assert.equal(result.enrollmentId,entry.enrollmentId);
 assert.equal(f.exitCounts.saves,1);
});

test('a hash-only attempted exit uses its archived exit hash before reconciling a lost save',async()=>{
 const f=exitFixture({noExitCommit:true}),input=exitInput();
 await f.workflow().createEnrollment(entryInput());
 const saved=await f.workflow().discoverExit({clientId:1,providerId:2,type:'HUD',entryDate:input.exitDate});
 await assert.rejects(f.workflow().exitEnrollment(input),/uncertain write/);
 const pending=[...f.journal.values()].flat().find(record=>record.key===input.key);
 delete pending.catalogSnapshot;
 assert.equal(pending.steps.exit.state,'attempted');
 f.metadata.find(q=>q.fieldName==='ROWS').children[0].options.push(option(99,'UNUSED'));
 Object.assign(f.exit,{projectExitDate:input.exitDate,destination:input.destination,reasonForLeaving:input.reasonForLeaving});
 const wrong=structuredClone(saved);
 wrong.exit.definition.questions[0].description='Different exit question';
 const worker=archived=>f.workflow({readLegacyFormSnapshot:async target=>{
  assert.equal(target.exitSchemaHash,pending.exitSchemaHash);
  assert.equal(target.schemaHash,pending.schemaHash);
  return archived;
 }});
 await assert.rejects(worker(wrong).exitEnrollment(input),{code:'PROGRAM_ASSESSMENT_CONFIGURATION_CHANGED'});
 assert.equal((await worker(saved).exitEnrollment(input)).enrollmentId,50);
 assert.equal(f.exitCounts.saves,1);
});

test('standalone exit verifies metadata and assessment, with no household journal or API',async()=>{
 for(const subgroup of [undefined,'singleton-subgroup']){
  const f=exitFixture({subgroup});await f.workflow().createEnrollment(entryInput());
  const result=await f.workflow().exitEnrollment(exitInput());
  assert.equal(result.enrollmentId,50);assert.equal(result.projectExitDate,exitInput().exitDate.replace('Z','.000Z'));assert.equal(result.exitSubgroupId,subgroup??null);assert.equal(result.assessmentCode,'EXIT');
  assert.equal(f.history.at(-1).value,'500');assert.equal(f.history.at(-1).date,result.projectExitDate);
  const before=structuredClone(f.counts);
  const again=await f.workflow().exitEnrollment(exitInput());assert.equal(again.outcome,'already-present');assert.equal(f.exitCounts.saves,1);assert.deepEqual(f.counts,before);
  const status=await f.workflow().getStatus({clientId:1,key:'exit-1'});assert.equal(status.stage,'verified');assert.equal(status.kind,'exit');assert.equal(status.exitSubgroupId,subgroup??null);assert.ok(status.steps.some(s=>s.name==='exit'&&s.state==='verified'));
 }
});

test('adopting a manually entered standalone enrollment performs no server writes and enables exit',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());f.journal.clear();const before=structuredClone(f.counts);
 const input={key:'manual-entry',clientId:1,enrollmentId:50},adopted=await f.workflow().adoptEnrollment(input);
 assert.equal(adopted.enrollmentId,50);assert.deepEqual(adopted.recordsetIds,{});assert.deepEqual(f.counts,before);
 assert.equal((await f.workflow().adoptEnrollment(input)).outcome,'already-present');assert.deepEqual(f.counts,before);
 await assert.rejects(f.workflow().adoptEnrollment({...input,key:'different'}),/already journaled/);
 const exited=await f.workflow().exitEnrollment({...exitInput(),enrollmentKey:input.key});assert.equal(exited.enrollmentId,50);assert.equal(f.exitCounts.saves,1);
});
test('standalone adoption rejects incomplete context and linked groups before journaling',async()=>{
 for(const changeSnapshot of [s=>s.tenant='wrong',s=>s.enrollmentId=51,s=>s.members.push({clientId:2,enrollmentId:51}),s=>s.exits=[],s=>s.projectStartDate='bad']){
  const f=exitFixture({changeSnapshot});await f.workflow().createEnrollment(entryInput());f.journal.clear();const before=structuredClone(f.counts);
  await assert.rejects(f.workflow().adoptEnrollment({key:'manual',clientId:1,enrollmentId:50}));assert.equal(f.journal.size,0);assert.deepEqual(f.counts,before);
 }
});
test('adopted standalone entries support interims and scalar-only corrections',async()=>{
 for(const action of ['interim','correction']){
  const f=exitFixture();await f.workflow().createEnrollment(entryInput());f.journal.clear();await f.workflow().adoptEnrollment({key:'adopted',clientId:1,enrollmentId:50});
  const result=action==='interim'?await f.workflow().createInterim({key:'review',enrollmentKey:'adopted',clientId:1,reviewDate,assessment:exitInput().assessment}):await f.workflow().correctEntry({key:'correct',enrollmentKey:'adopted',clientId:1,answers:{TOTAL:{value:12}}});
  assert.equal(result.enrollmentId,50);assert.equal(f.counts.enrollment,1);
 }
});
test('adopted entries can bind existing row IDs and correct them without creating another row',async()=>{
 const f=exitFixture(),created=await f.workflow().createEnrollment(entryInput());f.journal.clear();await f.workflow().adoptEnrollment({key:'adopted',clientId:1,enrollmentId:50});
 const input={key:'bind-existing',enrollmentKey:'adopted',clientId:1,rows:[{key:'existing-a',parentField:'ROWS',recordsetId:created.recordsetIds.a},{key:'existing-b',parentField:'ROWS',recordsetId:created.recordsetIds.b}]},before=structuredClone(f.counts);
 const result=await f.workflow().registerEntryRows(input);assert.deepEqual(result.recordsetIds,{'existing-a':created.recordsetIds.a,'existing-b':created.recordsetIds.b});assert.deepEqual(f.counts,before);
 assert.equal((await f.workflow().registerEntryRows({...input,rows:[...input.rows].reverse()})).outcome,'already-present');assert.deepEqual(f.counts,before);
 await f.workflow().correctEntry({key:'change-path',rowWriteMode:'mobile-in-place',enrollmentKey:'adopted',clientId:1,subassessments:[{key:'existing-a',parentField:'ROWS',answers:{TYPE:{option:{code:'B'}}}}]});assert.equal(f.rows.length,2);
 assert.equal(f.rows.find(r=>r.recordset_id===created.recordsetIds.a).sub_assessment_list.find(c=>c.virt_field_name==='TYPE').answer_value,'12');
 const after=structuredClone(f.counts);await f.workflow().registerEntryRows(input);assert.deepEqual(f.counts,after);
 await assert.rejects(f.workflow().registerEntryRows({...input,rows:[{...input.rows[0],recordsetId:created.recordsetIds.b}]}),e=>e.code==='ROW_REGISTRATION_INTENT_CONFLICT'&&e.committed===false);
});
test('row registration refuses absent, wrongly scoped and duplicate bindings before writes',async()=>{
 const f=exitFixture(),created=await f.workflow().createEnrollment(entryInput());f.journal.clear();await f.workflow().adoptEnrollment({key:'adopted',clientId:1,enrollmentId:50});const before=structuredClone(f.counts);
 for(const rows of [[{key:'wrong',parentField:'ROWS',recordsetId:999}],[{key:'wrong',parentField:'OTHER',recordsetId:created.recordsetIds.a}],[{key:'a',parentField:'ROWS',recordsetId:created.recordsetIds.a},{key:'b',parentField:'ROWS',recordsetId:created.recordsetIds.a}]])await assert.rejects(f.workflow().registerEntryRows({key:'registration',enrollmentKey:'adopted',clientId:1,rows}),e=>typeof e.code==='string'&&e.committed===false);
 assert.deepEqual(f.counts,before);assert.deepEqual((await f.workflow().getStatus({clientId:1,key:'adopted'})).recordsetIds,{});
});
test('workflow errors classify known preflight failures and retain unknown after a write attempt',async()=>{
 const f=exitFixture();await assert.rejects(f.workflow().createEnrollment({...entryInput(),clientId:0}),e=>e.code==='CLIENT_ID_REQUIRED'&&e.committed===false&&e.operation==='createEnrollment');
 await f.workflow().createEnrollment(entryInput());
 f.api.assessments.create=async()=>{throw Object.assign(new Error('Rejected'),{status:400});};
 const correction={key:'bad',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}}};
 await assert.rejects(f.workflow().correctEntry(correction),e=>e.code==='ENTRY_CORRECTION_UNCERTAIN'&&e.committed==='unknown');
 await assert.rejects(f.workflow().resolveEntryCorrection({key:'bad',enrollmentKey:'entry-1',clientId:1,evidenceReference:'ref',confirmNotApplied:async()=>false}),e=>e.code==='INDEPENDENT_CONFIRMATION_REQUIRED'&&e.committed===false&&e.originalCommitted==='unknown');
});
test('standalone lost exit acknowledgement reconciles without resaving',async()=>{
 const f=exitFixture({lostExitResponse:true});await f.workflow().createEnrollment(entryInput());await f.workflow().exitEnrollment(exitInput());await f.workflow().exitEnrollment(exitInput());assert.equal(f.exitCounts.saves,1);
});
test('standalone unknown exit blocks resave and competing operations',async()=>{
 const f=exitFixture({noExitCommit:true});await f.workflow().createEnrollment(entryInput());const before=f.counts.scalars;
 await assert.rejects(f.workflow().exitEnrollment(exitInput()),/uncertain write/);
 await assert.rejects(f.workflow().exitEnrollment(exitInput()),/uncertain write/);
 await assert.rejects(f.workflow().exitEnrollment({...exitInput(),key:'another'}),/unfinished workflow/);
 await assert.rejects(f.workflow().createInterim({key:'review',enrollmentKey:'entry-1',clientId:1,reviewDate,assessment:exitInput().assessment}),/unfinished workflow/);
 assert.equal(f.exitCounts.saves,1);assert.equal(f.counts.scalars,before);
});
test('standalone exit requires the original verified entry and exit dependencies',async()=>{
 const f=exitFixture();await assert.rejects(f.workflow().exitEnrollment(exitInput()),/verified enrollment workflow/);
 await f.workflow().createEnrollment(entryInput());
 for(const options of [{enrollmentSession:undefined},{exitUi:undefined}])await assert.rejects(f.workflow(options).exitEnrollment(exitInput()),/exit UI and authoritative/);
 assert.equal(f.exitCounts.saves,0);
});
test('standalone exit validates dates, complete plans and UI choices before writes',async()=>{
 for(const change of [i=>i.exitDate='2026-10-18T16:00:00Z',i=>i.exitDate='2026-02-30T16:00:00Z',i=>i.assessment={},i=>i.destination='',i=>i.reasonForLeaving='']){
  const f=exitFixture();await f.workflow().createEnrollment(entryInput());const before=structuredClone(f.counts),input=exitInput();change(input);
  await assert.rejects(f.workflow().exitEnrollment(input));assert.equal(f.exitCounts.saves,0);assert.deepEqual(f.counts,before);
 }
 const f=exitFixture({validationFailure:true});await f.workflow().createEnrollment(entryInput());await assert.rejects(f.workflow().exitEnrollment(exitInput()),/choice unavailable/);assert.equal(await f.workflow().getStatus({clientId:1,key:'exit-1'}),null);
});
test('standalone exit refuses linked groups, mismatched context and incomplete authoritative reads',async()=>{
 const changes=[s=>s.members.push({clientId:2,enrollmentId:51}),s=>s.tenant='other',s=>s.providerId=3,s=>s.enrollmentType='VA',s=>s.enrollmentId=51,s=>s.projectStartDate=reviewDate,s=>s.exits=[],s=>s.exits[0].clientIds=[1,2],s=>s.exits[0].enrollmentIds=[50,51],s=>s.reviews=[{reviewDate:'2026-10-25T16:00:00Z'}]];
 for(const changeSnapshot of changes){
  const f=exitFixture({changeSnapshot});await f.workflow().createEnrollment(entryInput());const before=structuredClone(f.counts);
  await assert.rejects(f.workflow().exitEnrollment(exitInput()));assert.equal(f.exitCounts.saves,0);assert.deepEqual(f.counts,before);
 }
});
test('standalone exit adopts an exact existing exit and rejects conflicts or identity drift',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());Object.assign(f.exit,{projectExitDate:exitInput().exitDate,destination:'Rental by client (HUD)',reasonForLeaving:'Completed program'});
 await f.workflow().exitEnrollment(exitInput());assert.equal(f.exitCounts.saves,0);
 await assert.rejects(f.workflow().exitEnrollment({...exitInput(),destination:'Changed'}),/previous intent/);
 f.exit.exitSubgroupId='changed';await assert.rejects(f.workflow().exitEnrollment(exitInput()),/exit identity changed/);
});
test('standalone exit cannot overwrite a different existing exit',async()=>{
 for(const change of [e=>e.projectExitDate=reviewDate,e=>e.destination='Other',e=>e.reasonForLeaving='Other',e=>e.exitSubgroupId=undefined]){
  const f=exitFixture();await f.workflow().createEnrollment(entryInput());Object.assign(f.exit,{projectExitDate:exitInput().exitDate,destination:exitInput().destination,reasonForLeaving:exitInput().reasonForLeaving});change(f.exit);
  await assert.rejects(f.workflow().exitEnrollment(exitInput()),/conflicts/);assert.equal(f.exitCounts.saves,0);
 }
});
test('standalone exit retains conditional details and detects changed readback',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());
 const input={...exitInput(),destination:'Other',destinationDetails:{kind:'other',explanation:'Synthetic destination'},reasonForLeaving:'Other',reasonForLeavingOther:'Synthetic reason'};
 await f.workflow().exitEnrollment(input);assert.deepEqual(f.details.destinationDetails,input.destinationDetails);await f.workflow().exitEnrollment(input);assert.equal(f.exitCounts.saves,1);
 f.details.reasonForLeavingOther='Changed';await assert.rejects(f.workflow().exitEnrollment(input),/stored exit details conflict/);
});
test('standalone exit resumes assessment failure without repeating the saved exit',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());const save=f.api.assessmentsMobile.addAnswer;
 f.api.assessmentsMobile.addAnswer=async input=>{await save(input);throw Error('Lost scalar acknowledgement');};
 await f.workflow().exitEnrollment(exitInput());await f.workflow().exitEnrollment(exitInput());assert.equal(f.exitCounts.saves,1);
});
test('concurrent standalone exit calls share the client journal lock',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());const results=await Promise.all([f.workflow().exitEnrollment(exitInput()),f.workflow().exitEnrollment(exitInput())]);assert.equal(f.exitCounts.saves,1);assert.deepEqual(results.map(r=>r.outcome),['verified','already-present']);
});

test('yes/no clear is rejected before any scalar or row write and before a correction journal is created',async()=>{
 const f=exitFixture();f.metadata.push(question(9,'YESNO','yes_no'));const entry=entryInput();entry.assessment.notApplicable.YESNO='Not collected';await f.workflow().createEnrollment(entry);let sent=0;
 f.api.assessments.create=async()=>{sent++;throw Object.assign(new Error('Provided answer for yes/no question is invalid'),{status:400,kind:'http'});};
 const before=structuredClone(f.counts);
 await assert.rejects(f.workflow().correctEntry({key:'bad-clear',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}},clear:['YESNO'],subassessments:[{key:'a',parentField:'ROWS',clear:['AMOUNT']}]}),e=>e.code==='UNSUPPORTED_YES_NO_CLEAR'&&e.fields.includes('YESNO'));
 assert.equal(sent,0);assert.deepEqual(f.counts,before);assert.equal(await f.workflow().getStatus({clientId:1,key:'bad-clear'}),null);
});
test('correction HTTP status survives helper replacement without persisting response bodies or replaying a 400',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());let sent=0;
 const cause=Object.assign(new Error('Synthetic invalid lookup'),{status:400,kind:'http',responseBody:'PRIVATE_RESPONSE_SENTINEL'});
 f.api.assessments.create=async()=>{sent++;throw cause;};
 const input={key:'rejected-correction',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}}};
 await assert.rejects(f.workflow().correctEntry(input),e=>e.status===400&&e.cause===cause&&e.code==='ENTRY_CORRECTION_UNCERTAIN');
 await assert.rejects(f.workflow().correctEntry(input),e=>e.status===400&&e.code==='ENTRY_CORRECTION_UNCERTAIN');
 assert.equal(sent,1);const status=await f.workflow().getStatus({clientId:1,key:input.key});assert.deepEqual(status.steps.find(s=>s.name==='scalars').failure,{status:400,kind:'http'});
 assert.ok(!JSON.stringify([...f.journal]).includes('PRIVATE_RESPONSE_SENTINEL'));
});
test('explicit rejection resolution keeps history and requires independent confirmation before a new correction key',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());const originalWrite=f.api.assessments.create;let attempts=0;
 f.api.assessments.create=async()=>{attempts++;throw Object.assign(new Error('Invalid input'),{status:400,kind:'http'});};
 const input={key:'rejected',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}}};await assert.rejects(f.workflow().correctEntry(input));
 const record=[...f.journal.values()].flat().find(r=>r.key===input.key),originalHash=record.intentHash;
 const resolution={key:input.key,enrollmentKey:input.enrollmentKey,clientId:1,evidenceReference:'review-123',confirmNotApplied:async evidence=>{assert.equal(evidence.matchesBefore,true);assert.equal(evidence.steps[0].failure.status,400);return true;}};
 await assert.rejects(f.workflow().resolveEntryCorrection({...resolution,confirmNotApplied:async()=>false}),/independent non-application/);
 const resolved=await f.workflow().resolveEntryCorrection(resolution);assert.equal(resolved.outcome,'rejected');assert.equal(attempts,1);
 const status=await f.workflow().getStatus({clientId:1,key:input.key});assert.equal(status.stage,'rejected');assert.equal(status.steps[0].state,'attempted');assert.equal(status.resolution.evidenceReference,'review-123');
 assert.equal([...f.journal.values()].flat().find(r=>r.key===input.key).intentHash,originalHash);
 await assert.rejects(f.workflow().correctEntry(input),e=>e.code==='ENTRY_CORRECTION_REJECTED');
 f.api.assessments.create=originalWrite;await f.workflow().correctEntry({...input,key:'corrected-intent',answers:{TOTAL:{value:13}}});
 assert.equal((await f.workflow().resolveEntryCorrection(resolution)).outcome,'already-rejected');await f.workflow().createEnrollment(entryInput());assert.equal(f.history.filter(h=>h.field==='TOTAL').at(-1).value,'13');
});
test('rejection resolution supports older journals without failure metadata but cannot erase a partial commit',async()=>{
 for(const partial of [false,true]){
  const f=exitFixture();await f.workflow().createEnrollment(entryInput());let confirmed=0;
  f.api.assessments.create=async({query})=>{if(partial)f.history.push({field:'TOTAL',value:'12',date:query.dateEffective});throw Object.assign(new Error('Rejected'),{status:400});};
  const input={key:'old-correction',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12},OPTIONAL:{value:'Changed'}}};await assert.rejects(f.workflow().correctEntry(input));
  for(const records of f.journal.values()){const r=records.find(r=>r.key===input.key);if(r)delete r.steps.scalars.failure;}
  const resolution={key:input.key,enrollmentKey:input.enrollmentKey,clientId:1,evidenceReference:'external-verification',confirmNotApplied:async()=>{confirmed++;return true;}};
  if(partial){await assert.rejects(f.workflow().resolveEntryCorrection(resolution),/differs from its pre-write/);assert.equal(confirmed,0);assert.equal((await f.workflow().getStatus({clientId:1,key:input.key})).stage,'pending');}
  else assert.equal((await f.workflow().resolveEntryCorrection(resolution)).outcome,'rejected');
 }
});
test('resolution rechecks state after independent confirmation and refuses intervening changes',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());f.api.assessments.create=async()=>{throw Object.assign(new Error('Rejected'),{status:400});};
 const input={key:'correction',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}}};await assert.rejects(f.workflow().correctEntry(input));
 await assert.rejects(f.workflow().resolveEntryCorrection({key:input.key,enrollmentKey:input.enrollmentKey,clientId:1,evidenceReference:'review',confirmNotApplied:async()=>{f.history.push({field:'TOTAL',value:'99',date:entryDate});return true;}}),/changed during resolution/);
 assert.equal((await f.workflow().getStatus({clientId:1,key:input.key})).stage,'pending');
});
test('correction keeps both write and reconciliation errors while surfacing the original HTTP status',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());const read=f.api.assessments.get;let attempted=false;
 const writeError=Object.assign(new Error('Rejected'),{status:400,kind:'http'}),readError=Object.assign(new Error('Read failed'),{status:503,kind:'http'});
 f.api.assessments.create=async()=>{attempted=true;throw writeError;};f.api.assessments.get=async input=>{if(attempted)throw readError;return read(input);};
 await assert.rejects(f.workflow().correctEntry({key:'correction',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}}}),e=>e.status===400&&e.cause instanceof AggregateError&&e.cause.errors[0]===writeError&&e.cause.errors[1]===readError);
});
test('a 400 after a committed correction verifies successfully and cannot be resolved as rejected',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());const write=f.api.assessments.create;
 f.api.assessments.create=async input=>{await write(input);throw Object.assign(new Error('Response failure after commit'),{status:400,kind:'http'});};
 const input={key:'correction',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}}};assert.equal((await f.workflow().correctEntry(input)).outcome,'verified');
 await assert.rejects(f.workflow().resolveEntryCorrection({key:input.key,enrollmentKey:input.enrollmentKey,clientId:1,evidenceReference:'incorrect-claim',confirmNotApplied:async()=>true}),/verified correction cannot be rejected/);
});
test('entry correction updates scalars and existing rows, clears values and preserves original entry retries',async()=>{
 const f=exitFixture();f.metadata.push(question(9,'YESNO','yes_no'));
 const entry=entryInput();delete entry.assessment.notApplicable.OPTIONAL;entry.assessment.answers.OPTIONAL={value:'Old location'};entry.assessment.answers.YESNO={value:true};
 const workflow=()=>f.workflow({yesNoWrites:'standard',writeLabel:(_q,o)=>o.name}),created=await workflow().createEnrollment(entry),ids=created.recordsetIds;
 const input={key:'path-change',rowWriteMode:'mobile-in-place',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12},YESNO:{value:false}},clear:['OPTIONAL'],subassessments:[{key:'a',parentField:'ROWS',answers:{TYPE:{option:{code:'B'}}},clear:['AMOUNT']},{key:'b',parentField:'ROWS',answers:{TYPE:{option:{code:'A'}}}}]};
 const result=await workflow().correctEntry(input);assert.deepEqual(result.recordsetIds,ids);assert.equal(f.rows.length,2);
 assert.equal(f.rows.find(r=>r.recordset_id===ids.a).sub_assessment_list.find(q=>q.virt_field_name==='TYPE').answer_value,'12');
 assert.equal(f.rows[0].sub_assessment_list.find(q=>q.virt_field_name==='START').answer_value,entryDate);
 assert.equal(f.history.filter(h=>h.field==='OPTIONAL').at(-1).value,null);assert.equal(f.history.filter(h=>h.field==='YESNO').at(-1).value,'No');
 const before=structuredClone(f.counts);assert.equal((await workflow().correctEntry(input)).outcome,'already-present');
 assert.equal((await workflow().createEnrollment(entry)).outcome,'already-present');assert.deepEqual(f.counts,before);
 const reverse={...input,key:'path-change-back',answers:{TOTAL:{value:0},OPTIONAL:{value:'Old location'},YESNO:{value:true}},clear:[],subassessments:[{key:'a',parentField:'ROWS',answers:{TYPE:{option:{code:'A'}}}},{key:'b',parentField:'ROWS',answers:{TYPE:{option:{code:'B'}}}}]};
 await workflow().correctEntry(reverse);assert.equal(f.history.filter(h=>h.field==='YESNO').at(-1).value,'Yes');assert.equal(f.rows.length,2);
 const after=structuredClone(f.counts);await workflow().correctEntry(input);await workflow().createEnrollment(entry);assert.deepEqual(f.counts,after);
});
// Model the standard route: labels are written, reads return option IDs, and
// appending assigns a new ID even if a previously allocated ID was retired.
function installStandardRowWriter(f) {
 const writeScalars=f.api.assessments.create, bodies=[];
 let nextId=200;
 async function save({body,query}) {
  await writeScalars({body:body.filter(q=>q.question_type!=='sub_assessment'),query});
  for(const parent of body.filter(q=>q.question_type==='sub_assessment')){
   const children=f.metadata.find(q=>q.fieldName===parent.virt_field_name).children;
   for(const row of parent.subAssessmentQuestionAnswers){
    assert.deepEqual(Object.keys(row),['subAssessments']);
    const cells=row.subAssessments.map(cell=>{
     const meta=children.find(c=>c.fieldName===cell.virt_field_name);
     let stored=cell.answer_value;
     if(meta.questionType==='lookup'&&stored)stored=String(meta.options.find(o=>o.name===stored).id);
     return {...cell,answer_value:stored||null};
    });
    f.rows.push({parentField:parent.virt_field_name,recordset_id:nextId++,sub_assessment_list:cells});
   }
  }
 }
 f.api.assessments.create=async args=>{
  bodies.push(structuredClone(args.body));
  await save(args);
 };
 return {bodies,save};
}

function rowReplacementFixture(){
 const f=exitFixture(),{bodies,save}=installStandardRowWriter(f);
 const appends=[],deactivations=[];
 const entry=entryInput();
 entry.assessment.subassessments[0]=row('a','A',entryDate,'YES');
 f.metadata.find(q=>q.fieldName==='TOTAL').mandatory=true;
 const target={clientId:1,enrollmentId:50,providerId:2,assessmentCode:'ENTRY',parentField:'ROWS'};
 f.api.enrollments.updateEntryAssessment=async({query,body})=>{
  appends.push(structuredClone(body));
  assert.deepEqual(query,{enrollment_id:50});
  assert.equal(body.assessmentCode,'ENTRY');
  assert.equal(Date.parse(body.projectStartDate),Date.parse(entryDate));
  const savedTotal=f.history.filter(h=>h.field==='TOTAL').at(-1).value;
  assert.equal(body.assessmentQuestions.find(q=>q.virt_field_name==='TOTAL')?.answer_value,savedTotal);
  await save({body:body.assessmentQuestions,query:{dateEffective:body.projectStartDate}});
 };
 f.api.enrollments.getAssessment=async({path,query})=>{
  assert.deepEqual(path,{clientId:1,assessmentCode:'ENTRY'});
  assert.equal(query.dataCollectionPoint,'entry');
  assert.equal(query.enrollmentType,'HUD');
  assert.equal(query.providerName,'Synthetic program');
  assert.equal(Date.parse(query.startDate),Date.parse(entryDate));
  return f.api.assessments.get({path,query:{dateEffective:query.startDate}});
 };
 f.api.assessmentsMobile.getAnswers=async({path})=>(await f.api.assessments.get({path})).map(q=>({
  ...q,question_id:f.metadata.find(m=>m.fieldName===q.virt_field_name).questionId,
 }));
 f.api.assessmentsMobile.addAnswer=async({path,body})=>{
  assert.deepEqual(path,{clientId:1,assessmentCode:'ENTRY'});
  assert.equal(body.length,1);
  const [parent]=body;
  assert.equal(parent.virt_field_name,'ROWS');
  assert.equal(parent.subAssessmentQuestionAnswers.length,1);
  const [record]=parent.subAssessmentQuestionAnswers;
  assert.equal(record.isDeleted,true);
  assert.deepEqual(record.subAssessments,[]);
  const index=f.rows.findIndex(r=>r.recordset_id===record.recordset_id);
  assert.notEqual(index,-1);
  deactivations.push(record.recordset_id);
  f.rows.splice(index,1);
 };
 const workflow=(options={})=>f.workflow({
  standardAssessmentWrites:true,writeLabel:(_q,o)=>o.name,...options,
 });
 const correction={key:'row-correction',clientId:1,enrollmentKey:entry.key,
  subassessments:[{key:'a',parentField:'ROWS',answers:{TYPE:{option:{code:'B'}}}}]};
 return {...f,workflow,entry,correction,target,appends,deactivations,standardBodies:bodies};
}

test('standard Entry row replacement persists the active ID across corrections and original Entry replay',async()=>{
 const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
 const initial=created.recordsetIds,neighbor=structuredClone(f.rows.find(r=>r.recordset_id===initial.b));
 const first=await f.workflow().correctEntry(f.correction),replacement=first.recordsetIds.a;
 assert.ok(Number.isSafeInteger(replacement)&&replacement>0);
 assert.notEqual(replacement,initial.a);
 assert.deepEqual(first.recordsetIds,{a:replacement,b:initial.b});
 assert.deepEqual(f.deactivations,[initial.a]);
 const stored=Object.fromEntries(f.rows.find(r=>r.recordset_id===replacement).sub_assessment_list.map(c=>[c.virt_field_name,c.answer_value]));
 assert.equal(stored.TYPE,'12');
 assert.equal(stored.RECEIVING,'22');
 assert.equal(stored.AMOUNT,'1000');
 assert.equal(Date.parse(stored.START),Date.parse(entryDate));
 assert.deepEqual(f.rows.find(r=>r.recordset_id===initial.b),neighbor);
 assert.equal((await f.workflow().correctEntry(f.correction)).outcome,'already-present');
 const next={...f.correction,key:'next-correction',subassessments:[{key:'a',parentField:'ROWS',clear:['AMOUNT']}]};
 const second=await f.workflow().correctEntry(next),active=second.recordsetIds.a;
 assert.ok(active>0&&active!==replacement&&active!==initial.a);
 assert.deepEqual(f.deactivations,[initial.a,replacement]);
 assert.equal(f.appends.length,2);
 assert.deepEqual((await f.workflow().getStatus({clientId:1,key:f.entry.key})).recordsetIds,second.recordsetIds);
 const counts=structuredClone(f.counts);
 for(const replay of [await f.workflow().correctEntry(f.correction),await f.workflow().correctEntry(next),await f.workflow().createEnrollment(f.entry)]){
  assert.equal(replay.outcome,'already-present');
  assert.deepEqual(replay.recordsetIds,second.recordsetIds);
 }
 assert.deepEqual(f.counts,counts);
 assert.deepEqual(f.deactivations,[initial.a,replacement]);
 assert.deepEqual(f.rows.map(r=>r.recordset_id).sort(),[initial.b,active].sort());
});

test('standard Entry row replacement keeps the verified ID for a new key whose answers already match',async()=>{
 const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
 const input={...f.correction,key:'same-value',subassessments:[{key:'a',parentField:'ROWS',answers:{TYPE:{option:{code:'A'}}}}]};
 const before=structuredClone(f.counts);
 assert.deepEqual((await f.workflow().correctEntry(input)).recordsetIds,created.recordsetIds);
 assert.equal((await f.workflow().correctEntry(input)).outcome,'already-present');
 assert.deepEqual(f.counts,before);
 assert.deepEqual(f.appends,[]);
 assert.deepEqual(f.deactivations,[]);
});

test('standard Entry row replacement follows a registered key when the original recordset is gone',async()=>{
 const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
 f.journal.clear();
 await f.workflow().adoptEnrollment({key:'adopted',clientId:1,enrollmentId:50});
 const registration={key:'register',enrollmentKey:'adopted',clientId:1,
  rows:[{key:'imported',parentField:'ROWS',recordsetId:created.recordsetIds.a}]};
 await f.workflow().registerEntryRows(registration);
 const correction={...f.correction,enrollmentKey:'adopted',subassessments:[{...f.correction.subassessments[0],key:'imported'}]};
 const result=await f.workflow().correctEntry(correction);
 assert.notEqual(result.recordsetIds.imported,created.recordsetIds.a);
 const replay=await f.workflow().registerEntryRows(registration);
 assert.equal(replay.outcome,'already-present');
 assert.deepEqual(replay.recordsetIds,result.recordsetIds);
 assert.equal(f.appends.length,1);
 assert.deepEqual(f.deactivations,[created.recordsetIds.a]);
});

test('an optional Entry visibility check can hold deactivation and the same key resumes without a second append',async()=>{
 const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
 const checks=[];
 const blocked=f.workflow({verifyReplacementVisibility:async target=>{checks.push(target);return false;}});
 await assert.rejects(blocked.correctEntry(f.correction),{code:'ENTRY_REPLACEMENT_VISIBILITY_UNVERIFIED'});
 assert.deepEqual(checks,[{...f.target,originalRecordsetId:created.recordsetIds.a,replacementRecordsetId:f.rows.at(-1).recordset_id}]);
 assert.equal(f.appends.length,1);
 assert.deepEqual(f.deactivations,[]);
 assert.equal((await blocked.getStatus({clientId:1,key:f.entry.key})).recordsetIds.a,created.recordsetIds.a);
 const statusInput={clientId:1,key:f.correction.key};
 const pending=await blocked.getStatus(statusInput);
 assert.deepEqual(pending.rowReplacements,[{key:'a',parentField:'ROWS',originalRecordsetId:created.recordsetIds.a,
  replacementRecordsetId:f.rows.at(-1).recordset_id,deactivation:'pending'}]);
 const result=await f.workflow().correctEntry(f.correction);
 assert.notEqual(result.recordsetIds.a,created.recordsetIds.a);
 assert.equal(f.appends.length,1);
 assert.deepEqual(f.deactivations,[created.recordsetIds.a]);
 assert.deepEqual((await blocked.getStatus(statusInput)).rowReplacements,[{...pending.rowReplacements[0],deactivation:'verified'}]);
});

test('standard Entry row replacement resumes a multi-row correction at its second visibility check',async()=>{
 const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
 const correction={...f.correction,subassessments:[
  ...f.correction.subassessments,{key:'b',parentField:'ROWS',answers:{TYPE:{option:{code:'A'}}}},
 ]};
 await assert.rejects(f.workflow({verifyReplacementVisibility:async evidence=>evidence.originalRecordsetId===created.recordsetIds.a}).correctEntry(correction));
 assert.deepEqual(f.deactivations,[created.recordsetIds.a]);
 assert.equal(f.appends.length,2);
 const result=await f.workflow().correctEntry(correction);
 assert.deepEqual(f.deactivations,[created.recordsetIds.a,created.recordsetIds.b]);
 assert.equal(f.appends.length,2);
 assert.deepEqual(f.rows.map(r=>r.recordset_id).sort(),Object.values(result.recordsetIds).sort());
 assert.deepEqual((await f.workflow().createEnrollment(f.entry)).recordsetIds,result.recordsetIds);
});

test('standard Entry row replacement reconciles a lost append and a lost deactivation response',async()=>{
 const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
 const append=f.api.enrollments.updateEntryAssessment,remove=f.api.assessmentsMobile.addAnswer;
 f.api.enrollments.updateEntryAssessment=async args=>{await append(args);throw Error('Lost append response');};
 f.api.assessmentsMobile.addAnswer=async args=>{await remove(args);throw Error('Lost deactivation response');};
 const saved=await f.workflow().correctEntry(f.correction);
 assert.notEqual(saved.recordsetIds.a,created.recordsetIds.a);
 assert.equal((await f.workflow().correctEntry(f.correction)).outcome,'already-present');
 assert.equal(f.appends.length,1);
 assert.deepEqual(f.deactivations,[created.recordsetIds.a]);
});

test('standard Entry row replacement never resends an uncertain deactivation',async()=>{
 const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
 let attempts=0;
 f.api.assessmentsMobile.addAnswer=async()=>{attempts++;return {success:true};};
 for(let replay=0;replay<2;replay++)await assert.rejects(f.workflow().correctEntry(f.correction),{code:'ENTRY_CORRECTION_UNCERTAIN'});
 assert.equal(attempts,1);
 assert.equal(f.appends.length,1);
 assert.deepEqual((await f.workflow().getStatus({clientId:1,key:f.entry.key})).recordsetIds,created.recordsetIds);
});

for(const scenario of ['recorded 401','0.18.2 journal','already deactivated','second 401','lost retry response',
 'timeout','wrong operation','replacement changed','scoped mismatch','incomplete dated response','incomplete mobile response',
 'provider changed','journal enrollment changed','optional visibility check']) {
 test('standard Entry deactivation recovery: '+scenario,async()=>{
  const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
  const original=created.recordsetIds.a,remove=f.api.assessmentsMobile.addAnswer;
  let attempts=0;
  f.api.assessmentsMobile.addAnswer=async request=>{
   assert.deepEqual(request.body[0].subAssessmentQuestionAnswers,[{recordset_id:original,isDeleted:true,subAssessments:[]}]);
   if(++attempts===1){
    if(scenario==='timeout')throw Object.assign(Error('timed out'),{kind:'timeout'});
    throw new AuthError(scenario==='wrong operation'?standardAnswerPost:mobileRowPost,401);
   }
   if(scenario==='second 401')throw new AuthError(mobileRowPost,401);
   if(scenario==='lost retry response')throw Error('connection lost');
   return remove(request);
  };
  const resume=()=>f.workflow().correctEntry(f.correction);
  await assert.rejects(resume(),{code:'ENTRY_CORRECTION_UNCERTAIN'});
  const replacement=f.rows.at(-1).recordset_id;
  const correction=[...f.journal.values()].flat().find(r=>r.key===f.correction.key);
  assert.equal(correction.steps['append:'+original].state,'verified');
  assert.equal(correction.rowPlans[0].replacementId,replacement);
  assert.deepEqual(f.deactivations,[]);
  if(scenario==='0.18.2 journal')correction.steps['deactivate:'+original]={state:'attempted',failure:{status:401,kind:'auth'}};
  if(scenario==='already deactivated')f.rows.splice(f.rows.findIndex(r=>r.recordset_id===original),1);
  if(scenario==='replacement changed')f.rows.at(-1).sub_assessment_list.find(c=>c.virt_field_name==='AMOUNT').answer_value='7';
  if(scenario==='scoped mismatch'){
   const get=f.api.enrollments.getAssessment;
   f.api.enrollments.getAssessment=async r=>{
    const data=await get(r),parent=data.find(q=>q.virt_field_name==='ROWS');
    parent.sub_assessment_answer_list=parent.sub_assessment_answer_list.filter(row=>row.recordset_id!==replacement);
    return data;
   };
  }
  if(scenario==='incomplete dated response'){
   const get=f.api.assessments.get,dated=Date.parse(entryDate)+1000;
   f.api.assessments.get=async r=>Date.parse(r.query?.dateEffective)===dated?{value:await get(r),'@odata.nextLink':'more'}:get(r);
  }
  if(scenario==='incomplete mobile response'){
   const get=f.api.assessmentsMobile.getAnswers;
   f.api.assessmentsMobile.getAnswers=async r=>({value:await get(r),'@odata.nextLink':'more'});
  }
  if(scenario==='provider changed'){
   const read=f.enrollmentSession.readEnrollment;
   f.enrollmentSession.readEnrollment=async r=>({...await read(r),providerId:999});
  }
  if(scenario==='journal enrollment changed')correction.enrollmentId++;
  if(scenario==='optional visibility check'){
   const checks=[];
   const workflow=f.workflow({verifyReplacementVisibility:async target=>{checks.push(target);return false;}});
   await assert.rejects(workflow.correctEntry(f.correction),{code:'ENTRY_REPLACEMENT_VISIBILITY_UNVERIFIED'});
   assert.deepEqual(checks,[{...f.target,originalRecordsetId:original,replacementRecordsetId:replacement}]);
   assert.equal(attempts,1);
  }
  if(['recorded 401','0.18.2 journal','already deactivated','optional visibility check'].includes(scenario)){
   assert.deepEqual((await resume()).recordsetIds,{...created.recordsetIds,a:replacement});
   assert.equal((await resume()).outcome,'already-present');
   assert.equal((await f.workflow().createEnrollment(f.entry)).recordsetIds.a,replacement);
   assert.equal(attempts,scenario==='already deactivated'?1:2);
   assert.deepEqual(f.deactivations,scenario==='already deactivated'?[]:[original]);
  }else{
   for(let i=0;i<3;i++)await assert.rejects(resume());
   assert.equal(attempts,['lost retry response','second 401'].includes(scenario)?2:1);
   assert.deepEqual(f.deactivations,[]);
   assert.equal((await f.workflow().getStatus({clientId:1,key:f.entry.key})).recordsetIds.a,original);
  }
  assert.equal(f.appends.length,1);
 });
}

test('standard Entry row replacement leaves ambiguous or enrollment-invisible new rows pending on replay',async()=>{
 for(const failure of ['duplicate','missing-scoped']){
  const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
  const append=f.api.enrollments.updateEntryAssessment,read=f.api.enrollments.getAssessment;
  f.api.enrollments.updateEntryAssessment=async args=>{
   await append(args);
   if(failure==='duplicate')f.rows.push({...structuredClone(f.rows.at(-1)),recordset_id:999});
  };
  if(failure==='missing-scoped')f.api.enrollments.getAssessment=async args=>{
   const result=await read(args);
   if(f.appends.length)result.find(q=>q.virt_field_name==='ROWS').sub_assessment_answer_list=
    result.find(q=>q.virt_field_name==='ROWS').sub_assessment_answer_list.filter(r=>r.recordset_id===created.recordsetIds.a||r.recordset_id===created.recordsetIds.b);
   return result;
  };
  for(let attempt=0;attempt<2;attempt++)await assert.rejects(f.workflow().correctEntry(f.correction),{code:'ENTRY_CORRECTION_UNCERTAIN'});
  assert.equal(f.appends.length,1);
  assert.deepEqual(f.deactivations,[]);
  assert.equal((await f.workflow().getStatus({clientId:1,key:f.correction.key})).stage,'pending');
 }
});

test('a standard mixed Entry correction refuses an ambiguous enrollment scope before any mutation',async()=>{
 const f=rowReplacementFixture();await f.workflow().createEnrollment(f.entry);
 // WellSky's scoped assessment read identifies the Entry by provider, type and start instant.
 // The enrollment-specific update accepts an ID, so matching values alone cannot disambiguate the reads.
 const original=f.entries[0];
 f.entries.push({...structuredClone(original),enrollmentId:original.enrollmentId+1});
 const correction={...f.correction,answers:{OPTIONAL:{value:'Corrected'}}};
 const counts=structuredClone(f.counts);
 await assert.rejects(f.workflow().correctEntry(correction),e=>e.committed===false);
 assert.deepEqual(f.counts,counts);
 assert.deepEqual(f.appends,[]);
 assert.deepEqual(f.deactivations,[]);
 assert.equal(await f.workflow().getStatus({clientId:1,key:correction.key}),null);
});

test('a standard mixed Entry correction sends each optional scalar once and carries required values on the row append',async()=>{
 const f=rowReplacementFixture();await f.workflow().createEnrollment(f.entry);
 const correction={...f.correction,answers:{TOTAL:{value:12},OPTIONAL:{value:'Corrected'}}};
 const before=f.standardBodies.length;
 await f.workflow().correctEntry(correction);
 const submitted=f.standardBodies.slice(before);
 assert.equal(submitted.length,1);
 assert.deepEqual(Object.fromEntries(submitted[0].map(q=>[q.virt_field_name,q.answer_value])),{TOTAL:'12',OPTIONAL:'Corrected'});
 assert.equal(f.appends.length,1);
 const appended=f.appends[0].assessmentQuestions;
 assert.deepEqual(appended.filter(q=>q.question_type!=='sub_assessment').map(q=>[q.virt_field_name,q.answer_value]),[['TOTAL','12']]);
 assert.equal(appended.filter(q=>q.virt_field_name==='ROWS').length,1);
 assert.equal(f.history.filter(h=>h.field==='OPTIONAL'&&h.value==='Corrected').length,1);
 assert.equal((await f.workflow().correctEntry(correction)).outcome,'already-present');
 assert.equal(f.standardBodies.length,before+1);
 assert.equal(f.appends.length,1);
});

test('a malformed optional Entry visibility check fails during configuration',()=>{
 const f=rowReplacementFixture();
 assert.throws(()=>f.workflow({verifyReplacementVisibility:true}),e=>e.code==='WORKFLOW_CONFIGURATION_INVALID'&&e.fields.includes('verifyReplacementVisibility'));
});

test('a verified mobile Entry row correction can be replayed without opting in to another mobile write',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());
 const input={key:'row-opt-in',enrollmentKey:'entry-1',clientId:1,subassessments:[{key:'a',parentField:'ROWS',answers:{TYPE:{option:{code:'B'}}}}]};
 assert.equal((await f.workflow().correctEntry({...input,rowWriteMode:'mobile-in-place'})).outcome,'verified');
 const after=structuredClone(f.counts);
 assert.equal((await f.workflow().correctEntry(input)).outcome,'already-present');
 assert.deepEqual(f.counts,after);
});

test('HTTP 200 with unchanged mobile Entry rows remains uncertain on replay without a standard append',async()=>{
 const f=rowReplacementFixture();await f.workflow().createEnrollment(f.entry);
 let mobileAttempts=0;
 f.api.assessmentsMobile.addAnswer=async()=>{mobileAttempts++;return {success:true};};
 await assert.rejects(f.workflow().correctEntry({...f.correction,rowWriteMode:'mobile-in-place'}),{code:'ENTRY_CORRECTION_UNCERTAIN'});
 await assert.rejects(f.workflow().correctEntry(f.correction),{code:'ENTRY_CORRECTION_UNCERTAIN'});
 assert.equal(mobileAttempts,1);
 assert.deepEqual(f.appends,[]);
});

test('a correction permits catalog drift only on untouched subassessments with verified original metadata',async()=>{
 const f=exitFixture();
 await f.workflow().createEnrollment(entryInput());
 const input={key:'correction',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}}};
 const lookup=f.metadata.find(q=>q.fieldName==='ROWS').children[0];
 lookup.options.push(option(99,'UNUSED'));
 const before=structuredClone(f.counts);
 await assert.rejects(f.workflow().correctEntry({...input,subassessments:[{key:'a',parentField:'ROWS',answers:{AMOUNT:{value:2}}}]}),{code:'PROGRAM_ASSESSMENT_CONFIGURATION_CHANGED'});
 const old=lookup.picklistId;
 lookup.picklistId=42;
 await assert.rejects(f.workflow().correctEntry(input),{code:'PROGRAM_ASSESSMENT_CONFIGURATION_CHANGED'});
 lookup.picklistId=old;
 assert.deepEqual(f.counts,before);
 assert.equal((await f.workflow().correctEntry(input)).outcome,'verified');
 lookup.options.push(option(100,'ANOTHER'));
 const after=structuredClone(f.counts);
 assert.equal((await f.workflow().correctEntry(input)).outcome,'already-present');
 assert.deepEqual(f.counts,after);
});

test('correction tolerates only empty retired lookups on untouched historical rows',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());
 const cell={question_id:99,virt_field_name:'RETIRED',question_type:'lookup',answer_value:null};
 f.rows[0].sub_assessment_list.push(cell);
 const input={key:'correction',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}}};
 const before=structuredClone(f.counts);
 for(const extra of [{answer_value:'1'},{answer_value_text:'old'},{answer_value_code:'old'},{question_id:4},{question_id:1},{virt_field_name:'TOTAL'},
  {virt_field_name:' '},{virt_field_name:42},{answer_value:undefined}]){
  f.rows[0].sub_assessment_list.splice(-1,1,{...cell,...extra});
  await assert.rejects(f.workflow().correctEntry(input),/correction row metadata incomplete/);
 }
 for(const duplicate of [{...cell,virt_field_name:'ANOTHER'},{...cell,question_id:100}]){
  f.rows[0].sub_assessment_list.splice(-1,1,cell,duplicate);
  await assert.rejects(f.workflow().correctEntry(input),/correction row metadata incomplete/);
  f.rows[0].sub_assessment_list.pop();
 }
 f.rows[0].sub_assessment_list.splice(-1,1,cell);
 await assert.rejects(f.workflow().correctEntry({...input,subassessments:[{key:'a',parentField:'ROWS',answers:{AMOUNT:{value:2}}}]}),/correction row metadata incomplete/);
 assert.deepEqual(f.counts,before);
 assert.equal((await f.workflow().correctEntry(input)).outcome,'verified');
 const after=structuredClone(f.counts);
 assert.equal((await f.workflow().correctEntry(input)).outcome,'already-present');
 assert.deepEqual(f.counts,after);
});

test('catalog drift requires trustworthy definitions at the original Entry date',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());
 const entry=[...f.journal.values()].flat().find(r=>r.key==='entry-1');
 const saved=entry.catalogSnapshot;
 f.metadata.find(q=>q.fieldName==='ROWS').children[0].options.push(option(99,'UNUSED'));
 const input={key:'correction',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}}};
 const before=structuredClone(f.counts);
 for(const change of [
  s=>{s.entry.definition.tenant='another-tenant';},s=>{s.entry.definition.assessmentCode='OTHER';},
  s=>{s.formRevision='another-revision';},s=>{delete s.interim.definition.effectiveDate;},
  s=>{s.entry.definition.questions[0].description='Changed in journal';},
  ()=>{delete entry.catalogSnapshot;},
 ]){
  entry.catalogSnapshot=structuredClone(saved);change(entry.catalogSnapshot);
  await assert.rejects(f.workflow().correctEntry(input),{code:'PROGRAM_ASSESSMENT_CONFIGURATION_CHANGED'});
 }
 assert.deepEqual(f.counts,before);
});

test('a blank retired lookup on an appended Entry row blocks deactivation and replay',async()=>{
 const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
 const append=f.api.enrollments.updateEntryAssessment;
 f.api.enrollments.updateEntryAssessment=async args=>{
  await append(args);
  f.rows.at(-1).sub_assessment_list.push({question_id:99,virt_field_name:'RETIRED',question_type:'lookup',answer_value:null});
 };
 for(let i=0;i<2;i++){
  await assert.rejects(f.workflow().correctEntry(f.correction));
  assert.ok(f.rows.some(row=>row.recordset_id===created.recordsetIds.a));
  assert.equal(f.appends.length,1);
  assert.deepEqual(f.deactivations,[]);
 }
});

test('a neighboring historical row can expose a blank retired lookup during replacement',async()=>{
 const f=rowReplacementFixture(),created=await f.workflow().createEnrollment(f.entry);
 const neighbor=f.rows.find(row=>row.recordset_id===created.recordsetIds.b);
 neighbor.sub_assessment_list.push({question_id:99,virt_field_name:'RETIRED',question_type:'lookup',answer_value:''});
 const before=structuredClone(neighbor);
 assert.equal((await f.workflow().correctEntry(f.correction)).outcome,'verified');
 assert.equal((await f.workflow().correctEntry(f.correction)).outcome,'already-present');
 assert.deepEqual(neighbor,before);
 assert.deepEqual(f.deactivations,[created.recordsetIds.a]);
});

test('entry correction preflights unsupported row types and unknown row keys before scalar writes',async()=>{
 for(const patch of [{key:'missing',parentField:'ROWS',answers:{TYPE:{option:{code:'A'}}}},{key:'a',parentField:'wrong',answers:{TYPE:{option:{code:'A'}}}}]){
  const f=exitFixture();await f.workflow().createEnrollment(entryInput());const before=structuredClone(f.counts);
  await assert.rejects(f.workflow({writeLabel:(_q,o)=>o.name}).correctEntry({key:'correction',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}},subassessments:[patch]}),/existing entry row/);assert.deepEqual(f.counts,before);
 }
});
test('unsupported provider or yes/no row patches fail before any requested scalar write',async()=>{
 for(const type of ['provider','yes_no']){
  const f=exitFixture();f.metadata.find(q=>q.fieldName==='ROWS').children.push(question(20,'UNSUPPORTED',type));await f.workflow().createEnrollment(entryInput());const before=structuredClone(f.counts);
  await assert.rejects(f.workflow({writeLabel:(_q,o)=>o.name}).correctEntry({key:'correct',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}},subassessments:[{key:'a',parentField:'ROWS',answers:{UNSUPPORTED:{value:type==='yes_no'?true:123}}}]}),/unsupported correction field/);assert.deepEqual(f.counts,before);
 }
});
test('entry correction refuses unexpected changes to another row and never resends the uncertain patch',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());const write=f.api.assessmentsMobile.addAnswer;
 f.api.assessmentsMobile.addAnswer=async input=>{await write(input);f.rows[1].sub_assessment_list.find(c=>c.virt_field_name==='AMOUNT').answer_value='999';};
 const input={key:'correct',rowWriteMode:'mobile-in-place',enrollmentKey:'entry-1',clientId:1,subassessments:[{key:'a',parentField:'ROWS',answers:{TYPE:{option:{code:'B'}}}}]};
 await assert.rejects(f.workflow().correctEntry(input),/uncertain entry correction/);const before=structuredClone(f.counts);await assert.rejects(f.workflow().correctEntry(input),/uncertain entry correction/);assert.deepEqual(f.counts,before);
});
test('entry correction reconciles lost scalar and row acknowledgements without duplicate rows',async()=>{
 const faults={},f=exitFixture(faults);await f.workflow().createEnrollment(entryInput());faults.lostStandardResponse=true;faults.lostRowsResponse=true;
 const input={key:'correct',rowWriteMode:'mobile-in-place',enrollmentKey:'entry-1',clientId:1,answers:{TOTAL:{value:12}},subassessments:[{key:'a',parentField:'ROWS',answers:{TYPE:{option:{code:'B'}}}}]},workflow=()=>f.workflow({writeLabel:(_q,o)=>o.name});
 await workflow().correctEntry(input);const before=structuredClone(f.counts);await workflow().correctEntry(input);assert.deepEqual(f.counts,before);assert.equal(f.rows.length,2);
});
test('partial entry row correction stays pending and never replays the patch',async()=>{
 const faults={},f=exitFixture(faults);await f.workflow().createEnrollment(entryInput());faults.partialCorrection=true;
 const input={key:'correct',rowWriteMode:'mobile-in-place',enrollmentKey:'entry-1',clientId:1,subassessments:[{key:'a',parentField:'ROWS',answers:{TYPE:{option:{code:'B'}},RECEIVING:{option:{code:'YES'}}}}]},workflow=()=>f.workflow({writeLabel:(_q,o)=>o.name});
 await assert.rejects(workflow().correctEntry(input),/uncertain entry correction/);const before=structuredClone(f.counts);
 const {rowWriteMode,...legacyInput}=input;
 await assert.rejects(workflow().correctEntry(legacyInput),/uncertain entry correction/);await assert.rejects(workflow().createEnrollment(entryInput()),/unfinished workflow/);assert.deepEqual(f.counts,before);assert.equal(f.rows.length,2);
});

test('original entry retries accept a verified correction of an originally blank mandatory lookup',async()=>{
 const f=exitFixture();f.metadata.push(question(9,'MANDATORY','lookup',{mandatory:true,options:[option(11,'A'),option(12,'B')]}),question(10,'YESNO','yes_no'));
 const input=entryInput();input.assessment.notApplicable.MANDATORY='Not asked on the original path';input.assessment.answers.YESNO={value:true};
 const workflow=()=>f.workflow({yesNoWrites:'standard',writeLabel:(_q,o)=>o.name});await workflow().createEnrollment(input);
 await workflow().correctEntry({key:'correction',enrollmentKey:input.key,clientId:1,answers:{MANDATORY:{option:{code:'B'}}}});
 const before=structuredClone(f.counts);await workflow().createEnrollment(input);assert.deepEqual(f.counts,before);
});

test('path correction rejects yes/no clears and edits supported fields and two existing rows',async()=>{
 const at='2026-11-09T16:00:00Z',f=exitFixture({changeSnapshot:s=>s.projectStartDate=at});
 const options=[option(11,'OLD'),option(12,'NEW')],lookup=(id,field)=>question(id,field,'lookup',{options});
 const yesFields=Array.from({length:27},(_,i)=>`LOCAL_YES_NO_${i+1}`);
 const clearFields=['HUD_HOMELESSSTARTDATE','HUD_NUMBEROFTIMESTREETESSH','HUD_NOMONTHSTREETESSHIN3YRS','HOWMANYTIMESHAVEYOUBE_2','HOWMANYTIMESHAVEYOUBE_3','ONAREGULARDAYWHEREISI_1',...yesFields];
 const cls='SVP_HUD_CURRENTLIVINGSITUATION',ce='SVP_HUD_COORDINATEDENTRYASSESS';
 f.metadata.splice(0,f.metadata.length,
  lookup(1,'TYPEOFLIVINGSITUATION'),lookup(2,'HUD_LENGTHOFSTAY'),question(3,'HPTARGETINGSCORETOTAL','int'),question(4,'HUD_LENGTHSTAY_LESS7NIGHTS','yes_no'),
  question(5,clearFields[0],'date'),...clearFields.slice(1,5).map((field,i)=>lookup(6+i,field)),question(10,clearFields[5],'textbox'),...yesFields.map((field,i)=>question(20+i,field,'yes_no')),
  question(60,cls,'sub_assessment',{children:[question(61,'SVP_HUD_CURRENTLIVINGSITUATIONSTART','date'),question(62,'SVP_HUD_CLS_INFODATE','date'),lookup(63,'SVP_HUD_CLS_CURRENTLIVINGSIT'),question(64,'SVP_HUD_CLS_LOCATIONDETAILS','textbox')]}),
  question(70,ce,'sub_assessment',{children:[question(71,'SVP_HUD_COORDINATEDENTRYASSESSSTART','date'),lookup(72,'SVP_HUD_COORDENTRYASSESS_ASSESSLOCATION'),lookup(73,'SVP_HUD_COORDENTRYASSESS_ASSESSTYPE'),lookup(74,'SVP_HUD_COORDENTRYASSESS_ASSESSLEVEL'),lookup(75,'SVP_HUD_COORDENTRYASSESS_PRIORITYSTATUS')]}),
 );
 const oldAnswers=Object.fromEntries(clearFields.map((field,i)=>[field,i===0?{value:at}:i<5?{option:{code:'OLD'}}:i===5?{value:'Old path text'}:{value:true}]));
 const entry={...entryInput(),entryDate:at,assessment:{answers:{...oldAnswers,TYPEOFLIVINGSITUATION:{option:{code:'OLD'}},HUD_LENGTHOFSTAY:{option:{code:'OLD'}},HPTARGETINGSCORETOTAL:{value:0}},notApplicable:{HUD_LENGTHSTAY_LESS7NIGHTS:'Old path does not ask this'},subassessments:[
  {key:'cls-entry',parentField:cls,answers:{SVP_HUD_CURRENTLIVINGSITUATIONSTART:{value:at},SVP_HUD_CLS_INFODATE:{value:at},SVP_HUD_CLS_CURRENTLIVINGSIT:{option:{code:'OLD'}},SVP_HUD_CLS_LOCATIONDETAILS:{value:'Mornings at the library'}}},
  {key:'ce-entry',parentField:ce,answers:{SVP_HUD_COORDINATEDENTRYASSESSSTART:{value:at},SVP_HUD_COORDENTRYASSESS_ASSESSLOCATION:{option:{code:'OLD'}},SVP_HUD_COORDENTRYASSESS_ASSESSTYPE:{option:{code:'OLD'}},SVP_HUD_COORDENTRYASSESS_ASSESSLEVEL:{option:{code:'OLD'}},SVP_HUD_COORDENTRYASSESS_PRIORITYSTATUS:{option:{code:'OLD'}}}},
 ]}};
 const workflow=()=>f.workflow({yesNoWrites:'standard',writeLabel:(_q,o)=>o.name}),created=await workflow().createEnrollment(entry);
 const beforeRows=structuredClone(f.rows),input={key:'eviction-path',rowWriteMode:'mobile-in-place',enrollmentKey:'entry-1',clientId:1,answers:{TYPEOFLIVINGSITUATION:{option:{code:'NEW'}},HUD_LENGTHOFSTAY:{option:{code:'NEW'}},HPTARGETINGSCORETOTAL:{value:12},HUD_LENGTHSTAY_LESS7NIGHTS:{value:false}},clear:clearFields,subassessments:[
  {key:'cls-entry',parentField:cls,answers:{SVP_HUD_CLS_CURRENTLIVINGSIT:{option:{code:'NEW'}}},clear:['SVP_HUD_CLS_LOCATIONDETAILS']},
  {key:'ce-entry',parentField:ce,answers:{SVP_HUD_COORDENTRYASSESS_ASSESSLEVEL:{option:{code:'NEW'}}}},
 ]};
 const beforeRejected=structuredClone(f.counts);await assert.rejects(workflow().correctEntry(input),e=>e.code==='UNSUPPORTED_YES_NO_CLEAR');assert.deepEqual(f.counts,beforeRejected);assert.deepEqual(f.rows,beforeRows);assert.equal(clearFields.length,33);
 // This explicit application change exercises only supported clears; the SDK never drops fields itself.
 input.clear=clearFields.slice(0,6);
 const corrected=await workflow().correctEntry(input);assert.deepEqual(corrected.recordsetIds,created.recordsetIds);assert.equal(f.rows.length,2);
 for(const field of input.clear)assert.equal(f.history.filter(h=>h.field===field).at(-1).value,null);
 assert.equal(f.history.filter(h=>h.field==='HUD_LENGTHSTAY_LESS7NIGHTS').at(-1).value,'No');
 for(const original of beforeRows){
  const current=f.rows.find(r=>r.recordset_id===original.recordset_id);assert.ok(current);
  for(const cell of original.sub_assessment_list){const actual=current.sub_assessment_list.find(q=>q.virt_field_name===cell.virt_field_name);const expected=['SVP_HUD_CLS_CURRENTLIVINGSIT','SVP_HUD_COORDENTRYASSESS_ASSESSLEVEL'].includes(cell.virt_field_name)?'12':cell.virt_field_name==='SVP_HUD_CLS_LOCATIONDETAILS'?null:cell.answer_value;assert.equal(actual.answer_value,expected,cell.virt_field_name);}
 }
 const writes=structuredClone(f.counts);await workflow().correctEntry(input);await workflow().createEnrollment(entry);assert.deepEqual(f.counts,writes);
 const reverse={...input,key:'literal-homeless-path',answers:{...oldAnswers,TYPEOFLIVINGSITUATION:{option:{code:'OLD'}},HUD_LENGTHOFSTAY:{option:{code:'OLD'}},HPTARGETINGSCORETOTAL:{value:0}},clear:['HUD_LENGTHSTAY_LESS7NIGHTS'],subassessments:[{key:'cls-entry',parentField:cls,answers:{SVP_HUD_CLS_CURRENTLIVINGSIT:{option:{code:'OLD'}},SVP_HUD_CLS_LOCATIONDETAILS:{value:'Mornings at the library'}}},{key:'ce-entry',parentField:ce,answers:{SVP_HUD_COORDENTRYASSESS_ASSESSLEVEL:{option:{code:'OLD'}}}}]};
 await assert.rejects(workflow().correctEntry(reverse),e=>e.code==='UNSUPPORTED_YES_NO_CLEAR');reverse.clear=[];
 await workflow().correctEntry(reverse);assert.equal(f.history.filter(h=>h.field==='HUD_LENGTHSTAY_LESS7NIGHTS').at(-1).value,'No');assert.deepEqual(f.rows,beforeRows);
 const finalWrites=structuredClone(f.counts);await workflow().correctEntry(input);await workflow().createEnrollment(entry);assert.deepEqual(f.counts,finalWrites);
});

test('standalone exit preserves its identity if interrupted after persisting exit verification',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());
 const write=f.store.write;let interrupt=true;
 f.store.write=async(scope,records)=>{await write(scope,records);if(interrupt&&records.some(r=>r.key==='exit-1'&&r.steps?.exit?.state==='verified'&&!Object.hasOwn(r,'exitSubgroupId'))){interrupt=false;throw Error('Journal acknowledgement lost');}};
 await assert.rejects(f.workflow().exitEnrollment(exitInput()),/Journal acknowledgement lost/);
 f.exit.exitSubgroupId='unexpected-new-group';
 await assert.rejects(f.workflow().exitEnrollment(exitInput()),/exit identity changed/);assert.equal(f.exitCounts.saves,1);
});
test('saved standalone exit stays pending after an uncommitted assessment and never replays either write',async()=>{
 const f=exitFixture();await f.workflow().createEnrollment(entryInput());let attempts=0;
 f.api.assessmentsMobile.addAnswer=async()=>{attempts++;throw Error('Assessment response unknown');};
 await assert.rejects(f.workflow().exitEnrollment(exitInput()),/uncertain write/);
 const status=await f.workflow().getStatus({clientId:1,key:'exit-1'});assert.equal(status.stage,'pending');assert.ok(status.steps.some(s=>s.name==='exit'&&s.state==='verified'));
 await assert.rejects(f.workflow().exitEnrollment(exitInput()),/uncertain write/);assert.equal(f.exitCounts.saves,1);assert.equal(attempts,1);
 // A subsequent authoritative read can establish that the original assessment committed.
 f.history.push({field:'TOTAL',value:'500',date:exitInput().exitDate.replace('Z','.000Z')});
 await f.workflow().exitEnrollment(exitInput());assert.equal(f.exitCounts.saves,1);assert.equal(attempts,1);
});

test('entry discovers configured instruments and reuses all writes across helper replacement',async()=>{
  const f=fixture(),first=await f.workflow().createEnrollment(entryInput());
  assert.equal(first.enrollmentId,50);assert.equal(first.assessmentCode,'ENTRY');assert.deepEqual(Object.keys(first.recordsetIds),['a','b']);
  const second=await f.workflow().createEnrollment(entryInput());assert.equal(second.outcome,'already-present');assert.deepEqual(second.recordsetIds,first.recordsetIds);
  assert.deepEqual(f.counts,{enrollment:1,scalars:1,rows:1,endDates:0,review:0});
});

test('entry creation uses the configured GWT list when a prior household makes REST unreadable',async()=>{
 const f=fixture();let restReads=0,gwtReads=0;
 f.api.enrollments.listForClient=async()=>{restReads++;const error=new Error('42703: grouped enrollment list unavailable');error.status=400;throw error;};
 const enrollmentSession={async listEnrollments({clientId}){gwtReads++;return {source:'gwt-rpc',tenant:testTenant,clientId,count:f.entries.length,values:f.entries.map(e=>({...e,projectExitDate:null}))};}};
 const result=await f.workflow({enrollmentSession}).createEnrollment(entryInput());
 assert.equal(result.enrollmentId,50);assert.equal(restReads,0);assert.ok(gwtReads>=2);assert.equal(f.counts.enrollment,1);
 const again=await f.workflow({enrollmentSession}).createEnrollment(entryInput());assert.equal(again.outcome,'already-present');assert.equal(f.counts.enrollment,1);
});
test('a shared scalar collision fails before enrollment creation or mobile batch writes',async()=>{
 const f=fixture();f.history.push({field:'TOTAL',value:'9',date:entryDate});const before=structuredClone(f.counts);
 await assert.rejects(f.workflow().createEnrollment(entryInput()),e=>e.code==='MOBILE_ANSWER_EXISTS'&&e.committed===false&&e.operation==='createEnrollment');assert.deepEqual(f.counts,before);assert.equal(await f.workflow().getStatus({clientId:1,key:'entry-1'}),null);
});

test('a fresh entry never adopts a matching exited enrollment and an old keyed retry retains its own ID',async()=>{
 const f=fixture();f.entries.push({clientId:1,enrollmentId:49,enrollmentProvider:2,type:'HUD',projectStartDate:entryDate,projectExitDate:reviewDate,isActive:true});
 const created=await f.workflow().createEnrollment(entryInput());assert.equal(created.enrollmentId,50);assert.equal(f.counts.enrollment,1);
 f.entries.find(e=>e.enrollmentId===50).projectExitDate=reviewDate;f.entries.push({...f.entries[1],enrollmentId:51,projectExitDate:null});
 assert.equal((await f.workflow().createEnrollment(entryInput())).enrollmentId,50);assert.equal(f.counts.enrollment,1);
});
test('unreadable pre-create lists are typed non-commits, while post-create reads remain uncertain',async()=>{
 const {EnrollmentReadError}=await import('@choiceapps/communityservices-sdk/browser');
 for(const source of ['rest','gwt-rpc']){
  const f=fixture();const cause=Object.assign(new Error('Synthetic unreadable list'),{status:400});
  const bad=async()=>{throw cause;};
  const options=source==='rest'?{}:{enrollmentSession:{listEnrollments:bad}};
  f.api.enrollments.listForClient=bad;
  await assert.rejects(f.workflow(options).createEnrollment(entryInput()),e=>e instanceof EnrollmentReadError&&e.code==='ENROLLMENT_READ_FAILED'&&e.phase==='preflight'&&e.committed===false&&e.source===source&&e.cause===cause);
  assert.equal(f.counts.enrollment,0);
 }
 const f=fixture(),read=f.api.enrollments.listForClient;
 f.api.enrollments.listForClient=async()=>{if(f.counts.enrollment)throw Error('Read lost after create');return read();};
 for(let retry=0;retry<2;retry++)await assert.rejects(f.workflow().createEnrollment(entryInput()),e=>e instanceof EnrollmentReadError&&e.phase==='reconciliation'&&e.committed==='unknown');
 assert.equal(f.counts.enrollment,1);
});
test('GWT list failures and incomplete or mismatched lists never fall back to REST or create',async()=>{
 for(const change of [s=>s.tenant='wrong',s=>s.clientId=2,s=>s.count=1,s=>s.source='rest',s=>s.values=[{}]]){
  const f=fixture();let rest=0;f.api.enrollments.listForClient=async()=>{rest++;throw Error('REST must not run');};
  const enrollmentSession={async listEnrollments(){const s={source:'gwt-rpc',tenant:testTenant,clientId:1,count:0,values:[]};change(s);return s;}};
  await assert.rejects(f.workflow({enrollmentSession}).createEnrollment(entryInput()),e=>e.code==='ENROLLMENT_READ_FAILED'&&e.committed===false);assert.equal(rest,0);assert.equal(f.counts.enrollment,0);
 }
});
test('lost enrollment, scalar and row acknowledgements reconcile without replay',async()=>{
  const f=fixture({lostEnrollmentResponse:true,lostScalarResponse:true,lostRowsResponse:true});
  await f.workflow().createEnrollment(entryInput());await f.workflow().createEnrollment(entryInput());
  assert.equal(f.counts.enrollment,1);assert.equal(f.counts.scalars,1);assert.equal(f.counts.rows,1);assert.equal(f.rows.length,2);
});
test('unknown enrollment outcome blocks retry and any other unfinished workflow',async()=>{
  const f=fixture({noEnrollmentCommit:true});await assert.rejects(f.workflow().createEnrollment(entryInput()),/uncertain write/);
  await assert.rejects(f.workflow().createEnrollment(entryInput()),/uncertain write/);
  await assert.rejects(f.workflow().createEnrollment({...entryInput(),key:'another'}),/unfinished workflow/);
  assert.equal(f.counts.enrollment,1);assert.equal(f.counts.scalars,0);
});
test('failed yes/no scalar writes preserve their HTTP cause and remain pending without retry or endpoint fallback',async()=>{
 const f=fixture();f.metadata.push(question(9,'SYNTHETIC_YES_NO','yes_no'));
 const input=entryInput();input.assessment.answers.SYNTHETIC_YES_NO={value:true};
 const {WellSkyClient}=await import('@choiceapps/communityservices-sdk');
 let writes=0,standardWrites=0;const payloads=[];
 const transport=new WellSkyClient({tenant:testTenant,auth:{kind:'none'},captureErrorBody:true,fetch:async(_url,init)=>{writes++;payloads.push(JSON.parse(init.body));return new Response('{"message":"Synthetic yes/no failure"}',{status:400,headers:{'x-request-id':'synthetic-request'}});}});
 f.api.assessmentsMobile.addAnswer=transport.assessmentsMobile.addAnswer;
 f.api.assessments.create=async()=>{standardWrites++;};
 await assert.rejects(f.workflow().createEnrollment(input),error=>{
  assert.equal(error.name,'EnrollmentWorkflowError');assert.equal(error.reason,'uncertain write requires reconciliation');assert.equal(error.step,'scalars');
  assert.equal(error.cause.name,'UpstreamError');assert.equal(error.cause.status,400);assert.equal(error.cause.requestId,'synthetic-request');
  assert.equal(error.cause.responseBody,'{"message":"Synthetic yes/no failure"}');
  assert.ok(!JSON.stringify(error).includes('Synthetic yes/no failure'));return true;
 });
 assert.equal(payloads[0].find(q=>q.virt_field_name==='SYNTHETIC_YES_NO').answer_value,'Yes');
 assert.equal((await f.workflow().getStatus({clientId:1,key:input.key})).stage,'pending');
 assert.ok(!JSON.stringify([...f.journal]).includes('Synthetic yes/no failure'));
 await assert.rejects(f.workflow().createEnrollment(input),error=>error.step==='scalars'&&error.reason==='uncertain write requires reconciliation');
 assert.equal(writes,1);assert.equal(standardWrites,0);assert.equal(f.counts.enrollment,1);
});
test('a committed write that returned an error still reconciles as verified',async()=>{
 const f=fixture({lostScalarResponse:true});const result=await f.workflow().createEnrollment(entryInput());
 assert.equal(result.outcome,'verified');assert.equal(f.counts.scalars,1);
});
test('thirty silently discarded yes/no answers never mark an enrollment complete or resend its scalar batch',async()=>{
 const f=fixture(),input=entryInput(),submit=f.api.assessmentsMobile.addAnswer;
 for(let i=0;i<30;i++){const field=`SYNTHETIC_YES_NO_${i}`;f.metadata.push(question(10+i,field,'yes_no'));input.assessment.answers[field]={value:i%2===0};}
 let calls=0;
 f.api.assessmentsMobile.addAnswer=async args=>{calls++;assert.equal(args.body.filter(q=>q.question_type==='yes_no').length,30);return submit({...args,body:args.body.filter(q=>q.question_type!=='yes_no')});};
 await assert.rejects(f.workflow().createEnrollment(input),error=>error.step==='scalars'&&error.reason==='uncertain write requires reconciliation');
 const status=await f.workflow().getStatus({clientId:1,key:input.key});assert.equal(status.stage,'pending');
 assert.equal(status.steps.find(s=>s.name==='scalars').state,'attempted');
 await assert.rejects(f.workflow().createEnrollment(input),/uncertain write requires reconciliation/);
 assert.equal(calls,1);assert.equal(f.counts.enrollment,1);assert.equal(f.counts.rows,0);
});
test('a failed write and failed reconciliation preserve both causes without replay',async()=>{
 const f=fixture(),writeError=new Error('Synthetic write failure'),readError=new Error('Synthetic read failure');let attempted=false,writes=0;
 const get=f.api.assessments.get;
 f.api.assessments.get=async args=>{if(attempted)throw readError;return get(args);};
 f.api.assessmentsMobile.addAnswer=async()=>{attempted=true;writes++;throw writeError;};
 await assert.rejects(f.workflow().createEnrollment(entryInput()),error=>error.step==='scalars'&&error.cause instanceof AggregateError&&error.cause.errors[0]===writeError&&error.cause.errors[1]===readError);
 assert.equal(writes,1);
});
test('partial subassessment commit blocks batch replay and preserves confirmed earlier steps',async()=>{
  const f=fixture({partialRows:true});await assert.rejects(f.workflow().createEnrollment(entryInput()),/uncertain write/);
  assert.equal(f.rows.length,1);await assert.rejects(f.workflow().createEnrollment(entryInput()),/uncertain write/);
  assert.deepEqual(f.counts,{enrollment:1,scalars:1,rows:1,endDates:0,review:0});
});
test('retry resumes when delayed readback proves all previously attempted rows',async()=>{
  const f=fixture({partialRows:true});await assert.rejects(f.workflow().createEnrollment(entryInput()));
  const second=structuredClone(f.rows[0]);second.recordset_id=101;second.sub_assessment_list.find(q=>q.virt_field_name==='TYPE').answer_value='12';f.rows.push(second);
  const result=await f.workflow().createEnrollment(entryInput());assert.equal(result.outcome,'verified');assert.equal(result.recordsetIds.b,101);assert.equal(f.counts.rows,1);
});
test('all top-level coverage and duplicate row checks run before enrollment creation',async()=>{
  for(const edit of [
    input=>{delete input.assessment.notApplicable;},
    input=>{input.assessment.subassessments.push(row('a','A'));},
    input=>{input.assessment.subassessments.push(row('other-key','A'));},
    input=>{input.assessment.carryForward=['TOTAL'];},
    input=>{input.entryDate='2026-02-30T16:00:00Z';},
  ]){const f=fixture(),input=entryInput();edit(input);await assert.rejects(f.workflow().createEnrollment(input));assert.equal(f.counts.enrollment,0);assert.equal(f.journal.size,0);}
});
test('interim closes only the changed row and repeat entry remains reconcilable',async()=>{
  const f=fixture({lostEndResponse:true}),entry=await f.workflow().createEnrollment(entryInput());
  const input={key:'review-1',enrollmentKey:'entry-1',clientId:1,reviewDate,assessment:{answers:{TOTAL:{value:1000}},notApplicable:{OPTIONAL:'Still not applicable'},endDates:[{parentField:'ROWS',recordsetId:entry.recordsetIds.a,startDateField:'START',endDateField:'END',endDate:'2026-10-21T16:00:00Z'}],subassessments:[row('a-new','A',reviewDate,'YES')]}};
  const first=await f.workflow().createInterim(input);assert.equal(first.reviewId,60);assert.equal(f.rows.length,3);
  assert.equal(f.rows.find(r=>r.recordset_id===entry.recordsetIds.b).sub_assessment_list.find(q=>q.virt_field_name==='END').answer_value,null);
  const before=structuredClone(f.counts);assert.equal((await f.workflow().createInterim(input)).outcome,'already-present');assert.equal((await f.workflow().createEnrollment(entryInput())).outcome,'already-present');assert.deepEqual(f.counts,before);
  assert.equal(f.history.filter(h=>h.field==='TOTAL'&&Date.parse(h.date)===Date.parse(entryDate))[0].value,'0');
});
test('a new standard interim requires an explicit mobile in-place choice before an end-date write',async()=>{
  const f=fixture(),entry=await f.workflow().createEnrollment(entryInput());
  const workflow=createEnrollmentWorkflow({api:f.api,store:f.store,discovery:f.discovery,helpers:f.helpers});
  const input={key:'end-date',enrollmentKey:'entry-1',clientId:1,reviewDate,assessment:{
    answers:{TOTAL:{value:1000}},notApplicable:{OPTIONAL:'Not applicable'},
    endDates:[{parentField:'ROWS',recordsetId:entry.recordsetIds.a,startDateField:'START',endDateField:'END',endDate:'2026-10-21T16:00:00Z'}],
  }};
  const before=structuredClone(f.counts);
  await assert.rejects(workflow.createInterim(input),e=>e.code==='WORKFLOW_CONFIGURATION_INVALID'&&e.fields.includes('rowWriteMode'));
  assert.deepEqual(f.counts,before);
  assert.equal(await workflow.getStatus({clientId:1,key:input.key}),null);
  input.assessment.rowWriteMode='mobile-in-place';
  assert.equal((await workflow.createInterim(input)).outcome,'verified');
  assert.equal(f.counts.endDates,1);
  assert.equal(f.counts.standard,1);
});
test('interim requires a verified entry and valid closure target before review creation',async()=>{
  const f=fixture(),input={key:'review',enrollmentKey:'entry-1',clientId:1,reviewDate,assessment:{answers:{TOTAL:{value:1000}},notApplicable:{OPTIONAL:'Not applicable'},carryForward:['ROWS']}};
  await assert.rejects(f.workflow().createInterim(input),/verified enrollment/);await f.workflow().createEnrollment(entryInput());
  await assert.rejects(f.workflow().createInterim({...input,reviewDate:'2026-10-18T16:00:00Z'}),/precedes entry/);
  await assert.rejects(f.workflow().createInterim({...input,assessment:{...input.assessment,carryForward:[],endDates:[{parentField:'ROWS',recordsetId:999,startDateField:'START',endDateField:'END',endDate:'2026-10-21T16:00:00Z'}]}}),/target missing/);
  assert.equal(f.counts.review,0);
});
test('changed intent, changed metadata and missing verified rows fail closed',async()=>{
  const f=fixture();await f.workflow().createEnrollment(entryInput());
  const changed=entryInput();changed.assessment.answers.TOTAL={value:100};await assert.rejects(f.workflow().createEnrollment(changed),/conflicts/);
  f.metadata[0].description='Changed definition';await assert.rejects(f.workflow().createEnrollment(entryInput()),/configuration changed/);f.metadata[0].description='TOTAL';
  f.rows.pop();await assert.rejects(f.workflow().createEnrollment(entryInput()),/verified step changed/);assert.equal(f.counts.rows,1);
});
test('duplicate matching enrollments and concurrent same-key calls cannot create duplicates',async()=>{
  const f=fixture();const results=await Promise.all([f.workflow().createEnrollment(entryInput()),f.workflow().createEnrollment(entryInput())]);assert.deepEqual(results.map(r=>r.outcome),['verified','already-present']);assert.equal(f.counts.enrollment,1);
  f.entries.push({...f.entries[0],enrollmentId:51});await assert.rejects(f.workflow().createEnrollment(entryInput()),/duplicate matching enrollments/);
});
test('invalid tenant and unresolved assessment default prevent writes',async()=>{
  const f=fixture();f.api.tenant='';assert.throws(()=>f.workflow(),/tenant/);f.api.tenant=testTenant;
  f.discovery.getProviderAssessments=async()=>({providerId:2,defaults:[]});await assert.rejects(f.workflow().createEnrollment(entryInput()),/default unresolved/);assert.equal(f.counts.enrollment,0);
});
test('status reports pending steps without credentials, answers or new requests',async()=>{
  const f=fixture({partialRows:true}),workflow=f.workflow();
  assert.equal(await workflow.getStatus({clientId:1,key:'entry-1'}),null);
  await assert.rejects(workflow.createEnrollment(entryInput()));const before=structuredClone(f.counts);
  const status=await workflow.getStatus({clientId:1,key:'entry-1'});
  assert.equal(status.kind,'entry');assert.equal(status.stage,'pending');assert.equal(status.enrollmentId,50);
  assert.deepEqual(status.steps,[{name:'enrollment',state:'verified'},{name:'scalars',state:'verified'},{name:'rows',state:'attempted'}]);
  assert.deepEqual(Object.keys(status).sort(),['assessmentCode','enrollmentId','entryDate','key','kind','recordsetIds','stage','steps']);
  status.recordsetIds.injected=99;status.steps[0].state='attempted';
  assert.equal((await workflow.getStatus({clientId:1,key:'entry-1'})).steps[0].state,'verified');
  assert.deepEqual((await workflow.getStatus({clientId:1,key:'entry-1'})).recordsetIds,{});assert.deepEqual(f.counts,before);
});
test('invalid row dates and closure chronology fail before writes',async()=>{
  const f=fixture(),invalid=entryInput();invalid.assessment.subassessments[0].answers.START={value:'2026-02-30T16:00:00Z'};
  await assert.rejects(f.workflow().createEnrollment(invalid),/date/);assert.equal(f.counts.enrollment,0);
  const entry=await f.workflow().createEnrollment(entryInput());
  for(const endDate of ['2026-10-18T16:00:00Z',reviewDate,'2026-10-23T16:00:00Z']){
    await assert.rejects(f.workflow().createInterim({key:'review',enrollmentKey:'entry-1',clientId:1,reviewDate,assessment:{answers:{TOTAL:{value:1000}},notApplicable:{OPTIONAL:'Not applicable'},endDates:[{parentField:'ROWS',recordsetId:entry.recordsetIds.a,startDateField:'START',endDateField:'END',endDate}]}}));
  }
  assert.equal(f.counts.review,0);assert.equal(f.counts.endDates,0);
});
test('VA enrollment uses the separate VA assessment defaults',async()=>{
  const f=fixture(),getProviderAssessments=f.discovery.getProviderAssessments;
  f.discovery.getProviderAssessments=async input=>{const result=await getProviderAssessments(input);return {...result,defaults:result.defaults.map(d=>({...d,location:d.location.replace('showHud','showVa')}))};};
  const result=await f.workflow().createEnrollment({...entryInput(),type:'VA'});
  assert.equal(result.enrollmentId,50);assert.equal(f.entries[0].type,'VA');assert.equal(f.counts.enrollment,1);
});
for(const type of ['HUD','Basic','Standard','RHY','VA','Basic Center Program Entry/Exit','PATH','Quick Call','Transitional Living Program Entry/Exit']){
 test(`${type} uses explicit locations for discovery, entry, interim and same-key reconciliation`,async()=>{
  const f=fixture(),locations={entry:'syntheticEntry',interim:'syntheticInterim',exit:'syntheticExit'};
  const get=f.discovery.getProviderAssessments;
  f.discovery.getProviderAssessments=async input=>{
   const result=await get(input);
   return {...result,defaults:[...result.defaults,...['entry','interim','exit'].map((phase,i)=>({location:locations[phase],resolution:'resolved',assessment:{assessmentId:10+i,code:`SELECTED_${phase.toUpperCase()}`,name:phase,assignedToAssessmentTab:true}}))]};
  };
  const options={...f,assessmentLocations:{[type]:locations}},workflow=createEnrollmentWorkflow(options),input={...entryInput(),type};
  const discovered=await workflow.discoverExit({clientId:1,providerId:2,type,entryDate});
  assert.equal(discovered.entry.assessment.code,'SELECTED_ENTRY');assert.equal(discovered.interim.assessment.code,'SELECTED_INTERIM');assert.equal(discovered.exit.assessment.code,'SELECTED_EXIT');
  const entry=await workflow.createEnrollment(input);assert.equal(entry.assessmentCode,'SELECTED_ENTRY');assert.equal(f.entries[0].type,type);
  const interim={key:'review',enrollmentKey:input.key,clientId:1,reviewDate,assessment:{answers:{TOTAL:{value:10}},notApplicable:{OPTIONAL:'Synthetic'},carryForward:['ROWS']}};
  assert.equal((await workflow.createInterim(interim)).assessmentCode,'SELECTED_INTERIM');
  const before=structuredClone(f.counts);
  assert.equal((await createEnrollmentWorkflow(options).createEnrollment(input)).outcome,'already-present');
  assert.equal((await createEnrollmentWorkflow(options).createInterim(interim)).outcome,'already-present');
  assert.deepEqual(f.counts,before);
 });
}
test('unsupported types and missing explicit mappings cannot fall back to HUD or VA',async()=>{
 for(const type of ['Unknown','Basic','Standard','RHY','Basic Center Program Entry/Exit','PATH','Quick Call','Transitional Living Program Entry/Exit']){
  const f=fixture();let reads=0;f.api.clients.get=async()=>{reads++;throw Error('Unexpected read');};
  await assert.rejects(f.workflow().createEnrollment({...entryInput(),type}),type==='Unknown'?/supported Entry\/Exit type/:/assessment locations required/);
  assert.equal(reads,0);assert.equal(f.counts.enrollment,0);assert.equal(f.journal.size,0);
 }
});
test('location mappings reject invalid configuration and unresolved phases before writes',async()=>{
 for(const assessmentLocations of [null,[],{Unknown:{entry:'e',interim:'i'}},{PATH:{entry:'e'}},{PATH:{entry:' ',interim:'i'}},{PATH:{entry:'e',interim:'i',exit:''}},{PATH:{entry:'e',interim:'i',other:'x'}}]){
  const f=fixture();assert.throws(()=>createEnrollmentWorkflow({...f,assessmentLocations}));assert.equal(f.journal.size,0);
 }
 for(const fault of ['missing','duplicate','unset','unresolved']){
  const f=fixture(),get=f.discovery.getProviderAssessments;
  f.discovery.getProviderAssessments=async input=>{const result=await get(input);if(fault==='missing')result.defaults.shift();else if(fault==='duplicate')result.defaults.push(structuredClone(result.defaults[0]));else result.defaults[0].resolution=fault;return result;};
  const workflow=createEnrollmentWorkflow({...f,assessmentLocations:{PATH:{entry:'showHudEntry',interim:'showHudInterim'}}});
  await assert.rejects(workflow.createEnrollment({...entryInput(),type:'PATH'}),/program assessment default unresolved/);
  assert.equal(f.counts.enrollment,0);assert.equal(f.journal.size,0);
 }
 const f=fixture(),workflow=createEnrollmentWorkflow({...f,assessmentLocations:{PATH:{entry:'showHudEntry',interim:'showHudInterim'}}});
 await assert.rejects(workflow.discoverExit({clientId:1,providerId:2,type:'PATH',entryDate}),/including exit/);
 assert.equal(f.journal.size,0);
});
test('entry and exit workflows allow an unset interim default while createInterim still rejects',async()=>{
 const f=fixture(),get=f.discovery.getProviderAssessments;
 f.discovery.getProviderAssessments=async input=>{
  const result=await get(input);
  const interim=result.defaults.find(d=>d.location==='showHudInterim');
  interim.resolution='unset';interim.assessmentName=null;interim.assessment=null;
  return result;
 };
 const workflow=f.workflow();
 const disc=await workflow.discover({clientId:1,providerId:2,type:'HUD',entryDate});
 assert.equal(disc.entry.assessment.code,'ENTRY');
 assert.equal(disc.interim,null);
 const entered=await workflow.createEnrollment(entryInput());
 assert.equal(entered.outcome,'verified');
 await assert.rejects(workflow.createInterim({key:'int-unset',enrollmentKey:entryInput().key,clientId:1,reviewDate:'2026-10-20T12:00:00Z',assessment:entryInput().assessment}),/program assessment default unresolved/);
});
test('incomplete enrollment pagination cannot be mistaken for no matching enrollment',async()=>{
  const f=fixture();f.api.enrollments.listForClient=async()=>({count:1,values:[]});
  await assert.rejects(f.workflow().createEnrollment(entryInput()),/incomplete enrollment list/);assert.equal(f.counts.enrollment,0);
});
test('semantic duplicate rows normalize field order, timezone offsets and money formatting',async()=>{
  const f=fixture(),input=entryInput(),original=row('first','A',entryDate,'YES');
  const equivalent={key:'second',parentField:'ROWS',answers:{AMOUNT:{value:'1000.00'},START:{value:'2026-10-19T12:00:00-04:00'},RECEIVING:{option:{code:'YES'}},TYPE:{option:{code:'A'}}}};
  input.assessment.subassessments=[original,equivalent];
  await assert.rejects(f.workflow().createEnrollment(input),/duplicate semantic/);assert.equal(f.counts.enrollment,0);assert.equal(f.journal.size,0);
});
test('distinct rows cannot reconcile to the same server recordset ID',async()=>{
  const f=fixture(),submit=f.api.assessmentsMobile.addAnswer;
  f.api.assessmentsMobile.addAnswer=async args=>{const result=await submit(args);if(f.rows.length===2)f.rows[1].recordset_id=f.rows[0].recordset_id;return result;};
  await assert.rejects(f.workflow().createEnrollment(entryInput()),/reused subassessment ID/);
  await assert.rejects(f.workflow().createEnrollment(entryInput()),/reused subassessment ID/);assert.equal(f.counts.rows,1);
});
test('crash after verified enrollment step still pins its original server ID',async()=>{
  const f=fixture(),persist=f.store.write;let interrupted=false;
  f.store.write=async(scope,records)=>{await persist(scope,records);const record=records[0];if(!interrupted&&record.steps.enrollment?.state==='verified'&&!record.enrollmentId){interrupted=true;throw Error('Process stopped after durable verified step');}};
  await assert.rejects(f.workflow().createEnrollment(entryInput()),/Process stopped/);assert.equal(f.counts.enrollment,1);
  f.entries[0].enrollmentId=51;
  await assert.rejects(f.workflow().createEnrollment(entryInput()),/saved enrollment missing or changed/);assert.equal(f.counts.enrollment,1);assert.equal(f.counts.scalars,0);
});
test('malformed enrollment identity fields fail before any create',async()=>{
  for(const change of [{enrollmentProvider:undefined},{type:undefined},{projectStartDate:'not-a-date'},{isActive:undefined}]){
    const f=fixture();f.entries.push({enrollmentId:50,clientId:1,enrollmentProvider:2,type:'HUD',projectStartDate:entryDate,isActive:true,...change});
    await assert.rejects(f.workflow().createEnrollment(entryInput()),/invalid enrollment list/);assert.equal(f.counts.enrollment,0);
  }
});
test('row closure rejects changes to any retained field and does not retry the write',async()=>{
  const f=fixture(),entry=await f.workflow().createEnrollment(entryInput()),close=f.api.subassessments.setEndDate;
  f.api.subassessments.setEndDate=async args=>{const result=await close(args);f.rows.find(r=>r.recordset_id===entry.recordsetIds.b).sub_assessment_list.find(q=>q.virt_field_name==='TYPE').answer_value='11';return result;};
  const input={key:'review-corruption',enrollmentKey:'entry-1',clientId:1,reviewDate,assessment:{answers:{TOTAL:{value:1000}},notApplicable:{OPTIONAL:'Not applicable'},endDates:[{parentField:'ROWS',recordsetId:entry.recordsetIds.a,startDateField:'START',endDateField:'END',endDate:'2026-10-21T16:00:00Z'}]}};
  await assert.rejects(f.workflow().createInterim(input));await assert.rejects(f.workflow().createInterim(input));assert.equal(f.counts.endDates,1);assert.equal(f.counts.scalars,1);
});
test('closure cannot end a row before its stored start',async()=>{
  const f=fixture(),input=entryInput();input.assessment.subassessments[0].answers.START={value:'2026-10-21T16:00:00Z'};
  const entry=await f.workflow().createEnrollment(input);
  await assert.rejects(f.workflow().createInterim({key:'review',enrollmentKey:'entry-1',clientId:1,reviewDate,assessment:{answers:{TOTAL:{value:1000}},notApplicable:{OPTIONAL:'Not applicable'},endDates:[{parentField:'ROWS',recordsetId:entry.recordsetIds.a,startDateField:'START',endDateField:'END',endDate:'2026-10-20T16:00:00Z'}]}}));
  assert.equal(f.counts.endDates,0);assert.equal(f.counts.review,0);
});

for(const committed of [true,false])test(`REST enrollment retry after UI reauthentication ${committed?'reuses the completed enrollment and assessments':'does not repeat an uncertain create'}`,async()=>{
 const {EventEmitter}=await import('node:events');const {attachAuthentication}=await import(new URL('./session-authentication.mjs',import.meta.resolve('@choiceapps/communityservices-sdk/browser')));const {withPageLock}=await import(new URL('./page-lock.mjs',import.meta.resolve('@choiceapps/communityservices-sdk/browser')));
 const f=fixture({noEnrollmentCommit:!committed}),page=new EventEmitter();page.url=()=>`https://wscs.wellsky.com/${testTenant}/com.bowmansystems.sp5.core.ServicePoint/index.html`;let expired=false,reconnections=0;page.locator=()=>({count:async()=>Number(expired)});attachAuthentication(page,async()=>{expired=false;reconnections++;});
 const discover=f.discovery.getProviderAssessments;f.discovery.getProviderAssessments=(...args)=>withPageLock(page,()=>discover(...args));
 if(committed)await f.workflow().createEnrollment(entryInput());else await assert.rejects(f.workflow().createEnrollment(entryInput()),/uncertain write/);
 const counts=structuredClone(f.counts);expired=true;
 if(committed)assert.equal((await f.workflow().createEnrollment(entryInput())).outcome,'already-present');else await assert.rejects(f.workflow().createEnrollment(entryInput()),/uncertain write/);
 assert.equal(reconnections,1);assert.deepEqual(f.counts,counts);assert.equal(f.counts.enrollment,1);
});

// Exercise the real DOB helper alongside the real workflow, not a mocked writer.
function birthFixture(faults={}){
 const f=fixture(faults);f.metadata.push(question(9,'SVPPROFDOB','date'));
 let writes=0;const current=()=>f.history.filter(h=>h.field==='SVPPROFDOB').at(-1);
 f.api.clients.get=async()=>({clientId:1,isActive:true,socSecNo:'999001234',svpprofdob:current()?.value.slice(0,10).replaceAll('-','/')??null});
 f.api.clients.update=async({body})=>{writes++;assert.equal(body.socSecNo,'999001234');assert.match(body.svpprofdob,/T07:00:00Z$/);f.history.push({field:'SVPPROFDOB',value:body.svpprofdob.slice(0,10)+' 00:00:00-07',date:body.dateEffective.replace('.000','')});if(faults.lostBirthResponse)throw Error('DOB acknowledgement lost');};
 f.api.assessmentsMobile.getAnswers=async()=>{const rows=await f.api.assessments.get({});if(faults.blankMobileDob)rows.find(q=>q.virt_field_name==='SVPPROFDOB').answer_value='';return rows;};
 const add=f.api.assessmentsMobile.addAnswer;f.api.assessmentsMobile.addAnswer=async args=>{assert.ok(!args.body.some(q=>q.virt_field_name==='SVPPROFDOB'),'DOB must not enter mobile answer batch');return add(args);};
 const ui={validateRestDate:async()=>{},read:async()=>current()?.value.slice(0,10)??null,correctAtEntry:async()=>{throw Error('Unexpected correction');}};
 const birthDates=createDateOfBirth({api:f.api,ui,store:f.store});
 return {...f,ui,birthDates,birthWrites:()=>writes,workflow:()=>createEnrollmentWorkflow({...f,birthDates})};
}
const birthEntry=()=>{const input=entryInput();input.assessment.answers.SVPPROFDOB={value:'1984-02-29'};return input;};
test('DOB is a calendar date written once after assessment rows, including lost acknowledgement recovery',async()=>{
 for(const lostBirthResponse of [false,true]){
  const f=birthFixture({lostBirthResponse}),result=await f.workflow().createEnrollment(birthEntry());
  assert.equal(result.birthDate.dateOfBirth,'1984-02-29');assert.equal(result.birthDate.effectiveDate,new Date(entryDate).toISOString());
  assert.equal((await f.workflow().createEnrollment(birthEntry())).outcome,'already-present');assert.equal(f.birthWrites(),1);assert.equal(f.counts.enrollment,1);assert.equal(f.counts.rows,1);
 }
});
test('DOB validation or missing adapter stops enrollment before mutation',async()=>{
 for(const value of ['1983-02-29','1984-02-29T07:00:00Z','2027-01-01']){const f=birthFixture(),input=birthEntry();input.assessment.answers.SVPPROFDOB={value};await assert.rejects(f.workflow().createEnrollment(input));assert.equal(f.counts.enrollment,0);assert.equal(f.birthWrites(),0);}
 const f=birthFixture();await assert.rejects(createEnrollmentWorkflow({...f,birthDates:undefined}).createEnrollment(birthEntry()),/DOB helper required/);assert.equal(f.counts.enrollment,0);
 const g=birthFixture();g.ui.read=async()=> '1990-01-01';await assert.rejects(g.workflow().createEnrollment(birthEntry()),/UI DOB disagree/);assert.equal(g.counts.enrollment,0);
});
test('DOB carries through blank mobile projections and completed entry retries after later assessment changes',async()=>{
 const f=birthFixture({blankMobileDob:true});await f.workflow().createEnrollment(birthEntry());
 const input={key:'review-dob',enrollmentKey:'entry-1',clientId:1,reviewDate,assessment:{answers:{TOTAL:{value:1000}},notApplicable:{OPTIONAL:'Not applicable'},carryForward:['ROWS','SVPPROFDOB']}};
 const review=await f.workflow().createInterim(input);assert.equal(review.birthDate.dateOfBirth,'1984-02-29');assert.equal(review.birthDate.effectiveDate,new Date(entryDate).toISOString());
 const before=structuredClone(f.counts);assert.equal((await f.workflow().createEnrollment(birthEntry())).outcome,'already-present');assert.equal((await f.workflow().createInterim(input)).outcome,'already-present');assert.deepEqual(f.counts,before);assert.equal(f.birthWrites(),1);
});
test('later explicit DOB effective date preserves earlier workflow reconciliation without restoring history',async()=>{
 const f=birthFixture();await f.workflow().createEnrollment(birthEntry());
 const input={key:'review-dob',enrollmentKey:'entry-1',clientId:1,reviewDate,assessment:{answers:{SVPPROFDOB:{value:'1984-02-29'}},notApplicable:{OPTIONAL:'Not applicable'},carryForward:['ROWS','TOTAL']}};
 await f.workflow().createInterim(input);assert.equal(f.birthWrites(),2);await f.workflow().createEnrollment(birthEntry());await f.workflow().createInterim(input);assert.equal(f.birthWrites(),2);
 f.history.push({field:'SVPPROFDOB',value:'1985-03-01 00:00:00-07',date:reviewDate});await assert.rejects(f.workflow().createEnrollment(birthEntry()),/saved birth date changed/);assert.equal(f.birthWrites(),2);
});

for(const qualityCode of ['DOBTYPE_DONTKNOW','DOBTYPE_REFUSED'])for(const lostScalarResponse of [false,true])test(`quality-only DOB ${qualityCode}, lost response ${lostScalarResponse}, survives entry and interim retries without a date`,async()=>{
 const f=fixture({lostScalarResponse});
 f.metadata.push(question(9,'SVPPROFDOB','date',{mandatory:true}),question(10,'SVPPROFDOBTYPE','lookup',{options:[option(91,'DOBTYPE_DONTKNOW'),option(92,'DOBTYPE_REFUSED')]}));
 f.api.enrollments.getComplete=async()=>assert.fail('Workflow must not depend on complete-enrollment projection');
 f.api.clients.update=async()=>assert.fail('No DOB or profile update is authorized');
 const i=entryInput();i.assessment.answers.SVPPROFDOBTYPE={option:{code:qualityCode}};i.assessment.notApplicable.SVPPROFDOB='Client did not supply a DOB; preserve it as missing';
 const first=await f.workflow().createEnrollment(i);assert.equal(first.birthDate,undefined);
 const review={key:'quality-review',enrollmentKey:i.key,clientId:1,reviewDate,assessment:{answers:{TOTAL:{value:100}},notApplicable:{OPTIONAL:'Not applicable',SVPPROFDOB:'No DOB was supplied'},carryForward:['ROWS','SVPPROFDOBTYPE']}};
 assert.equal((await f.workflow().createInterim(review)).birthDate,undefined);
 const before=structuredClone(f.counts);assert.equal((await f.workflow().createEnrollment(i)).outcome,'already-present');assert.equal((await f.workflow().createInterim(review)).outcome,'already-present');assert.deepEqual(f.counts,before);
 assert.equal(f.history.filter(h=>h.field==='SVPPROFDOB').length,0);assert.deepEqual(f.history.filter(h=>h.field==='SVPPROFDOBTYPE').map(h=>h.value),[qualityCode==='DOBTYPE_DONTKNOW'?'91':'92']);assert.equal(f.counts.enrollment,1);
 const changed=structuredClone(i);changed.assessment.answers.SVPPROFDOBTYPE={option:{code:qualityCode==='DOBTYPE_DONTKNOW'?'DOBTYPE_REFUSED':'DOBTYPE_DONTKNOW'}};await assert.rejects(f.workflow().createEnrollment(changed),/key.*different|intent/i);assert.deepEqual(f.counts,before);
});
const standardFixture=(faults)=>{
 const f=fixture(faults),input=entryInput();
 f.metadata.push(question(40,'RELATION','lookup',{mandatory:true,options:[option(31,'SELF'),option(32,'CHILD')]}),question(41,'SUBSIDY','lookup',{mandatory:true,options:[option(33,'GPD')]}));
 input.assessment.answers.RELATION={option:{code:'SELF'}};input.assessment.notApplicable.SUBSIDY='Not applicable to this synthetic scenario';
 for(let i=0;i<30;i++){const field=`SYNTHETIC_YES_NO_${i}`;f.metadata.push(question(50+i,field,'yes_no'));input.assessment.answers[field]={value:i%2===0};}
 const labels=[];const writeLabel=(q,o)=>{labels.push(q.fieldName);return o.name;};
 const mobileBodies=[],standardBodies=[],submit=f.api.assessmentsMobile.addAnswer,create=f.api.assessments.create;
 f.api.assessmentsMobile.addAnswer=args=>{mobileBodies.push(args.body);return submit(args);};
 f.api.assessments.create=args=>{standardBodies.push(args.body);return create(args);};
 return {...f,input,labels,mobileBodies,standardBodies,standard:()=>f.workflow({yesNoWrites:'standard',writeLabel})};
};
test('standard yes/no mode writes yes/no with mandatory answers after mobile scalars and verifies one second after the instant',async()=>{
 const f=standardFixture(),result=await f.standard().createEnrollment(f.input);
 assert.equal(result.outcome,'verified');
 assert.ok(f.mobileBodies.flat().every(q=>q.question_type!=='yes_no'));
 assert.equal(f.standardBodies.length,1);const body=f.standardBodies[0];
 assert.equal(body.filter(q=>q.question_type==='yes_no').length,30);
 assert.equal(body.find(q=>q.virt_field_name==='SYNTHETIC_YES_NO_0').answer_value,'Yes');assert.equal(body.find(q=>q.virt_field_name==='SYNTHETIC_YES_NO_1').answer_value,'No');
 assert.equal(body.find(q=>q.virt_field_name==='RELATION').answer_value,'SELF');assert.equal(body.find(q=>q.virt_field_name==='SUBSIDY').answer_value,'');
 assert.ok(body.every(q=>!('expected' in q)&&!('carry' in q)));
 const status=await f.standard().getStatus({clientId:1,key:f.input.key});assert.equal(status.steps.find(s=>s.name==='yesno').state,'verified');
 assert.equal((await f.standard().createEnrollment(f.input)).outcome,'already-present');assert.equal(f.standardBodies.length,1);assert.equal(f.counts.scalars,1);
});
test('standard yes/no lost acknowledgement reconciles; an unknown outcome stays pending without retry or mobile fallback',async()=>{
 const lost=standardFixture({lostStandardResponse:true});assert.equal((await lost.standard().createEnrollment(lost.input)).outcome,'verified');assert.equal(lost.standardBodies.length,1);
 const f=standardFixture({noStandardCommit:true});
 await assert.rejects(f.standard().createEnrollment(f.input),error=>error.step==='yesno'&&error.reason==='uncertain write requires reconciliation'&&/without acknowledgement/.test(error.cause.message));
 await assert.rejects(f.standard().createEnrollment(f.input),error=>error.step==='yesno');
 assert.equal(f.standardBodies.length,1);assert.ok(f.mobileBodies.flat().every(q=>q.question_type!=='yes_no'));
 await assert.rejects(f.workflow({yesNoWrites:'mobile'}).createEnrollment(f.input),/yes\/no write mode changed/);assert.equal(f.mobileBodies.length,1);
});
test('standard yes/no mode cannot reconcile a journal started in mobile mode',async()=>{
 const f=standardFixture(),submit=f.api.assessmentsMobile.addAnswer;
 f.api.assessmentsMobile.addAnswer=args=>submit({...args,body:args.body.filter(q=>q.question_type!=='yes_no')});
 await assert.rejects(f.workflow().createEnrollment(f.input),error=>error.step==='scalars');
 await assert.rejects(f.standard().createEnrollment(f.input),/yes\/no write mode changed/);
 assert.equal(f.standardBodies.length,0);assert.equal(f.counts.enrollment,1);
});
test('standard yes/no mode resolves every mandatory label before any write',async()=>{
 const f=standardFixture();
 assert.throws(()=>f.workflow({yesNoWrites:'standard'}),/writeLabel/);assert.throws(()=>f.workflow({yesNoWrites:'Standard',writeLabel:()=>'x'}),/yesNoWrites/);
 await assert.rejects(f.workflow({yesNoWrites:'standard',writeLabel:()=>undefined}).createEnrollment(f.input),/write label/);
 assert.equal(f.counts.enrollment,0);assert.equal(f.mobileBodies.length+f.standardBodies.length,0);
 f.history.push({field:'SUBSIDY',value:'33',date:'2026-10-01T16:00:00Z'});
 await assert.rejects(f.standard().createEnrollment(f.input),/SUBSIDY has a recorded value/);
 assert.equal(f.counts.enrollment,0);assert.equal(f.mobileBodies.length+f.standardBodies.length,0);
});
test('standard yes/no mode resends a carried mandatory lookup by its verified label',async()=>{
 const f=standardFixture();delete f.input.assessment.answers.RELATION;f.input.assessment.carryForward=['RELATION'];
 f.history.push({field:'RELATION',value:'31',date:'2026-10-01T16:00:00Z'});
 await f.standard().createEnrollment(f.input);
 assert.equal(f.standardBodies[0].find(q=>q.virt_field_name==='RELATION').answer_value,'SELF');assert.ok(f.labels.includes('RELATION'));
});
test('standard yes/no mode rejects non-lookup mandatory questions, including DOB, and missing carried labels before any write',async()=>{
 const f=standardFixture();f.metadata.push(question(42,'SVPPROFDOB','date',{mandatory:true}));f.input.assessment.notApplicable.SVPPROFDOB='Unknown in this synthetic scenario';
 await assert.rejects(f.standard().createEnrollment(f.input),/mandatory lookups only; SVPPROFDOB is date/);
 const g=standardFixture();delete g.input.assessment.answers.RELATION;g.input.assessment.carryForward=['RELATION'];g.history.push({field:'RELATION',value:'31',date:'2026-10-01T16:00:00Z'});
 await assert.rejects(g.workflow({yesNoWrites:'standard',writeLabel:q=>q.fieldName==='RELATION'?undefined:'x'}).createEnrollment(g.input),/carried mandatory answer RELATION has no verified write label/);
 for(const x of [f,g]){assert.equal(x.counts.enrollment,0);assert.equal(x.mobileBodies.length+x.standardBodies.length,0);}
});
test('a verified mobile-mode workflow without yes/no answers stays idempotent in standard mode',async()=>{
 const f=fixture();assert.equal((await f.workflow().createEnrollment(entryInput())).outcome,'verified');
 assert.equal((await f.workflow({yesNoWrites:'standard',writeLabel:(_q,o)=>o.name}).createEnrollment(entryInput())).outcome,'already-present');
 assert.equal(f.counts.scalars,1);assert.equal(f.counts.standard,undefined);
});
test('rows dated after the server clock verify through a read at the assessment date',async()=>{
 const f=fixture(),get=f.api.assessments.get,input=entryInput();input.entryDate='2099-01-01T16:00:00Z';input.assessment.subassessments=[row('a','A','2099-01-01T16:00:00Z')];
 // Live undated reads omit rows dated after the server's current time.
 f.api.assessments.get=async args=>{const result=await get(args);if(!args.query)for(const q of result)if(q.sub_assessment_answer_list)q.sub_assessment_answer_list=q.sub_assessment_answer_list.filter(r=>Date.parse(r.sub_assessment_list[0].date_effective+'Z')<=Date.now());return result;};
 const result=await f.workflow().createEnrollment(input);
 assert.equal(result.outcome,'verified');assert.equal(f.counts.rows,1);
});

function installCatalog(f){
 const catalogReads=[];const walk=qs=>qs.flatMap(q=>[q,...walk(q.children)]);
 const get=f.api.assessments.getDefinition;
 f.api.assessments.getDefinition=async input=>{const d=await get(input);for(const q of walk(d.questions))for(const o of q.options)o.name=o.name.replace(' (HUD)',' ');return d;};
 const readPicklistOptions=async input=>{catalogReads.push(input);const values=[...new Map(walk(f.metadata).flatMap(q=>q.options).map(o=>[o.id,{optionId:o.id,picklistId:o.picklistId,code:o.code,name:o.name}])).values()].filter(o=>input.optionIds.includes(o.optionId));return {source:'gwt-rpc',tenant:f.api.tenant,clientId:input.clientId,count:values.length,values};};
 return {catalogReads,readPicklistOptions};
}
test('automatic catalog labels support fresh standard entry, mandatory carry and no-write retries',async()=>{
 for(const carry of [false,true]){
  const f=standardFixture();f.metadata.find(q=>q.fieldName==='RELATION').options[0].name='SELF (HUD)';
  if(carry){delete f.input.assessment.answers.RELATION;f.input.assessment.carryForward=['RELATION'];f.history.push({field:'RELATION',value:'31',date:'2026-10-01T16:00:00Z'});}
  const c=installCatalog(f),workflow=f.workflow({yesNoWrites:'standard',enrollmentSession:{readPicklistOptions:c.readPicklistOptions}});
  await workflow.createEnrollment(f.input);assert.equal(f.standardBodies[0].find(q=>q.virt_field_name==='RELATION').answer_value,'SELF (HUD)');assert.equal(c.catalogReads.length,1);
  const before=structuredClone(f.counts);assert.equal((await workflow.createEnrollment(f.input)).outcome,'already-present');assert.deepEqual(f.counts,before);
 }
});
test('corrections resolve mandatory and changed lookups from catalog without a supplied callback',async()=>{
 const f=exitFixture(),input=entryInput();f.metadata.push(question(90,'HUD_QUESTION','lookup',{mandatory:true,options:[{...option(91,'YES'),name:'Yes (HUD)'},{...option(92,'NO'),name:'No (HUD)'}]}));input.assessment.answers.HUD_QUESTION={option:{code:'YES'}};
 const c=installCatalog(f);f.enrollmentSession.readPicklistOptions=c.readPicklistOptions;await f.workflow().createEnrollment(input);
 const bodies=[],create=f.api.assessments.create;f.api.assessments.create=args=>{bodies.push(args.body);return create(args);};
 await f.workflow().correctEntry({key:'carry-correction',enrollmentKey:input.key,clientId:1,answers:{TOTAL:{value:12}}});assert.equal(bodies[0].find(q=>q.virt_field_name==='HUD_QUESTION').answer_value,'Yes (HUD)');
 const correction={key:'change-correction',enrollmentKey:input.key,clientId:1,answers:{HUD_QUESTION:{option:{code:'NO'}}}};await f.workflow().correctEntry(correction);assert.equal(bodies[1].find(q=>q.virt_field_name==='HUD_QUESTION').answer_value,'No (HUD)');assert.equal((await f.workflow().correctEntry(correction)).outcome,'already-present');assert.equal(bodies.length,2);
});
test('explicit write-label override avoids catalog access; incomplete automatic catalog blocks all writes',async()=>{
 const f=standardFixture(),enrollmentSession={readPicklistOptions:async()=>{throw Error('Catalog unavailable');}};
 await f.workflow({yesNoWrites:'standard',enrollmentSession,writeLabel:(_q,o)=>o.name}).createEnrollment(f.input);
 for(const mode of ['unavailable','missing','wrong-client','wrong-tenant']){
  const g=standardFixture(),c=installCatalog(g),read=async input=>{if(mode==='unavailable')throw Error('Catalog unavailable');const v=await c.readPicklistOptions(input);if(mode==='missing'){v.values.pop();v.count--;}if(mode==='wrong-client')v.clientId=2;if(mode==='wrong-tenant')v.tenant='other';return v;};
  await assert.rejects(g.workflow({yesNoWrites:'standard',enrollmentSession:{readPicklistOptions:read}}).createEnrollment(g.input),e=>e.committed===false);assert.equal(g.counts.enrollment,0);assert.equal(g.mobileBodies.length+g.standardBodies.length,0);
 }
});

test('scalar collisions observed after enrollment stop before the scalar attempt and preserve the entry',async()=>{
 for(const value of ['9','0']){
  const f=fixture(),input=entryInput();delete input.assessment.notApplicable.OPTIONAL;input.assessment.answers.OPTIONAL={value:'New answer'};
  const create=f.api.enrollments.createEntryAssessment;f.api.enrollments.createEntryAssessment=async request=>{const result=await create(request);f.history.push({field:'TOTAL',value,date:entryDate});return result;};
  for(let i=0;i<2;i++)await assert.rejects(f.workflow().createEnrollment(input),e=>e.code==='MOBILE_ANSWER_EXISTS'&&e.committed==='unknown'&&e.step==='scalars'&&e.fields.includes('TOTAL'));
  assert.equal(f.counts.enrollment,1);assert.equal(f.counts.scalars,0);assert.equal(f.counts.rows,0);
  const status=await f.workflow().getStatus({clientId:1,key:input.key});assert.equal(status.stage,'pending');assert.equal(status.steps.some(s=>s.name==='scalars'),false);
  f.history.push({field:'TOTAL',value:'0',date:entryDate},{field:'OPTIONAL',value:'New answer',date:entryDate});
  assert.equal((await f.workflow().createEnrollment(input)).outcome,'verified');assert.equal(f.counts.enrollment,1);assert.equal(f.counts.scalars,0);
 }
});
test('a partially committed scalar batch stays uncertain and is never retried or split',async()=>{
 const f=fixture(),input=entryInput();delete input.assessment.notApplicable.OPTIONAL;input.assessment.answers.OPTIONAL={value:'New answer'};let attempts=0;
 f.api.assessmentsMobile.addAnswer=async()=>{attempts++;f.history.push({field:'TOTAL',value:'0',date:entryDate});throw Object.assign(Error('Synthetic partial commit'),{status:400});};
 for(let i=0;i<2;i++)await assert.rejects(f.workflow().createEnrollment(input),e=>e.reason==='uncertain write requires reconciliation'&&e.committed==='unknown'&&e.step==='scalars');
 assert.equal(attempts,1);assert.equal(f.counts.rows,0);assert.equal((await f.workflow().getStatus({clientId:1,key:input.key})).steps.find(s=>s.name==='scalars').state,'attempted');
});
test('unavailable scalar evidence after enrollment blocks the first batch without marking it attempted',async()=>{
 for(const fault of ['newer','type']){
  const f=fixture(),get=f.api.assessments.get;
  f.api.assessments.get=async input=>{const rows=await get(input);if(f.counts.enrollment){const q=rows.find(q=>q.virt_field_name==='TOTAL');if(fault==='newer'){q.answer_value='9';q.date_effective=reviewDate;}else q.question_type='lookup';}return rows;};
  await assert.rejects(f.workflow().createEnrollment(entryInput()),e=>e.code==='MOBILE_PREFLIGHT_UNAVAILABLE'&&e.committed==='unknown'&&e.step==='scalars');
  assert.equal(f.counts.enrollment,1);assert.equal(f.counts.scalars,0);assert.equal((await f.workflow().getStatus({clientId:1,key:'entry-1'})).steps.some(s=>s.name==='scalars'),false);
 }
});

function cachedWorkflowFixture() {
 const f=fixture();
 const calls={catalog:0,mobile:0,generic:0,labels:0};
 const context={clientId:1,providerId:2,type:'HUD',entryDate};
 const revisions=[{id:'FY26',effectiveFrom:'2020-01-01T00:00:00Z'}];
 const raw=(clientId)=>[
  {question_id:1,virt_field_name:'CHOICE',question_type:'lookup',picklist_id:1,
   picklist_value_list:[{picklist_value_id:10,picklist_id:1,code:'YES',name:'Yes'}],mandatory_flag:false},
  {question_id:2,virt_field_name:'ROWS',question_type:'sub_assessment',
   sub_assessment_answer_list:[{recordset_id:100,sub_assessment_list:[{question_id:3,question_type:'textbox',virt_field_name:'HISTORY_'+clientId,answer_value:'private answer'}]}]},
 ];
 const state={mandatory:false,label:'Yes (HUD)',failReads:false};
 const catalog=f.discovery.getProviderAssessments;
 f.discovery.getProviderAssessments=async input=>{calls.catalog++;return catalog(input);};
 f.api.clients.get=async({path})=>({clientId:path.clientId,isActive:true});
 f.api.enrollments.listForClient=async({path})=>{
  const values=f.entries.filter(entry=>entry.clientId===path.clientId);
  return {count:values.length,values:structuredClone(values)};
 };
 f.api.assessmentsMobile.getAnswers=async({path})=>{calls.mobile++;return raw(path.clientId);};
 f.api.assessments.get=async({path})=>{
  calls.generic++;
  if(state.failReads)throw Object.assign(Error('timeout'),{kind:'timeout'});
  const rows=raw(path.clientId);
  if(path.assessmentCode==='ENTRY')rows[0].mandatory_flag=state.mandatory;
  return rows;
 };
 const enrollmentSession={async readPicklistOptions({clientId}){
  calls.labels++;return {source:'gwt-rpc',tenant:f.api.tenant,clientId,count:1,values:[{optionId:10,picklistId:1,code:'YES',name:state.label}]};
 }};
 const metadataCache={store:f.store,revisions};
 const worker=()=>f.workflow({metadataCache,enrollmentSession});
 const input=()=>({...context,key:'cache-entry',assessment:{notApplicable:{CHOICE:'Application decision',ROWS:'Application decision'}}});
 return {...f,calls,state,context,metadataCache,worker,input};
}

test('durable discovery reuses configured questions and exact labels across enrollment and worker restarts',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'wellsky-form-metadata-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const f=cachedWorkflowFixture();
 f.metadataCache.store=createFileGwtMutationStore(directory);
 const worker=f.worker();
 const cold=await worker.discover(f.context);
 assert.deepEqual(f.calls,{catalog:1,mobile:2,generic:2,labels:1});
 const input=f.input();
 input.assessment.schemaRevision=cold.schemaRevision;
 await worker.createEnrollment(input);
 const genericAfterWrite=f.calls.generic;
 f.metadataCache.store=createFileGwtMutationStore(directory);
 const warm=await f.worker().discover({...f.context,clientId:2,entryDate:reviewDate});
 assert.deepEqual(f.calls,{catalog:1,mobile:2,generic:genericAfterWrite,labels:1});
 assert.equal(warm.schemaRevision,cold.schemaRevision);
 assert.equal(warm.entry.definition.effectiveDate,new Date(reviewDate).toISOString());
 assert.equal(warm.writeLabels.values[0].name,'Yes (HUD)');
 await f.worker().createEnrollment({...input,clientId:2});
 assert.deepEqual([f.calls.catalog,f.calls.mobile,f.calls.labels],[1,2,1]);
 assert.deepEqual(f.entries.map(row=>row.clientId),[1,2]);
 const files=await readdir(directory);
 assert.equal(files.length,1);
 assert.doesNotMatch(await readFile(join(directory,files[0]),'utf8'),/HISTORY_|private answer|recordset_id|clientId/);
});

test('changed required field refreshes only the active phase and returns new discovery before writing',async()=>{
 const f=cachedWorkflowFixture(),worker=f.worker(),before=await worker.discover(f.context),input=f.input();
 input.assessment.schemaRevision=before.schemaRevision;
 f.state.mandatory=true;
 let revision;
 await assert.rejects(worker.createEnrollment(input),e=>{
  assert.equal(e.code,'FORM_REVISION_CHANGED');assert.equal(e.committed,false);
  assert.equal(e.discovery.entry.definition.questions[0].mandatory,true);
  revision=e.discovery.schemaRevision;return true;
 });
 assert.notEqual(revision,before.schemaRevision);
 assert.deepEqual([f.calls.catalog,f.calls.mobile,f.calls.labels],[2,3,2]);
 assert.equal(f.counts.enrollment,0);
 input.assessment.schemaRevision=revision;
 await worker.createEnrollment(input);
 assert.equal(f.counts.enrollment,1);
});

test('timeouts keep metadata usable and explicit invalidation detects label-only changes',async()=>{
 const f=cachedWorkflowFixture(),worker=f.worker(),before=await worker.discover(f.context);
 f.state.failReads=true;
 await assert.rejects(worker.createEnrollment(f.input()),/timeout/);
 f.state.failReads=false;
 assert.equal((await worker.discover(f.context)).schemaRevision,before.schemaRevision);
 assert.equal(f.calls.catalog,1);
 await worker.invalidateMetadata(f.context);
 f.state.label='Updated';
 const input=f.input();input.assessment.schemaRevision=before.schemaRevision;
 await assert.rejects(worker.createEnrollment(input),e=>e.code==='FORM_REVISION_CHANGED'&&e.discovery.writeLabels.values[0].name==='Updated');
 assert.equal(f.counts.enrollment,0);
});

test('an uncertain enrollment reconciles against its original form after invalidation without resending',async()=>{
 const f=cachedWorkflowFixture(),worker=f.worker(),input=f.input();
 input.assessment.schemaRevision=(await worker.discover(f.context)).schemaRevision;
 const create=f.api.enrollments.createEntryAssessment,list=f.api.enrollments.listForClient;
 let offline=false;
 f.api.enrollments.createEntryAssessment=async args=>{await create(args);offline=true;throw Error('lost response');};
 f.api.enrollments.listForClient=async args=>{if(offline)throw Error('temporarily unavailable');return list(args);};
 await assert.rejects(worker.createEnrollment(input),e=>e.committed==='unknown');
 offline=false;f.state.mandatory=true;await worker.invalidateMetadata(f.context);
 assert.equal((await f.worker().createEnrollment(input)).enrollmentId,50);
 assert.equal(f.counts.enrollment,1);
});

test('backdated discovery selects a captured revision and refuses an uncaptured historical form',async()=>{
 const f=cachedWorkflowFixture();
 const old=await f.worker().discover({...f.context,entryDate:'2021-01-01T00:00:00Z'});
 f.metadataCache.revisions.push({id:'next',effectiveFrom:'2022-01-01T00:00:00Z'});
 f.state.mandatory=true;
 const next=f.worker();
 const newer=await next.discover(f.context);
 assert.notEqual(newer.schemaRevision,old.schemaRevision);
 assert.equal((await next.discover({...f.context,entryDate:'2021-12-31T23:59:59Z'})).schemaRevision,old.schemaRevision);
 await assert.rejects(next.discoverExit({...f.context,entryDate:'2021-01-01T00:00:00Z'}),e=>e.code==='FORM_REVISION_UNAVAILABLE');
});


test('a rejected assessment write refreshes changed labels once and preserves the attempted write',async()=>{
 const f=cachedWorkflowFixture(),worker=f.worker(),input=f.input();
 const catalog=await worker.discover(f.context);
 input.assessment={schemaRevision:catalog.schemaRevision,answers:{CHOICE:{option:{code:'YES'}}},notApplicable:{ROWS:'Application decision'}};
 let sends=0;
 f.api.assessmentsMobile.addAnswer=async()=>{
  sends++;f.state.label='New verified label';
  throw Object.assign(Error('stale option'),{kind:'http',status:422,operation:'POST /assessmentsmobile/AddAssessmentAnswer'});
 };
 await assert.rejects(worker.createEnrollment(input),error=>{
  assert.equal(error.code,'FORM_REVISION_CHANGED');assert.equal(error.committed,'unknown');
  assert.equal(error.discovery.writeLabels.values[0].name,'New verified label');return true;
 });
 assert.deepEqual([f.calls.catalog,f.calls.mobile,f.calls.labels],[2,4,3]);
 await assert.rejects(f.worker().createEnrollment(input),e=>e.committed==='unknown' && e.step==='scalars');
 assert.equal(sends,1);
});

test('an interim spanning a rollout checks the entry journal and accepts the new pinned review plan',async()=>{
 const f=cachedWorkflowFixture();
 const worker=f.worker(),input=f.input();
 input.assessment.schemaRevision=(await worker.discover(f.context)).schemaRevision;
 await worker.createEnrollment(input);
 f.metadataCache.revisions.push({id:'rollout',effectiveFrom:'2026-10-21T00:00:00Z'});
 f.state.mandatory=true;
 const next=f.worker(),catalog=await next.discover({...f.context,entryDate:reviewDate});
 const review={key:'new-review',enrollmentKey:input.key,clientId:1,reviewDate,assessment:{notApplicable:input.assessment.notApplicable}};
 await assert.rejects(next.createInterim(review),e=>e.code==='FORM_REVISION_CHANGED'&&e.committed===false);
 assert.equal(f.counts.review,0);
 review.assessment.schemaRevision=catalog.schemaRevision;
 assert.equal((await next.createInterim(review)).reviewId,60);
 assert.equal(f.counts.review,1);
});

test('metadata scopes isolate tenants, deployments, provider IDs and entry/exit types',async()=>{
 const f=cachedWorkflowFixture();
 const providers=f.api.providers.list,defaults=f.discovery.getProviderAssessments;
 f.api.providers.list=async()=>{
  const {values:[first]}=await providers();
  return {count:2,values:[first,{...first,providerId:3}]};
 };
 f.discovery.getProviderAssessments=async input=>{
  const response=await defaults(input);
  return {...response,defaults:[...response.defaults,...response.defaults.map(item=>({...item,location:item.location.replace('Hud','Va')}))]};
 };
 await f.worker().discover(f.context);
 await f.worker().discover({...f.context,providerId:3});
 await f.worker().discover({...f.context,type:'VA'});
 f.api.tenant='another-tenant';
 await f.worker().discover(f.context);
 f.api.baseUrl='https://other-api.example.test';
 await f.worker().discover(f.context);
 assert.equal(f.calls.catalog,5);
 await f.worker().discover(f.context);
 assert.equal(f.calls.catalog,5);
});

async function legacyReviewFixture(){
 const f=cachedWorkflowFixture();
 // Produced by v0.13.0 createEnrollment using the historical CHOICE/ROWS fixture.
 const entry=JSON.parse(await readFile(new URL('./fixtures/v0.13-historical-entry.json',import.meta.url),'utf8'));
 const scope=JSON.stringify([f.api.tenant,'enrollment-workflow',entry.context.clientId]);
 f.journal.set(scope,[structuredClone(entry)]);
 f.entries.push({enrollmentId:entry.enrollmentId,clientId:entry.context.clientId,enrollmentProvider:entry.context.providerId,type:entry.context.type,projectStartDate:entry.context.entryDate,isActive:true});
 const worker=f.worker(),forms=await worker.discover({...f.context,entryDate:reviewDate});
 const review={key:'new-review',clientId:1,enrollmentKey:entry.key,reviewDate,assessment:{...f.input().assessment,schemaRevision:forms.schemaRevision}};
 return {...f,entry,scope,forms,review};
}

test('legacy review refuses a missing plan pin, changed fields, or an unreconstructable entry',async()=>{
 for(const change of ['unpinned','configured question','missing history','journal hash','default','write label']){
  const f=await legacyReviewFixture();
  switch(change){
   case 'unpinned': delete f.review.assessment.schemaRevision;break;
   case 'configured question': f.state.mandatory=true;break;
   case 'missing history': {
    for(const [service,name] of [[f.api.assessments,'get'],[f.api.assessmentsMobile,'getAnswers']]){
     const read=service[name];
     service[name]=async input=>{const rows=await read(input);rows[1].sub_assessment_answer_list=[];return rows;};
    }
    break;
   }
   case 'journal hash': f.journal.get(f.scope)[0].schemaHash='invalid';break;
   case 'default': {
    const read=f.discovery.getProviderAssessments;
    f.discovery.getProviderAssessments=async input=>{const catalog=await read(input);catalog.defaults[0].assessment.assessmentId++;return catalog;};
    break;
   }
   case 'write label': f.state.label='Changed label';break;
  }
  const stale=['configured question','default','write label'].includes(change);
  const reads=f.calls.mobile;
  await assert.rejects(f.worker().createInterim(f.review),e=>{
   assert.equal(e.committed,false);
   if(stale){
    assert.equal(e.code,'FORM_REVISION_CHANGED');
    assert.notEqual(e.discovery.schemaRevision,f.review.assessment.schemaRevision);
    if(change==='write label')assert.equal(e.discovery.writeLabels.values[0].name,'Changed label');
    if(change==='default')assert.equal(e.discovery.entry.assessment.assessmentId,2);
    if(change==='configured question')assert.equal(e.discovery.entry.definition.questions[0].mandatory,true);
   }else assert.equal(e.code,'PROGRAM_ASSESSMENT_CONFIGURATION_CHANGED');
   return true;
  },change);
  if(stale){
   const afterRefresh=f.calls.mobile;
   assert.ok(afterRefresh>reads);
   await f.worker().discover({...f.context,entryDate:reviewDate});
   assert.equal(f.calls.mobile,afterRefresh);
  }
  assert.equal(f.counts.review,0,change);
  assert.equal(f.journal.get(f.scope).length,1,change);
 }
});

test('a pinned interim on a verified 0.13 journal survives a lost review response without rewriting the entry',async()=>{
 const f=await legacyReviewFixture(), prior=f.helpers.createInterimUpdate;
 f.helpers.createInterimUpdate=async input=>{
  await prior(input);
  throw Error('lost review response after commit');
 };
 await assert.rejects(f.worker().createInterim(f.review),e=>e.committed==='unknown');
 assert.equal(f.counts.review,1);
 assert.deepEqual(f.journal.get(f.scope)[0],f.entry);
 f.helpers.createInterimUpdate=prior;
 f.discovery.getProviderAssessments=async()=>{throw Error('recovery must use the pinned review');};
 const result=await f.worker().createInterim(f.review);
 assert.equal(result.reviewId,60);
 assert.equal(result.legacyEntrySchemaVerified,true);
 assert.equal(f.counts.review,1);
 assert.deepEqual(f.journal.get(f.scope)[0],f.entry);
 assert.doesNotMatch(JSON.stringify([...f.journal.values()]),/HISTORY_1|private answer/);
});

test('a legacy caller can rebuild from refreshed labels while a changed journaled question still blocks submission',async()=>{
 for(const change of ['label','question']){
  const f=await legacyReviewFixture(),worker=f.worker();
  if(change==='label')f.state.label='New exact write label';
  else f.state.mandatory=true;
  let updated;
  await assert.rejects(worker.createInterim(f.review),error=>{
   updated=error.discovery;
   return error.code==='FORM_REVISION_CHANGED' && error.committed===false && updated?.schemaRevision!==f.review.assessment.schemaRevision;
  });
  assert.equal(f.counts.review,0);
  const rebuilt={...f.review,assessment:{...f.input().assessment,schemaRevision:updated.schemaRevision}};
  if(change==='label'){
   assert.equal(updated.writeLabels.values[0].name,f.state.label);
   assert.equal((await worker.createInterim(rebuilt)).legacyEntrySchemaVerified,true);
   assert.equal(f.counts.review,1);
  }else{
   await assert.rejects(worker.createInterim(rebuilt),e=>e.code==='PROGRAM_ASSESSMENT_CONFIGURATION_CHANGED'&&e.committed===false);
   assert.equal(f.counts.review,0);
  }
  assert.deepEqual(f.journal.get(f.scope)[0],f.entry);
 }
});

test('the legacy history check requires matching rollout dates and leaves cached forms usable on timeout',async()=>{
 const f=await legacyReviewFixture(),worker=f.worker();
 const catalogReads=f.calls.catalog;
 f.state.failReads=true;
 await assert.rejects(worker.createInterim(f.review),e=>e.committed===false && /timeout/.test(e.message));
 f.state.failReads=false;
 const forms=await worker.discover({...f.context,entryDate:reviewDate});
 assert.equal(forms.schemaRevision,f.review.assessment.schemaRevision);
 assert.equal(f.calls.catalog,catalogReads+1);
 f.metadataCache.revisions.push({id:'new-revision',effectiveFrom:'2026-10-21T00:00:00Z'});
 const afterRollout=f.worker();
 f.review.assessment.schemaRevision=(await afterRollout.discover({...f.context,entryDate:reviewDate})).schemaRevision;
 await assert.rejects(afterRollout.createInterim(f.review),e=>e.code==='PROGRAM_ASSESSMENT_CONFIGURATION_CHANGED'&&e.committed===false);
 assert.equal(f.counts.review,0);
});

test('restarted status distinguishes same-date entries and a durable review of a legacy entry',async()=>{
 const legacy=await legacyReviewFixture(),cached=cachedWorkflowFixture();
 await cached.worker().createEnrollment(cached.input());
 const prior=legacy.helpers.createInterimUpdate;
 legacy.helpers.createInterimUpdate=async input=>{await prior(input);throw Error('lost review response');};
 await assert.rejects(legacy.worker().createInterim(legacy.review),e=>e.committed==='unknown');
 const status=(worker,key)=>worker.getStatus({clientId:1,key});
 const before=structuredClone(legacy.journal),calls={...legacy.calls};
 const old=await status(legacy.worker(),legacy.entry.key);
 const current=await status(cached.workflow(),cached.input().key);
 assert.equal(old.stage,'verified');
 assert.equal(Object.hasOwn(old,'durableDiscovery'),false);
 assert.equal(current.durableDiscovery,true);
 assert.equal(old.entryDate,new Date(entryDate).toISOString());
 assert.equal(current.entryDate,old.entryDate);
 const pending=await status(legacy.workflow(),legacy.review.key);
 assert.equal(pending.stage,'pending');
 assert.equal(pending.durableDiscovery,true);
 assert.equal(Object.hasOwn(pending,'entryDate'),false);
 assert.equal(await status(legacy.worker(),'absent'),null);
 assert.deepEqual(legacy.journal,before);
 assert.deepEqual(legacy.calls,calls);
 legacy.helpers.createInterimUpdate=prior;
 await legacy.worker().createInterim(legacy.review);
 const verified=await status(legacy.workflow(),legacy.review.key);
 assert.equal(verified.stage,'verified');
 assert.equal(verified.durableDiscovery,true);
});

test('backdated DOB stops before writes, then reconciles a staff correction and rechecks both dates',async()=>{
 const f=birthFixture(),input=birthEntry();
 const later={field:'SVPPROFDOB',value:'1984-02-29 00:00:00-07',date:reviewDate};
 f.history.push(later);
 const attempt=()=>f.workflow().createEnrollment(input);
 const blank={code:'DOB_HISTORICAL_BACKFILL_UNSUPPORTED',dobHistoryReason:'blank-at-effective-date',nextAction:'staff-review',committed:false,step:'birth-date'};
 for(let i=0;i<2;i++)await assert.rejects(attempt(),blank);
 assert.equal(f.counts.enrollment,0);assert.equal(f.journal.size,0);
 const earlier={...later,date:entryDate};f.history.unshift(earlier);
 assert.equal((await attempt()).birthDate.effectiveDate,new Date(entryDate).toISOString());
 assert.equal((await attempt()).outcome,'already-present');
 assert.equal(f.counts.enrollment,1);assert.equal(f.birthWrites(),0);
 earlier.value='1980-01-01 00:00:00-07';
 await assert.rejects(attempt(),e=>e.code==='DOB_HISTORY_CONFLICT');
 earlier.value=later.value;later.date='2026-10-23T16:00:00Z';
 await assert.rejects(attempt(),e=>e.code==='DOB_HISTORY_CONFLICT');
 assert.equal(f.counts.enrollment,1);assert.equal(f.birthWrites(),0);
});

test('a later DOB removed after preflight never turns historical verification into a profile write',async()=>{
 const f=birthFixture(),input=birthEntry();
 f.history.push(...[entryDate,reviewDate].map(date=>({field:'SVPPROFDOB',value:'1984-02-29 00:00:00-07',date})));
 const create=f.api.enrollments.createEntryAssessment;
 f.api.enrollments.createEntryAssessment=async args=>{const result=await create(args);f.history.splice(1,1);return result;};
 for(let n=0;n<2;n++)await assert.rejects(f.workflow().createEnrollment(input),e=>e.code==='DOB_HISTORY_EVIDENCE_UNAVAILABLE'&&e.committed==='unknown');
 assert.equal(f.birthWrites(),0);assert.equal(f.counts.enrollment,1);
});

test('individual entry verifies the matching earlier DOB and pins its revision across retries',async()=>{
 const f=birthFixture({blankMobileDob:true}),input=birthEntry();
 const earlier={field:'SVPPROFDOB',value:'1984-02-29 00:00:00-07',date:'2026-10-17T16:00:00Z'};
 f.history.push(earlier,{...earlier,date:reviewDate});
 const read=f.api.assessments.get;
 f.api.assessments.get=async args=>(await read(args)).map(row=>row.virt_field_name==='SVPPROFDOB'?{...row,question_id:9,client_id:1}:row);
 const run=()=>f.workflow().createEnrollment(input);
 assert.equal((await run()).birthDate.effectiveDate,new Date(entryDate).toISOString());
 assert.equal((await run()).outcome,'already-present');
 earlier.date='2026-10-18T16:00:00Z';
 await assert.rejects(run(),{code:'DOB_HISTORY_CONFLICT'});
 assert.equal(f.counts.enrollment,1);assert.equal(f.birthWrites(),0);
});

for(const [scenario,options] of [
 ['default workflow',{}],
 ['standard workflow configured with Get Help’s previous subset of standard row groups',{standardAssessmentWrites:true,standardSubassessmentFields:['OTHER']}],
])test(scenario+' records scalar, yes/no, provider and nested answers through standard assessments', async () => {
 const f=fixture(), request=entryInput();
 f.metadata.push(question(40,'FLAG','yes_no',{mandatory:true}),question(42,'PROGRAM','provider'));
 request.assessment.answers.FLAG={value:false};
 request.assessment.answers.PROGRAM={value:18};
 const {bodies}=installStandardRowWriter(f);
 f.api.assessmentsMobile.addAnswer=async()=>assert.fail('unexpected mobile write');
 const workflow=createEnrollmentWorkflow({api:f.api,discovery:f.discovery,helpers:f.helpers,store:f.store,writeLabel:(_q,o)=>o.name,...options});
 const result=await workflow.createEnrollment(request);
 assert.equal(result.outcome,'verified');
 assert.equal(bodies.length,2);
 assert.ok(bodies.every(body=>body.some(q=>q.virt_field_name==='FLAG'&&q.answer_value==='No')));
 assert.ok(bodies[0].some(q=>q.virt_field_name==='PROGRAM'&&q.answer_value==='18'));
 assert.equal(bodies[1].find(q=>q.virt_field_name==='ROWS').subAssessmentQuestionAnswers[0].subAssessments[0].answer_value,'A');
 assert.equal((await workflow.createEnrollment(request)).outcome,'already-present');
 assert.equal(bodies.length,2);
 // Get Help stored the scalar switch and list of standard row groups separately.
 const entry=[...f.journal.values()].flat().find(r=>r.key===request.key);
 delete entry.answerWriteRoute;
 entry.standardAssessmentWrites=true;
 entry.standardSubassessmentFields=['ROWS'];
 assert.equal((await workflow.createEnrollment(request)).outcome,'already-present');
 assert.equal(bodies.length,2);
});

test('new default resumes an older uncertain mobile journal without posting to either writer', async () => {
 const f=fixture({noRowsCommit:true}),input=entryInput();
 await assert.rejects(f.workflow().createEnrollment(input),error=>error.step==='rows');
 for(const records of f.journal.values())for(const record of records)delete record.answerWriteRoute;
 const counts={...f.counts};
 const workflow=createEnrollmentWorkflow({api:f.api,discovery:f.discovery,helpers:f.helpers,store:f.store});
 await assert.rejects(workflow.createEnrollment(input),error=>error.step==='rows'&&error.committed==='unknown');
 assert.deepEqual(f.counts,counts);
});

test('changed required lookup blocks the standard row append', async () => {
 const f=fixture(), input=entryInput();
 f.metadata.push(question(77,'REQUIRED','lookup',{mandatory:true,options:[option(91,'ONE'),option(92,'TWO')]}));
 input.assessment.answers.REQUIRED={option:{code:'ONE'}};
 const original=f.api.assessments.create;
 const append=[];
 const get=f.api.assessments.get;
 let readsAfterWrite=0;
 f.api.assessments.get=async options=>{
  if(f.counts.standard&&++readsAfterWrite===2) f.history.push({field:'REQUIRED',value:'92',date:entryDate});
  return get(options);
 };
 f.api.assessments.create=async args=>{
  if(args.body.some(q=>q.question_type==='sub_assessment'))append.push(args);
  return original(args);
 };
 const run=createEnrollmentWorkflow({api:f.api,store:f.store,helpers:f.helpers,discovery:f.discovery,writeLabel:(_q,o)=>o.name});
 await assert.rejects(run.createEnrollment(input), /required standard assessment answer changed/);
 assert.equal(append.length,0);
 assert.equal(f.history.at(-1).value,'92');
});
test('standard scalar preflight refuses a rebound question ID before creating an Entry',async()=>{
 const f=fixture(),get=f.api.assessments.get;
 f.api.assessments.get=async args=>(await get(args)).map(q=>q.virt_field_name==='TOTAL'?{...q,question_id:901}:q);
 const run=createEnrollmentWorkflow({api:f.api,store:f.store,helpers:f.helpers,discovery:f.discovery,writeLabel:(_q,o)=>o.name});
 await assert.rejects(run.createEnrollment(entryInput()),/conflict with stored answers/);
 assert.equal(f.counts.enrollment,0);
});

const standardAnswerPost='POST /assessments/create/{clientId}/{assessmentCode}';
const mobileRowPost='POST /assessmentsmobile/AddAssessmentAnswer/{clientId}/{assessmentCode}';

function identifiedAnswers(f) {
 const read=f.api.assessments.get;
 f.api.assessments.get=async args=>(await read(args)).map(row=>({...row,client_id:1,
  question_id:f.metadata.find(q=>q.fieldName===row.virt_field_name).questionId}));
}

for(const scenario of ['401','CommonJS 401','legacy 401','legacy unknown','403','wrong operation','second rejection',
 'scoped partial','transient label','transient code','missing field','closed','missing exit date','transient partial','incomplete counted response','continued OData page','incomplete OData count']){
 test('standard Entry answer reconciliation with '+scenario,async()=>{
  const f=fixture(),input=entryInput(),now=new Date(entryDate).toISOString();
  input.assessment.notApplicable.ROWS='No rows'; delete input.assessment.subassessments;
  input.assessment.answers.OPTIONAL={value:'verified'}; delete input.assessment.notApplicable.OPTIONAL;
  identifiedAnswers(f);
  const write=f.api.assessments.create,read=f.api.assessments.get;
  let attempts=0,scopedReads=0;
  f.api.assessments.create=async args=>{
   if(++attempts===1||scenario==='second rejection'){
    const Rejection=scenario==='CommonJS 401'?createRequire(import.meta.url)('@choiceapps/communityservices-sdk').AuthError:AuthError;
    throw new Rejection(scenario==='wrong operation'?'GET /clients/{clientId}':standardAnswerPost,scenario==='403'?403:401);
   }
   return write(args);
  };
  f.api.enrollments.getAssessment=async args=>{
   scopedReads++;
   assert.deepEqual(args,{path:{clientId:1,assessmentCode:'ENTRY'},query:{dataCollectionPoint:'entry',providerName:'Synthetic program',enrollmentType:'HUD',startDate:now}});
   const rows=await read({query:{dateEffective:now}});
   if(scenario==='scoped partial')rows[0].answer_value='unexplained value';
   if(scopedReads===1&&scenario==='transient label')rows[0].answer_value_text='observed label';
   if(scopedReads===1&&scenario==='transient code')rows[0].answer_value_code='OBSERVED';
   if(scenario==='missing field')rows.shift();
   if(scenario==='continued OData page')return {value:rows,'@odata.nextLink':'more'};
   if(scenario==='incomplete OData count')return {value:rows,'@odata.count':rows.length+1};
   if(scenario==='incomplete counted response')return {count:rows.length+1,values:rows};
   return rows;
  };
  const workflow=()=>f.workflow({standardAssessmentWrites:true});
  await assert.rejects(workflow().createEnrollment(input),e=>e.step==='standardAnswers');
  assert.equal(attempts,1);
  const entry=[...f.journal.values()].flat().find(r=>r.key===input.key);
  if(scenario.startsWith('legacy'))entry.steps.standardAnswers={state:'attempted'};
  if(scenario==='closed')f.entries[0].projectExitDate=reviewDate;
  if(scenario==='missing exit date')delete f.entries[0].projectExitDate;
  const resume=()=>workflow().createEnrollment(input,{priorStandardAnswersUnauthorized:scenario==='legacy 401'});
  if(scenario==='transient partial'){
   f.history.push({field:'OPTIONAL',value:'one field landed',date:entryDate});
   await assert.rejects(resume());
   f.history.length=0;
  }
  if(['401','legacy 401','CommonJS 401'].includes(scenario)){
   assert.equal((await resume()).enrollmentId,50);
   assert.equal((await resume()).outcome,'already-present');
   assert.equal(scopedReads,1);assert.equal(attempts,2);
  }else{
   await assert.rejects(resume(),e=>e.step==='standardAnswers');
   await assert.rejects(resume(),e=>e.step==='standardAnswers');
   assert.equal(attempts,scenario==='second rejection'?2:1);
  }
  assert.equal(f.counts.enrollment,1);assert.equal(f.counts.scalars,0);
 });
}

for(const scenario of ['401','partial on first read','partial on historical read','ambiguous mobile parent','changed receipt','second 401','unknown','continued mobile page']){
 test('legacy mobile row reconciliation with '+scenario,async()=>{
  const f=fixture(),input=entryInput();identifiedAnswers(f);
  const write=f.api.assessmentsMobile.addAnswer,read=f.api.assessments.get;
  let attempts=0,mobileReads=0;
  f.api.assessmentsMobile.addAnswer=async args=>{
   if(args.body.some(q=>q.question_type==='sub_assessment')&&(++attempts===1||scenario==='second 401')){
    throw scenario==='unknown'?new Error('HTTP 401'):new AuthError(mobileRowPost,401);
   }
   return write(args);
  };
  f.api.assessmentsMobile.getAnswers=async({path})=>{
   assert.deepEqual(path,{clientId:1,assessmentCode:'ENTRY'});
   const rows=await read({query:{dateEffective:entryDate}});mobileReads++;
   if(scenario==='continued mobile page')return {value:rows,nextLink:'more'};
   return scenario==='ambiguous mobile parent'?[...rows,rows.at(-1)]:rows;
  };
  await assert.rejects(f.workflow().createEnrollment(input),e=>e.step==='rows');
  const entry=[...f.journal.values()].flat().find(r=>r.key===input.key);
  delete entry.answerWriteRoute;
  if(scenario==='changed receipt')entry.steps.rows.rejected401.enrollmentId++;
  const resume=()=>f.workflow({standardAssessmentWrites:true}).createEnrollment(input);
  if(scenario.startsWith('partial')){
   const target=new Date(Date.parse(entryDate)+(scenario==='partial on historical read'?1000:0)).toISOString();
   f.api.assessments.get=async args=>{
    const rows=await read(args);
    if(args.query.dateEffective===target)rows.find(q=>q.virt_field_name==='ROWS').sub_assessment_answer_list.push({recordset_id:999,sub_assessment_list:[]});
    return rows;
   };
   await assert.rejects(resume(),e=>e.step==='rows');f.api.assessments.get=read;
  }
  if(scenario==='401'){
   assert.equal((await resume()).enrollmentId,50);assert.equal(mobileReads,1);
   assert.equal((await resume()).outcome,'already-present');assert.equal(attempts,2);
  }else{
   await assert.rejects(resume(),e=>e.step==='rows');
   await assert.rejects(resume(),e=>e.step==='rows');
   assert.equal(attempts,scenario==='second 401'?2:1);
  }
  assert.equal(f.counts.enrollment,1);assert.equal(f.counts.standard??0,0);
 });
}

for(const scenario of ['unsubmitted','legacy key','added optional group','changed mandatory field','other schema change','no opt-in',
 'different review date','different enrollment key','GWT attempt','existing review','grouped','wrong enrollment','earlier write']){
 test('replanning a pending standalone Interim Review with '+scenario,async()=>{
  const f=exitFixture({changeSnapshot:s=>{s.grouped=scenario==='grouped';}});
  const entryKey='fixture:enrollment', key=scenario==='legacy key'?'fixture:interim:'+reviewDate.slice(0,10):'stable-review-key';
  await f.workflow().createEnrollment(entryInput());
  f.journal.clear();
  const connection={tenant:testTenant,moduleBaseUrl:'https://wscs.wellsky.com/'+testTenant+'/com.bowmansystems.sp5.core.ServicePoint/'};
  Object.assign(f.enrollmentSession,{connection});
  await f.workflow().adoptEnrollment({key:entryKey,clientId:1,enrollmentId:50});
  const original=f.helpers.createInterimUpdate;
  f.helpers.createInterimUpdate=async()=>{throw Error('unsubmitted');};
  const input={key,enrollmentKey:entryKey,clientId:1,reviewDate,assessment:exitInput().assessment};
  await assert.rejects(f.workflow().createInterim(input),/unsubmitted/);
  f.helpers.createInterimUpdate=original;
  const records=[...f.journal.values()].find(rows=>rows.some(row=>row.key===key));
  const pending=records.find(row=>row.key===key);
  const entry=records.find(row=>row.key===entryKey),oldHash=entry.schemaHash;
  if(scenario==='legacy key')delete pending.reviewTarget;
  if(scenario==='GWT attempt')f.journal.set(JSON.stringify([connection.moduleBaseUrl,testTenant,50]),[{stage:'attempted'}]);
  if(scenario==='existing review')f.reviews.push({reviewDate,reviewId:101,type:'Update',clientIds:[1]});
  if(scenario==='earlier write')pending.steps.standardAnswers={state:'attempted'};
  if(scenario==='wrong enrollment')pending.enrollmentId=51;
  if(scenario==='different review date')input.reviewDate='2026-10-23T16:00:00Z';
  if(scenario==='different enrollment key'){
   records.push({...entry,key:'other'});input.enrollmentKey='other';
  }
  if(['added optional group','changed mandatory field','other schema change'].includes(scenario)){
   f.metadata.push(question(44,'NEW_GROUP','sub_assessment',{mandatory:scenario==='changed mandatory field',children:[question(45,'CHILD','textbox')]}));
   input.assessment.notApplicable.NEW_GROUP='Not applicable';
   if(scenario==='other schema change')f.metadata[0].description='unapproved change';
  }
  input.assessment.answers.TOTAL={value:7};
  const resume=()=>f.workflow().createInterim(input,{recoverUnsubmitted:scenario!=='no opt-in',addedSubassessments:['NEW_GROUP']});
  if(['unsubmitted','legacy key','added optional group'].includes(scenario)){
   assert.equal((await resume()).reviewId,60);assert.equal(f.counts.review,1);
   assert.equal((await resume()).outcome,'already-present');assert.equal(f.counts.review,1);
  }else{
   await assert.rejects(resume(),/conflicts with previous intent|configuration changed/);assert.equal(f.counts.review,0);
  }
  const after=[...f.journal.values()].flat().find(row=>row.key===entryKey);
  if(scenario==='added optional group'){
   assert.deepEqual(after.previousSchemaHashes,[oldHash]);
   const next={...input,key:'next-review',reviewDate:'2026-10-24T16:00:00Z'};
   assert.equal((await f.workflow().createInterim(next)).outcome,'verified');
  }else assert.equal(after.schemaHash,oldHash);
 });
}

test('a catalog change reconciles a committed lookup under its original ID and writes unsent rows with current labels',async()=>{
 const f=fixture(),sent=installStandardRowWriter(f),input=entryInput();
 const scalar=question(20,'CHOICE','lookup',{options:[option(31,'ORIGINAL')]});
 f.metadata.push(scalar);input.assessment.answers.CHOICE={option:{code:'ORIGINAL'}};
 const worker=()=>f.workflow({standardAssessmentWrites:true,writeLabel:(_q,o)=>o.name});
 const create=f.api.assessments.create,read=f.api.assessments.get;
 let offline=false;
 f.api.assessments.create=async args=>{await create(args);offline=true;throw Error('lost acknowledgement');};
 f.api.assessments.get=async args=>{if(offline)throw Error('read temporarily unavailable');return read(args);};
 await assert.rejects(worker().createEnrollment(input),e=>e.committed==='unknown');
 assert.equal(sent.bodies.length,1);
 scalar.options=[option(99,'ORIGINAL')];
 const type=f.metadata.find(q=>q.fieldName==='ROWS').children[0];
 type.options[0].name='New exact name';
 offline=false;f.api.assessments.create=create;
 const result=await worker().createEnrollment(input);
 assert.equal(result.enrollmentId,50);
 assert.equal(sent.bodies.length,2);
 assert.deepEqual(f.history.filter(r=>r.field==='CHOICE').map(r=>r.value),['31']);
 assert.ok(sent.bodies[1][0].subAssessmentQuestionAnswers.some(row=>row.subAssessments.some(c=>c.answer_value==='New exact name')));
 assert.equal((await worker().createEnrollment(input)).outcome,'already-present');
 assert.equal(sent.bodies.length,2);
});

test('an unsent row with a removed, reassigned or ambiguous choice requests that field after a partial write',async()=>{
 for(const mode of ['removed','reassigned','ambiguous','duplicate-label']){
  const f=fixture(),sent=installStandardRowWriter(f),input=entryInput();
  const worker=()=>f.workflow({standardAssessmentWrites:true,writeLabel:(_q,o)=>o.name});
  const create=f.api.assessments.create,read=f.api.assessments.get;
  let offline=false;
  f.api.assessments.create=async args=>{await create(args);offline=true;throw Error('lost acknowledgement');};
  f.api.assessments.get=async args=>{if(offline)throw Error('read temporarily unavailable');return read(args);};
  await assert.rejects(worker().createEnrollment(input),e=>e.committed==='unknown');
  const type=f.metadata[2].children[0];
  if(mode==='removed')type.options=type.options.slice(1);
  if(mode==='reassigned')type.options[0]={...type.options[0],id:61};
  if(mode==='ambiguous')type.options.push({...option(61,'A'),name:'A2'});
  if(mode==='duplicate-label')type.options.push({...option(61,'OTHER'),name:'A'});
  offline=false;f.api.assessments.create=create;
  await assert.rejects(worker().createEnrollment(input),e=>e.code==='PICKLIST_CHOICE_REQUIRED'&&e.fields.includes('TYPE'),mode);
  assert.equal(sent.bodies.length,1,mode);assert.equal(f.rows.length,0);
  const status=await worker().getStatus({key:input.key,clientId:1});
  assert.ok(status.steps.some(s=>s.name==='standardAnswers'&&s.state==='verified'));
  assert.ok(!status.steps.some(s=>s.name==='standardRows'));
 }
});

test('an unsent provider choice with a padded ID stops when the current catalog makes it ambiguous',async()=>{
 const f=fixture(),sent=installStandardRowWriter(f),input=entryInput();
 const provider=question(9,'VERIFIED_BY','provider',{options:[option(7,'FIRST')]});
 f.metadata.find(q=>q.fieldName==='ROWS').children.push(provider);
 for(const row of input.assessment.subassessments)row.answers.VERIFIED_BY={value:'007'};
 const worker=()=>f.workflow({standardAssessmentWrites:true,writeLabel:(_q,o)=>o.name});
 const create=f.api.assessments.create,read=f.api.assessments.get;
 let offline=false;
 f.api.assessments.create=async args=>{await create(args);offline=true;throw Error('lost acknowledgement');};
 f.api.assessments.get=async args=>{if(offline)throw Error('read temporarily unavailable');return read(args);};
 await assert.rejects(worker().createEnrollment(input),e=>e.committed==='unknown');
 provider.options.push(option(7,'SECOND'));
 offline=false;f.api.assessments.create=create;
 await assert.rejects(worker().createEnrollment(input),e=>e.code==='PICKLIST_CHOICE_REQUIRED'&&e.fields.includes('VERIFIED_BY'));
 assert.equal(sent.bodies.length,1);
 assert.equal(f.rows.length,0);
});

test('a stale durable catalog refreshes an unused option without blocking a pinned interim',async()=>{
 const f=cachedWorkflowFixture(),worker=f.worker();
 await worker.createEnrollment(f.input());
 const planDate={...f.context,entryDate:reviewDate},old=await worker.discover(planDate);
 const mobile=f.api.assessmentsMobile.getAnswers,generic=f.api.assessments.get;
 const add=rows=>{rows[0].picklist_value_list[0].disp_order=42;return rows;};
 f.api.assessmentsMobile.getAnswers=async args=>add(await mobile(args));
 f.api.assessments.get=async args=>add(await generic(args));
 const review={key:'unused-catalog-change',clientId:1,enrollmentKey:f.input().key,reviewDate,
  assessment:{schemaRevision:old.schemaRevision,...f.input().assessment}};
 assert.equal((await worker.createInterim(review)).reviewId,60);
 assert.equal(f.counts.review,1);
 assert.notEqual((await worker.discover(planDate)).schemaRevision,old.schemaRevision);
 assert.equal((await worker.createInterim(review)).outcome,'already-present');
 assert.equal(f.counts.review,1);
});

test('a stale durable catalog reports a reassigned intended lookup before creating the enrollment',async()=>{
 const f=cachedWorkflowFixture(),worker=f.worker(),input=f.input();
 const old=await worker.discover(f.context);
 input.assessment={schemaRevision:old.schemaRevision,answers:{CHOICE:{option:{code:'YES'}}},notApplicable:{ROWS:'Uncollected'}};
 const mobile=f.api.assessmentsMobile.getAnswers,generic=f.api.assessments.get;
 const reassign=rows=>{rows[0].picklist_value_list[0].code='SOMETHING_ELSE';return rows;};
 f.api.assessmentsMobile.getAnswers=async args=>reassign(await mobile(args));
 f.api.assessments.get=async args=>reassign(await generic(args));
 // The SDK joins labels by ID and code. The current standard label is supplied with the new code.
 const worker2=f.workflow({metadataCache:f.metadataCache,enrollmentSession:{readPicklistOptions:async({clientId})=>({
  source:'gwt-rpc',tenant:f.api.tenant,clientId,count:1,values:[{optionId:10,picklistId:1,code:'SOMETHING_ELSE',name:'Other'}],
 })}});
 await assert.rejects(worker2.createEnrollment(input),e=>e.code==='PICKLIST_CHOICE_REQUIRED'&&e.fields.includes('CHOICE'));
 assert.equal(f.counts.enrollment,0);
});

test('a mandatory carried lookup with a reassigned ID stops before creating an Interim',async()=>{
 const f=standardFixture(),worker=f.standard();
 await worker.createEnrollment(f.input);
 const input={key:'carried-choice',clientId:1,enrollmentKey:f.input.key,reviewDate,assessment:structuredClone(f.input.assessment)};
 delete input.assessment.answers.RELATION;
 input.assessment.carryForward=['RELATION'];
 const relation=f.metadata.find(q=>q.fieldName==='RELATION');
 relation.options[0].code='SOMEONE_ELSE';
 await assert.rejects(worker.createInterim(input),e=>e.code==='PICKLIST_CHOICE_REQUIRED'&&e.fields.includes('RELATION'));
 assert.equal(f.counts.review,0);
 assert.equal(f.standardBodies.length,1);
});

test('an enumerated provider field rejects a missing ID before the standard enrollment write',async()=>{
 const f=fixture(),input=entryInput(),provider=f.metadata.find(q=>q.fieldName==='OPTIONAL');
 Object.assign(provider,{questionType:'provider',picklistId:1,options:[option(71,'PROVIDER')]});
 delete input.assessment.notApplicable.OPTIONAL;
 input.assessment.answers.OPTIONAL={value:'72'};
 const worker=f.workflow({standardAssessmentWrites:true,writeLabel:(_q,o)=>o.name});
 await assert.rejects(worker.createEnrollment(input),e=>e.code==='PICKLIST_CHOICE_REQUIRED'&&e.fields.includes('OPTIONAL'));
 assert.equal(f.counts.enrollment,0);
});

test('amend only the verified interim, reconcile a lost answer response and reject conflicting baselines',async()=>{
 const faults={},f=exitFixture(faults);
 await f.workflow().createEnrollment(entryInput());
 const workflow=f.workflow({standardAssessmentWrites:true,writeLabel:(_q,o)=>o.name});
 const first={key:'first',enrollmentKey:'entry-1',clientId:1,reviewDate,assessment:exitInput().assessment};
 await workflow.createInterim(first);
 f.helpers.createInterimUpdate=async()=>assert.fail('must not create a second review');
 const amendment={...first,key:'second',amendReview:{enrollmentId:50,reviewId:60,previousAnswers:first.assessment.answers},
  assessment:{...first.assessment,answers:{TOTAL:{value:600}}}};
 const before=structuredClone(f.counts);
 await assert.rejects(workflow.createInterim({...amendment,amendReview:{...amendment.amendReview,previousAnswers:{TOTAL:{value:501}}}}),{code:'STANDARD_ASSESSMENT_ANSWER_CONFLICT'});
 const original=f.reviews.pop();
 await assert.rejects(workflow.createInterim(amendment),{code:'INTERIM_TARGET_CHANGED'});
 f.reviews.push(original,original);
 await assert.rejects(workflow.createInterim(amendment),{code:'INTERIM_TARGET_CHANGED'});
 f.reviews.pop();
 assert.deepEqual(f.counts,before);
 faults.lostStandardResponse=true;
 assert.equal((await workflow.createInterim(amendment)).reviewId,60);
 assert.equal(f.history.at(-1).value,'600');
 const writes=f.history.length;
 assert.equal((await workflow.createInterim(amendment)).reviewId,60);
 assert.equal((await workflow.createInterim(amendment)).outcome,'already-present');
 assert.equal(f.history.length,writes);
 assert.equal(f.counts.review,1);
});

test('exact program lookup validates every result without listing programs',async()=>{
 const f=fixture(),program=(await f.api.providers.list()).values[0];let calls=0;
 f.api.providers.list=async()=>assert.fail('catalog scan');
 f.api.providers.get=async({path})=>{assert.deepEqual(path,{providerId:2});calls++;return program;};
 const wf=f.workflow();await wf.createEnrollment(entryInput());assert.ok(calls>0);
 const before={...f.counts};
 for(const invalid of [null,[],[program,program],{count:2,values:[program]},{...program,providerId:3},{...program,active:false},{...program,operational:false},{...program,hudCompliant:null}]){
  f.api.providers.get=async()=>invalid;
  await assert.rejects(wf.createEnrollment(entryInput()),/active operational program required|program catalog/);
  assert.deepEqual(f.counts,before);
 }
});

test('identical phase definitions are fetched once per discovery only',async()=>{
 const f=fixture(),defaults=f.discovery.getProviderAssessments,definition=f.api.assessments.getDefinition;
 let discoveries=0,reads=0;
 f.discovery.getProviderAssessments=async input=>{discoveries++;const result=await defaults(input);result.defaults[1].assessment=result.defaults[0].assessment;return result;};
 f.api.assessments.getDefinition=async input=>{reads++;return definition(input);};
 const wf=f.workflow();await wf.createEnrollment(entryInput());await wf.createEnrollment(entryInput());
 assert.ok(discoveries>=2);assert.equal(reads,discoveries);
});

test('catalog-only refresh reads the active client and provider once per preflight',async()=>{
 const f=cachedWorkflowFixture(),wf=f.worker(),request=f.input();
 const original=await wf.discover(f.context),get=f.api.clients.get,list=f.api.providers.list;
 let clients=0,providers=0;
 f.api.clients.get=async args=>{clients++;return get(args);};
 f.api.providers.list=async args=>{providers++;return list(args);};
 request.assessment={schemaRevision:original.schemaRevision,answers:{CHOICE:{option:{code:'YES'}}},notApplicable:{ROWS:'Uncollected'}};
 const read=f.api.assessments.get;
 // The enrollment itself populated the lookup at exactly the requested instant.
 f.api.assessments.get=async args=>{
  const rows=await read(args);
  if(f.entries.length)Object.assign(rows[0],{answer_value:'10',date_effective:entryDate});
  return rows;
 };
 const before=f.calls.mobile;
 await wf.createEnrollment(request);
 assert.equal(clients,1);assert.equal(providers,1);assert.ok(f.calls.mobile>before);
 f.api.clients.get=async()=>({clientId:1,isActive:false});
 await assert.rejects(wf.createEnrollment(request),/active client required/);
 assert.equal(f.counts.enrollment,1);
});
