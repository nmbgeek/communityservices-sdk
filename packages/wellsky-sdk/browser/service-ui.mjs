import {pageConnection} from './connection.mjs';
import {GwtDtoUnsupportedError} from './gwt-dto.mjs';
import {decodeMappedResponse} from './gwt-mapped.mjs';
import {buildDirectServiceSaveRpcs,buildFundBalanceQuery,decodeServiceSnapshot} from './gwt-service.mjs';
import {buildMappedRequest,buildPicklistDataRequest,buildServiceRpcRequest,decodeGwtPicklistData,getSessionWire,postGwtBatch,postGwtRpc} from './gwt-wire.mjs';
import {withPageLock} from './page-lock.mjs';
import {readSsvfInformation} from './ssvf-rules.mjs';
import {readPathInformation} from './path-rules.mjs';
const id=n=>{if(!Number.isSafeInteger(n)||n<=0)throw Error('Positive integer ID required');return n;};
const FUND_PICKLIST_CODES=['FUND_COMPATIBLE_ALL','FUND_COMPATIBLE_SELECTED','FUND_COMPATIBLE_NOTSELECTED','FUND_AVAILABILITY_ALLOCATED','FUND_AVAILABILITY_OPENALL'];
const SERVICE_PICKLIST_CODES=['STATUS','SERVICEOUTCOME','HUD_SSVFFINASSISTTYPE'];
const SERVICE_CODE_PATTERN=/^[A-Za-z0-9._-]+$/;

