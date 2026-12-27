const testTenant=process.env.WELLSKY_TEST_TENANT??'tenant-b';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createClientProfile,createClientProfileUi,normalizeProfileAlias,resolveUiConnection,validProfileNameCorrection} from '@choiceapps/communityservices-sdk/browser';

function fixture(){
 const base={firstName:'Synthetic',middleName:'Old',lastName:'Client',suffix:'',search_alias:'Alias',socSecNo:'999001234',nameDataQuality:'Full Name Reported',ssnDataQuality:'Full SSN Reported (HUD)',veteranStatus:'No (HUD)'};
 let rest={clientId:1,isActive:true,...base,svpprofdob:'1980/02/03',svpprofgender:'Legacy',hud_raceethnicity:'White'},sex='Male',restWrites=0,uiWrites=0;
 const entries=new Map(),calls=[];
 const store={withLock:async(_,work)=>work(),read:async k=>structuredClone(entries.get(k)??[]),write:async(k,v)=>entries.set(k,structuredClone(v))};
 const choices={nameDataQuality:['Full Name Reported'],ssnDataQuality:['Full SSN Reported (HUD)'],veteranStatus:['Yes (HUD)','No (HUD)'],sex:['Male','Female','Data not collected']};
 const snapshot=()=>({values:{...Object.fromEntries(Object.keys(base).map(k=>[k,rest[k]])),sex},choices});
 const api={tenant:testTenant,clients:{get:async()=>structuredClone(rest),update:async({body})=>{restWrites++;calls.push(structuredClone(body));rest={...rest,...body,socSecNo:body.socSecNo??''};}}};
 const ui={inspect:async()=>snapshot(),updateSex:async({sex:next,expected,beforeSave})=>{assert.equal(expected.socSecNo,rest.socSecNo);await beforeSave();uiWrites++;sex=next;return snapshot();}};
 return {api,ui,store,calls,entries,getRest:()=>rest,setRest:v=>{rest={...rest,...v};},setSex:v=>{sex=v;},counts:()=>({restWrites,uiWrites}),helper:onDiagnostic=>createClientProfile({api,ui,store,onDiagnostic})};
}
const input=(changes={middleName:'New',sex:'Female'})=>({key:'stable',clientId:1,changes,dateEffective:'2026-10-23T16:00:00Z'});
test('profile veteran updates use exact UI choices and preserve retry identity',async()=>{
 const f=fixture();await assert.rejects(f.helper().update(input({veteranStatus:'Yes'})),/Unavailable Client Record choice: veteranStatus/);
 assert.equal(f.entries.size,0);assert.deepEqual(f.counts(),{restWrites:0,uiWrites:0});
 const request=input({veteranStatus:'Yes (HUD)'});await f.helper().update(request);
 assert.equal((await f.helper().update(request)).outcome,'already-present');
 assert.equal(f.getRest().veteranStatus,'Yes (HUD)');assert.deepEqual(f.counts(),{restWrites:1,uiWrites:0});
});

