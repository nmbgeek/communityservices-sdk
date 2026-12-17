const testTenant=process.env.WELLSKY_TEST_TENANT??'tenant-b';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createCurrentLivingSituationRecorder, CurrentLivingSituationConflictError} from '@choiceapps/communityservices-sdk/browser';
const fields={parentField:'CONTACTS',startDate:'START',endDate:'END',informationDate:'INFO',livingSituation:'LIVING',verifiedBy:'BY'};
const input={key:'outreach-1',clientId:1,enrollmentId:10,assessmentCode:'SYNTHETIC',informationDate:'2026-10-24T09:00:00-04:00',livingSituation:{option:{code:'UNSHELTERED'}}};
const q=(fieldName,questionType,questionId,mandatory=false)=>({fieldName,questionType,questionId,mandatory,children:[],options:fieldName==='LIVING'?[{id:99,code:'UNSHELTERED',name:'Synthetic unsheltered'}]:[]});
const writeLabel=(_question, option)=>option.name+' (tenant)';
const value=(row,field)=>row.sub_assessment_list.find(q=>q.virt_field_name===field)?.answer_value;
const reason=expected=>e=>e instanceof CurrentLivingSituationConflictError&&e.reason===expected;
function fixture(){
 const journal=new Map(),rows=[],writes=[];let mode,readFail=false;
 const parent={...q('CONTACTS','sub_assessment',100),children:[q('START','date',1,true),q('END','date',2),q('INFO','date',3,true),q('LIVING','lookup',4,true),q('BY','textbox',5),q('OPTIONAL','yes_no',6)]};
 const enrollment={clientId:1,enrollmentId:10,enrollmentProvider:20,projectStartDate:'2026-10-20T12:00:00',projectExitDate:null,isActive:true};
 const store={withLock:async(_s,fn)=>fn(),read:async s=>structuredClone(journal.get(s)??[]),write:async(s,r)=>journal.set(s,structuredClone(r))};
 const required=[];
 const api={tenant:testTenant,enrollments:{listForClient:async()=>({count:1,values:[structuredClone(enrollment)]})},assessments:{getDefinition:async()=>({tenant:api.tenant,assessmentCode:input.assessmentCode,questions:[structuredClone(parent),...required.map(r=>r.definition)]}),get:async()=>{if(readFail)throw Error('Read unavailable');return [{virt_field_name:'CONTACTS',question_type:'sub_assessment',sub_assessment_answer_list:structuredClone(rows)},...required.map(r=>r.observed)];},create:async req=>{
  writes.push(structuredClone(req));if(mode==='before')throw Error('Uncertain save');
  const row={recordset_id:rows.length+1000,sub_assessment_list:structuredClone(req.body.at(-1).subAssessmentQuestionAnswers[0].subAssessments)};
  for(const cell of row.sub_assessment_list){
   const option=parent.children.find(q=>q.fieldName===cell.virt_field_name)?.options.find(o=>writeLabel(null,o)===cell.answer_value);
   if(option)cell.answer_value=String(option.id);
   if(cell.answer_value==='')cell.answer_value=null;
  }
  if(mode!=='deduplicate'||!rows.length)rows.push(row);
  if(mode==='changed-start')row.sub_assessment_list.find(q=>q.virt_field_name==='START').answer_value=req.query.dateEffective;
  if(mode==='collateral'&&rows.length>1)rows[0].sub_assessment_list.find(q=>q.virt_field_name==='LIVING').answer_value='changed';
  if(mode==='duplicate')rows.push({...structuredClone(row),recordset_id:9999});
  if(mode==='read-fails')readFail=true;if(mode==='after')throw Error('Lost response');
 }}};
 return {api,store,rows,journal,parent,enrollment,writes,required,recorder:(options={})=>createCurrentLivingSituationRecorder({api,store,fields,writeLabel,...options}),mode:v=>{mode=v;},readFail:v=>{readFail=v;}};
}
test('program-entry start, contact information date, open end and no invented optional answers',async()=>{
 const f=fixture(),r=await f.recorder().record(input);assert.equal(r.startDate,'2026-10-20T12:00:00.000Z');assert.equal(r.informationDate,'2026-10-24T13:00:00.000Z');assert.equal(r.endDate,null);
 assert.equal(value(f.rows[0],'START'),r.startDate);assert.equal(value(f.rows[0],'INFO'),r.informationDate);assert.equal(value(f.rows[0],'LIVING'),'99');assert.equal(value(f.rows[0],'END'),null);assert.equal(value(f.rows[0],'BY'),null);assert.equal(value(f.rows[0],'OPTIONAL'),undefined);
 for(const endDate of [null,''])assert.equal((await f.recorder().record({...input,endDate})).outcome,'already-present');assert.equal(f.writes.length,1);
});
test('distinct contact keys preserve separate identical contacts and retry only their own row',async()=>{
 const f=fixture(),a=await f.recorder().record(input),before=structuredClone(f.rows[0]),b=await f.recorder().record({...input,key:'night-shelter-2'});
 assert.notEqual(a.recordsetId,b.recordsetId);assert.deepEqual(f.rows[0],before);assert.equal(f.rows.length,2);
 await f.recorder().record(input);await f.recorder().record({...input,key:'night-shelter-2'});assert.equal(f.writes.length,2);
});
test('later contact retains entry start and leaves every prior end open',async()=>{const f=fixture();await f.recorder().record(input);await f.recorder().record({...input,key:'later',informationDate:'2026-10-25T13:00:00Z'});assert.equal(value(f.rows[0],'START'),value(f.rows[1],'START'));assert.notEqual(value(f.rows[0],'INFO'),value(f.rows[1],'INFO'));assert.ok(f.rows.every(r=>value(r,'END')===null));});
test('Verified By can be recording-program text, but never coerces a numeric program ID',async()=>{const f=fixture();await f.recorder().record({...input,verifiedBy:{value:'Synthetic Outreach Program'}});assert.equal(value(f.rows[0],'BY'),'Synthetic Outreach Program');await assert.rejects(f.recorder().record({...input,key:'bad',verifiedBy:{value:20}}),reason('verified-by-text-required'));assert.equal(f.writes.length,1);});
test('Verified By lookup resolves the actual option representation',async()=>{const f=fixture(),by=f.parent.children.find(q=>q.fieldName==='BY');by.questionType='lookup';by.options=[{id:77,code:'PROGRAM',name:'Synthetic Shelter'}];await f.recorder().record({...input,verifiedBy:{option:{code:'PROGRAM'}}});assert.equal(value(f.rows[0],'BY'),'77');await assert.rejects(f.recorder().record({...input,key:'bad',verifiedBy:{value:20}}));assert.equal(f.writes.length,1);});
test('provider-valued Verified By is sent through the standard writer',async()=>{
 const f=fixture();f.parent.children.find(q=>q.fieldName==='BY').questionType='provider';
 await f.recorder().record({...input,verifiedBy:{value:20}});
 assert.equal(value(f.rows[0],'BY'),'20');
});
test('only actual metadata-required extra questions are required',async()=>{const f=fixture();f.parent.children.push(q('REQUIRED','textbox',7,true));await assert.rejects(f.recorder().record(input),reason('platform-required-field:REQUIRED'));assert.equal(f.journal.size,0);await f.recorder().record({...input,additionalAnswers:{REQUIRED:{value:'Caller supplied'}}});assert.equal(value(f.rows[0],'REQUIRED'),'Caller supplied');});
test('platform mandatory end contradiction stops before journaling',async()=>{const f=fixture();f.parent.children.find(q=>q.fieldName==='END').mandatory=true;await assert.rejects(f.recorder().record(input),reason('platform-requires-end-date'));assert.equal(f.journal.size,0);assert.equal(f.writes.length,0);});
for(const mode of ['after','read-fails'])test('lost acknowledgement/read reconciles without replay: '+mode,async()=>{const f=fixture();f.mode(mode);if(mode==='after')assert.equal((await f.recorder().record(input)).outcome,'reconciled');else{await assert.rejects(f.recorder().record(input),/Read unavailable/);f.readFail(false);assert.equal((await f.recorder().record(input)).outcome,'reconciled');}assert.equal((await f.recorder().record(input)).outcome,'already-present');assert.equal(f.writes.length,1);});
test('uncertain absence blocks replay and competing contact keys',async()=>{const f=fixture();f.mode('before');for(let n=0;n<2;n++)await assert.rejects(f.recorder().record(input),reason('uncertain-contact-save'));await assert.rejects(f.recorder().record({...input,key:'other'}),reason('unfinished-contact'));assert.equal(f.writes.length,1);});
for(const mode of ['deduplicate','collateral','duplicate','changed-start'])test('vendor contradiction or ambiguous save blocks retries: '+mode,async()=>{const f=fixture();await f.recorder().record(input);f.mode(mode);await assert.rejects(f.recorder().record({...input,key:'another'}),reason(mode==='collateral'?'existing-contact-changed':'uncertain-contact-save'));await assert.rejects(f.recorder().record({...input,key:'another'}));assert.equal(f.writes.length,2);});
test('changed contact intent, program entry and saved row identity cannot be adopted',async()=>{const f=fixture();await f.recorder().record(input);await assert.rejects(f.recorder().record({...input,informationDate:'2026-10-24T14:00:00Z'}),reason('intent-or-schema-changed'));f.enrollment.projectStartDate='2026-10-21T12:00:00';await assert.rejects(f.recorder().record(input),reason('intent-or-schema-changed'));f.enrollment.projectStartDate='2026-10-20T12:00:00';f.rows[0].recordset_id++;await assert.rejects(f.recorder().record(input),reason('verified-contact-changed'));assert.equal(f.writes.length,1);});
test('failed or incomplete enrollment/assessment reads never authorize a save',async()=>{const f=fixture();f.api.enrollments.listForClient=async()=>({count:2,values:[]});await assert.rejects(f.recorder().record(input),reason('incomplete-enrollment-read'));assert.equal(f.journal.size,0);const g=fixture();g.api.assessments.get=async()=>[];await assert.rejects(g.recorder().record(input),reason('rows-unavailable'));assert.equal(g.journal.size,0);});
test('invalid dates, reserved overrides, unknown living situation and out-of-enrollment contacts stop before saves',async()=>{const f=fixture();for(const c of [{informationDate:'2026-02-30T12:00:00Z'},{informationDate:'2026-10-24'},{informationDate:'2026-10-19T12:00:00Z'},{startDate:input.informationDate},{endDate:input.informationDate},{additionalAnswers:{START:{value:input.informationDate}}},{livingSituation:{option:{code:'UNKNOWN'}}}])await assert.rejects(f.recorder().record({...input,...c}));f.enrollment.projectExitDate='2026-10-23T12:00:00';await assert.rejects(f.recorder().record(input),reason('contact-outside-enrollment'));assert.equal(f.journal.size,0);assert.equal(f.writes.length,0);});
test('missing tenant and failed journal persistence block mutations',async()=>{const f=fixture();f.api.tenant='';assert.throws(()=>f.recorder(),/tenant/);f.api.tenant=testTenant;f.store.write=async()=>{throw Error('Disk full');};await assert.rejects(f.recorder().record(input),/Disk full/);assert.equal(f.writes.length,0);});

