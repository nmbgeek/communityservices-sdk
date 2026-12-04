const testTenant=process.env.WELLSKY_TEST_TENANT??'tenant-b';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createDateOfBirth,validateBirthDate} from '@choiceapps/communityservices-sdk/browser';
function fixture(){
 let dob='1980-07-04',at='2026-10-23T18:00:00',writes=0,uiWrites=0;
 const client={clientId:1,isActive:true,firstName:'Synthetic',lastName:'DOB',socSecNo:'999001234',svpprofdobtype:'Full DOB Reported'};
 const entries=new Map(),calls=[];
 const store={withLock:async(_,work)=>work(),read:async k=>structuredClone(entries.get(k)??[]),write:async(k,v)=>entries.set(k,structuredClone(v))};
 const api={tenant:testTenant,clients:{get:async()=>({...client,svpprofdob:dob?.replaceAll('-','/')}),update:async({body})=>{writes++;calls.push(body);assert.equal(body.socSecNo,client.socSecNo);dob=body.svpprofdob.slice(0,10);at=body.dateEffective.slice(0,19);}},assessmentsMobile:{getAnswers:async()=>[{virt_field_name:'SVPPROFDOB',question_type:'date',answer_value:dob?dob+' 00:00:00-07':null,date_effective:dob?at:null},{virt_field_name:'OTHER',answer_value:'1',date_effective:'2026-10-23T16:00:00'}]}};
 const ui={validateRestDate:async()=>{},read:async()=>dob,correctAtEntry:async i=>{await i.beforeSave();uiWrites++;dob=i.dateOfBirth;}};
 return {api,ui,store,client,calls,entries,helper:()=>createDateOfBirth({api,ui,store}),setDob:v=>{dob=v;},setAt:v=>{at=v;},counts:()=>({writes,uiWrites})};
}
const input=(extra={})=>({clientId:1,key:'dob',assessmentCode:'ENTRY',dateOfBirth:'1984-02-29',effectiveDate:'2026-10-23T19:00:00Z',...extra});
const entry={enrollmentId:2,assessmentName:'Entry'};
test('strict birth dates accept leap days and reject invalid dates/timestamps',()=>{
 for(const x of ['1984-02-29','2000-02-29','1999-12-31'])assert.equal(validateBirthDate(x),x);
 for(const x of ['1900-02-29','1983-02-29','2020-04-31','2020-1-01','2020-01-01T00:00:00Z','0000-01-01',null,{}])assert.throws(()=>validateBirthDate(x));
});
test('REST encodes midnight at fixed -07 without changing effective date and preserves SSN',async()=>{
 const f=fixture();assert.equal((await f.helper().update(input())).method,'rest');
 assert.equal(f.calls[0].svpprofdob,'1984-02-29T07:00:00Z');assert.equal(f.calls[0].dateEffective,'2026-10-23T19:00:00.000Z');
 assert.equal((await f.helper().update(input())).outcome,'already-present');assert.deepEqual(f.counts(),{writes:1,uiWrites:0});
 assert.ok(!JSON.stringify([...f.entries.values()]).includes('999001234'));
});
test('existing timestamp uses UI without a failed REST attempt, then reconciles',async()=>{
 const f=fixture(),i=input({entry,effectiveDate:'2026-10-23T18:00:00Z'});
 assert.equal((await f.helper().update(i)).method,'ui');assert.equal((await f.helper().update(i)).outcome,'already-present');assert.deepEqual(f.counts(),{writes:0,uiWrites:1});
});
test('existing timestamp without entry context and earlier history corrections stop before writing',async()=>{
 for(const effectiveDate of ['2026-10-23T18:00:00Z','2026-10-23T17:00:00Z']){const f=fixture();await assert.rejects(f.helper().update(input({effectiveDate})));assert.equal(f.entries.size,0);assert.deepEqual(f.counts(),{writes:0,uiWrites:0});}
});
for(const committed of [true,false])test(`uncertain REST ${committed?'reconciles':'blocks replay'}`,async()=>{
 const f=fixture(),original=f.api.clients.update;let attempts=0;f.api.clients.update=async args=>{attempts++;if(committed)await original(args);throw Error('lost');};
 if(committed){await f.helper().update(input());await f.helper().update(input());}else{await assert.rejects(f.helper().update(input()));await assert.rejects(f.helper().update(input()),/refusing replay/);}assert.equal(attempts,1);
});
for(const committed of [true,false])test(`uncertain UI ${committed?'reconciles':'blocks replay'}`,async()=>{
 const f=fixture(),original=f.ui.correctAtEntry,i=input({entry,effectiveDate:'2026-10-23T18:00:00Z'});let attempts=0;
 f.ui.correctAtEntry=async args=>{attempts++;if(committed)await original(args);else await args.beforeSave();throw Error('lost');};
 await assert.rejects(f.helper().update(i));if(committed)await f.helper().update(i);else await assert.rejects(f.helper().update(i),/refusing replay/);assert.equal(attempts,1);
});
test('conflicting key and later DOB drift never overwrite values',async()=>{
 const f=fixture();await f.helper().update(input());await assert.rejects(f.helper().update(input({dateOfBirth:'1985-02-28'})),/conflicts/);f.setDob('1985-03-01');await assert.rejects(f.helper().update(input()),/refusing replay/);assert.equal(f.counts().writes,1);
});
test('unexpected UI or protected profile change blocks mutation or completion',async()=>{
 const f=fixture();f.ui.read=async()=>null;await assert.rejects(f.helper().update(input()),/UI DOB disagree/);assert.equal(f.entries.size,0);
 const g=fixture(),original=g.api.clients.update;g.api.clients.update=async args=>{await original(args);g.client.socSecNo='';};await assert.rejects(g.helper().update(input()),/verification failed/);await assert.rejects(g.helper().update(input()),/unrequested/);
});
test('failed persistence and unresolved profile work block writes',async()=>{
 const f=fixture();f.store.write=async()=>{throw Error('disk');};await assert.rejects(f.helper().update(input()),/disk/);assert.deepEqual(f.counts(),{writes:0,uiWrites:0});
 const g=fixture();g.store.read=async()=>[{stage:'ui-attempted',keyHash:'other-profile-key'}];await assert.rejects(g.helper().update(input()),/another profile update/);
});
test('empty DOB can be initialized; invalid effective dates, future birth and a missing tenant fail closed',async()=>{
 const f=fixture();f.setDob(null);assert.equal((await f.helper().update(input())).method,'rest');
 for(const extra of [{effectiveDate:'2026-02-30T10:00:00Z'},{dateOfBirth:'2027-01-01'},{phone:'unknown'}]){const g=fixture();await assert.rejects(g.helper().update(input(extra)));assert.deepEqual(g.counts(),{writes:0,uiWrites:0});}
 const g=fixture();g.api.tenant='';assert.throws(g.helper,/tenant/);
});