test('profile updates preserve SSN and all unrequested fields; replacement helpers reuse the journal',async()=>{
 const f=fixture();const first=await f.helper().update(input());assert.equal(first.values.socSecNo,'999001234');assert.equal(first.values.sex,'Female');
 assert.equal(f.calls[0].socSecNo,'999001234');assert.equal(f.calls[0].lastName,'Client');assert.equal(f.calls[0].sex,undefined);
 assert.equal((await f.helper().update(input())).outcome,'already-present');assert.deepEqual(f.counts(),{restWrites:1,uiWrites:1});
 assert.equal(f.getRest().svpprofdob,'1980/02/03');assert.equal(f.getRest().svpprofgender,'Legacy');
});
test('Sex-only update makes no REST write and read reconciles both sources',async()=>{
 const f=fixture();await f.helper().update({key:'sex',clientId:1,changes:{sex:'Female'}});assert.deepEqual(f.counts(),{restWrites:0,uiWrites:1});assert.equal((await f.helper().read(1)).values.sex,'Female');
});
test('unknown, out-of-range and invalid choices fail without reserving a write',async()=>{
 for(const changes of [{sex:'Other'},{svpprofgender:'Female'},{firstName:'x'.repeat(31)},{socSecNo:'123'},{phone:'555'},{sex:null},{}]){
  const f=fixture();await assert.rejects(f.helper().update(input(changes)));assert.deepEqual(f.counts(),{restWrites:0,uiWrites:0});assert.equal(f.entries.size,0);
 }
 const f=fixture();await assert.rejects(f.helper().update({...input(),dateEffective:'2026-02-30T16:00:00Z'}));await assert.rejects(f.helper().update({...input(),dateEffective:undefined}));assert.equal(f.entries.size,0);
});
for(const committed of [true,false])test(`lost REST response ${committed?'reconciles':'blocks repetition'}`,async()=>{
 const f=fixture(),original=f.api.clients.update;let attempts=0;
 f.api.clients.update=async args=>{attempts++;if(committed)await original(args);throw Error('network');};
 if(committed){await f.helper().update(input());await f.helper().update(input());}
 else{await assert.rejects(f.helper().update(input()));await assert.rejects(f.helper().update(input()),/unresolved/);}
 assert.equal(attempts,1);
});
for(const committed of [true,false])test(`lost Sex acknowledgement ${committed?'reconciles':'blocks repetition'}`,async()=>{
 const f=fixture(),original=f.ui.updateSex;let attempts=0;
 f.ui.updateSex=async args=>{attempts++;if(committed)await original(args);else await args.beforeSave();throw Error('interrupted');};
 await assert.rejects(f.helper().update(input()));
 if(committed)assert.equal((await f.helper().update(input())).outcome,'verified');
 else await assert.rejects(f.helper().update(input()),/unresolved/);
 assert.equal(attempts,1);assert.equal(f.counts().restWrites,1);
});
test('failed journal persistence stops mutations; unresolved work blocks a different key',async()=>{
 const f=fixture();f.store.write=async()=>{throw Error('disk');};await assert.rejects(f.helper().update(input()),/disk/);assert.deepEqual(f.counts(),{restWrites:0,uiWrites:0});
 const g=fixture();g.api.clients.update=async()=>{throw Error('network');};await assert.rejects(g.helper().update(input()));await assert.rejects(g.helper().update({...input(),key:'new'}),/unresolved/);
});
test('reject conflicting keys and drift rather than overwrite later edits',async()=>{
 const f=fixture();await f.helper().update(input());await assert.rejects(f.helper().update(input({middleName:'Different'})),/conflicts/);
 f.setSex('Male');await assert.rejects(f.helper().update(input()),/unresolved or changed/);assert.deepEqual(f.counts(),{restWrites:1,uiWrites:1});
 const g=fixture();const update=g.api.clients.update;g.api.clients.update=async args=>{await update(args);g.setRest({svpprofdob:'1999/01/01'});};await assert.rejects(g.helper().update(input()),/readback mismatch/);assert.equal(g.counts().uiWrites,0);
});
test('no-op updates avoid writes and actual clear requests preserve other fields',async()=>{
 const f=fixture();await f.helper().update(input({middleName:'Old'}));assert.deepEqual(f.counts(),{restWrites:0,uiWrites:0});
 await f.helper().update({...input({middleName:'',search_alias:''}),key:'clear'});assert.equal(f.getRest().socSecNo,'999001234');assert.equal(f.getRest().middleName,'');
});
test('UI and API disagreement prevents writes, and a missing tenant is rejected',async()=>{
 const f=fixture();const inspect=f.ui.inspect;f.ui.inspect=async()=>{const result=await inspect();result.values.middleName='Concurrent';return result;};await assert.rejects(f.helper().update(input()),/disagree/);assert.equal(f.entries.size,0);
 f.api.tenant='';assert.throws(()=>f.helper(),/tenant/);
});

test('a rejected PUT retains its HTTP status across a read-only retry without leaking its error or identifiers',async()=>{
 const f=fixture(),events=[];let puts=0,locked=false;
 f.store.withLock=async(_,work)=>{assert.equal(locked,false);locked=true;try{return await work();}finally{locked=false;}};
 const rejected=Object.assign(Error('private response body 999001234'),{status:401,requestId:'private-request',operation:'private-url',responseBody:'private-body'});
 f.api.clients.update=async()=>{puts++;throw rejected;};
 const request={...input({middleName:'New'}),key:'private-operation-key'};
 const listener=event=>{assert.equal(locked,false);events.push(event);};
 await assert.rejects(f.helper(listener).update(request),e=>e===rejected);
 const original=events.find(e=>e.reason==='REST_WRITE_REJECTED');
 assert.equal(original.httpStatus,401);assert.equal(original.writes.rest,'dispatched');assert.equal(original.stage,'rest-attempted');
 events.length=0;
 await assert.rejects(f.helper(listener).update(request),/refusing another write/);
 const [retry]=events;
 assert.equal(puts,1);assert.equal(retry.phase,'reconciliation');assert.equal(retry.reason,'REST_TARGET_MISMATCH');
 assert.deepEqual(retry.writes,{rest:'read-only',ui:'read-only'});
 assert.deepEqual(retry.firstFailure,{transport:'rest',phase:'write',stage:'rest-attempted',dispatch:'dispatched',reason:'REST_WRITE_REJECTED',httpStatus:401});
 assert.deepEqual(retry.comparison,{kind:'rest-target',fieldDetail:'available',differingFields:['middleName'],intendedFieldsMatch:false,protectedFieldsMatch:true});
 const json=JSON.stringify([original,retry]);
 assert.doesNotMatch(json,/private|999001234|Synthetic|1980|Old|New|clientId|keyHash|Tag|[a-f0-9]{64}/);
});