/** Fresh UI forms or fresh session-scoped GWT-RPC models. No captured write payload is replayed. */
export function createServiceUi({page}) {
 const connection=pageConnection(page),base=connection.moduleBaseUrl;
  const guard=()=>{if(new URL(page.url()).origin+new URL(page.url()).pathname!==base+'index.html')throw Error('Configured application page required');};
  const ready=()=>page.waitForFunction(()=>!document.body.innerText.includes('Processing...')&&!document.body.innerText.includes('Loading...'),null,{timeout:30000});
  const assertReady=async()=>{guard();await ready();if(await page.locator('[role=dialog]:visible').count()||await page.locator('[id="formfield-password"]:visible').count())throw Error('Authenticated application page with no open dialogs required');};
  let readWire,groupId;
  let cachedPolicy,cachedFundCodes,cachedServicePicklists,cachedTimezone,cachedPathTypeNames,lastInspect;
  const ensureCache=wire=>{if(cachedPolicy!==wire.policy){cachedPolicy=wire.policy;cachedFundCodes=undefined;cachedServicePicklists=undefined;cachedPathTypeNames=new Map();lastInspect=undefined;}};
  const inspectKey=context=>JSON.stringify([context.clientId,context.serviceId,context.providerId,context.serviceNote??null]);
  const resolvePathTypeName=async(wire,valueId)=>{
    ensureCache(wire);
    if(cachedPathTypeNames.has(valueId))return cachedPathTypeNames.get(valueId);
    const res=await postGwtRpc(page,buildMappedRequest(base,wire,`SELECT v.picklistValueId AS id, v.name AS name FROM SpPicklistValue AS v WHERE v.picklistValueId = ${id(valueId)}`,5));
    if(res.status!==200)throw new GwtDtoUnsupportedError('path-picklist-read-failed');
    const decoded=decodeMappedResponse(res.body);
    if(decoded.total!==1||decoded.rows.length!==1||decoded.rows[0].id!==valueId||typeof decoded.rows[0].name!=='string'||!decoded.rows[0].name)throw new GwtDtoUnsupportedError('path-picklist-value-missing');
    cachedPathTypeNames.set(valueId,decoded.rows[0].name);
    return decoded.rows[0].name;
  };
  const getTimezone=async()=>{if(!cachedTimezone)cachedTimezone=await page.evaluate(()=>Intl.DateTimeFormat().resolvedOptions().timeZone);return cachedTimezone;};
  const readFundCodes=async wire=>{
    ensureCache(wire);
    if(cachedFundCodes)return cachedFundCodes;
    const inList=FUND_PICKLIST_CODES.map(c=>`'${c}'`).join(',');
    const res=await postGwtRpc(page,buildMappedRequest(base,wire,`SELECT v.picklistValueId AS id, v.code AS code FROM SpPicklistValue AS v WHERE v.code IN (${inList})`,50));
    if(res.status!==200)throw Error('Fund picklist read failed');
    const decoded=decodeMappedResponse(res.body);
    const codes={};
    for(const row of decoded.rows)if(typeof row.code==='string'&&Number.isSafeInteger(row.id)&&row.id>0)codes[row.code]=row.id;
    for(const code of FUND_PICKLIST_CODES)if(!codes[code])throw new GwtDtoUnsupportedError('missing-fund-code:'+code);
    cachedFundCodes=codes;
    return codes;
  };
  const readServicePicklists=async wire=>{
    ensureCache(wire);
    if(cachedServicePicklists)return cachedServicePicklists;
    const res=await postGwtRpc(page,buildPicklistDataRequest(base,wire,SERVICE_PICKLIST_CODES));
    if(res.status!==200||!res.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('service-picklists-failed');
    try{cachedServicePicklists=decodeGwtPicklistData(res.body);}catch(err){throw new GwtDtoUnsupportedError('service-picklists-decode:'+err.message);}
    return cachedServicePicklists;
  };
  const readServiceCodeId=async(wire,serviceCode)=>{
    if(typeof serviceCode!=='string'||!SERVICE_CODE_PATTERN.test(serviceCode.trim()))throw Error('Valid serviceCode required');
    const code=serviceCode.trim();
    const res=await postGwtRpc(page,buildMappedRequest(base,wire,`SELECT c.serviceCodeId AS id, c.code AS code FROM SpServiceCode AS c WHERE c.code = '${code}'`,10));
    if(res.status!==200)throw Error('Service code lookup failed');
    const decoded=decodeMappedResponse(res.body);
    const matches=decoded.rows.filter(r=>r.code===code&&Number.isSafeInteger(r.id)&&r.id>0);
    if(matches.length!==1)throw Error(`Service code ${code} unavailable or ambiguous`);
    return matches[0].id;
  };
  const readStoredFunding=async(wire,targetGroupId)=>{
    const query=`SELECT f.needServiceGroupFundId AS allocationId, f.fundId AS fundId, f.fundCycleId AS fundCycleId, f.fund.name AS name, f.amount AS amount FROM SpNeedServiceGroupFund AS f WHERE f.needServiceGroupId = ${id(targetGroupId)} AND f.active = true`;
    const result=await postGwtRpc(page,buildMappedRequest(base,wire,query,1001,0));
    if(result.status!==200)throw Error('Stored funding read failed');
    const stored=decodeMappedResponse(result.body);
    if(stored.total!==stored.rows.length||stored.total>1000)throw Error('Incomplete stored funding list');
    for(const f of stored.rows){id(f.allocationId);id(f.fundId);id(f.fundCycleId);}
    return stored.rows;
  };
  const listFundingSourcesFast=async(input,wire)=>{
    const providerId=id(input.providerId??input.context?.providerId);
    let serviceCodeId=input.serviceCodeId!==undefined?id(input.serviceCodeId):undefined;
    const needsCodes=!cachedFundCodes||cachedPolicy!==wire.policy;
    if(serviceCodeId===undefined){
      if(typeof input.serviceCode==='string'&&input.serviceCode.trim()){
        serviceCodeId=await readServiceCodeId(wire,input.serviceCode);
      }else if(input.context){
        const svcRes=await postGwtRpc(page,buildServiceRpcRequest(base,wire,'ServiceTransactionService','getService',['I'],[String(id(input.context.serviceId))]));
        if(svcRes.status!==200||!svcRes.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('service-read-failed');
        const picklists=await readServicePicklists(wire);
        serviceCodeId=decodeServiceSnapshot(svcRes.body,input.context,picklists,await getTimezone()).serviceCodeId;
      }else{
        throw Error('Either serviceCodeId, serviceCode, or service context required');
      }
    }
    const codes=needsCodes?await readFundCodes(wire):cachedFundCodes;
    const query=buildFundBalanceQuery({providerId,serviceCodeId,codes});
    const res=await postGwtRpc(page,buildMappedRequest(base,wire,query,1001,0));
    if(res.status!==200)throw Error('Funding read failed');
    const decoded=decodeMappedResponse(res.body);
    if(decoded.total!==decoded.rows.length||decoded.total>1000)throw Error('Incomplete funding list');
    for(const row of decoded.rows){id(row.fundId);id(row.fundCycleId);if(typeof row.name!=='string'||!row.name)throw Error('Invalid funding source');}
    return decoded.rows;
  };
  const inspectFast=async(context,wire)=>{
    id(context.clientId);id(context.serviceId);id(context.providerId);
    await assertReady();
    ensureCache(wire);
    const svcReq=buildServiceRpcRequest(base,wire,'ServiceTransactionService','getService',['I'],[String(context.serviceId)]);
    const requests=cachedServicePicklists?[svcReq]:[svcReq,buildPicklistDataRequest(base,wire,SERVICE_PICKLIST_CODES)];
    const [svcRes,plRes]=await postGwtBatch(page,requests);
    if(svcRes.status!==200||!svcRes.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('service-read-failed');
    if(plRes){
      if(plRes.status!==200||!plRes.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('service-picklists-failed');
      try{cachedServicePicklists=decodeGwtPicklistData(plRes.body);}catch(err){throw new GwtDtoUnsupportedError('service-picklists-decode:'+err.message);}
    }
    const decoded=decodeServiceSnapshot(svcRes.body,context,cachedServicePicklists,await getTimezone());
    const [fundingSources,pathTypeName]=await Promise.all([
      readStoredFunding(wire,decoded.groupId),
      decoded.pathServiceTypeId!==null?resolvePathTypeName(wire,decoded.pathServiceTypeId):Promise.resolve(null),
    ]);
    decoded.snapshot.fundingSources=fundingSources;
    if(pathTypeName)decoded.snapshot.pathInformation={typeOfPathFundedService:pathTypeName};
    return {...decoded,serviceBody:svcRes.body,picklists:cachedServicePicklists};
  };
  const exit=async()=>{if(await page.locator('[id="ServiceView.exit"]').isVisible()){await page.locator('[id="ServiceView.exit"]').click();await page.locator('[id="ServiceView.exit"]').waitFor({state:'hidden'});await ready();}};
  const open=async context=>{
    id(context.clientId);id(context.serviceId);id(context.providerId);guard();
    if(await page.locator('[role=dialog]:visible').count())throw Error('Close dialogs before service workflow');
    readWire=undefined;groupId=undefined;
    await exit();
    const visibleClient=(await page.locator('body').innerText()).match(/Client - \((\d+)\)/)?.[1];
    if(visibleClient&&Number(visibleClient)!==context.clientId){
      await page.getByRole('tab',{name:'Client Information',exact:true}).click();await page.getByRole('tab',{name:'Summary',exact:true}).click();await ready();
      await page.getByRole('button',{name:'Exit',exact:true}).click();
      await page.waitForURL(url=>url.hash==='#clientPointClientMain');await ready();
    }
    if(new URL(page.url()).hash!==`#loadClient;clientId=${context.clientId}`)await page.goto(base+`index.html#loadClient;clientId=${context.clientId}`);
    await page.waitForFunction(clientId=>document.body.innerText.includes(`Client - (${clientId})`)&&!document.body.innerText.includes('Processing...'),context.clientId,{timeout:30000});
    await page.getByRole('tab',{name:'Client Information',exact:true}).click();
    await page.getByRole('tab',{name:'Summary',exact:true}).click();await ready();
    if(!(await page.locator('body').innerText()).includes(`Client - (${context.clientId})`))throw Error('Wrong client page');
    let target=page.locator(`[id="ClientSummaryTab.editService-imageLink_${context.serviceId}"]`);
    if(!await target.count()){
      await page.getByRole('tab',{name:'Service Transactions',exact:true}).click();await ready();
      const previous=page.getByRole('button',{name:'View Previous Service Transactions',exact:true});if(await previous.isVisible())await previous.click();
      await page.getByRole('tab',{name:'Services',exact:true}).click();await ready();
      const dates=page.locator('select').filter({has:page.locator('option',{hasText:/^All Dates$/})});
      await dates.selectOption({label:'All Dates'});await page.getByRole('button',{name:'Search',exact:true}).click();await ready();
      target=page.locator(`[id="ServicesPanel.editService-imageLink_${context.serviceId}"]`);
      for(let i=0;!await target.count()&&i<100;i++){
        const next=page.getByRole('button',{name:'Next',exact:true});if(!await next.isVisible()||await next.getAttribute('aria-disabled')==='true')break;
        const response=page.waitForResponse(r=>r.request().postData()?.includes('|getMappedResults|')&&r.request().postData()?.includes('SpNeedService'));
        void response.catch(()=>{});
        await next.click();await response;await ready();
      }
    }
    const funding=page.waitForResponse(r=>r.url()===base+'service/FundManagerService'&&r.request().postData()?.includes('|getFundingSources|'));
    const mapped=page.waitForResponse(r=>r.url()===base+'service/MetaQueryService'&&r.request().postData()?.includes('|getMappedResults|'));
    const loaded=page.waitForResponse(r=>r.url()===base+'service/ServiceTransactionService'&&r.request().postData()?.includes('|getService|')&&r.request().postData()?.endsWith(`|${context.serviceId}|`));
    // A failed click must not leave later timeout rejections unhandled.
    const pending=Promise.all([funding,mapped,loaded]);void pending.catch(()=>{});
    await target.click();const response=await loaded;if(response.status()!==200||!(await response.text()).startsWith('//OK'))throw Error('Service load failed');
    await page.locator('[id="ServiceView.saveAndExit"]').waitFor();await ready();
    await page.waitForFunction(({provider,note})=>document.body.innerText.includes(`(${provider})`)&&document.querySelector('[aria-label="Service Notes"]')&&(note===undefined||document.querySelector('[aria-label="Service Notes"]').value===note),{provider:context.providerId,note:context.serviceNote});
    const [fundResponse,mapResponse]=await pending;
    if(fundResponse.status()!==200||!(await fundResponse.text()).startsWith('//OK'))throw Error('Funding state unavailable');
    groupId=id(Number(fundResponse.request().postData().split('|').at(-2)));
    const request=mapResponse.request(),headers=await request.allHeaders();
    readWire={policy:request.postData().split('|')[4],headers:Object.fromEntries(['content-type','x-gwt-module-base','x-gwt-permutation'].map(k=>[k,headers[k]]))};
  };
  const expandFunds=async()=>{const expand=page.getByTitle('Expand Apply Funds for Service Panel',{exact:true});if(await expand.isVisible())await expand.click();await page.locator('[id^="SpFundingSourcesPanel.addFundingSource-"]').waitFor();};
  const read=async()=>{
    await ready();
    const values=await page.evaluate(()=>{
      const field=label=>document.querySelector(`[aria-label="${label}"]`)?.value??null;
      const date=prefix=>{
        const year=field(prefix+' Year'),month=field(prefix+' Month'),day=field(prefix+' Day');if(!year&&!month&&!day)return null;
        let hour=Number(field(prefix+' Hour'));if(field(prefix+' AM/PM')==='PM'&&hour!==12)hour+=12;if(field(prefix+' AM/PM')==='AM'&&hour===12)hour=0;
        return new Date(Number(year),Number(month)-1,Number(day),hour,Number(field(prefix+' Minute')),Number(field(prefix+' Second'))).toISOString();
      };
      return {needStatus:field('Need Status'),needOutcome:field('Outcome of Need'),serviceStart:date('Start Date'),serviceEnd:date('End Date'),financialAssistancePeriod:{start:date('SSVF Financial Assistance Start Date'),end:date('SSVF Financial Assistance End Date')},timezone:Intl.DateTimeFormat().resolvedOptions().timeZone};
    });
    values.ssvfInformation=await readSsvfInformation(page);
    const pathInfo=await readPathInformation(page);
    if(Object.keys(pathInfo).length)values.pathInformation=pathInfo;
    const hasFundsPanel=await page.getByTitle('Expand Apply Funds for Service Panel',{exact:true}).isVisible().catch(()=>false)||await page.locator('[id^="SpFundingSourcesPanel.addFundingSource-"]').isVisible().catch(()=>false);
    if(hasFundsPanel){
      await expandFunds();
      values.fundingSources=await page.locator('[id^="SpFundingSourcesPanel.addFundingSource-"]').evaluate(button=>{
        let panel=button.parentElement;while(panel&&!panel.innerText.includes('Client Co-Pay'))panel=panel.parentElement;
        if(!panel)throw Error('Funding panel not found');const rows=[];
        for(const link of panel.querySelectorAll('a')){
          let row=link.closest('tr');while(row&&!row.querySelector('input.sp5-textbox'))row=row.parentElement.closest('tr');
          if(!row)throw Error('Funding amount not found');const inputs=[...row.querySelectorAll('input.sp5-textbox')];
          if(inputs.length!==1)throw Error('Ambiguous funding amount');rows.push({name:link.textContent,amount:Number(inputs[0].value.replace(/,/g,''))});
        }
        return rows;
      });
    }else{
      values.fundingSources=[];
    }
    const strings=[base,readWire.policy,'com.bowmansystems.sp5.core.client.services.GenericService','getMappedResults','java.lang.String/2004016611','java.util.HashMap/1797211028','I','Z',`SELECT f.needServiceGroupFundId AS allocationId, f.fundId AS fundId, f.fundCycleId AS fundCycleId, f.fund.name AS name, f.amount AS amount FROM SpNeedServiceGroupFund AS f WHERE f.needServiceGroupId = ${id(groupId)} AND f.active = true`];
    const result=await page.evaluate(async w=>{const r=await fetch(w.url,{method:'POST',headers:w.headers,body:w.body,credentials:'same-origin',redirect:'error',signal:AbortSignal.timeout(30000)});return {status:r.status,body:await r.text()};},{url:base+'service/MetaQueryService',headers:readWire.headers,body:['7','0',9,...strings,1,2,3,4,5,5,6,7,7,8,9,0,0,1001,1,''].join('|')});
    if(result.status!==200)throw Error('Stored funding read failed');const stored=decodeMappedResponse(result.body);
    if(stored.total!==stored.rows.length||stored.total>1000||stored.rows.length!==values.fundingSources.length)throw Error('Funding UI and stored allocation counts differ');
    for(const f of stored.rows){id(f.allocationId);id(f.fundId);id(f.fundCycleId);if(values.fundingSources.filter(s=>s.name===f.name&&s.amount===f.amount).length!==1)throw Error('Stored funding differs from UI');}
    values.fundingSources=stored.rows;return values;
  };
  const matches=(snapshot,expected)=>snapshot.needStatus==='Closed'&&snapshot.needOutcome==='Fully Met'&&Object.entries(expected.ssvfInformation??{}).every(([key,value])=>snapshot.ssvfInformation?.[key]===value)&&Object.entries(expected.pathInformation??{}).every(([key,value])=>snapshot.pathInformation?.[key]===value)&&(!expected.financialAssistancePeriod||['start','end'].every(k=>Date.parse(snapshot.financialAssistancePeriod[k])===Date.parse(expected.financialAssistancePeriod[k])))&&expected.fundingSources.length===snapshot.fundingSources.length&&expected.fundingSources.every(f=>snapshot.fundingSources.filter(s=>s.fundId===f.fundId&&s.fundCycleId===f.fundCycleId&&s.name===f.name&&s.amount===f.amount).length===1);
  const searchFunds=async()=>{
    await expandFunds();
    const responsePromise=page.waitForResponse(r=>r.url()===base+'service/MetaQueryService'&&r.request().postData()?.includes('SELECT SpFundCycleBalanceView.name AS name'));
    void responsePromise.catch(()=>{});
    await page.locator('[id^="SpFundingSourcesPanel.addFundingSource-"]').click();
    const response=await responsePromise;await ready();
    if(response.status()!==200)throw Error('Funding lookup failed');
    const request=response.request(),headers=await request.allHeaders();
    return {body:request.postData(),headers:Object.fromEntries(['content-type','x-gwt-module-base','x-gwt-permutation'].map(k=>[k,headers[k]]))};
  };
  const fundOptions=async(wire,overrides={})=>{
    const parts=wire.body.split('|');if(parts[0]!=='7'||parts[1]!=='0'||Number(parts[2])!==9||parts[6]!=='getMappedResults')throw Error('Funding lookup format changed');
    let query=parts[11];
    if(!query.startsWith('SELECT SpFundCycleBalanceView.name AS name')||!query.includes('SpFundCompatibleCode.compatibleCodeId')||!query.includes('SpFundEnforcement'))throw Error('Funding filter missing');
    if(overrides.providerId!==undefined)query=query.replace(/\bproviderId = \d+/g,`providerId = ${id(overrides.providerId)}`);
    if(overrides.serviceCodeId!==undefined)query=query.replace(/\bcompatibleCodeId = \d+/g,`compatibleCodeId = ${id(overrides.serviceCodeId)}`);
    parts[11]=query.replace(/LIMIT \d+,\d+$/,'LIMIT 1001,0');
    // v7 getMappedResults(String,HashMap,int,int,boolean), observed null map and zero offset.
    if(parts.slice(12).join('|')!=='1|2|3|4|5|5|6|7|7|8|9|0|0|10|1|')throw Error('Funding query arguments changed');
    parts[25]='1001';
    const result=await page.evaluate(async({url,headers,body})=>{const r=await fetch(url,{method:'POST',headers,body,credentials:'same-origin',redirect:'error',signal:AbortSignal.timeout(30000)});return {status:r.status,body:await r.text()};},{url:base+'service/MetaQueryService',headers:wire.headers,body:parts.join('|')});
    if(result.status!==200)throw Error('Funding read failed');const decoded=decodeMappedResponse(result.body);
    if(decoded.total!==decoded.rows.length||decoded.total>1000)throw Error('Incomplete funding list');
    for(const row of decoded.rows){id(row.fundId);id(row.fundCycleId);if(typeof row.name!=='string'||!row.name)throw Error('Invalid funding source');}
    return decoded.rows;
  };
  const listFundingSources=input=>withPageLock(page,async()=>{
    if(!input||typeof input!=='object')throw Error('Funding source lookup input required');
    const wire=getSessionWire(page,base);
    if(wire){
      try{
        await assertReady();
        return await listFundingSourcesFast(input,wire);
      }catch(err){
        if(!(err instanceof GwtDtoUnsupportedError)||!input.context)throw err;
      }
    }
    if(!input.context)throw Error('Active session wire or service context required');
    await open(input.context);
    try{const w=await searchFunds();try{return await fundOptions(w,input);}finally{await page.locator('[id="FundServicesSearchPopup.cancel"]').click();}}finally{await exit();}
  });
  const inspect=context=>withPageLock(page,async()=>{
    const wire=getSessionWire(page,base);
    if(wire){
      try{
        const result=await inspectFast(context,wire);
        lastInspect={policy:wire.policy,key:inspectKey(context),at:Date.now(),data:result};
        return result.snapshot;
      }
      catch(err){lastInspect=undefined;if(!(err instanceof GwtDtoUnsupportedError))throw err;}
    }
    await open(context);try{return await read();}finally{await exit();}
  });
  const fillDate=async(prefix,value)=>{
    const parts=await page.evaluate(value=>{const d=new Date(value);const rebuilt=new Date(d.getFullYear(),d.getMonth(),d.getDate(),d.getHours(),d.getMinutes(),d.getSeconds());if(rebuilt.getTime()!==d.getTime())throw Error('Ambiguous local time');return {Month:String(d.getMonth()+1).padStart(2,'0'),Day:String(d.getDate()).padStart(2,'0'),Year:String(d.getFullYear()),Hour:String(d.getHours()%12||12),Minute:String(d.getMinutes()).padStart(2,'0'),Second:String(d.getSeconds()).padStart(2,'0'),'AM/PM':d.getHours()<12?'AM':'PM'};},value);
    for(const [part,value]of Object.entries(parts)){const field=page.getByLabel(prefix+' '+part,{exact:true});if(['Month','Day','Year'].includes(part)){await field.fill(value);await field.press('Tab');}else await field.selectOption(value);}
  };
  const completeFast=async(context,expected,beforeSave,wire)=>{
    const ctxKey=inspectKey(context);
    let current;
    if(lastInspect&&lastInspect.policy===wire.policy&&lastInspect.key===ctxKey&&Date.now()-lastInspect.at<5000){
      current=lastInspect.data;
      lastInspect=undefined;
      await assertReady();
    }else{
      lastInspect=undefined;
      current=await inspectFast(context,wire);
    }
    if(matches(current.snapshot,expected))return current.snapshot;
    if(current.snapshot.fundingSources.length)throw Error('Existing funding differs; manual reconciliation required');
    const findPicklistId=(listCode,itemCode,itemName)=>{
      const rows=current.picklists.get(listCode)??[];
      const hit=rows.filter(r=>r.active&&!r.isHeader&&(r.code===itemCode||r.name===itemName));
      if(hit.length!==1||!Number.isSafeInteger(hit[0].id)||hit[0].id<=0)throw new GwtDtoUnsupportedError('missing-need-picklist:'+itemCode);
      return hit[0].id;
    };
    const closedId=findPicklistId('STATUS','STATUS_CLOSED','Closed');
    const fullyMetId=findPicklistId('SERVICEOUTCOME','SERVICE_OUTCOME_FULLY_MET','Fully Met');
    let fundInfos=[];
    if(expected.fundingSources.length){
      const options=await listFundingSourcesFast({providerId:context.providerId,serviceCodeId:current.serviceCodeId},wire);
      for(const fund of expected.fundingSources){
        const exact=options.filter(f=>f.fundId===fund.fundId&&f.fundCycleId===fund.fundCycleId&&f.name===fund.name);
        if(exact.length!==1||options.filter(f=>f.name===fund.name).length!==1)throw Error('Funding source unavailable or ambiguous');
      }
      const infoReqs=expected.fundingSources.map(f=>buildServiceRpcRequest(base,wire,'FundManagerService','getFundInfoWithFundingCycle',['I','java.lang.Integer/3438268394'],[String(f.fundId),'6',String(f.fundCycleId)]));
      const infoRes=await postGwtBatch(page,infoReqs);
      for(const r of infoRes)if(r.status!==200||!r.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('fund-info-read-failed');
      fundInfos=infoRes;
    }
    const rpcs=buildDirectServiceSaveRpcs({moduleBaseUrl:base,wire,serviceBody:current.serviceBody,expectedContext:context,expected,closedId,fullyMetId,fundInfos});
    if(rpcs.checkCompatRequests.length){
      const compatRes=await postGwtBatch(page,rpcs.checkCompatRequests);
      for(const r of compatRes){
        if(r.status!==200||!r.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('fund-compat-http');
        if(r.body!=='//OK[0,1,["java.util.ArrayList/4159755760"],0,7]')throw new GwtDtoUnsupportedError('fund-compat-response');
      }
    }
    if(rpcs.validateFunds){
      const valRes=await postGwtRpc(page,rpcs.validateFunds);
      if(valRes.status!==200||!valRes.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('fund-validate-http');
      if(valRes.body!=='//OK[0,3,0,2,1,["com.bowmansystems.sp5.core.client.dto.Pair/2771141758","java.lang.Boolean/476441737","java.util.ArrayList/4159755760"],0,7]')throw new GwtDtoUnsupportedError('fund-validate-response');
    }
    await beforeSave();
    const needRes=await postGwtRpc(page,rpcs.saveNeeds);
    if(needRes.status!==200||!needRes.body.startsWith('//OK['))throw Error('Service need save failed');
    const svcRes=await postGwtRpc(page,rpcs.saveService);
    if(svcRes.status!==200||!svcRes.body.startsWith('//OK['))throw Error('Service save failed');
    if(rpcs.saveFunds){
      const fundRes=await postGwtRpc(page,rpcs.saveFunds);
      if(fundRes.status!==200||fundRes.body!=='//OK[0,1,["java.util.ArrayList/4159755760"],0,7]')throw Error('Service funding save failed');
    }
    const saved=(await inspectFast(context,wire)).snapshot;
    if(!matches(saved,expected))throw Error('Service UI readback mismatch');
    return saved;
  };
  const complete=(context,expected,beforeSave)=>withPageLock(page,async()=>{
    const wire=getSessionWire(page,base);
    if(wire){
      let committed=false;
      try{
        return await completeFast(context,expected,async()=>{committed=true;await beforeSave();},wire);
      }catch(err){
        if(committed||!(err instanceof GwtDtoUnsupportedError))throw err;
      }
    }
    await open(context);let attempted=false;
    try{
      const current=await read();if(matches(current,expected))return current;
      if(current.fundingSources.length)throw Error('Existing funding differs; manual reconciliation required');
      await page.getByLabel('Need Status',{exact:true}).selectOption({label:'Closed'});
      await page.getByLabel('Outcome of Need',{exact:true}).selectOption({label:'Fully Met'});
      if(expected.financialAssistancePeriod){await fillDate('SSVF Financial Assistance Start Date',expected.financialAssistancePeriod.start);await fillDate('SSVF Financial Assistance End Date',expected.financialAssistancePeriod.end);}
      for(const fund of expected.fundingSources){
        const wire=await searchFunds(),options=await fundOptions(wire);
        const matches=options.filter(f=>f.fundId===fund.fundId&&f.fundCycleId===fund.fundCycleId&&f.name===fund.name);
        if(matches.length!==1||options.filter(f=>f.name===fund.name).length!==1)throw Error('Funding source unavailable or ambiguous');
        const dialog=page.getByRole('dialog',{name:'Add Funding Source',exact:true});
        const search=dialog.locator('input[name="txtSearchBox"]');await search.fill('');await search.pressSequentially(fund.name);
        const searched=page.waitForResponse(r=>r.url()===base+'service/MetaQueryService'&&r.request().postData()?.includes('SELECT SpFundCycleBalanceView.name AS name'));
        void searched.catch(()=>{});
        await page.locator('[id="FundServicesSearchView.searchButton"]').click();await searched;await ready();
        // Reject ambiguous names/cycles above. Select only the row displaying this verified name.
        const row=dialog.getByText(fund.name,{exact:true}).locator('xpath=ancestor::tr[@role="row"][1]');
        await row.getByTitle('Select Fund',{exact:true}).click();await dialog.waitFor({state:'hidden'});await ready();
        const amount=page.getByText(fund.name,{exact:true}).locator('xpath=ancestor::tr[.//input[contains(@class,"textbox")]][1]').locator('input.sp5-textbox');await amount.fill(fund.amount.toFixed(2));await amount.press('Tab');
      }
      await beforeSave();attempted=true;
      await page.locator('[id="ServiceView.saveAndExit"]').click();
      await page.locator('[id="ServiceView.saveAndExit"]').waitFor({state:'hidden'});await ready();
      await open(context);const saved=await read();if(!matches(saved,expected))throw Error('Service UI readback mismatch');return saved;
    }finally{
      // Never dismiss an uncertain save/validation dialog or click Save again.
      if(!await page.locator('[role=dialog]:visible').count())await exit();
      else if(!attempted&&await page.locator('[id="FundServicesSearchPopup.cancel"]').isVisible()){await page.locator('[id="FundServicesSearchPopup.cancel"]').click();await exit();}
    }
  });
  return {connection,assertReady:()=>withPageLock(page,assertReady),inspect,matches,complete,listFundingSources};
}
