import {pageConnection} from './connection.mjs';
import {GwtDtoUnsupportedError} from './gwt-dto.mjs';
import {decodeMappedResponse} from './gwt-mapped.mjs';
import {buildMappedRequest,buildProviderPreferencesRequest,decodeProviderPreferences,getSessionWire,postGwtBatch,postGwtRpc} from './gwt-wire.mjs';
import {withPageLock} from './page-lock.mjs';

const positiveId=value=>{if(!Number.isSafeInteger(value)||value<1)throw Error('Positive provider ID required');return value;};

const DISPLAY_LOCATIONS=[
 ['defaultAssessment','Show on Assessment Tab Default',null],
 ['showOnProfile','Show on Client Profile',null],
 ['showOnSummary','Show on Client Summary',null],
 ['showOn211profile','Show on Calls - Caller Profile',null],
 ['showOn211CurrentCallRecord','Show on Calls - Current Call Record',null],
 ['showOn211followup','Show on Calls - Follow Up',null],
 ['showShelterpointCheckin','Show on Shelters - Check In',null],
 ['showShelterpointCheckout','Show on Shelters - Check Out',null],
 ['showOnSkanpoint','Show on Scans',null],
 ['showPerClientOnHhProfile','Show per Client on Household Profile',null],
 ['showEntry','Show on Standard Entry','ee_allow_multiple_entry'],
 ['showInterim','Show on Standard Interim Review','ee_allow_multiple_interim'],
 ['showExit','Show on Standard Exit','ee_allow_multiple_exit'],
 ['showFollowup','Show on Standard Follow Up Review','ee_allow_multiple_followup'],
 ['showHudEntry','Show on HUD Entry','ee_allow_multiple_hud_entry'],
 ['showHudInterim','Show on HUD Interim Review','ee_allow_multiple_hud_interim'],
 ['showHudExit','Show on HUD Exit','ee_allow_multiple_hud_exit'],
 ['showHudFollowup','Show on HUD Follow Up Review','ee_allow_multiple_hud_followup'],
 ['showHprpEntry','Show on HPRP Entry','ee_allow_multiple_hprp_entry'],
 ['showHprpInterim','Show on HPRP Interim Review','ee_allow_multiple_hprp_interim'],
 ['showHprpExit','Show on HPRP Exit','ee_allow_multiple_hprp_exit'],
 ['showHprpFollowup','Show on HPRP Follow Up Review','ee_allow_multiple_hprp_followup'],
 ['showPathEntry','Show on PATH Entry','ee_allow_multiple_path_entry'],
 ['showPathInterim','Show on PATH Interim Review','ee_allow_multiple_path_interim'],
 ['showPathExit','Show on PATH Exit','ee_allow_multiple_path_exit'],
 ['showPathFollowup','Show on PATH Follow Up Review','ee_allow_multiple_path_followup'],
 ['showRhyEntry','Show on RHY Entry','ee_allow_multiple_rhy_entry'],
 ['showRhyInterim','Show on RHY Interim Review','ee_allow_multiple_rhy_interim'],
 ['showRhyExit','Show on RHY Exit','ee_allow_multiple_rhy_exit'],
 ['showRhyFollowup','Show on RHY Follow Up Review','ee_allow_multiple_rhy_followup'],
 ['showVaEntry','Show on VA Entry','ee_allow_multiple_va_entry'],
 ['showVaInterim','Show on VA Interim Review','ee_allow_multiple_va_interim'],
 ['showVaExit','Show on VA Exit','ee_allow_multiple_va_exit'],
 ['showVaFollowup','Show on VA Follow Up Review','ee_allow_multiple_va_followup'],
 ['showBasicEntry','Show on Basic Entry','ee_allow_multiple_basic_entry'],
 ['showBasicInterim','Show on Basic Interim Review','ee_allow_multiple_basic_interim'],
 ['showBasicExit','Show on Basic Exit','ee_allow_multiple_basic_exit'],
 ['showBasicFollowup','Show on Basic Follow Up Review','ee_allow_multiple_basic_followup'],
];
const ALLOW_MULTIPLE_PREFS=DISPLAY_LOCATIONS.map(([, ,pref])=>pref).filter(Boolean);
const LOCATION_SELECT=DISPLAY_LOCATIONS.map(([loc])=>`a.${loc} AS ${loc}`).join(', ');