for(const committed of [false,true])test('UI timeout with later readback, committed='+committed,async()=>{
 const f=fixture(),events=[];let saves=0;
 f.ui.updateSex=async({beforeSave,afterSaveClick})=>{
  await beforeSave();saves++;afterSaveClick();if(committed)f.setSex('Female');
  throw Object.assign(Error('private DOM content'),{name:'TimeoutError'});
 };
 const request=input({sex:'Female'});
 await assert.rejects(f.helper(e=>events.push(e)).update(request));
 const first=events.at(-1);
 assert.equal(first.reason,'UI_SAVE_UNCONFIRMED');assert.equal(first.writes.ui,'dispatched');
 assert.equal(first.browserFailure,'timeout');assert.equal(first.nextAction,'verify-same-key');
 events.length=0;
 const retry=f.helper(e=>events.push(e)).update(request);
 if(committed)assert.equal((await retry).outcome,'verified');
 else await assert.rejects(retry,/refusing another save/);
 const last=events.at(-1);assert.equal(last.firstFailure.browserFailure,'timeout');
 assert.deepEqual(last.writes,{rest:'read-only',ui:'read-only'});assert.equal(saves,1);
 assert.equal(last.reason,committed?'PROFILE_VERIFIED':'UI_TARGET_MISMATCH');
 assert.equal(last.nextAction,committed?'none':'staff-review');
 assert.deepEqual(last.comparison.differingFields,committed?[]:['sex']);
 assert.equal(last.comparison.intendedFieldsMatch,committed);assert.equal(last.comparison.protectedFieldsMatch,true);
 assert.doesNotMatch(JSON.stringify(events),/Female|Male|private|999001234/);
});

test('read back an interrupted Sex save after removal of a curly apostrophe without replaying it',async()=>{
 const request=input({sex:'Female'}),options={verifySexAfterApostropheRemoval:{reviewedFirstName:"Syn'thetic"}};
 for(const scenario of ['verified','wrong-sex','another-name','protected','changed-again','wrong-position','no-attempt']){
  const f=fixture(),helper=f.helper(()=>{});let saves=0;
  f.setRest({firstName:'Syn’thetic'});
  f.ui.updateSex=async({beforeSave,afterSaveClick})=>{
   await beforeSave();saves++;afterSaveClick();throw Error('interrupted');
  };
  if(scenario==='no-attempt'){
   await assert.rejects(helper.update(request,options));assert.equal(saves,0);assert.equal(f.entries.size,0);continue;
  }
  await assert.rejects(helper.update(request));
  f.setRest({firstName:scenario==='another-name'?'Other':'Synthetic'});
  if(scenario!=='wrong-sex')f.setSex('Female');
  if(scenario==='protected')f.setRest({phone:'changed'});
  if(scenario==='changed-again'){
   const inspect=f.ui.inspect;let reads=0;
   f.ui.inspect=async()=>{if(++reads===2)f.setRest({lastName:'Changed'});return inspect();};
  }
  const receipt=()=>[...f.entries.values()][0][0],original=receipt();
  if(scenario==='verified'){
   await assert.rejects(helper.update(request));
   assert.equal((await helper.update(request,options)).outcome,'verified');
   assert.equal((await helper.update(request,options)).outcome,'already-present');
   assert.deepEqual(receipt(),{...original,stage:'verified',sexVerifiedAfterApostropheRemoval:true});
   assert.doesNotMatch(JSON.stringify(receipt()),/Syn|999001234/);
  }else{
   await assert.rejects(helper.update(request,scenario==='wrong-position'?{verifySexAfterApostropheRemoval:{reviewedFirstName:"Synt'hetic"}}:options));
   assert.deepEqual(receipt(),original);
  }
  assert.equal(saves,1);assert.equal(f.counts().restWrites,0);
 }
});

test('protected discrepancies survive restarts and legacy whole-record journals retain the replay guard',async()=>{
 for(const legacy of [false,true]){
  const f=fixture(),events=[],put=f.api.clients.update;let puts=0;
  f.api.clients.update=async args=>{puts++;await put(args);f.setRest({svpprofdob:'private-date',phone:'private-phone'});};
  const request=input({middleName:'New'});
  await assert.rejects(f.helper(legacy?undefined:e=>events.push(e)).update(request),/readback mismatch/);
  const [entry]=[...f.entries.values()][0];
  if(legacy){assert.equal(entry.protectedFieldTags,undefined);assert.equal(entry.firstFailure,undefined);}
  events.length=0;
  await assert.rejects(f.helper(e=>events.push(e)).update(request),/Unrequested profile fields changed/);
  const event=events.at(-1);assert.equal(puts,1);assert.equal(event.writes.rest,'read-only');
  assert.equal(event.reason,'PROTECTED_FIELDS_CHANGED');assert.equal(event.nextAction,'staff-review');
  assert.equal(event.comparison.intendedFieldsMatch,true);assert.equal(event.comparison.protectedFieldsMatch,false);
  assert.equal(event.comparison.fieldDetail,legacy?'unavailable':'available');
  if(legacy)assert.ok(!Object.hasOwn(event.comparison,'differingFields'));
  else assert.deepEqual(event.comparison.differingFields,['svpprofdob','phone']);
  assert.doesNotMatch(JSON.stringify(events),/private-|Synthetic|New|1980|999001234|[a-f0-9]{64}/);
 }
});