test('shared CLS journals isolate identical IDs and event keys across tenants and API deployments',async()=>{
 const first=fixture(),second=fixture(),third=fixture();
 first.api.tenant='tenant-a';second.api.tenant='tenant-b';third.api.tenant='tenant-a';third.api.baseUrl='https://other.invalid/client-api-prod';
 const {createCurrentLivingSituationRecorder}=await import('@choiceapps/communityservices-sdk/browser');
 const recorders=[first,second,third].map(f=>createCurrentLivingSituationRecorder({api:f.api,store:first.store,fields,writeLabel}));
 for(const recorder of recorders)assert.equal((await recorder.record(input)).outcome,'verified');
 assert.equal(first.journal.size,3);
 for(const recorder of recorders)assert.equal((await recorder.record(input)).outcome,'already-present');
 for(const f of [first,second,third])assert.equal(f.writes.length,1);
});
test('a contact dated after the server clock verifies through a read at its information date',async()=>{
 const f=fixture(),get=f.api.assessments.get,future='2099-01-01T16:00:00Z';const queries=[];
 // Live undated reads omit rows dated after the server's current time.
 f.api.assessments.get=async args=>{queries.push(args.query?.dateEffective);const result=await get(args);if(!args.query)result[0].sub_assessment_answer_list=result[0].sub_assessment_answer_list.filter(r=>Date.parse(value(r,'INFO'))<=Date.now());return result;};
 const r=await f.recorder().record({...input,key:'future',informationDate:future});
 assert.equal(r.outcome,'verified');assert.equal(f.writes.length,1);assert.ok(queries.every(q=>Date.parse(q)===Date.parse('2099-01-01T16:00:01Z')));
});
test('an enrollment session reads household enrollments that the REST list cannot',async()=>{
 const snapshot=f=>({source:'gwt-rpc',tenant:testTenant,sessionId:'s',revision:'r',clientId:1,enrollmentId:10,projectStartDate:'2026-10-20T12:00:00.000Z',providerId:20,enrollmentType:'HUD',householdClientIds:[1,2],members:[{clientId:1,enrollmentId:10},{clientId:2,enrollmentId:11}],exits:[{clientId:1,enrollmentId:10,projectExitDate:f.exit??null},{clientId:2,enrollmentId:11,projectExitDate:null}],reviews:[],...f.extra});
 const household=(over={})=>{const f=fixture(),reads=[];f.api.enrollments.listForClient=async()=>{throw Object.assign(Error('42703: column v.entry_date_effective does not exist'),{status:400});};
  const enrollmentSession={connection:{tenant:testTenant},readEnrollment:async target=>{reads.push(target);if(over.fail)throw Error('Session interrupted');return snapshot(over);}};
  return {...f,reads,recorder:()=>createCurrentLivingSituationRecorder({api:f.api,store:f.store,fields,writeLabel,enrollmentSession})};};
 const f=household(),r=await f.recorder().record(input);
 assert.equal(r.outcome,'verified');assert.equal(r.startDate,'2026-10-20T12:00:00.000Z');assert.deepEqual(f.reads,[{clientId:1,enrollmentId:10}]);
 assert.equal((await f.recorder().record(input)).outcome,'already-present');assert.equal(f.writes.length,1);
 // Both read paths hash the same enrollment context, so a key recorded over REST verifies here.
 const rest=fixture();await rest.recorder().record(input);
 const shared=household();for(const [scope,value]of rest.journal)shared.journal.set(scope,value);shared.rows.push(...rest.rows);
 assert.equal((await shared.recorder().record(input)).outcome,'already-present');assert.equal(shared.writes.length,0);
 for(const [over,expected]of [[{fail:true},/Session interrupted/],[{exit:'2026-10-23T12:00:00.000Z'},reason('contact-outside-enrollment')],[{extra:{tenant:'other'}},reason('enrollment-unavailable')],[{extra:{providerId:0}},reason('enrollment-unavailable')],[{extra:{exits:[]}},reason('enrollment-unavailable')],[{extra:{enrollmentId:11}},reason('enrollment-unavailable')]]){
  const g=household(over);await assert.rejects(g.recorder().record(input),expected);assert.equal(g.writes.length,0);assert.equal(g.journal.size,0);
 }
 assert.throws(()=>createCurrentLivingSituationRecorder({api:f.api,store:f.store,fields,enrollmentSession:{connection:{tenant:'other'},readEnrollment:async()=>{}}}),/tenants must match/);
 assert.throws(()=>createCurrentLivingSituationRecorder({api:f.api,store:f.store,fields,enrollmentSession:{}}),reason('invalid-enrollment-session'));
});

