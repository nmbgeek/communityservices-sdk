import {createHash,randomUUID} from 'node:crypto';
import {GwtEnrollmentHelpers} from '../dist/esm/index.js';
import {decodeMappedResponse} from './gwt-mapped.mjs';
import {decodeRaceDemographics} from './gwt-race.mjs';

import {withPageLock} from './page-lock.mjs';
import {sessionGeneration} from './session-authentication.mjs';
import {resolveUiConnection} from './connection.mjs';
import {buildMappedRequest,buildServiceRpcRequest,decodeGwtHouseholdClientIds,getSessionWire,postGwtBatch,postGwtRpc} from './gwt-wire.mjs';
import {buildAddHouseholdMembersRpc,buildCreateInterimUpdateRpc,GwtDtoUnsupportedError} from './gwt-dto.mjs';
import {validateStoredExitDetails} from './exit-details.mjs';
const rpcInterface='com.bowmansystems.sp5.core.client.services.GenericService';
const id=n=>{if(!Number.isSafeInteger(n)||n<=0)throw Error('Positive integer ID required');return n;};
const literal=value=>{if(Number.isSafeInteger(value))return String(value);if(typeof value==='string'&&/^[a-zA-Z0-9_-]+$/.test(value))return `'${value}'`;throw Error('Unsupported group identifier');};
const digest=value=>createHash('sha256').update(value).digest('hex');
const control=(page,value)=>page.locator(`[id="${value}"]:visible`);

/** Own the supplied page exclusively. Keep the browser context alive; managed sessions reauthenticate only between operations.
 * UI selectors and wire signatures are experimental and fail closed when the application changes. */
export function createPlaywrightEnrollmentHelpers({page,store,tenant,moduleBaseUrl}) {
  const session=createPlaywrightGwtSession({page,tenant,moduleBaseUrl});
  // The durable store serializes enrollment writers across processes. This lock additionally
  // serializes the ENTIRE operation across all helper instances sharing one browser page.
  const lockedStore={read:scope=>store.read(scope),write:(scope,records)=>store.write(scope,records),withLock:(scope,work)=>withPageLock(page,()=>store.withLock(scope,work))};
  return new GwtEnrollmentHelpers({tenant,moduleBaseUrl,session,store:lockedStore,maxPayloadAgeMs:60000});
}