test('unknown dispatch and an unavailable follow-up read keep the original failure',async()=>{
 const f=fixture(),events=[],get=f.api.clients.get;
 f.api.clients.update=async()=>{f.api.clients.get=async()=>{throw Object.assign(Error('read'),{status:503});};throw Error('connection lost');};
 await assert.rejects(f.helper(e=>events.push(e)).update(input()),/read/);
 assert.equal(events[0].reason,'REST_WRITE_UNCONFIRMED');assert.equal(events[0].writes.rest,'unknown');
 assert.equal(events.at(-1).reason,'REST_READ_FAILED');assert.equal(events.at(-1).httpStatus,503);
 assert.equal(events.at(-1).firstFailure.reason,'REST_WRITE_UNCONFIRMED');
 f.api.clients.get=get;events.length=0;
 await assert.rejects(f.helper(e=>events.push(e)).update(input()),/refusing another write/);
 assert.equal(events[0].writes.rest,'read-only');assert.equal(events[0].firstFailure.reason,'REST_WRITE_UNCONFIRMED');
});

test('observer failures cannot block, mutate or replay profile work',async()=>{
 const f=fixture();
 let observed=0,underLock=false;
 f.store.withLock=async(_,work)=>{underLock=true;try{return await work();}finally{underLock=false;}};
 const observer=e=>{
  assert.equal(underLock,false);observed++;e.writes.rest='changed';e.comparison.differingFields.push('secret');
  if(observed===1)throw Error('listener failed');
  return Promise.reject(Error('async listener failed'));
 };
 assert.equal((await f.helper(observer).update(input())).outcome,'verified');
 assert.equal(observed,2);assert.deepEqual(f.counts(),{restWrites:1,uiWrites:1});
 assert.equal((await f.helper(()=>new Promise(()=>{})).update(input())).outcome,'already-present');
 await new Promise(resolve=>setImmediate(resolve));
 assert.doesNotMatch(JSON.stringify([...f.entries.values()]),/secret|listener/);
});

test('a pre-dispatch authentication failure differs from an unconfirmed Save click',async()=>{
 for(const operation of ['POST /authentication/SetAuthKey','POST /apitoapiauthentication/CreateAuthKey']){
  const f=fixture(),events=[];
  f.api.clients.update=async()=>{throw Object.assign(Error('private'),{operation,status:401});};
  await assert.rejects(f.helper(e=>events.push(e)).update(input()));
  assert.equal(events[0].reason,'REST_WRITE_NOT_SENT');assert.equal(events[0].writes.rest,'read-only');
  assert.doesNotMatch(JSON.stringify(events),/private|AuthKey/);
 }
 const g=fixture(),events=[];
 g.ui.updateSex=async({beforeSave})=>{await beforeSave();throw Object.assign(Error('private'),{name:'TimeoutError'});};
 await assert.rejects(g.helper(e=>events.push(e)).update(input({sex:'Female'})));
 assert.equal(events.at(-1).writes.ui,'unknown');assert.equal(events.at(-1).firstFailure.dispatch,'unknown');
});

test('unrequested Client Record fields are attributed individually across a retry',async()=>{
 const f=fixture(),events=[],put=f.api.clients.update;
 f.api.clients.update=async args=>{await put(args);f.setRest({lastName:'private-drift'});};
 await assert.rejects(f.helper(e=>events.push(e)).update(input({middleName:'New'})));
 events.length=0;
 await assert.rejects(f.helper(e=>events.push(e)).update(input({middleName:'New'})),/refusing another write/);
 assert.equal(events[0].reason,'PROTECTED_FIELDS_CHANGED');assert.equal(events[0].comparison.protectedFieldsMatch,false);
 assert.deepEqual(events[0].comparison.differingFields,['lastName']);assert.equal(f.counts().restWrites,1);
});

test('a successful readback of a PUT with a lost response retains first failure on verified retries',async()=>{
 const f=fixture(),events=[],put=f.api.clients.update;
 f.api.clients.update=async args=>{await put(args);throw Error('private');};
 assert.equal((await f.helper(e=>events.push(e)).update(input({middleName:'New'}))).outcome,'verified');
 assert.equal(events.at(-1).reason,'PROFILE_VERIFIED');assert.equal(events.at(-1).firstFailure.reason,'REST_WRITE_UNCONFIRMED');
 events.length=0;
 assert.equal((await f.helper(e=>events.push(e)).update(input({middleName:'New'}))).outcome,'already-present');
 assert.deepEqual(events.at(-1).writes,{rest:'read-only',ui:'read-only'});
 assert.equal(events.at(-1).firstFailure.dispatch,'unknown');assert.equal(f.counts().restWrites,1);
});

const aliasOptions={normalizeAliasParentheses:true};
const journal=f=>[...f.entries.values()][0][0];

test('alias cleanup also handles punctuation without parentheses and verifies a blank alias once',async()=>{
 for(const [raw,expected] of [['José O’Neil / Jr. #2','Jose-ONeil-Jr-2'],['Anne-Marie42','Anne-Marie42'],['李',''],['***','']]){
  const f=fixture(),request=input({middleName:'New'});
  f.setRest({search_alias:raw});
  assert.equal(normalizeProfileAlias(raw),expected);
  assert.equal(normalizeProfileAlias(expected),expected);
  await f.helper().update(request,aliasOptions);
  assert.equal((await f.helper().update(request,aliasOptions)).outcome,'already-present');
  assert.equal(f.getRest().search_alias,expected);
  assert.equal(f.calls.length,1);
  assert.equal(f.getRest().lastName,'Client');
 }
});

