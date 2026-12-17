import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {createPlaywrightGwtSession,entryExitTypes} from '@choiceapps/communityservices-sdk/browser';
const tenant='synthetic',base=`https://wscs.wellsky.com/${tenant}/com.bowmansystems.sp5.core.ServicePoint/`;
function wire(rows){
 const strings=['com.bowmansystems.sp5.core.client.ui.MappedQueryResults/340212582','java.util.ArrayList/4159755760','java.util.HashMap/1797211028','java.lang.String/2004016611','java.lang.Integer/3438268394'];
 const text=s=>{strings.push(s);return strings.length;},tokens=[1,2,rows.length];
 for(const row of rows){tokens.push(3,Object.keys(row).length);for(const [k,v]of Object.entries(row)){tokens.push(4,text(k));tokens.push(...(v===null?[0]:typeof v==='number'?[5,v]:[4,text(v)]));}}
 tokens.push(0,0,5,rows.length);return '//OK'+JSON.stringify(tokens.reverse().concat([strings,0,7]));
}
function fixture({type='Standard',target=1,implicit=false,forceMethod,reviewPage,afterMemberCheck}={}){
 let providerId=99;
 const enrollmentId=target===1?10:11,dialogs=new Set(),boxes=[1,2].map(clientId=>({clientId,checked:true})),date={},calls=[];let handler,aborts=0,networkWrites=0;
 const request=method=>({url:()=>base+'service/ClientService',postData:()=>`7|0|9|${base}|POLICY|GenericService|${method}|${enrollmentId}|`,allHeaders:async()=>({'content-type':'text/x-gwt-rpc','x-gwt-module-base':base,'x-gwt-permutation':'PERM'})});
 const boxLocator=selector=>({count:async()=>implicit?0:boxes.length,nth:i=>({isEnabled:async()=>true,isChecked:async()=>boxes[i].checked,setChecked:async value=>{boxes[i].checked=value;await afterMemberCheck?.();},evaluate:async fn=>fn({parentElement:{id:`HouseholdsCheckboxTree.householdCheckbox.client-${boxes[i].clientId}`}})}),evaluateAll:async fn=>fn(implicit?[]:boxes.filter(b=>!selector.includes(':checked')||b.checked).map(b=>({id:`HouseholdsCheckboxTree.householdCheckbox.client-${b.clientId}`,parentElement:{id:`HouseholdsCheckboxTree.householdCheckbox.client-${b.clientId}`}})))});
 const locator=selector=>{
  if(selector.includes('HouseholdsCheckboxTree'))return boxLocator(selector);
  const id=selector.match(/id="([^"]+)"/)?.[1];
  return {count:async()=>Number(dialogs.has(id)),last(){return this;},waitFor:async()=>{},innerText:async()=>`Edit Project Start Data - (${target}) Add Interim Review - (${target})`,locator:child=>child==='xpath=ancestor::tr[1]'?{locator:()=>({count:async()=>1,click:async()=>dialogs.add('EntryExitReviewListPopup.btnExit')})}:{count:async()=>1,locator},click:async()=>{
   if(id===`ClientEntryExitTab.editEntry-imageLink_${enrollmentId}`)dialogs.add('EntryDataPopup.cancel-button');
   else if(id==='EntryExitReviewListPopup.addReviewButton')dialogs.add('ModifyReviewPopup.cancel-button');
   else if(id==='ModifyReviewPopup.saveAndContinue-button'){
    const selected=implicit?[target]:boxes.filter(b=>b.checked).map(b=>b.clientId);const method=forceMethod??(selected.length===1?'createEntryExitReview':'createEntryExitReviewWithHouseholdMembers');calls.push({method,selected});
    if(handler)await handler({request:()=>request(method),abort:async()=>{aborts++;},continue:async()=>{networkWrites++;}});else networkWrites++;
   }else dialogs.delete(id);
  }};
 };
 const formControl=label=>{
  if(reviewPage&&label.startsWith('Review Date '))return reviewPage.getByLabel(label,{exact:true});
  const choices=label==='Review Date AM/PM'?['AM','PM']:Array.from({length:60},(_,i)=>String(i));
  return {
   inputValue:async()=>date[label]??'',
   fill:async value=>{date[label]=value;},
   press:async()=>{},
   evaluate:async read=>read({options:choices.map(label=>({label})),selectedOptions:[{label:date[label]}]}),
   selectOption:async option=>{date[label]=option.label;if(label==='Interim Review Type')for(const box of boxes)box.checked=true;},
  };
 };
 const page={setDefaultTimeout(){},url:()=>base+'index.html',locator,waitForFunction:async()=>{},getByText:q=>q instanceof RegExp?{isVisible:async()=>true}:{isVisible:async()=>false},getByRole:()=>({click:async()=>{}}),waitForResponse:async()=>({status:()=>200,text:async()=>'//OK[]',request:()=>request('getEntryExit')}),getByLabel:formControl,evaluate:async(fn,arg)=>{
  if(typeof arg==='string')return reviewPage?reviewPage.evaluate(fn,arg):fn(arg);
  const q=arg.body;let rows=[];
  if(q.includes('e.typeEntryExit.name AS enrollmentType'))rows=[{clientId:target,enrollmentId,providerId,enrollmentType:type,projectStartDate:'2026-11-01T16:00:00Z',householdId:30,groupId:10}];
  else if(q.includes('e.exitDate AS projectExitDate'))rows=[1,2].map(clientId=>({clientId,enrollmentId:clientId===1?10:11,projectExitDate:implicit&&clientId!==target?'2026-11-09T16:00:00Z':null,destination:null,destinationCode:null,reasonForLeaving:null,reasonForLeavingCode:null,exitSubgroupId:null}));
  else if(q.includes('e.groupId ='))rows=[{clientId:1,enrollmentId:10},{clientId:2,enrollmentId:11}];
  return {status:200,body:wire(rows)};
 },route:async(_,fn)=>{handler=fn;},unroute:async(_,fn)=>{assert.equal(handler,fn);handler=undefined;}};
 return {dialogs,setProvider:value=>{providerId=value;},reader:createPlaywrightGwtSession({page,tenant,moduleBaseUrl:base}),target:{clientId:target,enrollmentId},calls,get aborts(){return aborts;},get networkWrites(){return networkWrites;}};
}
for(const type of entryExitTypes)for(const target of [1,2])test(`${type}: one selected ${target===1?'head':'member'} captures single-review RPC with zero network writes`,async()=>{
 const f=fixture({type,target}),snapshot=await f.reader.readEnrollment(f.target),intent={kind:'create-interim-update',...f.target,clientIds:[target],reviewDate:'2026-11-11T16:00:00Z'};
 const prepared=await f.reader.prepare(intent,snapshot);assert.match(prepared.body,/\|createEntryExitReview\|/);assert.deepEqual(f.calls[0].selected,[target]);assert.equal(f.aborts,1);assert.equal(f.networkWrites,0);
});
test('an implicit sole selected member works even when the enrollment retains exited cohort members',async()=>{
 const f=fixture({implicit:true}),s=await f.reader.readEnrollment(f.target);await f.reader.prepare({kind:'create-interim-update',...f.target,clientIds:[1],reviewDate:'2026-11-11T16:00:00Z'},s);assert.equal(f.aborts,1);assert.equal(f.networkWrites,0);
});
test('group RPC remains valid for a single selection; single RPC is refused for multiple selections',async()=>{
 const f=fixture({forceMethod:'createEntryExitReviewWithHouseholdMembers'}),s=await f.reader.readEnrollment(f.target);await f.reader.prepare({kind:'create-interim-update',...f.target,clientIds:[1],reviewDate:'2026-11-11T16:00:00Z'},s);assert.equal(f.networkWrites,0);
 const g=fixture({forceMethod:'createEntryExitReview'}),gs=await g.reader.readEnrollment(g.target);await assert.rejects(g.reader.prepare({kind:'create-interim-update',...g.target,clientIds:[1,2],reviewDate:'2026-11-11T16:00:00Z'},gs),/Expected mutation/);assert.equal(g.aborts,1);assert.equal(g.networkWrites,0);
});