/** Low-level adapter. Prefer the factory above, which also locks the page. */
export function createPlaywrightGwtSession({page,tenant,moduleBaseUrl}) {
  const base=new URL(moduleBaseUrl);
  if(base.protocol!=='https:'||base.username||base.password||base.search||base.hash||!/^\w[\w-]*$/.test(tenant)||base.pathname!==`/${tenant}/com.bowmansystems.sp5.core.ServicePoint/`)throw Error('Invalid GWT module URL');
  page.setDefaultTimeout(30000);
  const endpoint=moduleBaseUrl+'service/ClientService';
  let sessionId=randomUUID(),generation=sessionGeneration(page),wire,pending;
  const checkGeneration=()=>{
    const current=sessionGeneration(page);
    if(current!==generation){generation=current;sessionId=randomUUID();wire=undefined;pending=undefined;}
  };
  const ready=()=>page.waitForFunction(()=>!document.body.innerText.includes('Processing...')&&!document.body.innerText.includes('Loading...'),null,{timeout:30000});
  const guard=async()=>{
    checkGeneration();
    const u=new URL(page.url());if(u.origin!==base.origin||u.pathname!==base.pathname+'index.html'||await control(page,'formfield-password').count())throw Error('Authenticated page unavailable');
  };
  const dialogButtons=['BackDateSystemDatePopup.useSysDateBtn','AddAdditionalHouseholdMembersPopup.cancelBtn','ModifyReviewPopup.cancel-button','EntryDataPopup.cancel-button','ExitDataPopup.cancel-button','EntryExitReviewClientCountPopup.btnExit','EntryExitClientCountPopup.btnExit','EntryExitAssessment.btnExit-button','EntryExitReviewListPopup.btnExit'];
  const closeDialogs=async()=>{
    const fast=Boolean(getSessionWire(page,moduleBaseUrl));
    for(let i=0;i<12;i++){
      if(fast){
        const visibleName=await page.evaluate(names=>{
          for(const name of names){
            const els=document.querySelectorAll(`[id="${CSS.escape(name)}"]`);
            for(const el of els){if(el.getClientRects().length>0&&getComputedStyle(el).visibility!=='hidden')return name;}
          }
          return null;
        },dialogButtons);
        if(!visibleName)return;
        await control(page,visibleName).last().click();await ready();
        continue;
      }
      let closed=false;
      for(const name of dialogButtons){
        const c=control(page,name);if(await c.count()){await c.last().click();await ready();closed=true;break;}
      }
      if(!closed)return;
    }
    throw Error('Could not close enrollment dialogs');
  };
  const openClient=async(clientId)=>{
    id(clientId);await guard();await closeDialogs();
    const clientHeading=page.getByText(new RegExp(`^Client - \\(${clientId}\\)`));
    if(!await clientHeading.isVisible()){
      const switcher=page.locator('select:visible').filter({has:page.locator(`option[value="${clientId}"]`)});
      if(await switcher.count()===1&&await control(page,'ClientMainView.householdSubmitButton').isVisible()){
        await switcher.selectOption(String(clientId));await control(page,'ClientMainView.householdSubmitButton').click();
      }else{
        // A hash alone is not proof that GWT switched the displayed client.
        if(new URL(page.url()).hash===`#loadClient;clientId=${clientId}`)throw Error('Client navigation did not load the requested client');
        await page.goto(moduleBaseUrl+`index.html#loadClient;clientId=${clientId}`);
      }
      await clientHeading.waitFor();await ready();
    }
    // Loading a client can open the date-context popup after the initial cleanup.
    await closeDialogs();
    await page.getByRole('tab',{name:'Summary',exact:true}).click();await ready();
    await page.getByRole('tab',{name:'Entry / Exit',exact:true}).click();await ready();
  };
  const openTarget=async(target)=>{
    id(target.enrollmentId);await openClient(target.clientId);
    const edit=control(page,`ClientEntryExitTab.editEntry-imageLink_${target.enrollmentId}`);
    await edit.waitFor();
    const response=page.waitForResponse(r=>r.url()===endpoint&&r.request().postData()?.includes('|getEntryExit|')&&r.request().postData()?.endsWith(`|${target.enrollmentId}|`));
    await edit.click();const r=await response,body=await r.text();
    if(r.status()!==200||!body.startsWith('//OK['))throw Error('Entry read failed');
    const request=r.request(),tokens=request.postData().split('|'),headers=await request.allHeaders();
    wire={policy:tokens[4],headers:Object.fromEntries(['content-type','x-gwt-module-base','x-gwt-permutation'].map(k=>[k,headers[k]]))};
    await control(page,'EntryDataPopup.cancel-button').waitFor();await ready();
    if(!(await page.locator('body').innerText()).includes(`Edit Project Start Data - (${target.clientId})`))throw Error('Entry client mismatch');
    return body;
  };
  const post=async request=>{
    await guard();
    return page.evaluate(async({url,headers,body})=>{
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),30000);
      try{const r=await fetch(url,{method:'POST',headers,body,credentials:'same-origin',redirect:'error',signal:controller.signal});return {status:r.status,body:await r.text()};}finally{clearTimeout(timer);}
    },request);
  };
  const mapped=async(query,limit=1001)=>{
    if(!wire||!/^SELECT /.test(query)||/[|\\\r\n]/.test(query))throw Error('Invalid mapped read');
    const strings=[moduleBaseUrl,wire.policy,rpcInterface,'getMappedResults','java.lang.String/2004016611','java.util.HashMap/1797211028','I','Z',query+` LIMIT ${limit},0`];
    const body=['7','0',strings.length,...strings,1,2,3,4,5,5,6,7,7,8,9,0,0,limit,1,''].join('|');
    const response=await post({url:moduleBaseUrl+'service/MetaQueryService',headers:wire.headers,body});if(response.status!==200)throw Error('Mapped read failed');
    const data=decodeMappedResponse(response.body);if(data.total!==data.rows.length||data.total>1000)throw Error('Incomplete enrollment list');return data.rows;
  };
  const householdIds=async target=>{
    const link=page.getByText('Include Additional Household Members',{exact:true});
    if(await link.isVisible()){
      await link.click();await control(page,'AddAdditionalHouseholdMembersPopup.saveBtn').waitFor();await ready();
    }
    const ids=await page.locator('[id^="HouseholdsCheckboxTree.householdCheckbox."]:visible').evaluateAll(es=>es.map(e=>Number(e.id.match(/\.client-(\d+)$/)?.[1])));
    if(ids.some(n=>!Number.isSafeInteger(n)||n<=0))throw Error('Invalid household tree');
    await closeDialogs();return [...new Set([target.clientId,...ids])].sort((a,b)=>a-b);
  };
  const openReadContext=async clientId=>{
    id(clientId);await guard();
    const cached=getSessionWire(page,moduleBaseUrl);
    if(cached){wire=cached;return;}
    wire=undefined;let captured;
    const listener=request=>{
      if(request.url()===moduleBaseUrl+'service/MetaQueryService'&&request.postData()?.startsWith('7|0|')){
        const policy=request.postData().split('|')[4];
        captured=request.allHeaders().then(headers=>({policy,headers:Object.fromEntries(['content-type','x-gwt-module-base','x-gwt-permutation'].map(k=>[k,headers[k]]))}));
      }
    };
    page.on('request',listener);
    try{await openClient(clientId);wire=await captured;}finally{page.off('request',listener);}
    if(!wire?.policy||Object.values(wire.headers).some(v=>!v))throw Error('Fresh enrollment list context unavailable');
  };
  const listEnrollments=async({clientId})=>{
    await openReadContext(clientId);
    const rows=await mapped(`SELECT e.entryExitId AS enrollmentId, e.clientId AS clientId, e.entryDate AS projectStartDate, e.exitDate AS projectExitDate, e.providerId AS enrollmentProvider, e.typeEntryExit.name AS type, e.groupId AS groupId, e.householdId AS householdId FROM SpEntryExit AS e WHERE e.active = TRUE AND e.client.active = TRUE AND e.clientId = ${clientId} ORDER BY e.entryExitId`);
    const ids=new Set();
    for(const row of rows){
      if(!Number.isSafeInteger(row.enrollmentId)||row.enrollmentId<=0||row.clientId!==clientId||!Number.isSafeInteger(row.enrollmentProvider)||row.enrollmentProvider<=0||typeof row.type!=='string'||!row.type.trim()||typeof row.projectStartDate!=='string'||!Number.isFinite(Date.parse(row.projectStartDate))||row.projectExitDate!==null&&(typeof row.projectExitDate!=='string'||!Number.isFinite(Date.parse(row.projectExitDate)))||ids.has(row.enrollmentId))throw Error('Invalid enrollment list');
      ids.add(row.enrollmentId);
      if(row.householdId!==null&&(!Number.isSafeInteger(row.householdId)||row.householdId<=0))throw Error('Invalid enrollment household ID');
      if(row.groupId!==null){if(typeof row.groupId==='number'&&row.groupId<=0)throw Error('Invalid enrollment group');literal(row.groupId);}
    }
    return {source:'gwt-rpc',tenant,clientId,count:rows.length,values:rows.map(row=>({...row,isActive:true,grouped:row.groupId!==null}))};
  };
  const readRaceEthnicity=async({clientId,questionId})=>{
    id(clientId);id(questionId);await openReadContext(clientId);
    const strings=[moduleBaseUrl,wire.policy,rpcInterface,'getBasicClientDemographicInfo','I'];
    const body=['7','0',strings.length,...strings,1,2,3,4,1,5,clientId,''].join('|');
    const response=await post({url:moduleBaseUrl+'service/ClientService',headers:wire.headers,body});
    if(response.status!==200)throw Error('Race and Ethnicity demographic read failed');
    const row=decodeRaceDemographics(response.body);
    if(row&&(row.clientId!==clientId||row.questionId!==questionId||!row.active))throw Error('Race and Ethnicity demographic identity mismatch');
    return {source:'gwt-rpc',tenant,clientId,questionId,answers:row?[{answerId:row.answerId,clientId,questionId,effectiveDate:row.effectiveDate,optionId:row.optionId,categoryText:row.categoryText}]:[]};
  };
  const readPicklistOptions=async({clientId,optionIds})=>{
    id(clientId);if(!Array.isArray(optionIds)||optionIds.length>10000)throw Error('Invalid picklist option IDs');
    const ids=[...new Set(optionIds.map(id))].sort((a,b)=>a-b),values=[];
    if(ids.length)await openReadContext(clientId);
    const chunks=[];
    for(let offset=0;offset<ids.length;offset+=200)chunks.push(ids.slice(offset,offset+200));
    if(chunks.length>1&&getSessionWire(page,moduleBaseUrl)){
      const responses=await postGwtBatch(page,chunks.map(chunk=>buildMappedRequest(moduleBaseUrl,wire,`SELECT v.picklistValueId AS optionId, v.picklistId AS picklistId, v.name AS name, v.code AS code FROM SpPicklistValue AS v WHERE v.picklistValueId IN (${chunk.join(',')}) ORDER BY v.picklistValueId`,200)));
      for(let i=0;i<chunks.length;i++){
        const chunk=chunks[i],response=responses[i];
        if(response.status!==200)throw Error('Mapped read failed');
        const data=decodeMappedResponse(response.body);if(data.total!==data.rows.length||data.total>200)throw Error('Incomplete picklist option catalog');
        const rows=data.rows;
        if(rows.length!==chunk.length||new Set(rows.map(r=>r.optionId)).size!==chunk.length||rows.some(r=>!chunk.includes(r.optionId)||!Number.isSafeInteger(r.picklistId)||r.picklistId<=0||typeof r.name!=='string'||!r.name.trim()||r.code!==null&&typeof r.code!=='string'))throw Error('Incomplete picklist option catalog');
        values.push(...rows);
      }
    }else{
      for(const chunk of chunks){
        const rows=await mapped(`SELECT v.picklistValueId AS optionId, v.picklistId AS picklistId, v.name AS name, v.code AS code FROM SpPicklistValue AS v WHERE v.picklistValueId IN (${chunk.join(',')}) ORDER BY v.picklistValueId`,200);
        if(rows.length!==chunk.length||new Set(rows.map(r=>r.optionId)).size!==chunk.length||rows.some(r=>!chunk.includes(r.optionId)||!Number.isSafeInteger(r.picklistId)||r.picklistId<=0||typeof r.name!=='string'||!r.name.trim()||r.code!==null&&typeof r.code!=='string'))throw Error('Incomplete picklist option catalog');
        values.push(...rows);
      }
    }
    return {source:'gwt-rpc',tenant,clientId,count:values.length,values};
  };
  // Only the wire context of a completed full read can support an in-editor check.
  let lastEnrollment;
  const decodeMapped=(response,limit=1001)=>{
    if(response.status!==200)throw Error('Mapped read failed');
    const data=decodeMappedResponse(response.body);
    if(data.total!==data.rows.length||data.total>limit-1)throw Error('Incomplete enrollment list');
    return data.rows;
  };
  const validateEntryRow=(entries,target)=>{
    if(entries.length!==1)throw Error('Enrollment missing');const entry=entries[0];
    if(entry.enrollmentId!==target.enrollmentId||entry.clientId!==target.clientId||!Number.isSafeInteger(entry.providerId)||entry.providerId<=0||typeof entry.enrollmentType!=='string'||!entry.enrollmentType.trim())throw Error('Enrollment context incomplete');
    if(entry.householdId!==null&&(!Number.isSafeInteger(entry.householdId)||entry.householdId<=0))throw Error('Invalid enrollment household ID');
    return entry;
  };
  const readEntry=async target=>validateEntryRow(await mapped(`SELECT e.entryExitId AS enrollmentId, e.clientId AS clientId, e.entryDate AS projectStartDate, e.groupId AS groupId, e.householdId AS householdId, e.providerId AS providerId, e.typeEntryExit.name AS enrollmentType FROM SpEntryExit AS e WHERE e.active = TRUE AND e.entryExitId = ${id(target.enrollmentId)} AND e.clientId = ${id(target.clientId)}`),target);
  const readEnrollmentIdentity=async({clientId,enrollmentId})=>{
    await guard();
    const prior=lastEnrollment;
    if(!wire||prior?.wire!==wire||prior.clientId!==clientId||prior.enrollmentId!==enrollmentId)
      throw Error('A full read of the same enrollment is required');
    const {providerId,enrollmentType}=await readEntry({clientId,enrollmentId});
    await guard();
    if(lastEnrollment!==prior||wire!==prior.wire)throw Error('Enrollment context changed');
    return {tenant,clientId,enrollmentId,providerId,enrollmentType};
  };
  const readEnrollmentFast=async(target,sessionWire)=>{
    id(target.clientId);id(target.enrollmentId);
    await guard();await closeDialogs();
    wire=sessionWire;
    const entryQuery=`SELECT e.entryExitId AS enrollmentId, e.clientId AS clientId, e.entryDate AS projectStartDate, e.groupId AS groupId, e.householdId AS householdId, e.providerId AS providerId, e.typeEntryExit.name AS enrollmentType FROM SpEntryExit AS e WHERE e.active = TRUE AND e.entryExitId = ${id(target.enrollmentId)} AND e.clientId = ${id(target.clientId)}`;
    const reviewsQuery=`SELECT r.entryExitReviewId AS reviewId, r.subgroupId AS subgroupId, r.reviewDate AS reviewDate, r.reviewType.name AS type FROM SpEntryExitReview AS r WHERE r.active = TRUE AND r.entryExitId = ${id(target.enrollmentId)} AND r.pointInTimeType.code = 'EEPOINTINTIME_INTERIM'`;
    const [modelRes,hhRes,entryRes,reviewRes]=await postGwtBatch(page,[
      buildServiceRpcRequest(moduleBaseUrl,wire,'ClientService','getEntryExit',['I'],[target.enrollmentId]),
      buildServiceRpcRequest(moduleBaseUrl,wire,'HouseholdService','getCurrentClientHouseholds',['I','Z'],[target.clientId,1]),
      buildMappedRequest(moduleBaseUrl,wire,entryQuery),
      buildMappedRequest(moduleBaseUrl,wire,reviewsQuery),
    ]);
    if(modelRes.status!==200||!modelRes.body.startsWith('//OK['))throw Error('Entry read failed');
    if(hhRes.status!==200||!hhRes.body.startsWith('//OK['))throw Error('Household read failed');
    const model=modelRes.body;
    const {clientIds:householdClientIds}=decodeGwtHouseholdClientIds(hhRes.body,target.clientId);
    const entry=validateEntryRow(decodeMapped(entryRes),target);
    const reviewRows=decodeMapped(reviewRes);
    const groupFilter=entry.groupId===null?`e.entryExitId = ${id(target.enrollmentId)}`:`e.groupId = ${literal(entry.groupId)}`;
    const exitsQuery=`SELECT e.entryExitId AS enrollmentId, e.clientId AS clientId, e.exitDate AS projectExitDate, e.destinationValue.name AS destination, e.destinationValue.code AS destinationCode, e.destinationOther AS destinationOther, e.reasonLeavingValue.name AS reasonForLeaving, e.reasonLeavingValue.code AS reasonForLeavingCode, e.reasonLeavingOther AS reasonForLeavingOther, e.rentalSubsidyType.name AS rentalSubsidyType, e.subsidyValue.name AS legacySubsidy, e.exitSubgroupId AS exitSubgroupId FROM SpEntryExit AS e WHERE e.active = TRUE AND e.client.active = TRUE AND ${groupFilter}`;
    const reviewSubgroups=[...new Set(reviewRows.map(r=>r.subgroupId).filter(v=>v!==null))];
    const batch2=[buildMappedRequest(moduleBaseUrl,wire,exitsQuery)];
    if(reviewSubgroups.length){
      batch2.push(buildMappedRequest(moduleBaseUrl,wire,`SELECT r.subgroupId AS subgroupId, r.entryExit.clientId AS clientId FROM SpEntryExitReview AS r WHERE r.active = TRUE AND r.entryExit.active = TRUE AND r.entryExit.client.active = TRUE AND r.subgroupId IN (${reviewSubgroups.map(literal).join(',')})`));
    }
    const batch2Res=await postGwtBatch(page,batch2);
    const exitRows=decodeMapped(batch2Res[0]);
    const members=exitRows.map(r=>({clientId:r.clientId,enrollmentId:r.enrollmentId})).sort((a,b)=>a.clientId-b.clientId);
    if(!members.length||new Set(exitRows.map(r=>r.enrollmentId)).size!==exitRows.length||!members.some(m=>m.clientId===target.clientId&&m.enrollmentId===target.enrollmentId))throw Error('Enrollment exit list incomplete');
    const exitSubgroups=[...new Set(exitRows.map(r=>r.exitSubgroupId).filter(v=>v!==null))];
    const exitGroups=new Map();
    if(exitSubgroups.length){
      const egRes=await postGwtRpc(page,buildMappedRequest(moduleBaseUrl,wire,`SELECT e.exitSubgroupId AS exitSubgroupId, e.clientId AS clientId, e.entryExitId AS enrollmentId FROM SpEntryExit AS e WHERE e.active = TRUE AND e.client.active = TRUE AND e.exitSubgroupId IN (${exitSubgroups.map(literal).join(',')})`));
      for(const row of decodeMapped(egRes)){
        if(!exitGroups.has(row.exitSubgroupId))exitGroups.set(row.exitSubgroupId,[]);
        exitGroups.get(row.exitSubgroupId).push({clientId:row.clientId,enrollmentId:row.enrollmentId});
      }
    }
    const exits=[];
    for(const raw of exitRows){
      const {destinationOther,reasonForLeavingOther,rentalSubsidyType,legacySubsidy,...row}=raw;
      if(row.projectExitDate!==null&&(typeof row.projectExitDate!=='string'||!Number.isFinite(Date.parse(row.projectExitDate))))throw Error('Enrollment exit date invalid');
      for(const field of ['destination','destinationCode','reasonForLeaving','reasonForLeavingCode'])if(row[field]!==null&&(typeof row[field]!=='string'||!row[field]))throw Error('Enrollment exit value invalid');
      if(row.exitSubgroupId!==null&&(typeof row.exitSubgroupId!=='string'||!row.exitSubgroupId))throw Error('Enrollment exit subgroup invalid');
      let group=[{clientId:row.clientId,enrollmentId:row.enrollmentId}];
      if(row.exitSubgroupId!==null){
        group=exitGroups.get(row.exitSubgroupId)??[];
        if(!group.some(m=>m.clientId===row.clientId&&m.enrollmentId===row.enrollmentId)||new Set(group.map(m=>m.clientId)).size!==group.length||new Set(group.map(m=>m.enrollmentId)).size!==group.length)throw Error('Enrollment exit subgroup incomplete');
      }
      let exitDetails;
      if(row.projectExitDate!==null){
        try{exitDetails=validateStoredExitDetails({destination:row.destination,destinationOther,reasonForLeaving:row.reasonForLeaving,reasonForLeavingOther,rentalSubsidyType,legacySubsidy});}
        catch{/* Leave unset so callers checking exit details fall back to exitUi.readExitDetails. */}
      }
      exits.push({...row,...(exitDetails?{exitDetails}:{}),clientIds:group.map(m=>id(m.clientId)).sort((a,b)=>a-b),enrollmentIds:group.map(m=>id(m.enrollmentId)).sort((a,b)=>a-b)});
    }
    exits.sort((a,b)=>a.clientId-b.clientId);
    const reviewClientsBySubgroup=new Map();
    if(reviewSubgroups.length){
      for(const row of decodeMapped(batch2Res[1])){
        if(!reviewClientsBySubgroup.has(row.subgroupId))reviewClientsBySubgroup.set(row.subgroupId,[]);
        reviewClientsBySubgroup.get(row.subgroupId).push(row.clientId);
      }
    }
    const reviews=reviewRows.map(row=>{
      const clients=row.subgroupId===null?[target.clientId]:(reviewClientsBySubgroup.get(row.subgroupId)??[]);
      return {reviewId:row.reviewId,type:row.type,reviewDate:row.reviewDate,clientIds:[...clients].sort((a,b)=>a-b)};
    });
    reviews.sort((a,b)=>a.reviewId-b.reviewId);
    const data={source:'gwt-rpc',tenant,sessionId,...target,projectStartDate:entry.projectStartDate,providerId:entry.providerId,enrollmentType:entry.enrollmentType,groupId:entry.groupId,grouped:entry.groupId!==null,householdId:entry.householdId,householdClientIds,members,exits,reviews};
    lastEnrollment={wire,clientId:target.clientId,enrollmentId:target.enrollmentId};
    return {...data,revision:digest(model+JSON.stringify({...data,sessionId:undefined}))};
  };
  const readEnrollment=async target=>{
    lastEnrollment=undefined;
    const sessionWire=getSessionWire(page,moduleBaseUrl);
    if(sessionWire)return readEnrollmentFast(target,sessionWire);
    const model=await openTarget(target),householdClientIds=await householdIds(target);
    const entry=await readEntry(target);
    const members=entry.groupId===null?[{clientId:target.clientId,enrollmentId:target.enrollmentId}]:await mapped(`SELECT e.entryExitId AS enrollmentId, e.clientId AS clientId FROM SpEntryExit AS e WHERE e.active = TRUE AND e.client.active = TRUE AND e.groupId = ${literal(entry.groupId)}`);
    members.sort((a,b)=>a.clientId-b.clientId);
    const exitRows=await mapped(`SELECT e.entryExitId AS enrollmentId, e.clientId AS clientId, e.exitDate AS projectExitDate, e.destinationValue.name AS destination, e.destinationValue.code AS destinationCode, e.reasonLeavingValue.name AS reasonForLeaving, e.reasonLeavingValue.code AS reasonForLeavingCode, e.exitSubgroupId AS exitSubgroupId FROM SpEntryExit AS e WHERE e.active = TRUE AND e.client.active = TRUE AND ${entry.groupId===null?`e.entryExitId = ${id(target.enrollmentId)}`:`e.groupId = ${literal(entry.groupId)}`}`);
    if(exitRows.length!==members.length||new Set(exitRows.map(r=>r.enrollmentId)).size!==exitRows.length||exitRows.some(r=>!members.some(m=>m.clientId===r.clientId&&m.enrollmentId===r.enrollmentId)))throw Error('Enrollment exit list incomplete');
    const exitGroups=new Map(),exits=[];
    for(const row of exitRows){
      if(row.projectExitDate!==null&&(typeof row.projectExitDate!=='string'||!Number.isFinite(Date.parse(row.projectExitDate))))throw Error('Enrollment exit date invalid');
      for(const field of ['destination','destinationCode','reasonForLeaving','reasonForLeavingCode'])if(row[field]!==null&&(typeof row[field]!=='string'||!row[field]))throw Error('Enrollment exit value invalid');
      if(row.exitSubgroupId!==null&&(typeof row.exitSubgroupId!=='string'||!row.exitSubgroupId))throw Error('Enrollment exit subgroup invalid');
      let group=[{clientId:row.clientId,enrollmentId:row.enrollmentId}];
      if(row.exitSubgroupId!==null){
        if(!exitGroups.has(row.exitSubgroupId))exitGroups.set(row.exitSubgroupId,await mapped(`SELECT e.clientId AS clientId, e.entryExitId AS enrollmentId FROM SpEntryExit AS e WHERE e.active = TRUE AND e.client.active = TRUE AND e.exitSubgroupId = ${literal(row.exitSubgroupId)}`));
        group=exitGroups.get(row.exitSubgroupId);
        if(!group.some(m=>m.clientId===row.clientId&&m.enrollmentId===row.enrollmentId)||new Set(group.map(m=>m.clientId)).size!==group.length||new Set(group.map(m=>m.enrollmentId)).size!==group.length)throw Error('Enrollment exit subgroup incomplete');
      }
      exits.push({...row,clientIds:group.map(m=>id(m.clientId)).sort((a,b)=>a-b),enrollmentIds:group.map(m=>id(m.enrollmentId)).sort((a,b)=>a-b)});
    }
    exits.sort((a,b)=>a.clientId-b.clientId);
    const rows=await mapped(`SELECT r.entryExitReviewId AS reviewId, r.subgroupId AS subgroupId, r.reviewDate AS reviewDate, r.reviewType.name AS type FROM SpEntryExitReview AS r WHERE r.active = TRUE AND r.entryExitId = ${id(target.enrollmentId)} AND r.pointInTimeType.code = 'EEPOINTINTIME_INTERIM'`);
    const reviews=[];
    for(const row of rows){
      const clients=row.subgroupId===null?[{clientId:target.clientId}]:await mapped(`SELECT r.entryExit.clientId AS clientId FROM SpEntryExitReview AS r WHERE r.active = TRUE AND r.entryExit.active = TRUE AND r.entryExit.client.active = TRUE AND r.subgroupId = ${literal(row.subgroupId)}`);
      reviews.push({reviewId:row.reviewId,type:row.type,reviewDate:row.reviewDate,clientIds:clients.map(c=>c.clientId).sort((a,b)=>a-b)});
    }
    reviews.sort((a,b)=>a.reviewId-b.reviewId);
    const data={source:'gwt-rpc',tenant,sessionId,...target,projectStartDate:entry.projectStartDate,providerId:entry.providerId,enrollmentType:entry.enrollmentType,groupId:entry.groupId,grouped:entry.groupId!==null,householdId:entry.householdId,householdClientIds,members,exits,reviews};
    lastEnrollment={wire,clientId:target.clientId,enrollmentId:target.enrollmentId};
    return {...data,revision:digest(model+JSON.stringify({...data,sessionId:undefined}))};
  };
  const readEnrollmentCohort=async targets=>{
    if(!Array.isArray(targets)||!targets.length)throw Error('Enrollment targets required');
    for(const t of targets){id(t.clientId);id(t.enrollmentId);}
    const sessionWire=getSessionWire(page,moduleBaseUrl);
    if(!sessionWire||targets.length===1){
      const out=[];
      for(const t of targets)out.push(await readEnrollment(t));
      return out;
    }
    lastEnrollment=undefined;
    await guard();await closeDialogs();
    wire=sessionWire;
    const enrollmentIds=[...new Set(targets.map(t=>t.enrollmentId))];
    const clientIds=[...new Set(targets.map(t=>t.clientId))];
    const entryQuery=`SELECT e.entryExitId AS enrollmentId, e.clientId AS clientId, e.entryDate AS projectStartDate, e.groupId AS groupId, e.householdId AS householdId, e.providerId AS providerId, e.typeEntryExit.name AS enrollmentType FROM SpEntryExit AS e WHERE e.active = TRUE AND e.entryExitId IN (${enrollmentIds.join(',')})`;
    const reviewsQuery=`SELECT r.entryExitId AS enrollmentId, r.entryExitReviewId AS reviewId, r.subgroupId AS subgroupId, r.reviewDate AS reviewDate, r.reviewType.name AS type FROM SpEntryExitReview AS r WHERE r.active = TRUE AND r.entryExitId IN (${enrollmentIds.join(',')}) AND r.pointInTimeType.code = 'EEPOINTINTIME_INTERIM'`;
    const batch1=[
      ...enrollmentIds.map(eid=>buildServiceRpcRequest(moduleBaseUrl,wire,'ClientService','getEntryExit',['I'],[eid])),
      ...clientIds.map(cid=>buildServiceRpcRequest(moduleBaseUrl,wire,'HouseholdService','getCurrentClientHouseholds',['I','Z'],[cid,1])),
      buildMappedRequest(moduleBaseUrl,wire,entryQuery),
      buildMappedRequest(moduleBaseUrl,wire,reviewsQuery),
    ];
    const res1=await postGwtBatch(page,batch1);
    const models=new Map();
    for(let i=0;i<enrollmentIds.length;i++){
      const r=res1[i];if(r.status!==200||!r.body.startsWith('//OK['))throw Error('Entry read failed');
      models.set(enrollmentIds[i],r.body);
    }
    const hhByClient=new Map();
    for(let i=0;i<clientIds.length;i++){
      const r=res1[enrollmentIds.length+i];if(r.status!==200||!r.body.startsWith('//OK['))throw Error('Household read failed');
      hhByClient.set(clientIds[i],decodeGwtHouseholdClientIds(r.body,clientIds[i]).clientIds);
    }
    const entryRows=decodeMapped(res1[enrollmentIds.length+clientIds.length]);
    const entryById=new Map();
    for(const t of targets){
      const matches=entryRows.filter(r=>r.enrollmentId===t.enrollmentId&&r.clientId===t.clientId);
      entryById.set(t.enrollmentId,validateEntryRow(matches,t));
    }
    const allReviews=decodeMapped(res1[enrollmentIds.length+clientIds.length+1]);
    const groupIds=[...new Set([...entryById.values()].map(e=>e.groupId).filter(v=>v!==null))];
    const ungroupedIds=[...new Set([...entryById.values()].filter(e=>e.groupId===null).map(e=>e.enrollmentId))];
    const groupClauses=[];
    if(groupIds.length)groupClauses.push(`e.groupId IN (${groupIds.map(literal).join(',')})`);
    if(ungroupedIds.length)groupClauses.push(`e.entryExitId IN (${ungroupedIds.join(',')})`);
    const exitsQuery=`SELECT e.entryExitId AS enrollmentId, e.clientId AS clientId, e.groupId AS groupId, e.exitDate AS projectExitDate, e.destinationValue.name AS destination, e.destinationValue.code AS destinationCode, e.destinationOther AS destinationOther, e.reasonLeavingValue.name AS reasonForLeaving, e.reasonLeavingValue.code AS reasonForLeavingCode, e.reasonLeavingOther AS reasonForLeavingOther, e.rentalSubsidyType.name AS rentalSubsidyType, e.subsidyValue.name AS legacySubsidy, e.exitSubgroupId AS exitSubgroupId FROM SpEntryExit AS e WHERE e.active = TRUE AND e.client.active = TRUE AND (${groupClauses.join(' OR ')})`;
    const reviewSubgroups=[...new Set(allReviews.map(r=>r.subgroupId).filter(v=>v!==null))];
    const batch2=[buildMappedRequest(moduleBaseUrl,wire,exitsQuery)];
    if(reviewSubgroups.length){
      batch2.push(buildMappedRequest(moduleBaseUrl,wire,`SELECT r.subgroupId AS subgroupId, r.entryExit.clientId AS clientId FROM SpEntryExitReview AS r WHERE r.active = TRUE AND r.entryExit.active = TRUE AND r.entryExit.client.active = TRUE AND r.subgroupId IN (${reviewSubgroups.map(literal).join(',')})`));
    }
    const res2=await postGwtBatch(page,batch2);
    const allExitRows=decodeMapped(res2[0]);
    const exitSubgroups=[...new Set(allExitRows.map(r=>r.exitSubgroupId).filter(v=>v!==null))];
    const exitGroups=new Map();
    if(exitSubgroups.length){
      const egRes=await postGwtRpc(page,buildMappedRequest(moduleBaseUrl,wire,`SELECT e.exitSubgroupId AS exitSubgroupId, e.clientId AS clientId, e.entryExitId AS enrollmentId FROM SpEntryExit AS e WHERE e.active = TRUE AND e.client.active = TRUE AND e.exitSubgroupId IN (${exitSubgroups.map(literal).join(',')})`));
      for(const row of decodeMapped(egRes)){
        if(!exitGroups.has(row.exitSubgroupId))exitGroups.set(row.exitSubgroupId,[]);
        exitGroups.get(row.exitSubgroupId).push({clientId:row.clientId,enrollmentId:row.enrollmentId});
      }
    }
    const reviewClientsBySubgroup=new Map();
    if(reviewSubgroups.length){
      for(const row of decodeMapped(res2[1])){
        if(!reviewClientsBySubgroup.has(row.subgroupId))reviewClientsBySubgroup.set(row.subgroupId,[]);
        reviewClientsBySubgroup.get(row.subgroupId).push(row.clientId);
      }
    }
    return targets.map(target=>{
      const entry=entryById.get(target.enrollmentId);
      const exitRows=entry.groupId===null
        ? allExitRows.filter(r=>r.enrollmentId===target.enrollmentId)
        : allExitRows.filter(r=>r.groupId===entry.groupId);
      const members=exitRows.map(r=>({clientId:r.clientId,enrollmentId:r.enrollmentId})).sort((a,b)=>a.clientId-b.clientId);
      if(!members.length||new Set(exitRows.map(r=>r.enrollmentId)).size!==exitRows.length||!members.some(m=>m.clientId===target.clientId&&m.enrollmentId===target.enrollmentId))throw Error('Enrollment exit list incomplete');
      const exits=[];
      for(const raw of exitRows){
        const {groupId:_gid,destinationOther,reasonForLeavingOther,rentalSubsidyType,legacySubsidy,...row}=raw;
        if(row.projectExitDate!==null&&(typeof row.projectExitDate!=='string'||!Number.isFinite(Date.parse(row.projectExitDate))))throw Error('Enrollment exit date invalid');
        for(const field of ['destination','destinationCode','reasonForLeaving','reasonForLeavingCode'])if(row[field]!==null&&(typeof row[field]!=='string'||!row[field]))throw Error('Enrollment exit value invalid');
        if(row.exitSubgroupId!==null&&(typeof row.exitSubgroupId!=='string'||!row.exitSubgroupId))throw Error('Enrollment exit subgroup invalid');
        let group=[{clientId:row.clientId,enrollmentId:row.enrollmentId}];
        if(row.exitSubgroupId!==null){
          group=exitGroups.get(row.exitSubgroupId)??[];
          if(!group.some(m=>m.clientId===row.clientId&&m.enrollmentId===row.enrollmentId)||new Set(group.map(m=>m.clientId)).size!==group.length||new Set(group.map(m=>m.enrollmentId)).size!==group.length)throw Error('Enrollment exit subgroup incomplete');
        }
        let exitDetails;
        if(row.projectExitDate!==null){
          try{exitDetails=validateStoredExitDetails({destination:row.destination,destinationOther,reasonForLeaving:row.reasonForLeaving,reasonForLeavingOther,rentalSubsidyType,legacySubsidy});}
          catch{}
        }
        exits.push({...row,...(exitDetails?{exitDetails}:{}),clientIds:group.map(m=>id(m.clientId)).sort((a,b)=>a-b),enrollmentIds:group.map(m=>id(m.enrollmentId)).sort((a,b)=>a-b)});
      }
      exits.sort((a,b)=>a.clientId-b.clientId);
      const reviews=allReviews.filter(r=>r.enrollmentId===target.enrollmentId).map(row=>{
        const clients=row.subgroupId===null?[target.clientId]:(reviewClientsBySubgroup.get(row.subgroupId)??[]);
        return {reviewId:row.reviewId,type:row.type,reviewDate:row.reviewDate,clientIds:[...clients].sort((a,b)=>a-b)};
      });
      reviews.sort((a,b)=>a.reviewId-b.reviewId);
      const data={source:'gwt-rpc',tenant,sessionId,clientId:target.clientId,enrollmentId:target.enrollmentId,projectStartDate:entry.projectStartDate,providerId:entry.providerId,enrollmentType:entry.enrollmentType,groupId:entry.groupId,grouped:entry.groupId!==null,householdId:entry.householdId,householdClientIds:hhByClient.get(target.clientId),members,exits,reviews};
      return {...data,revision:digest(models.get(target.enrollmentId)+JSON.stringify({...data,sessionId:undefined}))};
    });
  };
  const chooseMembers=async(desired,implicitClientId,dialogButton,householdId)=>{
    const surface=control(page,dialogButton).locator('xpath=ancestor::*[@role="dialog"][1]');
    if(await surface.count()!==1)throw Error('Active household dialog unavailable');
    const boxes=surface.locator('[id^="HouseholdsCheckboxTree.householdCheckbox."]:visible input');
    // Clients without a household have no checkbox tree. Their review dialog
    // binds the sole client implicitly and emits the single-client RPC.
    if(await boxes.count()===0&&implicitClientId!==undefined){
      if(desired.length!==1||desired[0]!==implicitClientId||!(await page.locator('body').innerText()).includes(`Add Interim Review - (${implicitClientId})`))throw Error('Implicit review client mismatch');
      return true;
    }
    if(householdId!==undefined){
      const prefix='HouseholdsCheckboxTree.householdCheckbox.household-'+id(householdId)+'.client-';
      const householdBoxes=surface.locator('[id^="HouseholdsCheckboxTree.householdCheckbox.household-"]:visible input');
      // The first tree lists every historical household. Selecting the same client in two
      // groups is rejected by WellSky. Disabled copies of an included head can be checked.
      const grouped=await householdBoxes.count();
      if(!grouped&&dialogButton==='AddAdditionalHouseholdMembersPopup.saveBtn')throw Error('Requested household missing from additional members dialog');
      if(grouped){
        // WellSky can preselect other people or another household's copy of the same client.
        // Clear editable extras before selecting the requested clients and checking the final tree.
        for(let i=0;i<await boxes.count();i++){
          const box=boxes.nth(i);
          if(!await box.isChecked()||!await box.isEnabled())continue;
          const path=await box.evaluate(e=>e.parentElement.id);
          if(!path.startsWith(prefix)||!desired.includes(Number(path.slice(prefix.length))))await box.uncheck();
        }
        for(const clientId of desired){
          const box=surface.locator('[id="'+prefix+id(clientId)+'"]:visible input');
          if(await box.count()!==1)throw Error('Requested member missing from selected household');
          if(!await box.isChecked())await box.check();
        }
        const checked=await boxes.evaluateAll(es=>es.filter(e=>e.checked).map(e=>({path:e.parentElement.id,disabled:e.disabled})));
        const selected=new Set();
        for(const {path,disabled} of checked){
          const clientId=Number(path.match(/\.client-(\d+)$/)?.[1]);
          if(!desired.includes(clientId)||(!disabled&&!path.startsWith(prefix)))throw Error('Unexpected included household member');
          selected.add(clientId);
        }
        if(selected.size!==desired.length)throw Error('Household selection incomplete');
        return false;
      }
    }
    for(let i=0;i<await boxes.count();i++){
      const box=boxes.nth(i),clientId=await box.evaluate(e=>Number(e.parentElement.id.match(/\.client-(\d+)$/)?.[1]));
      if(await box.isEnabled())await box.setChecked(desired.includes(clientId));
      if((await box.isChecked())!==desired.includes(clientId))throw Error('Unexpected included household member');
    }
    const selected=await surface.locator('[id^="HouseholdsCheckboxTree.householdCheckbox."]:visible input:checked').evaluateAll(es=>es.map(e=>Number(e.parentElement.id.match(/\.client-(\d+)$/)?.[1])).sort((a,b)=>a-b));
    if(JSON.stringify(selected)!==JSON.stringify([...desired].sort((a,b)=>a-b)))throw Error('Household selection incomplete');
    return false;
  };
  const dateFields=async label=>{
    const fields={};for(const part of ['Month','Day','Year','Hour','Minute','Second','AM/PM'])fields[part]=await page.getByLabel(`${label} ${part}`,{exact:true}).inputValue();return fields;
  };
  const prepareDirect=async(intent,snapshot,householdId,sessionWire)=>{
    await guard();await closeDialogs();
    wire=sessionWire;
    const eeReq=buildServiceRpcRequest(moduleBaseUrl,wire,'ClientService','getEntryExit',['I'],[id(intent.enrollmentId)]);
    if(intent.kind==='add-household-members'){
      const batch=[eeReq];
      const desired=householdId!==undefined?[...new Set([id(intent.clientId),...intent.memberClientIds.map(id)])]:[];
      if(householdId!==undefined){
        batch.push(buildMappedRequest(moduleBaseUrl,wire,`SELECT r.clientId AS clientId FROM SpHouseholdRelationship AS r WHERE r.active = TRUE AND r.householdId = ${id(householdId)} AND r.clientId IN (${desired.join(',')})`));
      }
      const results=await postGwtBatch(page,batch);
      if(results[0].status!==200||!results[0].body.startsWith('//OK['))throw new GwtDtoUnsupportedError('entry-exit-fetch-failed');
      if(householdId!==undefined){
        let members;
        try{members=decodeMapped(results[1]);}catch{throw new GwtDtoUnsupportedError('household-relationship-check');}
        const present=new Set(members.map(r=>r.clientId));
        if(desired.some(cid=>!present.has(cid)))throw new GwtDtoUnsupportedError('household-member-not-found');
      }
      const built=buildAddHouseholdMembersRpc({moduleBaseUrl,wire,entryExitBody:results[0].body,intent,snapshot,householdId});
      return {intent:structuredClone(intent),sessionId,revision:snapshot.revision,capturedAt:Date.now(),...built};
    }
    const reviewMs=Date.parse(intent.reviewDate);
    if(!Number.isFinite(reviewMs)||reviewMs%1000!==0)throw Error('UI supports whole seconds only');
    const results=await postGwtBatch(page,[
      eeReq,
      buildMappedRequest(moduleBaseUrl,wire,`SELECT v.picklistValueId AS id, v.code AS code FROM SpPicklistValue AS v WHERE v.active = TRUE AND v.code IN ('EEPOINTINTIME_INTERIM','EEREVIEWTYPE_UPDATE')`),
    ]);
    if(results[0].status!==200||!results[0].body.startsWith('//OK['))throw new GwtDtoUnsupportedError('entry-exit-fetch-failed');
    let rows;
    try{rows=decodeMapped(results[1]);}catch{throw new GwtDtoUnsupportedError('review-picklist-read');}
    const pit=rows.filter(r=>r.code==='EEPOINTINTIME_INTERIM');
    const upd=rows.filter(r=>r.code==='EEREVIEWTYPE_UPDATE');
    if(pit.length!==1||upd.length!==1)throw new GwtDtoUnsupportedError('review-picklist-ambiguous');
    const built=buildCreateInterimUpdateRpc({moduleBaseUrl,wire,entryExitBody:results[0].body,intent,snapshot,pointInTimeId:pit[0].id,reviewTypeId:upd[0].id});
    return {intent:structuredClone(intent),sessionId,revision:snapshot.revision,capturedAt:Date.now(),...built};
  };
  const prepare=async(intent,snapshot,householdId)=>{
    checkGeneration();if(snapshot.sessionId!==sessionId)throw Error('Session mismatch');pending=undefined;
    const sessionWire=getSessionWire(page,moduleBaseUrl);
    if(sessionWire){
      try{
        const result=await prepareDirect(intent,snapshot,householdId,sessionWire);
        pending=digest(JSON.stringify({url:result.url,headers:result.headers,body:result.body}));
        return result;
      }catch(error){
        if(!(error instanceof GwtDtoUnsupportedError))throw error;
        // Fall through to the browser UI dialog when any GWT DTO signature or field check disagrees.
      }
    }
    let save,singleClientReview=false;
    if(intent.kind==='add-household-members'){
      await openTarget(intent);const entryFields=await dateFields('Project Start Date');
      await page.getByText('Include Additional Household Members',{exact:true}).click();await control(page,'AddAdditionalHouseholdMembersPopup.saveBtn').waitFor();await ready();
      await chooseMembers([...new Set([...snapshot.members.map(m=>m.clientId),...intent.memberClientIds])],undefined,'AddAdditionalHouseholdMembersPopup.saveBtn',householdId);
      await control(page,'AddAdditionalHouseholdMembersPopup.saveBtn').click();
      // Continue starts a second asynchronous household-tree render. A visible Save button is insufficient.
      await page.getByRole('checkbox',{name:new RegExp(`^\\(${intent.memberClientIds[0]}\\)`)}).first().waitFor();await ready();
      // Existing members remain linked when unchecked here; these boxes choose
      // whose entry data is updated. Never copy the anchor date to other members.
      await chooseMembers([...new Set([intent.clientId,...intent.memberClientIds])],undefined,'EntryDataPopup.saveAndContinue-button',householdId);
      if(JSON.stringify(entryFields)!==JSON.stringify(await dateFields('Project Start Date')))throw Error('Entry date changed');
      save=control(page,'EntryDataPopup.saveAndContinue-button');
    }else{
      id(intent.enrollmentId);await openClient(intent.clientId);
      const row=control(page,`ClientEntryExitTab.editEntry-imageLink_${intent.enrollmentId}`).locator('xpath=ancestor::tr[1]');
      const reviews=row.locator('[title^="Interim Reviews:"]');
      if(await reviews.count()!==1)throw Error('Interim review control is missing or ambiguous for target enrollment');
      await reviews.click();await control(page,'EntryExitReviewListPopup.addReviewButton').waitFor();await ready();await control(page,'EntryExitReviewListPopup.addReviewButton').click();await control(page,'ModifyReviewPopup.saveAndContinue-button').waitFor();await ready();
      singleClientReview=intent.clientIds.length===1&&intent.clientIds[0]===intent.clientId;
      await page.getByLabel('Interim Review Type',{exact:true}).selectOption({label:'Update'});
      const fields=await page.evaluate(value=>{const d=new Date(value);if(d.getMilliseconds())throw Error('UI supports whole seconds only');const local=new Date(d.getFullYear(),d.getMonth(),d.getDate(),d.getHours(),d.getMinutes(),d.getSeconds());if(+local!==+d)throw Error('Ambiguous local review time');return {Month:String(d.getMonth()+1).padStart(2,'0'),Day:String(d.getDate()).padStart(2,'0'),Year:String(d.getFullYear()),Hour:String(d.getHours()%12||12),Minute:String(d.getMinutes()).padStart(2,'0'),Second:String(d.getSeconds()).padStart(2,'0'),'AM/PM':d.getHours()<12?'AM':'PM'};},intent.reviewDate);
      const reviewField=part=>page.getByLabel(`Review Date ${part}`,{exact:true});
      // GWT commits each calendar field on blur. Day 1 is valid while changing months or years.
      for(const [part,value] of [['Day','01'],['Year',fields.Year],['Month',fields.Month],['Day',fields.Day]]){
        const field=reviewField(part);
        await field.fill(value);await field.press('Tab');await ready();
      }
      const matchesPart=(part,actual)=>part==='AM/PM'?actual===fields[part]:/^\d+$/.test(actual)&&Number(actual)===Number(fields[part]);
      for(const part of ['Hour','Minute','Second','AM/PM']){
        const field=reviewField(part);
        const labels=await field.evaluate(el=>[...el.options].map(option=>option.label));
        const matching=labels.filter(label=>matchesPart(part,label));
        if(matching.length!==1)throw Error(`Review date option missing or ambiguous (${part})`);
        await field.selectOption({label:matching[0]});
      }
      await chooseMembers(intent.clientIds,singleClientReview?intent.clientId:undefined,'ModifyReviewPopup.saveAndContinue-button');
      await ready();
      for(const part of Object.keys(fields)){
        const field=reviewField(part);
        const actual=['Month','Day','Year'].includes(part)?await field.inputValue():await field.evaluate(el=>el.selectedOptions[0]?.label);
        if(!matchesPart(part,actual))throw Error(`Review date mismatch (${part})`);
      }
      save=control(page,'ModifyReviewPopup.saveAndContinue-button');
    }
    const expected=intent.kind==='add-household-members'?['updateEntryExitWithHouseholdMembers']:singleClientReview?['createEntryExitReview','createEntryExitReviewWithHouseholdMembers']:['createEntryExitReviewWithHouseholdMembers'];
    let resolveCapture;const captured=new Promise(resolve=>{resolveCapture=resolve;});
    const handler=async route=>{
      const r=route.request(),body=r.postData()??'';
      // Block EVERY request while pressing Save. No unexpected RPC can leak through the capture step.
      await route.abort();const tokens=body.split('|');
      if(r.url()===endpoint&&expected.includes(tokens[6])){const h=await r.allHeaders();resolveCapture({intent:structuredClone(intent),sessionId,revision:snapshot.revision,capturedAt:Date.now(),url:endpoint,body,headers:Object.fromEntries(['content-type','x-gwt-module-base','x-gwt-permutation'].map(k=>[k,h[k]]))});}
      else resolveCapture(null);
    };
    await page.route('**/service/**',handler);let timer;
    try{await save.click();const result=await Promise.race([captured,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),15000);})]);if(!result)throw Error('Expected mutation was not captured');pending=digest(JSON.stringify({url:result.url,headers:result.headers,body:result.body}));return result;}
    finally{clearTimeout(timer);await page.unroute('**/service/**',handler);await ready();await closeDialogs();}
  };
  return {connection:resolveUiConnection({tenant,moduleBaseUrl}),readEnrollment,readEnrollmentCohort,readEnrollmentIdentity,listEnrollments,readPicklistOptions,readRaceEthnicity,prepare,async send(request){
    checkGeneration();const fingerprint=digest(JSON.stringify(request));if(!pending||fingerprint!==pending)throw Error('Only the newly prepared request can be sent once');pending=undefined;return post(request);
  }};
}