test('an inherited alias is cleaned only during a required save',async()=>{
 const f=fixture(),alias=' A(B) [C] ',cleaned='A-B-C';
 assert.equal(normalizeProfileAlias(alias),cleaned);
 f.setRest({search_alias:alias});
 await f.helper().update(input({middleName:'Old'}),aliasOptions);
 assert.equal(f.getRest().search_alias,alias);
 assert.equal(f.calls.length,0);
 const request={...input({middleName:'New'}),key:'change'};
 await f.helper().update(request,aliasOptions);
 assert.equal(f.calls[0].search_alias,cleaned);
 assert.equal(f.calls[0].socSecNo,'999001234');
 assert.equal((await f.helper().update(request)).outcome,'already-present');
 const correction=[...f.entries.values()][0][1];
 assert.ok(validProfileNameCorrection(correction));
 assert.equal(correction.aliasCorrection.disposition,'superseded');
 assert.equal(correction.aliasCorrection.via,'rest');
 assert.doesNotMatch(JSON.stringify(correction),/A\(B\)|999001234/);
 assert.equal(f.calls.length,1);
 const explicit={...input({search_alias:'My (alias)'}),key:'explicit'};
 await f.helper().update(explicit,aliasOptions);
 assert.equal(f.getRest().search_alias,'My (alias)');
});

test('a corrective UI save archives the original attempt, and a lost receipt reconciles without another click',async()=>{
 for(const committed of [false,true]){
  const f=fixture(),request=input({sex:'Female'});
  f.setRest({search_alias:'(Alias)'});
  f.setSex('');
  let clicks=0;
  f.ui.updateSex=async args=>{
   await args.beforeSave();
   clicks++;
   if(committed&&args.normalizeAliasParentheses){
    f.setRest({search_alias:normalizeProfileAlias(args.expected.search_alias)});
    f.setSex(args.sex);
   }
   throw Error('lost');
  };
  await assert.rejects(f.helper().update(request),/lost/);
  const original=structuredClone(journal(f));
  await assert.rejects(f.helper().update(request,aliasOptions),/lost/);
  assert.equal(clicks,2);
  assert.deepEqual(journal(f).aliasCorrection.original,original);
  assert.equal(journal(f).aliasCorrection.disposition,'pending');
  if(committed)assert.equal((await f.helper().update(request)).outcome,'verified');
  else await assert.rejects(f.helper().update(request,aliasOptions),/refusing another save/);
  assert.equal(clicks,2);
  assert.equal(f.calls.length,0);
 }
});

test('only an evidenced apostrophe correction can supersede a previously attempted name',async()=>{
 for(const alreadySaved of [false,true]){
  const f=fixture(),put=f.api.clients.update;
  const originalChanges={lastName:'O’Test'},changes={lastName:"O'Test"};
  f.api.clients.update=async()=>{throw Object.assign(Error('rejected'),{status:422});};
  await assert.rejects(f.helper().update(input(originalChanges)),/rejected/);
  const original=structuredClone(journal(f)),request=input(changes);
  const options={correctNameApostrophes:{originalChanges,firstHttpStatus:422}};
  f.api.clients.update=put;
  await assert.rejects(f.helper().update(request,{correctNameApostrophes:{...options.correctNameApostrophes,firstHttpStatus:403}}),/conflicts/);
  await assert.rejects(f.helper().update(input({lastName:'Unrelated'}),options),/conflicts/);
  await assert.rejects(f.helper().update(request,options),/needs review/);
  assert.deepEqual(journal(f),original);
  if(alreadySaved)f.setRest(changes);
  else options.correctNameApostrophes.approvedBefore={lastName:'Client'};
  assert.equal((await f.helper().update(request,options)).outcome,'verified');
  assert.equal(f.getRest().lastName,changes.lastName);
  assert.equal((await f.helper().update(request)).outcome,'already-present');
  assert.equal(f.calls.length,alreadySaved?0:1);
  const corrected=journal(f);
  assert.ok(validProfileNameCorrection(corrected));
  assert.deepEqual(corrected.nameCorrection.original,original);
  assert.equal(corrected.nameCorrection.disposition,'superseded');
  corrected.nameCorrection.original.keyHash='corrupt';
  assert.equal(validProfileNameCorrection(corrected),false);
  await assert.rejects(f.helper().update(request),/Invalid profile correction journal/);
 }
});

test('a change to protected fields aborts the apostrophe correction before dispatch',async()=>{
 const f=fixture(),put=f.api.clients.update,get=f.api.clients.get;
 const originalChanges={lastName:'O’Test'};
 f.api.clients.update=async()=>{throw Error('rejected');};
 await assert.rejects(f.helper().update(input(originalChanges)),/rejected/);
 let reads=0;
 f.api.clients.update=put;
 f.api.clients.get=async args=>{
  if(++reads===2)f.setRest({phone:'555-0101'});
  return get(args);
 };
 await assert.rejects(f.helper().update(input({lastName:"O'Test"}),{
  correctNameApostrophes:{originalChanges,approvedBefore:{lastName:'Client'}},
 }),/needs review/);
 assert.equal(f.calls.length,0);
 assert.equal(journal(f).nameCorrection,undefined);
});

