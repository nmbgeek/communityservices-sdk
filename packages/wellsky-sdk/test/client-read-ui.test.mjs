import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {WellSkyClient} from '@choiceapps/communityservices-sdk';
import {ClientReadError,createClientReadUi,resolveUiConnection} from '@choiceapps/communityservices-sdk/browser';

const internal = file => import(new URL('./'+file+'.mjs',import.meta.resolve('@choiceapps/communityservices-sdk/browser')));
const {setSessionWire} = await internal('gwt-wire');
const {attachAuthentication} = await internal('session-authentication');
const tenant = process.env.WELLSKY_TEST_TENANT ?? 'tenant-a';
const base = resolveUiConnection({tenant}).moduleBaseUrl;
const wire = (page,moduleBase=base) => setSessionWire(page,base,{
  policy:'A'.repeat(32),headers:{'x-gwt-module-base':moduleBase,'x-gwt-permutation':'B'.repeat(32),'content-type':'text/x-gwt-rpc'},
});
const person = {firstName:'Synthetic',lastName:"O'Example"};
const errorIs = reason => error => {
  assert.ok(error instanceof ClientReadError);
  assert.equal(error.reason,reason);
  assert.equal(error.reviewRequired,true);
  assert.doesNotMatch(JSON.stringify(error)+error.message,/private|Example|9274|Synthetic/);
  assert.equal(error.cause,undefined);
  return true;
};
function mapped(ids,total=ids.length,offset=0) {
  const table=['com.bowmansystems.sp5.core.client.ui.MappedQueryResults/340212582',
    'java.util.ArrayList/4159755760','java.util.HashMap/1797211028','java.lang.String/2004016611',
    'clientId','java.lang.Integer/3438268394','active','java.lang.Boolean/476441737'];
  const stream=[1,2,ids.length,...ids.flatMap(id=>[3,2,4,5,6,id,4,7,8,1]),offset,offset+ids.length-1,6,total];
  return '//OK'+JSON.stringify(stream.reverse().concat([table,0,7]));
}

function fixture(reply) {
  const events=[],requests=[];
  const page=Object.assign(new EventEmitter(),{
    url:()=>base+'index.html#mainPage',
    locator:()=>({count:async()=>0}),
    getByText:()=>({first:()=>({isVisible:async()=>false})}),
    evaluate:async(_,request)=>{
      requests.push(request);
      return {status:200,body:await reply(request,requests.length)};
    },
  });
  wire(page);
  const ui=createClientReadUi({page,tenant,onDiagnostic:event=>{events.push(event);throw Error('private');}});
  return {page,ui,events,requests};
}

test('only a counted complete browser search can return review-only empty',async()=>{
  const {page,ui,events,requests}=fixture(()=>mapped([]));
  assert.equal(ui.capabilities.writes,false);
  assert.equal(ui.capabilities.requiresRest,false);
  assert.equal(ui.capabilities.dobOnlySearch,false);
  assert.throws(()=>createClientReadUi({page,tenant:'other'}),errorIs('tenant-mismatch'));
  const result=await ui.searchClients([person,{firstName:person.lastName,lastName:person.firstName},
    {lastName:person.lastName,ssnLast4:'9274'},{firstName:'Synthetic',dob:'2000-02-29'},{ssn:'XXXXX9274'}]);
  assert.deepEqual(result,{transport:'browser',reviewRequired:true,status:'empty',candidates:[]});
  assert.equal(requests.length,5);
  assert.match(requests[0].body,/lower\('O''Example'\)/);
  assert.match(requests[2].body,/LIKE '%9274'/);
  assert.match(requests[4].body,/socSecNo = 'XXXXX9274'/);
  assert.deepEqual(Object.keys(events[0]).sort(),['durationMs','stage','status']);
  assert.equal(events[0].status,'empty');
  assert.doesNotMatch(JSON.stringify(events),/tenant|private|Synthetic|Example|9274/);
  for(const [input,reason] of [[{},'unsupported'],[{dob:'2000-02-29'},'unsupported'],
    [{...person,filter:'private'},'unsupported'],[{...person,dob:'2000-02-30'},'invalid-input'],
    [{...person,lastName:'x|y'},'invalid-input'],[{ssnLast4:'9274'},'invalid-input'],[[],'invalid-input']]){
    await assert.rejects(ui.searchClients(input),errorIs(reason));
  }
  await assert.rejects(ui.readIdentity(0),errorIs('invalid-input'));
  await assert.rejects(ui.readHouseholdPeers('1'),errorIs('invalid-input'));
  assert.equal(requests.length,5);
});