/** Read-only catalog adapter. Requires Provider Admin / Assessment Admin access.
 * Use a dedicated page: navigation leaves any currently displayed editor. No Save is clicked.
 * Available/assigned assessments and default enrollment instruments are different settings. */
export function createProgramDiscovery({page}) {
 const connection=pageConnection(page),base=connection.moduleBaseUrl;
  let wire;
  const guard=()=>{const u=new URL(page.url());if(u.origin+u.pathname!==base+'index.html')throw Error('Configured application page required');};
  const ready=async()=>{
    await page.waitForFunction(()=>!document.body.innerText.includes('Processing...')&&!document.body.innerText.includes('Loading...'),null,{timeout:30000});
    guard();if(await page.locator('[id="formfield-password"]:visible').count())throw Error('Session expired');
  };
  const initialize=async()=>{
    guard();if(await page.locator('[role=dialog]:visible').count())throw Error('Close dialogs before catalog discovery');
    const existing=getSessionWire(page,base);
    if(existing){wire=existing;return;}
    let pending;
    const listener=request=>{
      if(request.url()===base+'service/MetaQueryService'&&request.postData()?.includes('|getMappedResults|')){
        const policy=request.postData().split('|')[4];
        pending=request.allHeaders().then(h=>{wire={policy,headers:Object.fromEntries(['content-type','x-gwt-module-base','x-gwt-permutation'].map(k=>[k,h[k]]))};});
      }
    };
    wire=undefined;page.on('request',listener);
    try{
      await page.goto(base+'index.html#adminAssessments');await ready();
      await page.getByRole('button',{name:'Search',exact:true}).click();await ready();await pending;
      if(!wire?.policy||Object.values(wire.headers).some(v=>!v))throw Error('Assessment catalog permission or session unavailable');
    }finally{page.off('request',listener);}
  };
  const mapped=async query=>{
    guard();if(!wire)throw Error('Catalog session unavailable');
    const rows=[],ids=new Set();let total;
    for(let offset=0;offset<10000;offset+=100){
      const strings=[base,wire.policy,'com.bowmansystems.sp5.core.client.services.GenericService','getMappedResults','java.lang.String/2004016611','java.util.HashMap/1797211028','I','Z',query+` LIMIT 100,${offset}`];
      const body=['7','0',strings.length,...strings,1,2,3,4,5,5,6,7,7,8,9,0,0,100,1,''].join('|');
      const r=await page.evaluate(async({url,headers,body})=>{const r=await fetch(url,{method:'POST',headers,body,credentials:'same-origin',redirect:'error',signal:AbortSignal.timeout(30000)});return {status:r.status,body:await r.text()};},{url:base+'service/MetaQueryService',headers:wire.headers,body});
      if(r.status!==200)throw Error('Assessment catalog read failed');
      const result=decodeMappedResponse(r.body);
      if(total!==undefined&&total!==result.total)throw Error('Assessment catalog changed during pagination');
      total=result.total;
      if(total>10000||result.rows.length>100||result.rows.length!==Math.min(100,total-offset))throw Error('Assessment catalog exceeds 10000 rows or is incomplete');
      for(const row of result.rows){
        if(!Number.isSafeInteger(row.assessmentId)||row.assessmentId<1||ids.has(row.assessmentId)||typeof row.name!=='string'||!row.name.trim()||typeof row.code!=='string'||!row.code.trim())throw Error('Invalid or duplicate assessment catalog row');
        ids.add(row.assessmentId);rows.push(row);
      }
      if(rows.length===total)return rows;
    }
    throw Error('Assessment catalog pagination incomplete');
  };
  const listAssessments=()=>withPageLock(page,async()=>{
    await initialize();
    const assessments=await mapped("SELECT a.assessmentId AS assessmentId, a.name AS name, a.code AS code FROM DaAssessment AS a WHERE a.active = true AND a.hidden = false AND a.published = true AND a.assessmentTypeId = 1 AND a.code <> 'CLIENTDEMOGRAPHICS' AND a.code <> 'CLIENTMERGECOMPARISON' ORDER BY a.name ASC, a.assessmentId ASC");
    return {source:'admin-catalog',retrievedAt:new Date().toISOString(),assessments};
  });
  const getProviderAssessmentsFast=async(providerId,activeWire)=>{
    guard();if(await page.locator('[role=dialog]:visible').count())throw Error('Close dialogs before catalog discovery');
    const query=`SELECT a.assessment.assessmentId AS assessmentId, a.assessment.name AS name, a.assessment.code AS code, a.visible AS visible, ${LOCATION_SELECT} FROM DaAssessmentProvider AS a WHERE a.providerId = ${providerId} AND a.assessment.hidden = false AND a.assessment.active = true AND a.assessment.published = true ORDER BY a.assessment.name ASC, a.assessment.assessmentId ASC`;
    const firstReq=buildMappedRequest(base,activeWire,query,100,0);
    const prefReq=buildProviderPreferencesRequest(base,activeWire,providerId,ALLOW_MULTIPLE_PREFS);
    const [firstRes,prefRes]=await postGwtBatch(page,[firstReq,prefReq]);
    if(firstRes.status!==200||!firstRes.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('provider-assessments-hql-failed');
    if(prefRes.status!==200||!prefRes.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('provider-preferences-rpc-failed');
    let prefMap;
    try{prefMap=decodeProviderPreferences(prefRes.body,providerId);}catch(err){throw new GwtDtoUnsupportedError('provider-preferences-decode:'+err.message);}
    if(prefMap.size!==ALLOW_MULTIPLE_PREFS.length||ALLOW_MULTIPLE_PREFS.some(k=>!prefMap.has(k)))throw new GwtDtoUnsupportedError('provider-preferences-incomplete');

    const rows=[],ids=new Set();
    let firstDecoded;
    try{firstDecoded=decodeMappedResponse(firstRes.body,0);}catch(err){throw new GwtDtoUnsupportedError('provider-assessments-decode:'+err.message);}
    const total=firstDecoded.total;
    if(!Number.isSafeInteger(total)||total<0||total>10000||firstDecoded.rows.length>100||firstDecoded.rows.length!==Math.min(100,total))throw new GwtDtoUnsupportedError('provider-assessments-total');
    const ingest=pageRows=>{
      for(const row of pageRows){
        if(!Number.isSafeInteger(row.assessmentId)||row.assessmentId<1||ids.has(row.assessmentId)||typeof row.name!=='string'||!row.name.trim()||typeof row.code!=='string'||!row.code.trim()||typeof row.visible!=='boolean')throw new GwtDtoUnsupportedError('provider-assessments-row');
        for(const [loc] of DISPLAY_LOCATIONS)if(row[loc]!==null&&row[loc]!==undefined&&typeof row[loc]!=='boolean')throw new GwtDtoUnsupportedError('provider-assessments-flag:'+loc);
        ids.add(row.assessmentId);rows.push(row);
      }
    };
    ingest(firstDecoded.rows);
    for(let offset=100;rows.length<total&&offset<10000;offset+=100){
      const nextRes=await postGwtRpc(page,buildMappedRequest(base,activeWire,query,100,offset));
      if(nextRes.status!==200||!nextRes.body.startsWith('//OK['))throw new GwtDtoUnsupportedError('provider-assessments-page-failed');
      let dec;
      try{dec=decodeMappedResponse(nextRes.body,offset);}catch(err){throw new GwtDtoUnsupportedError('provider-assessments-page-decode:'+err.message);}
      if(dec.total!==total||dec.rows.length>100||dec.rows.length!==Math.min(100,total-offset))throw new GwtDtoUnsupportedError('provider-assessments-page-drift');
      ingest(dec.rows);
    }
    if(rows.length!==total)throw new GwtDtoUnsupportedError('provider-assessments-incomplete');

    const assessments=rows.map(row=>({assessmentId:row.assessmentId,name:row.name,code:row.code,assignedToAssessmentTab:row.visible}));
    const defaults=DISPLAY_LOCATIONS.map(([location,label,prefName])=>{
      const flagged=rows.filter(r=>r[location]===true);
      if(flagged.length>1)throw new GwtDtoUnsupportedError('provider-assessments-multiple-defaults:'+location);
      const name=flagged.length===1?flagged[0].name:'';
      const matches=name?assessments.filter(a=>a.name===name):[];
      return {
        location,
        label,
        allowMultiple:prefName?prefMap.get(prefName):null,
        assessmentName:name||null,
        resolution:!name?'unset':matches.length===1?'resolved':'unresolved',
        assessment:matches.length===1?matches[0]:null,
      };
    });
    return {source:'provider-display-settings',providerId,retrievedAt:new Date().toISOString(),assessments,defaults};
  };
  const getProviderAssessments=({providerId})=>withPageLock(page,async()=>{
    positiveId(providerId);
    const activeWire=getSessionWire(page,base);
    if(activeWire){
      try{return await getProviderAssessmentsFast(providerId,activeWire);}
      catch(err){if(!(err instanceof GwtDtoUnsupportedError))throw err;}
    }
    await initialize();
    const rows=await mapped(`SELECT a.assessment.assessmentId AS assessmentId, a.assessment.name AS name, a.assessment.code AS code, a.visible AS visible FROM DaAssessmentProvider AS a WHERE a.providerId = ${providerId} AND a.assessment.hidden = false AND a.assessment.active = true AND a.assessment.published = true ORDER BY a.assessment.name ASC, a.assessment.assessmentId ASC`);
    const assessments=rows.map(({visible,...row})=>{if(typeof visible!=='boolean')throw Error('Invalid assessment visibility');return {...row,assignedToAssessmentTab:visible};});
    await page.goto(base+`index.html#loadProvider;providerId=${providerId};subview=moduleSettings`);await ready();
    await page.getByRole('tab',{name:'Display Settings',exact:true}).click();await ready();
    await page.getByRole('tab',{name:'Assessment Display Settings',exact:true}).click();await ready();
    if(!(await page.locator('body').innerText()).includes(`(${providerId}) `))throw Error('Provider identity unavailable');
    const display=await page.locator('[id^="selectAssessment-"]').evaluateAll(elements=>elements.filter(e=>e.getBoundingClientRect().width>0).map(e=>{
      const row=e.closest('tr');if(!row||row.cells.length<4)throw Error('Unexpected assessment display controls');
      return {location:e.id.slice('selectAssessment-'.length),label:row.cells[0].innerText.trim(),name:row.cells[1].innerText.trim(),allowMultiple:row.querySelector('input[type=checkbox]')?.checked??null};
    }));
    if(display.length!==38||new Set(display.map(r=>r.location)).size!==38)throw Error('Assessment display settings incomplete or changed');
    const defaults=display.map(({name,...row})=>{
      const matches=name?assessments.filter(a=>a.name===name):[];
      // A duplicate name must not resolve to an arbitrary instrument code.
      return {...row,assessmentName:name||null,resolution:!name?'unset':matches.length===1?'resolved':'unresolved',assessment:matches.length===1?matches[0]:null};
    });
    return {source:'provider-display-settings',providerId,retrievedAt:new Date().toISOString(),assessments,defaults};
  });
  return {connection,listAssessments,getProviderAssessments};
}