test('Client Record DOM verifies an alias and Sex save and classifies validation without exposing the alert text',
 {skip:!process.env.WELLSKY_TEST_CHROME},async()=>{
 const {chromium}=await import('playwright-core');
 const browser=await chromium.launch({executablePath:process.env.WELLSKY_TEST_CHROME,headless:true});
 try{
  const base=resolveUiConnection({tenant:testTenant}).moduleBaseUrl;
  for(const mode of ['saved','characters','validation']){
   const page=await browser.newPage();
   const cells=controls=>controls.map(([label,input])=>'<tr><td>'+label+'</td><td>'+input+'</td></tr>').join('');
   const choices=values=>'<select><option>-Select-</option>'+values.map(value=>'<option>'+value+'</option>').join('')+'</select>';
   await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:`
    <div id="client"></div><button role="tab">Client Information</button><button role="tab">Summary</button>
    <button onclick="location.hash='clientPointClientMain'">Exit</button><button role="tab">Client Profile</button>
    <button title="Edit Client Record" onclick="document.getElementById('form').hidden=false">Edit</button>
    <div id="form" role="dialog" aria-label="Client Record" hidden>
     ${['First Name','Middle Name','Last Name','Suffix'].map(s=>'<label>Client '+s+'<input></label>').join('')}
     <table>${cells([['Alias','<input value="(One)">'],['Social Security','<input maxlength="3"><input maxlength="2"><input maxlength="4">'],
      ['Name Data Quality',choices(['Full'])],['SSN Data Quality',choices(['Full'])],['U.S. Military Veteran?',choices(['Yes'])],['Sex',choices(['Female'])]])}</table>
     <button onclick="document.getElementById('form').hidden=true">Cancel</button><button id="save">Save</button>
    </div><div id="errorArea"></div>
    <script>
     const current=()=>{client.textContent=location.hash.includes('loadClient')?'Client - (1)':'';};
     window.onhashchange=current; current();
     save.onclick=()=>{
      sessionStorage.clicks=Number(sessionStorage.clicks||0)+1;
      const mode=${JSON.stringify(mode)};
      if(mode==='saved')form.hidden=true;
      else errorArea.innerHTML=mode==='characters'
       ?'<table role="alert"><tr><td><div class="gwt-Label">Enter valid characters for the name and alias. Sensitive details.</div></td></tr></table>'
       :'<div role="alert">Invalid field: sensitive details</div>';
     };
    </script>`}));
   await page.goto(base+'index.html');
   const ui=createClientProfileUi({page}),{values}=await ui.inspect(1);
   let reservations=0,clicks=0;
   if(mode==='saved')await assert.rejects(ui.updateSex({
    clientId:1,expected:{...values,sex:'Female'},sex:'Female',requireUnchangedSex:true,
    beforeSave:async()=>{reservations++;},
   }),/changed before Sex save/);
   const result=ui.updateSex({clientId:1,expected:values,sex:'Female',normalizeAliasParentheses:true,
    beforeSave:async()=>{reservations++;},afterSaveClick:()=>{clicks++;}});
   if(mode==='saved'){
    const saved=await result;
    assert.equal(saved.values.search_alias,'One');
    assert.equal(saved.values.sex,'Female');
   }else{
    const code=mode==='characters'?'PROFILE_UI_NAME_ALIAS_CHARACTERS':'PROFILE_UI_VALIDATION';
    await assert.rejects(result,error=>error.code===code&&!error.message.includes('ensitive'));
   }
   assert.equal(reservations,1);
   assert.equal(clicks,1);
   assert.equal(await page.evaluate(()=>sessionStorage.clicks),'1');
   await page.close();
  }
 }finally{await browser.close();}
});

