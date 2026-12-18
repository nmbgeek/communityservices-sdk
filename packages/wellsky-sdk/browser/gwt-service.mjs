import {decodeGwtLongToken,encodeGwtLong,GwtDtoUnsupportedError} from './gwt-dto.mjs';

const RPC_INTERFACE='com.bowmansystems.sp5.core.client.services.GenericService';
const SP_NEED_SERVICE_TYPE='com.bowmansystems.sp5.model.client.SpNeedService/1907906373';
const SP_NEED_TYPE='com.bowmansystems.sp5.model.client.SpNeed/1239554244';
const SP_NEED_ARRAY_TYPE='[Lcom.bowmansystems.sp5.model.client.SpNeed;/1419630992';
const SP_NEED_GROUP_TYPE='com.bowmansystems.sp5.model.client.SpNeedServiceGroup/1392622290';
const SP_SERVICE_CODE_TYPE='com.bowmansystems.sp5.model.client.SpServiceCode/1067446744';
const SP_CLIENT_TYPE='com.bowmansystems.sp5.model.client.SpClient/2969274061';
const SP_PROVIDER_TYPE='com.bowmansystems.sp5.model.client.SpProvider/4292377036';
const SP_PROVIDER_SVC_TYPE='com.bowmansystems.sp5.model.client.SpProviderSpecificService/3606644574';
const SP_PICKLIST_VALUE_TYPE='com.bowmansystems.sp5.model.client.SpPicklistValue/12449620';
const SP_PICKLIST_TYPE='com.bowmansystems.sp5.model.client.SpPicklist/1400690460';
const SP_USER_TYPE='com.bowmansystems.sp5.model.client.SpUser/3671786198';
const FUND_INFO_TYPE='com.bowmansystems.sp5.core.client.dto.FundInfo/65832652';
const FUND_REQUEST_INFO_TYPE='com.bowmansystems.sp5.core.client.dto.FundRequestInfo/1542987314';
const SP_NEED_SVC_GROUP_FUND_TYPE='com.bowmansystems.sp5.model.client.SpNeedServiceGroupFund/3075379356';
const SP_FUND_TYPE='com.bowmansystems.sp5.model.client.SpFund/2331492500';
const SP_FUND_ENFORCEMENT_TYPE='com.bowmansystems.sp5.model.client.SpFundEnforcement/2345137065';
const SP_FUND_CYCLE_TYPE='com.bowmansystems.sp5.model.client.SpFundCycle/2402831050';
const INTEGER_ARRAY_TYPE='[Ljava.lang.Integer;/1574882222';
const ARRAY_LIST_TYPE='java.util.ArrayList/4159755760';
const BOOLEAN_TYPE='java.lang.Boolean/476441737';
const INTEGER_TYPE='java.lang.Integer/3438268394';
const DATE_TYPE='java.util.Date/3385151746';
const DOUBLE_TYPE='java.lang.Double/858496421';