async function reviewDatePage(t){
 const browser=await chromium.launch({executablePath:process.env.WELLSKY_TEST_CHROME,headless:true});
 t.after(()=>browser.close());
 const page=await browser.newPage({timezoneId:'America/New_York'});
 await page.setContent(`
  <input aria-label="Review Date Month" value="12">
  <input aria-label="Review Date Day" value="31">
  <input aria-label="Review Date Year" value="2027">
  <select aria-label="Review Date Hour"><option value="0">12</option><option value="8">8</option><option value="9">09</option></select>
  <select aria-label="Review Date Minute"><option value="0">00</option><option value="7">07</option></select>
  <select aria-label="Review Date Second"><option value="0">00</option><option value="5">5</option></select>
  <select aria-label="Review Date AM/PM"><option value="0">AM</option><option value="1">PM</option></select>
  <script>
   // The training page returns option elements even when Array.from receives a label mapper.
   const arrayFrom=Array.from;
   Array.from=function(items,...args){
    if(items instanceof HTMLOptionsCollection)return arrayFrom.call(this,items);
    return arrayFrom.call(this,items,...args);
   };
   const [month,day,year]=document.querySelectorAll('input');
   for(const field of [month,day,year])field.addEventListener('change',()=>{
    field.value=String(Number(field.value));
    const lastDay=new Date(Number(year.value),Number(month.value),0).getDate();
    if(Number(day.value)>lastDay)day.value=String(lastDay);
   });
  </script>`);
 return page;
}
for(const {clientIds,instant,date,hour,method} of [
 {clientIds:[1],instant:'2027-03-10T01:07:05Z',date:['3','9','2027'],hour:'8',method:'createEntryExitReview'},
 {clientIds:[1,2],instant:'2028-03-01T02:07:05Z',date:['2','29','2028'],hour:'09',method:'createEntryExitReviewWithHouseholdMembers'},
]){
 test(`round-trips the displayed review instant before capture for ${clientIds.length} participant(s)`,{skip:!process.env.WELLSKY_TEST_CHROME},async t=>{
  const page=await reviewDatePage(t);
  const f=fixture({implicit:clientIds.length===1,reviewPage:page});
  const snapshot=await f.reader.readEnrollment(f.target);
  await f.reader.prepare({kind:'create-interim-update',...f.target,clientIds,reviewDate:instant},snapshot);
  assert.deepEqual(f.calls,[{method,selected:clientIds}]);
  assert.equal(f.aborts,1);assert.equal(f.networkWrites,0);
  assert.deepEqual(await page.locator('input').evaluateAll(es=>es.map(e=>e.value)),date);
  assert.deepEqual(await page.locator('select').evaluateAll(es=>es.map(e=>e.selectedOptions[0].label)),[hour,'07','5','PM']);
 });
}
test('changed review time after household selection blocks save before capture',{skip:!process.env.WELLSKY_TEST_CHROME},async t=>{
 const page=await reviewDatePage(t);
 const f=fixture({reviewPage:page,afterMemberCheck:()=>page.getByLabel('Review Date AM/PM').selectOption({label:'AM'})});
 const snapshot=await f.reader.readEnrollment(f.target);
 await assert.rejects(f.reader.prepare({kind:'create-interim-update',...f.target,clientIds:[1,2],reviewDate:'2027-03-10T02:07:05Z'},snapshot),/Review date mismatch \(AM\/PM\)/);
 assert.equal(f.calls.length,0);assert.equal(f.networkWrites,0);
});