for(const retry of [false,true])test(`Sex save strips only partial SSN placeholders, retry=${retry}`,async()=>{
 const f=fixture(),pattern='XXXXX9274',opts={restorePartialSsnAfterSex:pattern};
 f.setRest({socSecNo:pattern,ssnDataQuality:'Partial'});
 const save=f.ui.updateSex;
 f.ui.updateSex=async args=>{await save(args);f.setRest({socSecNo:'9274'});return f.ui.inspect();};
 const request=input({sex:'Female',veteranStatus:'Yes (HUD)'});
 if(retry)await assert.rejects(f.helper().update(request),/mismatch/);
 const put=f.api.clients.update;
 f.api.clients.update=async args=>{await put(args);throw Error('lost response');};
 assert.equal((await f.helper().update(request,opts)).outcome,'verified');
 assert.equal((await f.helper().update(request,opts)).outcome,'already-present');
 assert.equal(f.getRest().socSecNo,pattern);
 assert.equal(f.getRest().ssnDataQuality,'Partial');
 assert.deepEqual(f.counts(),{restWrites:2,uiWrites:1});
 assert.ok(!JSON.stringify([...f.entries.values()]).includes(pattern));
});
for(const scenario of ['reordered','different','full','blank','wrong-pattern','protected','other-edit','sex','race','not-saved','prior-failure'])
 test(`never guess, overwrite drift or replay a partial SSN repair: ${scenario}`,async()=>{
 const f=fixture(),pattern='XXXXX9274',request=input({sex:'Female'});
 f.setRest({socSecNo:pattern});
 const save=f.ui.updateSex;
 f.ui.updateSex=async args=>{await save(args);f.setRest({socSecNo:'9274'});return f.ui.inspect();};
 await assert.rejects(f.helper().update(request));
 const opts={restorePartialSsnAfterSex:scenario==='wrong-pattern'?'XXXXX9284':pattern};
 if(scenario==='protected')f.setRest({phone:'changed'});
 if(scenario==='other-edit')f.setRest({middleName:'Changed'});
 if(scenario==='sex')f.setSex('Male');
 for(const [key,socSecNo] of Object.entries({reordered:'9724',different:'9284',full:'927451234',blank:''}))
  if(scenario===key)f.setRest({socSecNo});
 if(scenario==='race'){
  const read=f.ui.inspect;let reads=0;
  f.ui.inspect=()=>{if(++reads===2)f.setRest({socSecNo:'9284'});return read();};
 }
 let attempts=0;
 f.api.clients.update=async()=>{attempts++;throw Error('interrupted');};
 if(scenario==='prior-failure')[...f.entries.values()][0][0].partialRestoreAttempted=true;
 await assert.rejects(f.helper().update(request,opts));
 await assert.rejects(f.helper().update(request,opts));
 assert.equal(attempts,scenario==='not-saved'?1:0);
 assert.equal(f.counts().uiWrites,1);
});

for(const mode of ['clear','wrong-prefix','no-approval','changed','unconfirmed'])test('operator correction of a stripped prefix: '+mode,async()=>{
 const f=fixture(),pattern='927XXXXXX',request=input({sex:'Female'});
 const helper=f.helper(()=>{});
 const opts={clearStrippedPartialAfterSex:{approvedOriginal:mode==='wrong-prefix'?'928XXXXXX':pattern}};
 await assert.rejects(helper.update(request,opts));
 f.setRest({socSecNo:pattern,ssnDataQuality:'Partial'});
 const save=f.ui.updateSex;
 f.ui.updateSex=async args=>{await save(args);f.setRest({socSecNo:'927'});return f.ui.inspect();};
 await assert.rejects(helper.update(request,{restorePartialSsnAfterSex:pattern}));
 const old=[...f.entries.values()][0][0];
 if(mode==='changed')f.setRest({socSecNo:'927001234'});
 let attempts=0;
 if(mode==='unconfirmed')f.api.clients.update=async()=>{attempts++;throw Error('timeout');};
 if(mode==='clear'){
  assert.equal((await helper.update(request,opts)).outcome,'verified');
  assert.equal((await helper.update(request)).outcome,'already-present');
  assert.equal(f.getRest().socSecNo,'');
  assert.equal(f.getRest().ssnDataQuality,'Partial');
  assert.equal([...f.entries.values()][0][0].partialClearedFrom.uiExpectedHash,old.uiExpectedHash);
  assert.ok(!JSON.stringify([...f.entries.values()]).includes(pattern));
 }else{
  for(let i=0;i<2;i++)await assert.rejects(helper.update(request,mode==='no-approval'?{}:opts));
 }
 assert.equal(attempts,mode==='unconfirmed'?1:0);
 assert.deepEqual(f.counts(),{restWrites:mode==='clear'?1:0,uiWrites:1});
});

async function rejectedAlias(){
 const f=fixture();f.setSex('');
 const update=f.ui.updateSex;
 f.ui.updateSex=async({beforeSave,afterSaveClick})=>{
  await beforeSave();afterSaveClick();throw Object.assign(Error('validation'),{code:'PROFILE_UI_NAME_ALIAS_CHARACTERS'});
 };
 const request=input({sex:'Female'}),helper=f.helper(()=>{});
 await assert.rejects(helper.update(request),/validation/);
 f.ui.updateSex=update;f.setRest({search_alias:'Later Alias'});
 return {f,helper,request};
}
const keepAlias={preserveChangedAlias:true,aliasValidationRejected:true};
test('only the alias changed: preserve it and reconcile without a PUT',async()=>{
 for(const already of [true,false]){
  const {f,helper,request}=await rejectedAlias();
  if(already)f.setSex('Female');
  assert.equal((await helper.update(request,keepAlias)).outcome,'verified');
  assert.equal((await helper.update(request,keepAlias)).outcome,'already-present');
  assert.equal(f.getRest().search_alias,'Later Alias');
  assert.deepEqual(f.counts(),{restWrites:0,uiWrites:already?0:1});
  assert.ok(!JSON.stringify([...f.entries.values()]).includes('Later Alias'));
 }
});
test('alias drift cannot hide protected changes or authorize replay after an unknown response',async()=>{
 for(const change of ['missing-proof','phone','name','sex','new-edit','lost']){
  const {f,helper,request}=await rejectedAlias();
  if(change==='phone')f.setRest({phone:'changed'});
  if(change==='name')f.setRest({lastName:'Different'});
  if(change==='sex')f.setSex('Male');
  let attempts=0;
  if(change==='new-edit'||change==='lost')f.ui.updateSex=async({beforeSave})=>{
   if(change==='new-edit')f.setRest({search_alias:'Changed again'});
   await beforeSave();attempts++;throw Error('lost');
  };
  const options=change==='missing-proof'?{preserveChangedAlias:true}:keepAlias;
  await assert.rejects(helper.update(request,options));
  if(change==='lost')await assert.rejects(helper.update(request,options));
  assert.equal(attempts,change==='lost'?1:0);
  assert.deepEqual(f.counts(),{restWrites:0,uiWrites:0});
 }
});