test('standard contact writes send verified labels, dated mandatory answers and blank child slots', async () => {
 const f = fixture();
 const definition = q('COUNTY', 'lookup', 20, true);
 definition.options = [{id: 88, code: 'SYNTHETIC', name: 'Example County'}];
 f.required.push({definition, observed: {question_id: 20, virt_field_name: 'COUNTY', question_type: 'lookup',
  answer_value: '88', date_effective: '2026-10-20T12:00:00Z'}});
 await f.recorder().record(input);
 const [county, parent] = f.writes[0].body;
 assert.equal(county.answer_value, 'Example County (tenant)');
 const [row] = parent.subAssessmentQuestionAnswers;
 assert.deepEqual(Object.keys(row), ['subAssessments']);
 assert.equal(row.subAssessments.find(c => c.virt_field_name === 'BY').answer_value, '');
 assert.equal(row.subAssessments.find(c => c.virt_field_name === 'LIVING').answer_value, 'Synthetic unsheltered (tenant)');
 f.required[0].observed.date_effective = '2026-10-24T13:00:01Z';
 await assert.rejects(f.recorder().record({...input,key:'future-value'}), reason('mandatory-answer-unavailable'));
 assert.equal(f.writes.length, 1);
});

test('legacy mobile contact key reconciles after upgrade without a label resolver or another write', async () => {
 const f = fixture();
 f.api.assessmentsMobile = {addAnswer: f.api.assessments.create};
 f.mode('read-fails');
 await assert.rejects(f.recorder({standardWrites: false}).record(input), /Read unavailable/);
 f.readFail(false);
 assert.equal((await f.recorder({writeLabel: undefined}).record(input)).outcome, 'reconciled');
 assert.equal(f.writes.length, 1);
});

