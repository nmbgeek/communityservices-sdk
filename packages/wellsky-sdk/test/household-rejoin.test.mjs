import test from 'node:test';
import assert from 'node:assert/strict';
import {createInMemoryGwtMutationStore} from '@choiceapps/communityservices-sdk';
import {createHouseholds} from '@choiceapps/communityservices-sdk/browser';

const entered='2026-09-01T08:00:00Z';
const left='2026-09-20T09:00:00Z';
const added='2026-10-21T08:00:00Z';
const noon='2026-10-21T12:00:00Z';
const row=(clientId,dateJoined,dateLeft=null)=>({
 clientId,dateJoined,dateLeft,isActive:true,headofhouseholdStatus:clientId===11,
 headofhouseholdRelationship:clientId===11?'Self':'Son',
});
const input={key:'add-12-13',headClientId:11,householdId:42,
 members:[12,13].map(clientId=>({clientId,relationship:'Son',dateJoined:added}))};

function fixture(){
 const clients=[row(11,entered),row(12,entered,left)];
 const calls=[];
 const data={online:true};
 const api={tenant:'tenant-b',clients:{get:async({path})=>[{clientId:path.clientId,isActive:true}]},
  households:{
   get:async()=>{if(!data.online)throw Error('REST unavailable');return [{householdId:42,isActive:true,householdType:'Other',clients:structuredClone(clients)}];},
   update:async({body})=>{
    calls.push(['update',...body.householdClients.map(m=>m.clientId)]);
    for(const m of body.householdClients)clients.push(row(m.clientId,m.dateJoined));
   },
  }};
 const ui={confirmNoHouseholds:async()=>false,rejoinMember:async(member,beforeSave)=>{
  calls.push(['rejoin',member.clientId]);await beforeSave();clients.push(row(member.clientId,data.nativeJoinTime??noon));
  data.afterSave?.();
 }};
 const store=createInMemoryGwtMutationStore();
 return {clients,calls,api,ui,data,store,helper:createHouseholds({api,ui,store})};
}

test('a mixed addition preserves prior periods, reads back two intervals and repeats no write',async()=>{
 const f=fixture();
 const first=await f.helper.includeMembers(input);
 assert.equal(first.added,2);
 assert.equal(first.outcome,'verified');
 assert.deepEqual(f.clients[1],row(12,entered,left));
 assert.deepEqual((await f.helper.read(42)).members.filter(m=>m.clientId===12).map(m=>[m.dateJoined,m.dateEnded]),[
  [new Date(entered).toISOString(),new Date(left).toISOString()],[new Date(noon).toISOString(),null],
 ]);
 const retry=await f.helper.includeMembers({...input,members:[...input.members].reverse()});
 assert.deepEqual([retry.outcome,retry.added],['already-present',0]);
 assert.deepEqual(f.calls,[['rejoin',12],['update',13]]);
 // Preserve history on a verified retry as well as immediately after the write.
 f.clients[1].dateLeft='2026-09-18T09:00:00Z';
 await assert.rejects(f.helper.includeMembers(input),{code:'HOUSEHOLD_MEMBERSHIP_CHANGED'});
});

test('reconciles an interrupted native save before continuing a mixed batch',async()=>{
 const f=fixture();
 f.data.afterSave=()=>{f.data.online=false;};
 await assert.rejects(f.helper.includeMembers(input),/REST unavailable/);
 f.data.online=true;
 const resumed=await f.helper.includeMembers(input);
 assert.equal(resumed.added,1);
 assert.deepEqual(f.calls,[['rejoin',12],['update',13]]);
});

test('refuses to replay an unverifiable rejoin or proceed when any membership history was lost',async()=>{
 const f=fixture();
 f.data.afterSave=()=>f.clients.splice(1,1);
 for(let i=0;i<2;i++)await assert.rejects(f.helper.includeMembers(input),{code:'HOUSEHOLD_MEMBERSHIP_UNVERIFIED'});
 assert.deepEqual(f.calls,[['rejoin',12]]);
});