test('label planning shares one verified form but keeps post-write inspection and retry reads',async()=>{
 const f=fixture(),helper=f.helper(),request=input({veteranStatus:'Yes (HUD)'}),scope={};
 let inspections=0;const read=f.ui.inspect;
 f.ui.inspect=async id=>{inspections++;return read(id);};
 const plan=await helper.read(1,{scope,key:request.key});
 plan.values.lastName='Never use caller values';
 await helper.update(request,{planningScope:scope});
 assert.equal(inspections,2);assert.equal(f.calls[0].lastName,'Client');
 await helper.read(1,{scope,key:request.key});
 await helper.update(request,{planningScope:scope});
 assert.equal(inspections,4);assert.equal(f.calls.length,1);
});

test('planning never overrides drift, protected changes or a missing live choice',async()=>{
 for(const change of [{lastName:'Changed'},{phone:'Changed'},{isActive:false}]){
  const f=fixture(),helper=f.helper(),scope={};
  await helper.read(1,{scope,key:'stable'});f.setRest(change);
  await assert.rejects(helper.update(input({veteranStatus:'Yes (HUD)'}),{planningScope:scope}));
  assert.deepEqual(f.counts(),{restWrites:0,uiWrites:0});
 }
 const f=fixture(),helper=f.helper(),scope={};
 await helper.read(1,{scope,key:'stable'});
 await assert.rejects(helper.update(input({veteranStatus:'Unavailable'}),{planningScope:scope}),/Unavailable Client Record choice/);
 assert.equal(f.calls.length,0);
});

test('an alias repair, different key, helper or token always inspects again',async()=>{
 for(const kind of ['key','helper','scope','intervening read','alias']){
  const f=fixture(),helper=f.helper(),scope={};
  if(kind==='alias')f.setRest({search_alias:'A(B)'});
  await helper.read(1,{scope,key:kind==='key'?'other':'stable'});
  if(kind==='intervening read')await helper.read(1);
  f.ui.inspect=async()=>{throw Error('fresh inspection');};
  await assert.rejects((kind==='helper'?f.helper():helper).update(input({veteranStatus:'Yes (HUD)'}),{planningScope:kind==='scope'?{}:scope}),/fresh inspection/);
  assert.equal(f.calls.length,0);
 }
});

test('expired profile planning reads require a new inspection',async t=>{
 const f=fixture(),helper=f.helper(),scope={};
 await helper.read(1,{scope,key:'stable'});
 const later=performance.now()+6000;
 t.mock.method(performance,'now',()=>later);
 f.ui.inspect=async()=>{throw Error('fresh inspection');};
 await assert.rejects(helper.update(input({veteranStatus:'Yes (HUD)'}),{planningScope:scope}),/fresh inspection/);
 assert.equal(f.calls.length,0);
});

test('fast HQL profile inspection falls back to the UI dialog when it disagrees with REST, and still fails closed if the dialog disagrees',async()=>{
 const fastSym=Symbol.for('wellsky-sdk.profile-fast-inspect');
 const f=fixture(),origInspect=f.ui.inspect;
 const inspectCalls=[];
 let uiMatchesRest=true;
 f.ui.inspect=async(clientId,options)=>{
  inspectCalls.push(Boolean(options?.preferUi));
  const snap=await origInspect(clientId);
  if(!options?.preferUi){
   const stale=structuredClone(snap);
   stale.values.veteranStatus='Yes (HUD)';
   Object.defineProperty(stale,fastSym,{value:true});
   return stale;
  }
  if(!uiMatchesRest){
   const bad=structuredClone(snap);
   bad.values.veteranStatus='Yes (HUD)';
   return bad;
  }
  return snap;
 };
 const helper=f.helper();
 const readRes=await helper.read(1);
 assert.equal(readRes.values.veteranStatus,'No (HUD)');
 assert.deepEqual(inspectCalls,[false,true]);

 inspectCalls.length=0;
 const updated=await helper.update(input({veteranStatus:'Yes (HUD)'}));
 assert.equal(updated.outcome,'verified');
 assert.equal(inspectCalls[0],false);
 assert.equal(inspectCalls[1],true);

 // When the real UI dialog also disagrees with REST, fail closed.
 uiMatchesRest=false;
 const f2=fixture(),orig2=f2.ui.inspect;
 f2.ui.inspect=async(clientId,options)=>{
  const snap=await orig2(clientId);
  const bad=structuredClone(snap);
  bad.values.veteranStatus='Yes (HUD)';
  if(!options?.preferUi)Object.defineProperty(bad,fastSym,{value:true});
  return bad;
 };
 await assert.rejects(f2.helper().read(1),/Client Record REST and UI disagree/);
});