test('failed, duplicate, truncated and inconsistent pages never yield partial candidates',async()=>{
  for(const [responses,reason] of [
    [[''],'unavailable'],[['//OK[bad]'],'incomplete'],[[mapped([],1)],'incomplete'],
    [[mapped([]).replace(',-1,',',10,')],'incomplete'],
    [[mapped([1],101)],'truncated'],[[mapped([1,1])],'ambiguous'],
    [[mapped([1],2),mapped([],2,1)],'incomplete'],[[mapped([1],2),mapped([2],2,0)],'incomplete'],
    [[mapped([1],2),mapped([2],3,1)],'ambiguous'],[[mapped([1],2),mapped([1],2,1)],'ambiguous'],
    [[mapped([1],2),'//EX["Permission denied private"]'],'unauthorized'],
  ]) {
    const {ui,events}=fixture(()=>responses.shift());
    await assert.rejects(ui.searchClients(person),errorIs(reason));
    assert.equal(events[0].status,reason);
  }
  const {ui}=fixture(()=>mapped([]));
  await assert.rejects(ui.readIdentity(10),errorIs('incomplete'));
});

test('page lock covers every query and fails closed on navigation or session interruption',async()=>{
  const {ui,page,requests}=fixture(async()=>{await new Promise(resolve=>setTimeout(resolve,4));return mapped([]);});
  const other=createClientReadUi({page,tenant});
  await Promise.all([ui.searchClients([person,person]),other.searchClients({...person,lastName:'Second'})]);
  assert.deepEqual(requests.map(r=>r.body.includes('Second')),[false,false,true]);
  wire(page,base.replace(tenant,'different'));
  await assert.rejects(ui.searchClients(person),errorIs('tenant-mismatch'));
  const auth=attachAuthentication(page,async()=>assert.fail('No login replay on interruption'));
  wire(page);
  page.evaluate=async()=>{auth.markExpired(401);return {status:200,body:mapped([])};};
  await assert.rejects(ui.searchClients(person),errorIs('session-interrupted'));
  auth.close();
  assert.equal(page.listenerCount('response'),0);
  const drift=fixture(()=>{drift.page.url=()=>base.replace(tenant,'different')+'index.html';return mapped([]);});
  await assert.rejects(drift.ui.searchClients(person),errorIs('tenant-mismatch'));
  await assert.rejects(drift.ui.readIdentity(1),errorIs('tenant-mismatch'));
});

const app = `
<div id="client"></div><button role="tab">Client Information</button><button role="tab">Summary</button>
<button onclick="location.hash='clientPointClientMain'">Exit</button><button role="tab">Client Profile</button>
<table><tr><td>Date of Birth</td><td>02/29/2000 (Age 26)</td></tr></table>
<button role="tab">Households</button><button>Search Existing Households</button>
<div id="members"><div>(10) Head</div><div>(11) Adult</div><div>(12) Child</div></div>
<div id="none" hidden>This Client is not currently a member of any Households.</div>
<button title="Edit Client Record" onclick="document.getElementById('form').hidden=false">Edit</button>
<div id="form" role="dialog" aria-label="Client Record" hidden>
 <label>Client First Name<input value="Synthetic"></label><label>Client Middle Name<input value="M"></label>
 <label>Client Last Name<input value="O'Example"></label><label>Client Suffix<input value="Jr"></label>
 <table>
  <tr><td>Alias</td><td><input></td></tr>
  <tr><td>Social Security</td><td><input maxlength="3" value="XXX"><input maxlength="2" value="XX"><input maxlength="4" value="9274"></td></tr>
  <tr><td>Name Data Quality</td><td><select><option>Full</option><option>Partial</option></select></td></tr>
  <tr><td>SSN Data Quality</td><td><select><option>Partial</option><option>Full</option></select></td></tr>
  <tr><td>U.S. Military Veteran?</td><td><select><option>Yes (HUD)</option><option>No (HUD)</option></select></td></tr>
  <tr><td>Sex</td><td><select><option>Female</option><option>Male</option></select></td></tr>
 </table>
 <button onclick="document.getElementById('form').hidden=true">Cancel</button>
 <button onclick="sessionStorage.saved='yes'">Save</button>
</div>
<script>
 const current=()=>{client.textContent=location.hash.includes('loadClient')?'Client - ('+location.hash.split('=')[1]+')':'';};
 window.onhashchange=current; current();
</script>`;