test('the enrollment session catalog supplies exact labels for the first contact', async () => {
 const f = fixture(), location = f.parent.children.find(q => q.fieldName === 'LIVING');
 location.options[0].picklistId = 9;
 const enrollmentSession = {
  readEnrollment: async () => ({source: 'gwt-rpc', tenant: testTenant, clientId: 1, enrollmentId: 10, providerId: 20,
   projectStartDate: f.enrollment.projectStartDate, exits: [{clientId: 1, enrollmentId: 10, projectExitDate: null}]}),
  readPicklistOptions: async ({clientId, optionIds}) => {
   assert.deepEqual(optionIds, [99]);
   return {source:'gwt-rpc', tenant:testTenant, clientId, count:1, values:[
    {optionId:99, picklistId:9, code:'UNSHELTERED', name:'Synthetic unsheltered (tenant)'}]};
  },
 };
 const recorder = f.recorder({enrollmentSession, writeLabel: undefined});
 assert.equal((await recorder.record(input)).outcome, 'verified');
 assert.equal(f.writes.length, 1);
});

test('standard contact captures one post-preparation baseline and independently verifies the row',async()=>{
 const f=fixture(),get=f.api.assessments.get,events=[];
 f.api.assessments.get=async req=>{events.push(f.writes.length);return get(req);};
 const recorder=f.recorder({standardWrites:true});
 await recorder.record(input);assert.deepEqual(events,[0,0,1]);
 await recorder.record(input);assert.deepEqual(events,[0,0,1,1]);assert.equal(f.writes.length,1);
});