test('ambiguous numeric time options block review preparation',{skip:!process.env.WELLSKY_TEST_CHROME},async t=>{
 const page=await reviewDatePage(t);
 await page.getByLabel('Review Date Hour').evaluate(el=>el.add(new Option('9','alternative')));
 await page.getByLabel('Review Date Second').evaluate(el=>{el.options[1].label='05';});
 const f=fixture({implicit:true,reviewPage:page}),snapshot=await f.reader.readEnrollment(f.target);
 await assert.rejects(f.reader.prepare({kind:'create-interim-update',...f.target,clientIds:[1],reviewDate:'2027-03-10T02:07:05Z'},snapshot),/Review date option missing or ambiguous \(Hour\)/);
 assert.equal(f.calls.length,0);assert.equal(f.networkWrites,0);
});

test('fresh identity read leaves the Entry editor open and requires a matching full read',async()=>{
 const f=fixture(),read=()=>f.reader.readEnrollmentIdentity(f.target);
 await assert.rejects(read(),/full read/);
 await f.reader.readEnrollment(f.target);
 f.dialogs.add('EntryExitAssessment.btnExit-button');
 await assert.rejects(f.reader.readEnrollmentIdentity({...f.target,clientId:2}),/full read/);
 await assert.rejects(f.reader.readEnrollmentIdentity({...f.target,enrollmentId:11}),/full read/);
 assert.deepEqual(await read(),{...f.target,tenant,providerId:99,enrollmentType:'Standard'});
 f.setProvider(103);
 assert.equal((await read()).providerId,103);
 f.setProvider(0);
 await assert.rejects(read(),/context incomplete/);
 f.setProvider(99);
 assert.ok(f.dialogs.has('EntryExitAssessment.btnExit-button'));
 assert.equal(f.networkWrites,0);
 await f.reader.readEnrollment(f.target);
 assert.equal(f.dialogs.size,0);
});