const BOXED_TYPES=new Set([BOOLEAN_TYPE,INTEGER_TYPE,DATE_TYPE,DOUBLE_TYPE]);
const ALLOWED_SERVICE_TYPES=new Set([
 SP_NEED_SERVICE_TYPE,SP_NEED_TYPE,SP_NEED_GROUP_TYPE,SP_SERVICE_CODE_TYPE,SP_CLIENT_TYPE,
 SP_PROVIDER_TYPE,SP_PROVIDER_SVC_TYPE,SP_PICKLIST_VALUE_TYPE,SP_PICKLIST_TYPE,SP_USER_TYPE,
 BOOLEAN_TYPE,INTEGER_TYPE,DATE_TYPE,DOUBLE_TYPE,
]);
const ALLOWED_FUND_TYPES=new Set([
 FUND_INFO_TYPE,SP_FUND_TYPE,SP_FUND_ENFORCEMENT_TYPE,SP_FUND_CYCLE_TYPE,
 SP_PICKLIST_VALUE_TYPE,SP_PICKLIST_TYPE,BOOLEAN_TYPE,INTEGER_TYPE,DATE_TYPE,DOUBLE_TYPE,
]);
const TYPE_SIGNATURE=/^(?:\[L)?[a-z][A-Za-z0-9_$.]*;\/\d+$|^[a-z][A-Za-z0-9_$.]*\/\d+$/;

const unsupported=reason=>{throw new GwtDtoUnsupportedError(reason);};
const positive=n=>Number.isSafeInteger(n)&&n>0;

function parseForwardItems(body,allowedTypes,{allowControlStrings=false}={}) {
 if(typeof body!=='string'||!body.startsWith('//OK[')||body.length>2_000_000)unsupported('response-envelope');
 let values;
 try{
  values=JSON.parse(body.slice(4).replace(/"(?:[^"\\]|\\.)*"|'([A-Za-z0-9$_]+)'/g,(token,long)=>long===undefined?token.replace(/\\(?:x([0-9a-fA-F]{2})|.)/g,(escape,hex)=>hex===undefined?escape:`\\u00${hex}`):JSON.stringify({long})));
 }catch{unsupported('response-json');}
 if(!Array.isArray(values)||values.pop()!==7||values.pop()!==0)unsupported('response-version');
 const strings=values.pop();
 if(!Array.isArray(strings)||strings.some(s=>typeof s!=='string'))unsupported('string-table');
 for(const s of strings){
  if(!allowControlStrings&&/[|\\\x00-\x1f]/.test(s))unsupported('string-escape');
  if(TYPE_SIGNATURE.test(s)&&!allowedTypes.has(s))unsupported('unknown-type:'+s);
 }
 const forward=values.reverse();
 const strAt=idx=>typeof idx==='number'&&idx>=1&&idx<=strings.length?strings[idx-1]:undefined;
 const items=[];
 let objCount=0;
 const objsById=new Map();
 for(let i=0;i<forward.length;i++){
  const tok=forward[i];
  if(typeof tok==='number'&&tok>0){
   const s=strAt(tok);
   if(s===undefined)unsupported('bad-string-index');
   if(BOXED_TYPES.has(s)){
    if(i+1>=forward.length)unsupported('truncated-boxed');
    const payload=forward[++i];
    objCount++;
    if(s===INTEGER_TYPE&&!Number.isSafeInteger(payload))unsupported('invalid-integer');
    if(s===BOOLEAN_TYPE&&payload!==0&&payload!==1)unsupported('invalid-boolean');
    if(s===DATE_TYPE&&(!payload||typeof payload!=='object'||typeof payload.long!=='string'))unsupported('invalid-date');
    if(s===DOUBLE_TYPE&&(typeof payload!=='number'||!Number.isFinite(payload)))unsupported('invalid-double');
    const item={kind:'boxed',type:s,payload,objId:objCount};
    items.push(item);objsById.set(objCount,item);
   }else if(TYPE_SIGNATURE.test(s)){
    objCount++;
    const item={kind:'object',type:s,objId:objCount};
    items.push(item);objsById.set(objCount,item);
   }else{
    items.push({kind:'string',value:s});
   }
  }else if(typeof tok==='number'&&tok<0){
   if(-tok>objCount)unsupported('forward-backref');
   items.push({kind:'backref',ref:tok});
  }else if(tok===0){
   items.push({kind:'null'});
  }else{
   unsupported('unexpected-token');
  }
 }
 return {strings,items,objsById,objCount};
}

function resolveInt(item,objsById) {
 if(!item||item.kind==='null')return null;
 if(item.kind==='boxed'&&item.type===INTEGER_TYPE)return item.payload;
 if(item.kind==='backref'){
  const target=objsById.get(-item.ref);
  if(target?.kind==='boxed'&&target.type===INTEGER_TYPE)return target.payload;
 }
 unsupported('expected-int');
}

function resolveDateIso(item,objsById) {
 if(!item||item.kind==='null')return null;
 if(item.kind==='boxed'&&item.type===DATE_TYPE)return new Date(decodeGwtLongToken(item.payload.long)).toISOString();
 if(item.kind==='backref'){
  const target=objsById.get(-item.ref);
  if(target?.kind==='boxed'&&target.type===DATE_TYPE)return new Date(decodeGwtLongToken(target.payload.long)).toISOString();
 }
 unsupported('expected-date');
}

function resolveDouble(item,objsById) {
 if(!item||item.kind==='null')return null;
 if(item.kind==='boxed'&&item.type===DOUBLE_TYPE)return item.payload;
 if(item.kind==='backref'){
  const target=objsById.get(-item.ref);
  if(target?.kind==='boxed'&&target.type===DOUBLE_TYPE)return target.payload;
 }
 unsupported('expected-double');
}

function resolveStr(item) {
 if(!item||item.kind==='null')return null;
 if(item.kind==='string')return item.value;
 unsupported('expected-string');
}

function resolveBool(item,objsById) {
 if(!item||item.kind==='null')return null;
 if(item.kind==='boxed'&&item.type===BOOLEAN_TYPE)return Boolean(item.payload);
 if(item.kind==='backref'){
  const target=objsById.get(-item.ref);
  if(target?.kind==='boxed'&&target.type===BOOLEAN_TYPE)return Boolean(target.payload);
 }
 return undefined;
}

/** Locate the verified structural anchors inside a parsed SpNeedService/1907906373 response. */
function analyzeService(parsed,expectedContext) {
 const {items,objsById}=parsed;
 if(items[0]?.kind!=='object'||items[0].type!==SP_NEED_SERVICE_TYPE)unsupported('service-root');
 const svcCodeIdx=items.findIndex(x=>x.kind==='object'&&x.type===SP_SERVICE_CODE_TYPE);
 const needIdx=items.findIndex(x=>x.kind==='object'&&x.type===SP_NEED_TYPE);
 const groupIdx=items.findIndex(x=>x.kind==='object'&&x.type===SP_NEED_GROUP_TYPE);
 const provSvcIdx=items.findIndex(x=>x.kind==='object'&&x.type===SP_PROVIDER_SVC_TYPE);
 if(svcCodeIdx<1||needIdx<svcCodeIdx||groupIdx<needIdx||provSvcIdx<groupIdx)unsupported('service-sections');
 // SpNeed occupies needIdx .. groupIdx - 2 (groupIdx - 1 is needId Integer on SpNeedService).
 if(groupIdx-needIdx!==38)unsupported('need-field-count');
 const clientId=resolveInt(items[needIdx+6],objsById);
 const serviceCodeId=resolveInt(items[needIdx+8],objsById);
 const needId=resolveInt(items[needIdx+18],objsById);
 const needOutcomeIdx=needIdx+21;
 const providerId=resolveInt(items[needIdx+25],objsById);
 const needStatusIdx=needIdx+31;
 if(clientId!==expectedContext.clientId||providerId!==expectedContext.providerId||!positive(needId)||!positive(serviceCodeId))unsupported('need-identity-mismatch');

 // Around provSvcIdx: -13=groupId, -12=serviceId, -6=pathFundedServiceTypeId, -4=endDate, -2=providerId, -1=startDate, 0=SpProviderSpecificService
 const serviceId=resolveInt(items[provSvcIdx-12],objsById);
 const groupId=resolveInt(items[provSvcIdx-13],objsById);
 const pathServiceTypeId=resolveInt(items[provSvcIdx-6],objsById);
 const svcProviderId=resolveInt(items[provSvcIdx-2],objsById);
 if(serviceId!==expectedContext.serviceId||svcProviderId!==expectedContext.providerId||!positive(groupId))unsupported('service-identity-mismatch');
 const serviceEnd=resolveDateIso(items[provSvcIdx-4],objsById);
 const serviceStart=resolveDateIso(items[provSvcIdx-1],objsById);

 const userIdx=items.findIndex((x,i)=>i>provSvcIdx&&x.kind==='object'&&x.type===SP_USER_TYPE);
 if(userIdx<0)unsupported('service-user-missing');
 const prov2Idx=items.findIndex((x,i)=>i>provSvcIdx&&x.kind==='object'&&x.type===SP_PROVIDER_TYPE);
 if(prov2Idx<0||prov2Idx>=userIdx)unsupported('service-provider2-missing');

 const isPicklistRef=item=>{
  if(!item)return false;
  if(item.kind==='null')return true;
  if(item.kind==='object'&&item.type===SP_PICKLIST_VALUE_TYPE)return true;
  if(item.kind==='backref'){
   const target=objsById.get(-item.ref);
   return target?.kind==='object'&&target.type===SP_PICKLIST_VALUE_TYPE;
  }
  return false;
 };
 const hasNoteAnchors=idx=>{
  if(idx<=prov2Idx||idx+31>=userIdx)return false;
  if(items[idx].kind!=='string'&&items[idx].kind!=='null')return false;
  if(resolveBool(items[idx+1],objsById)!==true)return false;
  if(resolveBool(items[idx+10],objsById)!==false)return false;
  if(resolveBool(items[idx+15],objsById)!==false)return false;
  return isPicklistRef(items[idx+31]);
 };

 let noteIdx=-1;
 if(typeof expectedContext.serviceNote==='string'&&expectedContext.serviceNote.length){
  const matches=[];
  for(let i=prov2Idx+1;i<userIdx;i++){
   if(items[i].kind==='string'&&items[i].value===expectedContext.serviceNote&&hasNoteAnchors(i))matches.push(i);
  }
  if(matches.length===1)noteIdx=matches[0];
 }else{
  const candidate=prov2Idx+144;
  if(hasNoteAnchors(candidate)){
   if(expectedContext.serviceNote===''&&items[candidate].kind==='string'&&items[candidate].value!=='')unsupported('service-note-mismatch');
   noteIdx=candidate;
  }
 }
 if(noteIdx<0)unsupported('service-note-anchor');
 // Verify SSVF field layout relative to noteIdx:
 // +23: ssvfFinancialAssistanceAmount (null|Double)
 // +24: ssvfFinancialAssistanceEndDate (null|Date)
 // +25: ssvfFinancialAssistanceStartDate (null|Date)
 // +26: null (or ssvfFinancialAssistanceType object)
 // +27: ssvfFinancialAssistanceTypeId (null|Integer)
 // +28..+29: dependent picklist/null
 // +30: ifOtherNonTfaSupportiveServiceApprovedByVa (null|string)
 // +31: ssvfServiceType (null|SpPicklistValue/12449620)
 const amountIdx=noteIdx+23,faEndIdx=noteIdx+24,faStartIdx=noteIdx+25,faTypeIdIdx=noteIdx+27,otherTextIdx=noteIdx+30,svcTypeIdx=noteIdx+31;
 // Ensure the dependent picklist slots (+17..+22, +26, +28..+29) are null; if non-null, fail closed to UI!
 for(const off of [17,18,19,20,21,22,26,28,29]){
  if(items[noteIdx+off]?.kind!=='null')unsupported('ssvf-dependent-slot-occupied');
 }
 return {
  svcCodeIdx,needIdx,groupIdx,provSvcIdx,userIdx,noteIdx,
  needId,groupId,serviceCodeId,pathServiceTypeId,needOutcomeIdx,needStatusIdx,
  serviceStart,serviceEnd,amountIdx,faEndIdx,faStartIdx,faTypeIdIdx,otherTextIdx,svcTypeIdx,
 };
}

/** Decode ServiceTransactionService.getService(serviceId) into the exact snapshot shape createServiceUi().inspect returns. */
export function decodeServiceSnapshot(body,expectedContext,picklists,timezone) {
 const parsed=parseForwardItems(body,ALLOWED_SERVICE_TYPES,{allowControlStrings:true});
 const a=analyzeService(parsed,expectedContext);
 const {items,objsById}=parsed;

 const lookupName=(code,valueId)=>{
  if(valueId===null)return '';
  const list=picklists.get(code);
  if(!list)unsupported('missing-picklist:'+code);
  const matches=list.filter(v=>v.id===valueId);
  if(matches.length!==1)unsupported('unknown-picklist-value:'+code+':'+valueId);
  return matches[0].name;
 };

 const needStatusId=resolveInt(items[a.needStatusIdx],objsById);
 const needOutcomeId=resolveInt(items[a.needOutcomeIdx],objsById);
 const needStatus=lookupName('STATUS',needStatusId);
 const needOutcome=lookupName('SERVICEOUTCOME',needOutcomeId);
 const faAmount=resolveDouble(items[a.amountIdx],objsById);
 const faEnd=resolveDateIso(items[a.faEndIdx],objsById);
 const faStart=resolveDateIso(items[a.faStartIdx],objsById);
 const faTypeId=resolveInt(items[a.faTypeIdIdx],objsById);
 const otherText=resolveStr(items[a.otherTextIdx]);

 let typeOfSsvfService;
 const svcTypeItem=items[a.svcTypeIdx];
 if(svcTypeItem?.kind==='object'&&svcTypeItem.type===SP_PICKLIST_VALUE_TYPE){
  // SpPicklistValue has name at +14 (relative to its object tag); an empty stub has null name.
  const nameItem=items[a.svcTypeIdx+14];
  if(nameItem?.kind==='string'&&nameItem.value)typeOfSsvfService=nameItem.value;
  else if(nameItem?.kind!=='null')unsupported('ssvf-type-name');
 }else if(svcTypeItem?.kind==='backref'){
  const target=objsById.get(-svcTypeItem.ref);
  if(target?.kind!=='object'||target.type!==SP_PICKLIST_VALUE_TYPE)unsupported('ssvf-type-shape');
  const tIdx=items.indexOf(target);
  const nameItem=tIdx>=0?items[tIdx+14]:undefined;
  if(nameItem?.kind==='string'&&nameItem.value)typeOfSsvfService=nameItem.value;
  else if(nameItem?.kind!=='null')unsupported('ssvf-type-name');
 }else if(svcTypeItem?.kind!=='null'){
  unsupported('ssvf-type-shape');
 }

 const ssvfInformation={};
 if(typeOfSsvfService)ssvfInformation.typeOfSsvfService=typeOfSsvfService;
 if(faTypeId!==null)ssvfInformation.ssvfFinancialAssistanceType=lookupName('HUD_SSVFFINASSISTTYPE',faTypeId);
 if(faAmount!==null)ssvfInformation.ssvfFinancialAssistanceAmount=faAmount;
 if(otherText)ssvfInformation.ifOtherNonTfaSupportiveServiceApprovedByVa=otherText;

 return {
  needId:a.needId,
  groupId:a.groupId,
  serviceCodeId:a.serviceCodeId,
  pathServiceTypeId:a.pathServiceTypeId,
  snapshot:{
   needStatus,
   needOutcome,
   serviceStart:a.serviceStart,
   serviceEnd:a.serviceEnd,
   financialAssistancePeriod:{start:faStart,end:faEnd},
   timezone,
   ssvfInformation,
  },
 };
}

/** Build the exact tenant-independent SpFundCycleBalanceView HQL query using live picklist IDs. */
export function buildFundBalanceQuery({providerId,serviceCodeId,codes}) {
 const req=['FUND_COMPATIBLE_ALL','FUND_COMPATIBLE_SELECTED','FUND_COMPATIBLE_NOTSELECTED','FUND_AVAILABILITY_ALLOCATED','FUND_AVAILABILITY_OPENALL'];
 for(const k of req)if(!positive(codes[k]))throw Error(`Missing fund picklist ID: ${k}`);
 if(!positive(providerId)||!positive(serviceCodeId))throw Error('Positive providerId and serviceCodeId required');
 const pid=providerId,cid=serviceCodeId;
 return `SELECT SpFundCycleBalanceView.name AS name, SpFund.description AS description, SpFundCycleBalanceView.fundId AS fundId, SpFundCycleBalanceView.submissionDeadline AS submissionDeadline, SpFundCycleBalanceView.remainingBalance AS remainingBalance, SpFundCycleBalanceView.fundCycleId AS fundCycleId FROM SpFundCycleBalanceView  JOIN SpFund ON SpFundCycleBalanceView.fundId = SpFund.fundId  JOIN SpFundEnforcement ON SpFundCycleBalanceView.fundId = SpFundEnforcement.fundId  WHERE SpFundCycleBalanceView.fundEnabled = true AND ( ( SpFundCycleBalanceView.providerId IS NULL AND SpFundCycleBalanceView.availabilityToProvidersId = ${codes.FUND_AVAILABILITY_OPENALL} AND  NOT EXISTS (SELECT bv.providerId FROM SpFundCycleBalanceView AS bv WHERE bv.providerId = ${pid} AND bv.fundCycleId = SpFundCycleBalanceView.fundCycleId)  ) OR ( SpFundCycleBalanceView.providerEnabled = true AND (  SpFundCycleBalanceView.propagateDown = false AND SpFundCycleBalanceView.providerId = ${pid}  OR  SpFundCycleBalanceView.propagateDown AND SpFundCycleBalanceView.providerId IN (SELECT SpProviderTree.ancestorProviderId FROM SpProviderTree WHERE SpProviderTree.providerId = ${pid})  ) ) ) AND ( SpFund.compatibleCodesTypeId = ${codes.FUND_COMPATIBLE_ALL} OR ( SpFund.compatibleCodesTypeId = ${codes.FUND_COMPATIBLE_SELECTED} AND EXISTS (SELECT SpFundCompatibleCode.fundCompatibleCodeId FROM SpFundCompatibleCode WHERE  SpFundCompatibleCode.fundId = SpFundCycleBalanceView.fundId AND SpFundCompatibleCode.compatibleCodeId = ${cid} ) ) OR ( SpFund.compatibleCodesTypeId = ${codes.FUND_COMPATIBLE_NOTSELECTED} AND NOT EXISTS (SELECT SpFundCompatibleCode.fundCompatibleCodeId FROM SpFundCompatibleCode WHERE  SpFundCompatibleCode.fundId = SpFundCycleBalanceView.fundId AND SpFundCompatibleCode.compatibleCodeId = ${cid} ) ) ) AND ( SpFundCycleBalanceView.trackBalances = false OR  SpFundCycleBalanceView.trackBalances AND ( ( SpFundCycleBalanceView.availabilityToProvidersId <> ${codes.FUND_AVAILABILITY_ALLOCATED} AND ( SpFundEnforcement.allowFundAmount = true OR SpFundCycleBalanceView.remainingBalance > 0 ) ) OR ( SpFundCycleBalanceView.availabilityToProvidersId = ${codes.FUND_AVAILABILITY_ALLOCATED} AND ( SpFundEnforcement.allowAllocationAmount = true OR SpFundCycleBalanceView.remainingBalance > 0 ) ) ) ) ORDER BY striparticle(SpFundCycleBalanceView.name) ASC`;
}

function escapeGwtString(s) {
 // GWT-RPC string table escapes backslash as \\, pipe as \!, and NUL as \0; newlines stay literal.
 return s.replace(/\\/g,'\\\\').replace(/\|/g,'\\!').replace(/\0/g,'\\0');
}

function createTable(prefix) {
 const table=[...prefix];
 const index=new Map();
 table.forEach((s,i)=>{if(!index.has(s))index.set(s,i+1);});
 const intern=s=>{
  const escaped=escapeGwtString(s);
  let idx=index.get(escaped);
  if(idx===undefined){table.push(escaped);idx=table.length;index.set(escaped,idx);}
  return idx;
 };
 return {table,intern};
}

function emitRawItems(items,intern,replacements=new Map(),shiftBackref=ref=>ref) {
 const tokens=[];
 for(let i=0;i<items.length;i++){
  if(replacements.has(i)){tokens.push(...replacements.get(i));continue;}
  const item=items[i];
  if(item.kind==='boxed'){
   tokens.push(String(intern(item.type)),item.type===DATE_TYPE?item.payload.long:String(item.payload));
  }else if(item.kind==='object'){
   tokens.push(String(intern(item.type)));
  }else if(item.kind==='string'){
   tokens.push(String(intern(item.value)));
  }else if(item.kind==='backref'){
   tokens.push(String(shiftBackref(item.ref)));
  }else{
   tokens.push('0');
  }
 }
 return tokens;
}

/** Build direct GWT-RPC saveNeeds + saveService + FundManagerService funding RPCs from fresh getService + getFundInfoWithFundingCycle.
 * Falls back fail-closed (throws GwtDtoUnsupportedError) on any structural drift. */
export function buildDirectServiceSaveRpcs({moduleBaseUrl,wire,serviceBody,expectedContext,expected,closedId,fullyMetId,fundInfos=[]}) {
 if(!positive(closedId)||!positive(fullyMetId))unsupported('need-picklist-ids');
 const parsed=parseForwardItems(serviceBody,ALLOWED_SERVICE_TYPES,{allowControlStrings:true});
 const a=analyzeService(parsed,expectedContext);
 const {items,objsById}=parsed;

 // 1. Build saveService(SpNeedService, Integer[0]) with exact object-ID backref remapping!
 const replacements=new Map();
 const setIntSlot=(idx,val)=>{
  if(items[idx].kind!=='null'&&(items[idx].kind!=='boxed'||items[idx].type!==INTEGER_TYPE))unsupported('non-int-slot');
  replacements.set(idx,{type:INTEGER_TYPE,val:String(val)});
 };
 const setDateSlot=(idx,iso)=>{
  const ms=Date.parse(iso);if(!Number.isSafeInteger(ms))unsupported('invalid-period-date');
  if(items[idx].kind!=='null'&&(items[idx].kind!=='boxed'||items[idx].type!==DATE_TYPE))unsupported('non-date-slot');
  replacements.set(idx,{type:DATE_TYPE,val:encodeGwtLong(ms)});
 };
 setIntSlot(a.needOutcomeIdx,fullyMetId);
 setIntSlot(a.needStatusIdx,closedId);
 if(expected.financialAssistancePeriod){
  setDateSlot(a.faEndIdx,expected.financialAssistancePeriod.end);
  setDateSlot(a.faStartIdx,expected.financialAssistancePeriod.start);
 }
 // Compute exact oldObjId -> newObjId map across SpNeedService so any null -> boxed insertion shifts later backrefs cleanly.
 const objMap=new Map();
 let newObj=0;
 for(let i=0;i<items.length;i++){
  if(replacements.has(i)){
   newObj++;
   if(items[i].objId)objMap.set(items[i].objId,newObj);
  }else if(items[i].objId){
   newObj++;
   objMap.set(items[i].objId,newObj);
  }
 }
 const remapServiceRef=ref=>{
  const mapped=objMap.get(-ref);
  if(!mapped)unsupported('unmapped-service-backref');
  return -mapped;
 };
 const svcTbl=createTable([moduleBaseUrl,wire.policy,RPC_INTERFACE,'saveService',SP_NEED_SERVICE_TYPE,INTEGER_ARRAY_TYPE]);
 for(const s of parsed.strings)svcTbl.intern(s);
 const finalRep=new Map();
 for(const [idx,r] of replacements.entries()){
  finalRep.set(idx,[String(svcTbl.intern(r.type)),r.val]);
 }
 const svcTokens=emitRawItems(items,svcTbl.intern,finalRep,remapServiceRef);
 const saveService={
  url:moduleBaseUrl+'service/ServiceTransactionService',
  headers:wire.headers,
  body:['7','0',String(svcTbl.table.length),...svcTbl.table,'1','2','3','4','2','5','6',...svcTokens,'6','0',''].join('|'),
 };

 // 2. Build saveNeeds([SpNeed], Integer[0]) — updates SpNeed status & outcome (Closed / Fully Met) directly!
 const needTbl=createTable([moduleBaseUrl,wire.policy,RPC_INTERFACE,'saveNeeds',SP_NEED_ARRAY_TYPE,INTEGER_ARRAY_TYPE]);
 for(const s of parsed.strings)needTbl.intern(s);
 const needObjMap=new Map();
 let needObjCount=1; // obj #1 is the SpNeed[] array itself
 const needTokens=['5','1'];
 const emitNeedItem=i=>{
  if(replacements.has(i)){
   const r=replacements.get(i);
   needObjCount++;
   if(items[i].objId)needObjMap.set(items[i].objId,needObjCount);
   needTokens.push(String(needTbl.intern(r.type)),r.val);
   return;
  }
  const item=items[i];
  if(item.kind==='boxed'){
   needObjCount++;
   needObjMap.set(item.objId,needObjCount);
   needTokens.push(String(needTbl.intern(item.type)),item.type===DATE_TYPE?item.payload.long:String(item.payload));
  }else if(item.kind==='object'){
   needObjCount++;
   needObjMap.set(item.objId,needObjCount);
   needTokens.push(String(needTbl.intern(item.type)));
  }else if(item.kind==='string'){
   needTokens.push(String(needTbl.intern(item.value)));
  }else if(item.kind==='null'){
   needTokens.push('0');
  }else if(item.kind==='backref'){
   const oldId=-item.ref;
   const existing=needObjMap.get(oldId);
   if(existing){needTokens.push(String(-existing));return;}
   // Inline external boxed primitives or SpServiceCode on first reference!
   const target=objsById.get(oldId);
   if(!target)unsupported('need-backref-missing');
   if(target.kind==='boxed'){
    needObjCount++;
    needObjMap.set(oldId,needObjCount);
    needTokens.push(String(needTbl.intern(target.type)),target.type===DATE_TYPE?target.payload.long:String(target.payload));
   }else if(target.kind==='object'&&target.type===SP_SERVICE_CODE_TYPE&&items[a.svcCodeIdx]===target){
    if(a.svcCodeIdx+30>a.needIdx||resolveInt(items[a.svcCodeIdx+22],objsById)!==a.serviceCodeId)unsupported('service-code-bounds');
    for(let j=a.svcCodeIdx;j<a.svcCodeIdx+30;j++)emitNeedItem(j);
   }else{
    unsupported('need-external-backref:'+target.type);
   }
  }
 };
 for(let i=a.needIdx;i<a.groupIdx-1;i++)emitNeedItem(i);
 const saveNeeds={
  url:moduleBaseUrl+'service/ServiceTransactionService',
  headers:wire.headers,
  body:['7','0',String(needTbl.table.length),...needTbl.table,'1','2','3','4','2','5','6',...needTokens,'6','0',''].join('|'),
 };

 // 3. Build FundManagerService checkFundCompatibility + validateFundRequests + saveFundingSources!
 const checkCompatRequests=[];
 let validateFunds=null,saveFunds=null;
 if(expected.fundingSources.length){
  if(fundInfos.length!==expected.fundingSources.length)unsupported('fund-infos-count');
  const parsedFunds=fundInfos.map((info,idx)=>{
   const f=expected.fundingSources[idx];
   const pf=parseForwardItems(info.body,ALLOWED_FUND_TYPES,{allowControlStrings:true});
   if(pf.items[0]?.kind!=='object'||pf.items[0].type!==FUND_INFO_TYPE)unsupported('fund-info-root');
   const spStart=pf.items.findIndex(x=>x.kind==='object'&&x.type===SP_FUND_TYPE);
   const spEnd=pf.items.findIndex((x,i)=>i>spStart&&x.kind==='object'&&x.type===SP_FUND_ENFORCEMENT_TYPE);
   if(spStart!==1||spEnd<=spStart)unsupported('fund-info-slice');
   const spSlice=pf.items.slice(spStart,spEnd);
   // Confirm the SpFund slice contains no backrefs pointing outside itself (ref === -1 would point to FundInfo).
   if(spSlice.some(x=>x.kind==='backref'&&x.ref===-1))unsupported('fund-info-backref');
   return {f,pf,spSlice};
  });
  for(const {f} of parsedFunds){
   const cStrs=[moduleBaseUrl,wire.policy,RPC_INTERFACE,'checkFundCompatibility','I',INTEGER_TYPE];
   checkCompatRequests.push({
    url:moduleBaseUrl+'service/FundManagerService',
    headers:wire.headers,
    body:['7','0','6',...cStrs,'1','2','3','4','5','5','6','6','6','6',String(f.fundId),'6',String(f.fundCycleId),'6',String(expectedContext.providerId),'6',String(a.serviceCodeId),'0',''].join('|'),
   });
  }
  const buildFundListTokens=(tbl,startObjOffset)=>{
   const tokens=[String(tbl.intern(ARRAY_LIST_TYPE)),String(parsedFunds.length)];
   let curObj=startObjOffset+1; // ArrayList itself is curObj
   for(const {f,pf,spSlice} of parsedFunds){
    for(const s of pf.strings)tbl.intern(s);
    const reqInfoObj=++curObj; // FundRequestInfo
    const groupFundObj=++curObj; // SpNeedServiceGroupFund
    const amountObj=++curObj; // Double(amount)
    void reqInfoObj;void groupFundObj;void amountObj;
    // In standalone FundInfo, SpFund started at obj #2 (after FundInfo = obj #1).
    // Here SpFund starts at curObj + 1, so delta = (curObj + 1) - 2 = curObj - 1.
    const delta=curObj-1;
    const spTokens=emitRawItems(spSlice,tbl.intern,new Map(),ref=>ref-delta);
    // Advance curObj by every object inside spSlice
    for(const item of spSlice)if(item.objId)curObj++;
    const intIdx=String(tbl.intern(INTEGER_TYPE));
    const dblIdx=String(tbl.intern(DOUBLE_TYPE));
    tokens.push(
     String(tbl.intern(FUND_REQUEST_INFO_TYPE)),'0','0',
     String(tbl.intern(SP_NEED_SVC_GROUP_FUND_TYPE)),'0',
     dblIdx,String(f.amount),
     '0','0','0','0','0','0',
     ...spTokens,
     '0',
     intIdx,String(f.fundCycleId),
     intIdx,String(f.fundId),
     '0','0','0','0','0','0','0','0',
     intIdx,String(a.groupId),
     '0','0','0','0','0','0','0','0','0','0','0',
    );
    curObj+=3; // fundCycleId, fundId, groupId
   }
   return tokens;
  };

  // validateFundRequests(ArrayList, ArrayList, ArrayList, Integer, int, int)
  const vTbl=createTable([moduleBaseUrl,wire.policy,RPC_INTERFACE,'validateFundRequests',ARRAY_LIST_TYPE,INTEGER_TYPE,'I']);
  const vListTokens=buildFundListTokens(vTbl,0);
  validateFunds={
   url:moduleBaseUrl+'service/FundManagerService',
   headers:wire.headers,
   body:['7','0',String(vTbl.table.length),...vTbl.table,'1','2','3','4','6','5','5','5','6','7','7',...vListTokens,'5','0','5','0','0',String(expectedContext.providerId),String(a.serviceCodeId),''].join('|'),
  };

  // saveFundingSources(ArrayList, ArrayList)
  const sTbl=createTable([moduleBaseUrl,wire.policy,RPC_INTERFACE,'saveFundingSources',ARRAY_LIST_TYPE]);
  const sListTokens=buildFundListTokens(sTbl,0);
  saveFunds={
   url:moduleBaseUrl+'service/FundManagerService',
   headers:wire.headers,
   body:['7','0',String(sTbl.table.length),...sTbl.table,'1','2','3','4','2','5','5',...sListTokens,'5','0',''].join('|'),
  };
 }

 return {
  groupId:a.groupId,
  serviceCodeId:a.serviceCodeId,
  saveNeeds,
  saveService,
  checkCompatRequests,
  validateFunds,
  saveFunds,
 };
}