test('UI-created DOB can have an empty mobile value; current client and UI must still agree',async()=>{
 const f=fixture(),get=f.api.assessmentsMobile.getAnswers;f.api.assessmentsMobile.getAnswers=async()=>{const rows=await get();rows[0].answer_value='';return rows;};
 assert.equal((await f.helper().update(input({entry,effectiveDate:'2026-10-23T18:00:00Z'}))).method,'ui');
 assert.equal((await f.helper().update(input({entry,effectiveDate:'2026-10-23T18:00:00Z'}))).outcome,'already-present');
});

test('unsupported browser timezone blocks before reserving or sending a REST update',async()=>{
 const f=fixture();f.ui.validateRestDate=async()=>{throw Error('timezone');};await assert.rejects(f.helper().update(input()),/timezone/);assert.equal(f.entries.size,0);assert.deepEqual(f.counts(),{writes:0,uiWrites:0});
});

test('DOB workflow preflight and read are read-only, including same-timestamp correction eligibility',async()=>{
 const f=fixture(),context={clientId:1,assessmentCode:'ENTRY'};
 assert.deepEqual(await f.helper().read(context),{clientId:1,dateOfBirth:'1980-07-04',effectiveDate:'2026-10-23T18:00:00.000Z'});
 const candidate={...context,dateOfBirth:'1984-02-29',effectiveDate:'2026-10-23T18:00:00Z'};
 await assert.rejects(f.helper().validate(candidate),/existing effective timestamp/);await f.helper().validate({...candidate,allowEntryCorrection:true});
 await assert.rejects(f.helper().validate({...candidate,effectiveDate:'2026-10-23T17:00:00Z'}),/historical correction/);
 assert.deepEqual(f.counts(),{writes:0,uiWrites:0});assert.equal(f.entries.size,0);
});
test('completed DOB verification permits later equal values only when requested and rejects date drift',async()=>{
 const f=fixture(),expected={clientId:1,assessmentCode:'ENTRY',dateOfBirth:'1980-07-04',effectiveDate:'2026-10-23T17:00:00Z'};
 await assert.rejects(f.helper().verify(expected),/saved birth date changed/);await f.helper().verify({...expected,allowLater:true});
 f.setDob('1980-07-05');await assert.rejects(f.helper().verify({...expected,allowLater:true}),/saved birth date changed/);
 assert.deepEqual(f.counts(),{writes:0,uiWrites:0});
});