test('intercepted UI reads preserve matching inputs, current peers and held writes through outage and recovery',
  {skip:!process.env.WELLSKY_TEST_CHROME},async t=>{
  const {chromium}=await import('playwright-core');
  const browser=await chromium.launch({executablePath:process.env.WELLSKY_TEST_CHROME,headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(4000);
  const requests=[],events=[],restCalls=[];
  const tables=['java.util.LinkedHashMap/3008245022','com.bowmansystems.sp5.core.client.dto.HouseholdRelationshipInfo/1234','(10) Head','(11) Adult','(12) Child'];
  const household=table=>'//OK'+JSON.stringify([5,2,4,2,3,2,1,0,1,table,0,7]);
  let fault, members=household(tables),down=true;
  await page.route('**/*',route=>{
    const request=route.request();
    if(request.isNavigationRequest())return route.fulfill({contentType:'text/html',body:app});
    const body=request.postData()??'';
    requests.push([request.url(),body]);
    if(fault==='namenotresolved'||fault==='timedout')return route.abort(fault);
    if(fault)return route.fulfill({status:fault,body:fault===200?'':'private'});
    if(body.includes('|getCurrentClientHouseholds|'))return route.fulfill({body:members});
    if(body.includes('IN (10,11,12)'))return route.fulfill({body:mapped([10,11,12])});
    if(body.includes('IN (10)'))return route.fulfill({body:mapped([10])});
    if(body.includes('LIMIT 25,1'))return route.fulfill({body:mapped([11],2,1)});
    return route.fulfill({body:mapped([10],2)});
  });
  await page.goto(base+'index.html');
  wire(page);
  const ui=createClientReadUi({page,tenant,onDiagnostic:event=>events.push(event)});
  const rest=new WellSkyClient({tenant,auth:{kind:'token',token:'private'},maxReadRetries:0,fetch:async(url,init)=>{
    restCalls.push([String(url),init.method]);
    if(down)throw Error('ETIMEDOUT');
    return Response.json({count:1,values:[{clientId:10}]});
  }});
  await assert.rejects(rest.clients.list(),{kind:'network'});
  for(const [problem,reason] of [['namenotresolved','unavailable'],['timedout','unavailable'],[200,'unavailable'],
    [401,'session-interrupted'],[403,'unauthorized'],[404,'unavailable'],[503,'unavailable']]){
    fault=problem;
    await assert.rejects(ui.searchClients(person),errorIs(reason));
  }
  fault=undefined;
  const result=await ui.searchClients([person,{lastName:person.lastName,dob:'2000-02-29'}]);
  assert.equal(result.status,'candidates');
  assert.equal(result.reviewRequired,true);
  assert.deepEqual(result.candidates.map(r=>r.clientId),[10,11]);
  const found=await ui.readIdentity(10);
  assert.deepEqual(found.identity,{...person,clientId:10,middleName:'M',suffix:'Jr',dob:'2000-02-29',
    ssn:'XXXXX9274',ssnLast4:'9274',ssnDataQuality:'Partial',veteranStatus:'Yes (HUD)'});
  assert.deepEqual(found.identity,result.candidates[0]);
  assert.deepEqual(await ui.readHouseholdPeers(10),{transport:'browser',reviewRequired:true,status:'found',clientIds:[11,12]});
  members=household([...tables.slice(0,4),'malformed']);
  await assert.rejects(ui.readHouseholdPeers(10),errorIs('incomplete'));
  members=household([...tables.slice(0,2),'(25) Other',...tables.slice(3)]);
  await assert.rejects(ui.readHouseholdPeers(10),errorIs('incomplete'));
  members=household([...tables,'(13) Omitted']);
  await assert.rejects(ui.readHouseholdPeers(10),errorIs('incomplete'));
  members='//OK[0,0,1,["java.util.LinkedHashMap/3008245022"],0,7]';
  await assert.rejects(ui.readHouseholdPeers(10),errorIs('ambiguous'));
  await page.evaluate(()=>{document.getElementById('members').hidden=true;document.getElementById('none').hidden=false;});
  assert.equal((await ui.readHouseholdPeers(10)).status,'empty');
  await page.evaluate(()=>{document.querySelector('input[maxlength="4"]').hidden=true;});
  await assert.rejects(ui.readIdentity(10),errorIs('unavailable'));
  await page.evaluate(()=>{const field=document.querySelector('input[maxlength="4"]');field.hidden=false;field.type='password';});
  await assert.rejects(ui.readIdentity(10),errorIs('unavailable'));
  assert.equal(await page.evaluate(()=>sessionStorage.saved),undefined);
  assert.ok(requests.every(([url,body])=>
    (url===base+'service/MetaQueryService'&&body.includes('|getMappedResults|')&&body.includes('|SELECT c.clientId'))||
    (url===base+'service/HouseholdService'&&body.includes('|getCurrentClientHouseholds|'))));
  assert.doesNotMatch(JSON.stringify(events),/private|Example|9274|Synthetic|wellsky/);
  assert.equal(restCalls.length,1);
  down=false;
  const count=requests.length;
  assert.equal((await rest.clients.list()).values[0].clientId,10);
  assert.equal(requests.length,count);
  assert.deepEqual(restCalls.map(([,method])=>method),['GET','GET']);
});