test('blocks an overlapping return or a deleted-only membership before a write',async()=>{
 for(const [change,code] of [[{dateLeft:noon},'HOUSEHOLD_REJOIN_HISTORY_REVIEW'],[{isActive:false},'HOUSEHOLD_DELETED_MEMBERSHIP']]){
  const f=fixture();
  Object.assign(f.clients[1],change);
  await assert.rejects(f.helper.includeMembers(input),{code});
  assert.equal(f.calls.length,0);
 }
});

test('only a native date-only return can cover an earlier Entry on its calendar day',async()=>{
 const f=fixture();
 f.clients.push(row(12,'2026-10-21T16:00:00Z'));
 await assert.rejects(f.helper.includeMembers(input),{code:'HOUSEHOLD_MEMBERSHIP_CHANGED'});
 f.clients[2].dateJoined=noon;
 assert.equal((await f.helper.includeMembers(input)).added,1);
 assert.deepEqual(f.calls,[['update',13]]);
});


test('the original native attempt reconciles Eastern noon and pins the observed interval for other keys',async()=>{
 const f=fixture();
 const winterDate='2026-11-30T09:00:00Z',winterNoon='2026-11-30T17:00:00Z';
 const batch={...input,members:input.members.map(m=>({...m,dateJoined:winterDate}))};
 f.data.nativeJoinTime=winterNoon;
 f.data.afterSave=()=>{f.data.online=false;};
 await assert.rejects(f.helper.includeMembers(batch),/REST unavailable/);
 f.data.online=true;
 const resumed=await f.helper.includeMembers(batch);
 assert.equal(resumed.added,1);
 assert.deepEqual(f.calls,[['rejoin',12],['update',13]]);
 assert.equal((await f.helper.includeMembers(batch)).outcome,'already-present');
 assert.equal((await f.helper.includeMembers({...batch,key:'another-check'})).outcome,'already-present');
 assert.equal(f.clients.filter(r=>r.clientId===12).length,2);
 assert.equal(f.clients.find(r=>r.clientId===13).dateJoined,new Date(winterDate).toISOString());
 f.clients.find(r=>r.clientId===12&&!r.dateLeft).dateJoined='2026-11-30T18:00:00Z';
 await assert.rejects(f.helper.includeMembers(batch),{code:'HOUSEHOLD_MEMBERSHIP_CHANGED'});
 assert.equal(f.calls.length,2);
});

test('a completed legacy receipt verifies the exact returning member history on same-key and new-key reads',async()=>{
 const requested='2026-11-30T09:00:00Z',native='2026-11-30T17:00:00Z';
 const batch={...input,members:input.members.map(m=>({...m,dateJoined:requested}))};
 const scope=JSON.stringify(['tenant-b','household-management']);
 for(const scenario of ['verified','attempted','other household','other member','changed history','ordinary addition']){
  const f=fixture();
  f.data.nativeJoinTime=native;
  await f.helper.includeMembers(batch);
  const [saved]=await f.store.read(scope);
  delete saved.rejoinedAt;
  delete saved.memberHistory;
  if(scenario==='attempted')saved.stage='attempted';
  if(scenario==='other household')saved.target.householdId=404;
  if(scenario==='other member')saved.finished=saved.finished.filter(id=>id!==12);
  if(scenario==='changed history')f.clients[1].dateLeft='2026-09-19T09:00:00Z';
  if(scenario==='ordinary addition'){
   // Legacy receipts for first-time members also have finished and a target.
   saved.target.members=saved.target.members.filter(m=>m.clientId!==12||!m.dateEnded);
   f.clients.splice(1,1);
  }
  await f.store.write(scope,[saved]);
  if(scenario==='verified'){
   assert.equal((await f.helper.includeMembers(batch)).outcome,'already-present');
   assert.equal((await f.helper.includeMembers({...batch,key:'later'})).outcome,'already-present');
  }else{
   await assert.rejects(f.helper.includeMembers(batch),{code:'HOUSEHOLD_MEMBERSHIP_CHANGED'});
  }
  assert.deepEqual(f.calls,[['rejoin',12],['update',13]]);
 }
});