for(const quality of ["Client doesn't know (HUD)",'Client prefers not to answer (HUD)'])test(`DOB reader preserves a missing date with quality ${quality}`,async()=>{
 const f=fixture();f.setDob(null);f.client.svpprofdobtype=quality;
 assert.deepEqual(await f.helper().read({clientId:1,assessmentCode:'ENTRY'}),{clientId:1,dateOfBirth:null,effectiveDate:null});
 for(const missing of [undefined,null,''])await assert.rejects(f.helper().update(input({dateOfBirth:missing})),/valid YYYY-MM-DD/);
 assert.equal(f.client.svpprofdobtype,quality);assert.deepEqual(f.counts(),{writes:0,uiWrites:0});assert.equal(f.entries.size,0);
});

test('historical DOB distinguishes read failure, malformed evidence, a conflicting answer and a confirmed blank',async()=>{
 const f=fixture(),i=input({dateOfBirth:'1980-07-04',effectiveDate:'2026-10-23T17:00:00Z'});
 const blank={virt_field_name:'SVPPROFDOB',question_type:'date',answer_value:null,date_effective:null};
 for(const [rows,code,dobHistoryReason] of [
  [[], 'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],[[blank,blank],'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [[{...blank,question_type:'textbox'}],'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [[{...blank,answer_value:'invalid'}],'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [[{...blank,date_effective:'2026-10-23T16:00:00'}],'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [[{...blank,answer_value:'1990-01-01 00:00:00-07',date_effective:'2026-10-23T17:00:00'}],'DOB_HISTORY_CONFLICT'],
  [[{...blank,date_effective:undefined}],'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [[{...blank,answer_value:undefined}],'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [[{...blank,answer_value_text:'present'}],'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [[{...blank,answer_value_code:'present'}],'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [[blank],'DOB_HISTORICAL_BACKFILL_UNSUPPORTED','blank-at-effective-date'],
  [[{...blank,answer_value:'',date_effective:''}],'DOB_HISTORICAL_BACKFILL_UNSUPPORTED','blank-at-effective-date'],
 ]){
  f.api.assessments={get:async({path,query})=>{assert.equal(path.clientId,1);assert.equal(path.assessmentCode,'ENTRY');assert.equal(query.dateEffective,new Date(i.effectiveDate).toISOString());return rows;}};
  await assert.rejects(f.helper().update(i),e=>e.code===code&&e.nextAction==='staff-review'&&e.dobHistoryReason===dobHistoryReason);
 }
 f.api.assessments.get=async()=>{throw Object.assign(Error('unavailable'),{status:503});};
 await assert.rejects(f.helper().update(i),e=>e.code==='DOB_HISTORY_EVIDENCE_UNAVAILABLE'&&e.status===503);
 assert.equal(f.entries.size,0);assert.deepEqual(f.counts(),{writes:0,uiWrites:0});
});

function earlierBirth() {
 const f=fixture(),at='2026-10-23T17:00:00Z',prior='2026-10-23T16:00:00',dob='1980-07-04';
 const i=input({entry,dateOfBirth:dob,effectiveDate:at});
 const latest={client_id:1,question_id:99,virt_field_name:'SVPPROFDOB',question_type:'date',answer_value:'',date_effective:'2026-10-23T18:00:00'};
 const dated={...latest,answer_value:dob+' 00:00:00-07',date_effective:prior};let rows=[dated];
 f.api.assessmentsMobile.getAnswers=async()=>[latest];
 f.api.assessments={get:async({path,query})=>{
  assert.deepEqual(path,{clientId:1,assessmentCode:'ENTRY'});assert.equal(query.dateEffective,new Date(at).toISOString());return rows;
 }};
 const validate=()=>f.helper().validate({clientId:1,assessmentCode:'ENTRY',dateOfBirth:dob,effectiveDate:at,allowEntryCorrection:true});
 const update=()=>f.helper().update(i);
 return {...f,i,latest,dated,prior,validate,update,setRows:value=>{rows=value;}};
}
test('a matching DOB already in effect verifies both revisions despite a blank mobile projection',async()=>{
 const f=earlierBirth(),historicalEffectiveDate=f.prior+'.000Z';
 assert.equal((await f.validate()).historicalEffectiveDate,historicalEffectiveDate);
 const verified=await f.update();
 assert.deepEqual(verified,{clientId:1,dateOfBirth:f.i.dateOfBirth,effectiveDate:new Date(f.i.effectiveDate).toISOString(),
  historicalEffectiveDate,laterEffectiveDate:'2026-10-23T18:00:00.000Z',method:'historical-read',outcome:'verified'});
 assert.equal((await f.update()).outcome,'already-present');
 f.dated.date_effective='2026-10-23T16:30:00';
 await assert.rejects(f.update(),{code:'DOB_HISTORY_CONFLICT'});
 f.dated.date_effective=f.prior;f.latest.date_effective='2026-10-23T19:00:00';
 await assert.rejects(f.update(),{code:'DOB_HISTORY_CONFLICT'});
 f.latest.date_effective='2026-10-23T18:00:00';f.latest.question_id=f.dated.question_id=100;
 await assert.rejects(f.update(),{code:'DOB_HISTORY_EVIDENCE_UNAVAILABLE'});
 assert.deepEqual(f.counts(),{writes:0,uiWrites:0});
});
test('earlier DOB history requires client and question evidence and a single valid answer at entry',async()=>{
 for(const [changes,code] of [
  [{client_id:2},'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [{question_id:101},'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [{question_id:undefined},'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [{date_effective:'2026-10-23T17:00:01'},'DOB_HISTORY_EVIDENCE_UNAVAILABLE'],
  [{answer_value:'1970-07-04 00:00:00-07'},'DOB_HISTORY_CONFLICT'],
  [{answer_value:null,date_effective:null},'DOB_HISTORICAL_BACKFILL_UNSUPPORTED'],
 ]){
  const f=earlierBirth();Object.assign(f.dated,changes);
  await assert.rejects(f.validate(),{code});await assert.rejects(f.update(),{code});
  assert.equal(f.entries.size,0);assert.deepEqual(f.counts(),{writes:0,uiWrites:0});
 }
 const f=earlierBirth();f.setRows([f.dated,f.dated]);
 await assert.rejects(f.update(),{code:'DOB_HISTORY_EVIDENCE_UNAVAILABLE'});
 f.setRows([f.dated]);f.latest.client_id=2;
 await assert.rejects(f.update(),{code:'DOB_HISTORY_EVIDENCE_UNAVAILABLE'});
});

test('a matching earlier DOB in an exact-instant context has a separate stable reason',async()=>{
 const f=earlierBirth();
 const {clientId,assessmentCode,dateOfBirth,effectiveDate}=f.i;
 const exact={clientId,assessmentCode,dateOfBirth,effectiveDate};
 const expected={code:'DOB_HISTORICAL_BACKFILL_UNSUPPORTED',dobHistoryReason:'exact-instant-required',nextAction:'staff-review'};
 await assert.rejects(f.helper().validate(exact),expected);
 await assert.rejects(f.helper().update({...exact,key:f.i.key}),expected);
 assert.equal(f.entries.size,0);
 assert.deepEqual(f.counts(),{writes:0,uiWrites:0});
});

function blankHistoricalEntry() {
 const f=fixture();
 const dateOfBirth='1980-07-04',effectiveDate='2026-02-02T12:00:00.000Z',later='2026-10-23T18:00:00.000Z';
 const target={clientId:1,enrollmentId:entry.enrollmentId};
 const entryTarget={providerId:3,type:'Standard'};
 const request=input({dateOfBirth,effectiveDate,entry,entryTarget});
 const blank={question_id:99,virt_field_name:'SVPPROFDOB',question_type:'date',client_id:null,answer_value:null,date_effective:null};
 const answer={...blank,client_id:1,answer_value:dateOfBirth+' 00:00:00-07'};
 const laterRow={...answer,date_effective:later.slice(0,19)};
 const quality={question_id:100,virt_field_name:'SVPPROFDOBTYPE',answer_value:'Full DOB reported'};
 const snapshot={source:'gwt-rpc',tenant:testTenant,...target,providerId:entryTarget.providerId,
  enrollmentType:entryTarget.type,projectStartDate:effectiveDate,exits:[{...target,projectExitDate:null}]};
 const state={writes:[],committed:false,laterVisible:true,afterWrite:()=>{}};
 f.api.assessmentsMobile.getAnswers=async()=>[{...laterRow,answer_value:''}];
 f.api.assessments={get:async({query})=>{
  if(query.dateEffective===later&&state.laterVisible)return [laterRow,quality];
  return [state.committed?{...answer,date_effective:effectiveDate.slice(0,19)}:blank,quality];
 }};
 f.api.enrollments={updateEntryAssessment:async payload=>{
  state.writes.push(payload);
  state.afterWrite();
  throw Error('lost receipt');
 }};
 const entryBackfill={assessmentCode:'ENTRY',readEnrollment:async selected=>{
  assert.deepEqual(selected,target);
  return snapshot;
 }};
 const helper=()=>createDateOfBirth({...f,entryBackfill});
 return {f,request,helper,entryBackfill,state,snapshot,quality,blank,laterRow,later};
}

test('historical Entry backfill writes only DOB on the selected open enrollment and reconciles a lost receipt',async()=>{
 for(const laterVisible of [true,false]){
  const {f,request,helper,state,later}=blankHistoricalEntry();
  state.laterVisible=laterVisible;
  const {clientId,dateOfBirth,effectiveDate,assessmentCode,entryTarget}=request;
  const checked=await helper().validate({clientId,dateOfBirth,effectiveDate,assessmentCode,allowEntryCorrection:true});
  assert.equal(checked.historicalEntryBlank,true);
  assert.equal(checked.effectiveDate,later);
  assert.equal(f.entries.size,0);
  state.afterWrite=()=>{state.committed=true;};
  if(laterVisible)request.laterEffectiveDate=later;
  const result=await helper().update(request);
  assert.deepEqual(result,{clientId,dateOfBirth,effectiveDate,historicalEffectiveDate:effectiveDate,
   laterEffectiveDate:later,method:'historical-entry',outcome:'verified'});
  assert.equal((await helper().update(request)).outcome,'already-present');
  await helper().verify({clientId,dateOfBirth,effectiveDate,assessmentCode,laterEffectiveDate:later,historicalEffectiveDate:effectiveDate});
  assert.deepEqual(state.writes,[{query:{enrollment_id:entry.enrollmentId},body:{
   ...entryTarget,projectStartDate:effectiveDate,assessmentCode,assessmentQuestions:[
    {question_id:99,question_type:'date',virt_field_name:'SVPPROFDOB',answer_value:dateOfBirth+'T07:00:00Z'}]}}]);
  assert.deepEqual(f.counts(),{writes:0,uiWrites:0});
 }
});

test('historical backfill requires a matching tenant, client, provider, open enrollment, start instant, and blank question',async()=>{
 for(const change of [
  ({snapshot})=>{snapshot.tenant='wrong';},
  ({snapshot})=>{snapshot.clientId=2;},
  ({snapshot})=>{snapshot.providerId=99;},
  ({snapshot})=>{snapshot.projectStartDate='2026-02-03T12:00:00Z';},
  ({snapshot})=>{snapshot.exits[0].projectExitDate='2026-02-03T12:00:00Z';},
  ({blank})=>{blank.question_id=999;},
  ({blank})=>{blank.answer_value_code='withheld';},
 ]){
  const x=blankHistoricalEntry();
  change(x);
  await assert.rejects(x.helper().update(x.request));
  assert.deepEqual(x.state.writes,[]);
  assert.equal(x.f.entries.size,0);
 }
});

test('unconfirmed historical DOB or changes to other answers cannot cause a repeat backfill',async()=>{
 for(const mode of ['not-saved','quality-changed','later-changed']){
  const {request,helper,state,quality,laterRow}=blankHistoricalEntry();
  state.afterWrite=()=>{
   state.committed=mode!=='not-saved';
   if(mode==='quality-changed')quality.answer_value='Changed';
   if(mode==='later-changed')laterRow.answer_value='1981-01-09 00:00:00-07';
  };
  await assert.rejects(helper().update(request));
  await assert.rejects(helper().update(request));
  assert.equal(state.writes.length,1);
 }
});

// The generic assessment can expose the preceding revision at an exact second.
// One second later it returns the new revision with its original effective timestamp.
function boundaryHistoricalEntry(){
 const x=blankHistoricalEntry(),{request,laterRow,state,quality,blank,later}=x;
 const plusSecond=value=>new Date(Date.parse(value)+1000).toISOString();
 const entryAnswer={...laterRow,date_effective:request.effectiveDate.slice(0,19)};
 const preceding={...laterRow,answer_value:'1979-03-16 00:00:00-07',date_effective:'2026-05-01T21:32:47'};
 const reads=[];
 x.f.api.assessments.get=async({path,query:{dateEffective}})=>{
  assert.deepEqual(path,{clientId:request.clientId,assessmentCode:request.assessmentCode});
  reads.push(dateEffective);
  let dob;
  switch(dateEffective){
   case request.effectiveDate:dob=blank;break;
   case plusSecond(request.effectiveDate):dob=state.committed?entryAnswer:blank;break;
   case later:dob=preceding;break;
   case plusSecond(later):dob=laterRow;break;
   default:assert.fail('DOB boundary lookup exceeded one second');
  }
  return [dob,quality];
 };
 return {...x,preceding,entryAnswer,reads,plusSecond};
}

test('Entry backfill proves current and saved DOB across the exact-second boundary and reconciles the original journal',async()=>{
 const {f,request,later,helper,state,reads,plusSecond}=boundaryHistoricalEntry();
 const {clientId,assessmentCode,dateOfBirth,effectiveDate}=request;
 const validate={clientId,assessmentCode,dateOfBirth,effectiveDate,allowEntryCorrection:true};
 assert.equal((await helper().validate(validate)).historicalEntryBlank,true);
 await assert.rejects(helper().update(request));
 assert.equal(state.writes.length,1);
 const record=[...f.entries.values()][0][0];assert.equal(record.stage,'attempted');
 await assert.rejects(helper().update(request));
 assert.equal(state.writes.length,1);
 state.committed=true;
 const receipt=await helper().update(request);
 assert.equal(receipt.historicalEffectiveDate,effectiveDate);assert.equal(receipt.laterEffectiveDate,later);
 assert.equal(receipt.method,'historical-entry');
 assert.equal((await helper().update(request)).outcome,'already-present');
 await helper().verify({clientId,assessmentCode,dateOfBirth,effectiveDate,laterEffectiveDate:later,historicalEffectiveDate:effectiveDate});
 assert.equal(state.writes.length,1);
 assert.ok(reads.includes(plusSecond(effectiveDate)));assert.ok(reads.includes(plusSecond(later)));
});

test('an already-saved Entry at the boundary is reused without an additional write',async()=>{
 const {request,state,helper}=boundaryHistoricalEntry();
 state.committed=true;
 assert.equal((await helper().update(request)).method,'historical-read');
 assert.equal(state.writes.length,0);
});

test('the current DOB boundary requires exact identity, value and timestamp on the confirming row',async()=>{
 for(const edit of [
  x=>{x.laterRow.client_id=2;},x=>{x.laterRow.client_id=null;},x=>{x.laterRow.question_id=102;},
  x=>{x.laterRow.answer_value='1990-05-01 00:00:00-07';},
  x=>{x.laterRow.date_effective=x.preceding.date_effective;},x=>{x.laterRow.date_effective=x.plusSecond(x.later).slice(0,19);},
  x=>{x.preceding.client_id=null;},x=>{x.preceding.date_effective=x.later.slice(0,19);},
 ]){
  const x=boundaryHistoricalEntry();
  // The current mobile projection independently pins the requested revision, even on mismatched dated reads.
  const mobile=await x.f.api.assessmentsMobile.getAnswers();
  x.f.api.assessmentsMobile.getAnswers=async()=>structuredClone(mobile);
  edit(x);
  await assert.rejects(x.helper().update(x.request),e=>e.nextAction==='staff-review');
  assert.equal(x.state.writes.length,0);
 }
});

test('verification of a completed Entry rejects a changed current boundary row',async()=>{
 const x=boundaryHistoricalEntry();
 x.state.afterWrite=()=>{x.state.committed=true;};
 const receipt=await x.helper().update(x.request);
 const {clientId,assessmentCode,dateOfBirth,effectiveDate}=x.request;
 const verify=()=>x.helper().verify({clientId,assessmentCode,dateOfBirth,effectiveDate,
  laterEffectiveDate:receipt.laterEffectiveDate,historicalEffectiveDate:receipt.historicalEffectiveDate});
 await verify();
 x.laterRow.answer_value=x.preceding.answer_value;
 await assert.rejects(verify(),{code:'DOB_HISTORY_CONFLICT'});
 assert.equal(x.state.writes.length,1);
});

test('an attempted Entry backfill from the previous evidence format reconciles without another save',async()=>{
 const x=blankHistoricalEntry();
 x.state.laterVisible=false;
 await assert.rejects(x.helper().update(x.request));
 const [scope,records]=[...x.f.entries][0];
 delete records[0].evidenceVersion;
 x.f.entries.set(scope,records);
 x.state.committed=true;
 assert.equal((await x.helper().update(x.request)).outcome,'verified');
 assert.equal((await x.helper().update(x.request)).outcome,'already-present');
 assert.equal(x.state.writes.length,1);
});

test('intervening revision drift or an inexact saved Entry leaves a single backfill pending',async()=>{
 for(const edit of [
  x=>{x.preceding.answer_value='1975-02-02 00:00:00-07';},x=>{x.preceding.date_effective='2026-05-02T21:32:47';},
  x=>Object.assign(x.preceding,x.laterRow),x=>{x.entryAnswer.client_id=null;},x=>{x.entryAnswer.question_id=100;},
  x=>{x.entryAnswer.date_effective=x.plusSecond(x.request.effectiveDate).slice(0,19);},
  x=>{x.entryAnswer.answer_value='1975-02-02 00:00:00-07';},
 ]){
  const x=boundaryHistoricalEntry();
  x.state.afterWrite=()=>{x.state.committed=true;edit(x);};
  for(let retry=0;retry<2;retry++)await assert.rejects(x.helper().update(x.request),e=>e.nextAction==='staff-review');
  assert.equal(x.state.writes.length,1);
  assert.equal([...x.f.entries.values()][0][0].stage,'attempted');
 }
});

function interruptedInitialDob() {
 const f=fixture(),request=input({effectiveDate:'2020-10-23T19:00:00Z'});
 const question={question_id:99,client_id:null,virt_field_name:'SVPPROFDOB',question_type:'date',
  answer_value:null,answer_value_text:'',date_effective:null};
 const state={dob:null,attempts:0,save:false,dated:question};
 const current=()=>state.dob===null?question:{...question,client_id:1,answer_value:state.dob+' 00:00:00-07',
  date_effective:request.effectiveDate.slice(0,19)};
 f.api.clients.get=async()=>[{...f.client,svpprofdob:state.dob}];
 f.ui.read=async()=>state.dob;
 f.api.assessmentsMobile.getAnswers=async()=>[current()];
 f.api.assessments={get:async({query})=>{
  assert.equal(query.dateEffective,new Date(request.effectiveDate).toISOString());
  return state.datedResponse??[state.dated];
 }};
 f.api.clients.update=async()=>{
  state.attempts++;
  if(state.save)state.dob=request.dateOfBirth;
  else throw Error('interrupted');
 };
 return {f,state,question,update:()=>f.helper().update(request)};
}
test('an interrupted initial DOB write can retry once after matching blank current and dated reads',async()=>{
 for(const save of [true,false]){
  const {state,question,update}=interruptedInitialDob();
  await assert.rejects(update(),/interrupted/);
  state.dated={...question,answer_value_code:'withheld'};
  await assert.rejects(update(),/refusing replay/);
  state.datedResponse={value:[question],'@odata.nextLink':'next-page'};
  await assert.rejects(update(),/refusing replay/);
  state.datedResponse=undefined;
  assert.equal(state.attempts,1);
  state.dated=question;
  state.save=save;
  if(save){
   assert.equal((await update()).outcome,'verified');
   assert.equal((await update()).outcome,'already-present');
  }else{
   await assert.rejects(update(),/interrupted/);
   await assert.rejects(update(),/refusing replay/);
  }
  assert.equal(state.attempts,2);
 }
});
