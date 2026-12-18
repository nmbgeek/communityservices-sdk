const RPC_INTERFACE='com.bowmansystems.sp5.core.client.services.GenericService';
const GWT_ALPHABET='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789$_';

export const SP_ENTRY_EXIT_TYPE='com.bowmansystems.sp5.model.client.SpEntryExit/3620680162';
export const SP_ENTRY_EXIT_REVIEW_TYPE='com.bowmansystems.sp5.model.client.SpEntryExitReview/594863492';
const SP_CLIENT_TYPE='com.bowmansystems.sp5.model.client.SpClient/2969274061';
const SP_PROVIDER_TYPE='com.bowmansystems.sp5.model.client.SpProvider/4292377036';
const SP_PICKLIST_VALUE_TYPE='com.bowmansystems.sp5.model.client.SpPicklistValue/12449620';
const SP_PICKLIST_TYPE='com.bowmansystems.sp5.model.client.SpPicklist/1400690460';
const BOOLEAN_TYPE='java.lang.Boolean/476441737';
const INTEGER_TYPE='java.lang.Integer/3438268394';
const DATE_TYPE='java.util.Date/3385151746';
const ARRAY_LIST_TYPE='java.util.ArrayList/4159755760';

const BOXED_TYPES=new Set([BOOLEAN_TYPE,INTEGER_TYPE,DATE_TYPE]);
const ALLOWED_TYPES=new Set([
 SP_ENTRY_EXIT_TYPE,SP_CLIENT_TYPE,SP_PROVIDER_TYPE,SP_PICKLIST_VALUE_TYPE,SP_PICKLIST_TYPE,
 BOOLEAN_TYPE,INTEGER_TYPE,DATE_TYPE,
]);
const ALLOWED_PICKLIST_TYPES=new Set([
 '[Lcom.bowmansystems.sp5.core.client.dto.PicklistData;/181020494',
 'com.bowmansystems.sp5.core.client.dto.PicklistData/3492091038',
 ARRAY_LIST_TYPE,SP_PICKLIST_VALUE_TYPE,SP_PICKLIST_TYPE,
 BOOLEAN_TYPE,INTEGER_TYPE,DATE_TYPE,
]);
const TYPE_SIGNATURE=/^(?:\[L)?[a-z][A-Za-z0-9_$.]*;\/\d+$|^[a-z][A-Za-z0-9_$.]*\/\d+$/;
const escapeGwtString=s=>s.replace(/\\/g,'\\\\').replace(/\|/g,'\\!').replace(/\0/g,'\\0');

export class GwtDtoUnsupportedError extends Error {
 constructor(reason){super(`Unsupported GWT DTO layout: ${reason}`);this.name='GwtDtoUnsupportedError';this.reason=reason;}
}

const unsupported=reason=>{throw new GwtDtoUnsupportedError(reason);};

export function encodeGwtLong(value) {
 if(!Number.isSafeInteger(value))throw Error('Safe integer required for GWT long');
 let n=BigInt.asUintN(64,BigInt(value));
 if(n===0n)return 'A';
 let out='';
 while(n>0n){out=GWT_ALPHABET[Number(n%64n)]+out;n/=64n;}
 return out;
}

export function decodeGwtLongToken(token) {
 if(typeof token!=='string'||!token.length)unsupported('invalid-long');
 let n=0n;
 for(const c of token){
  const digit=GWT_ALPHABET.indexOf(c);
  if(digit<0)unsupported('invalid-long');
  n=n*64n+BigInt(digit);
 }
 const number=Number(BigInt.asIntN(64,n));
 if(!Number.isSafeInteger(number))unsupported('long-range');
 return number;
}

function parseRawEntryExit(body) {
 if(typeof body!=='string'||!body.startsWith('//OK[')||body.length>2_000_000)unsupported('response-envelope');
 let values;
 try{
  values=JSON.parse(body.slice(4).replace(/"(?:[^"\\]|\\.)*"|'([A-Za-z0-9$_]+)'/g,(token,long)=>long===undefined?token.replace(/\\(?:x([0-9a-fA-F]{2})|.)/g,(escape,hex)=>hex===undefined?escape:`\\u00${hex}`):JSON.stringify({long})));
 }catch{unsupported('response-json');}
 if(!Array.isArray(values)||values.pop()!==7||values.pop()!==0)unsupported('response-version');
 const strings=values.pop();
 if(!Array.isArray(strings)||strings.some(s=>typeof s!=='string'))unsupported('string-table');
 for(const s of strings){
  // Fall back to the browser's GWT serializer if any string needs RPC escaping or has an unknown type signature.
  if(/[|\\\x00-\x1f]/.test(s))unsupported('string-escape');
  if(TYPE_SIGNATURE.test(s)&&!ALLOWED_TYPES.has(s))unsupported('unknown-type:'+s);
 }
 const forward=values.reverse();
 if(forward.length<20)unsupported('short-stream');
 const strAt=idx=>typeof idx==='number'&&idx>=1&&idx<=strings.length?strings[idx-1]:undefined;
 if(strAt(forward[0])!==SP_ENTRY_EXIT_TYPE||strAt(forward[1])!==BOOLEAN_TYPE||forward[2]!==1)unsupported('root-header');
 return {strings,forward};
}

/** Walk the forward token stream once, validating boxed values, counting object IDs, and locating
 * the unique [Date(entryDate), Integer(enrollmentId), ..., householdId, destinationOther, SpProvider] block. */
function analyzeEntryExit({strings,forward},expected) {
 const strAt=idx=>typeof idx==='number'&&idx>=1&&idx<=strings.length?strings[idx-1]:undefined;
 const isPlainString=idx=>{
  const s=strAt(idx);
  return s!==undefined&&!TYPE_SIGNATURE.test(s);
 };
 const items=[];
 let objCount=0;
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
    items.push({kind:'boxed',type:s,payload,objId:objCount,start:i-1,end:i});
   }else if(TYPE_SIGNATURE.test(s)){
    objCount++;
    items.push({kind:'object',type:s,objId:objCount,start:i,end:i});
   }else{
    items.push({kind:'string',value:s,start:i,end:i});
   }
  }else if(typeof tok==='number'&&tok<0){
   if(-tok>objCount)unsupported('forward-backref');
   items.push({kind:'backref',ref:tok,start:i,end:i});
  }else if(tok===0){
   items.push({kind:'null',start:i,end:i});
  }else{
   unsupported('unexpected-token');
  }
 }

 const expectedStartMs=Date.parse(expected.projectStartDate);
 const matches=[];
 for(let k=0;k+9<items.length;k++){
  const dateItem=items[k],idItem=items[k+1];
  if(dateItem.kind!=='boxed'||dateItem.type!==DATE_TYPE)continue;
  if(idItem.kind!=='boxed'||idItem.type!==INTEGER_TYPE||idItem.payload!==expected.enrollmentId)continue;
  if(decodeGwtLongToken(dateItem.payload.long)!==expectedStartMs)continue;
  // Exact SpEntryExit own fields between entryExitId and SpProvider:
  // +2 groupUid (null|string), +3 exitDate (null|Date), +4 exitSubgroupId (null|string),
  // +5 groupId (null|Integer), +6 reserved/zero (null), +7 householdId (null|Integer),
  // +8 destinationOther (null|string), +9 SpProvider object
  const groupUid=items[k+2],exitDate=items[k+3],exitSub=items[k+4],groupId=items[k+5],zeroSlot=items[k+6],hhSlot=items[k+7],destOther=items[k+8],provider=items[k+9];
  const nullOrStr=x=>x&&(x.kind==='null'||x.kind==='string');
  const nullOrInt=x=>x&&(x.kind==='null'||x.kind==='boxed'&&x.type===INTEGER_TYPE);
  const nullOrDate=x=>x&&(x.kind==='null'||x.kind==='boxed'&&x.type===DATE_TYPE);
  if(!nullOrStr(groupUid)||!nullOrDate(exitDate)||!nullOrStr(exitSub)||!nullOrInt(groupId)||
     zeroSlot?.kind!=='null'||!nullOrInt(hhSlot)||!nullOrStr(destOther)||
     provider?.kind!=='object'||provider.type!==SP_PROVIDER_TYPE)continue;
  matches.push({idItem,hhItemIndex:k+7,hhSlot,objectsBeforeHousehold:hhSlot.kind==='null'?items.slice(0,k+7).reduce((m,x)=>x.objId?Math.max(m,x.objId):m,0):hhSlot.objId-1});
 }
 if(matches.length!==1)unsupported('entry-exit-anchor-mismatch');
 return {items,anchor:matches[0]};
}

function createStringTable(prefix) {
 const table=[...prefix];
 const index=new Map();
 table.forEach((s,i)=>{if(!index.has(s))index.set(s,i+1);});
 const intern=s=>{
  let idx=index.get(s);
  if(idx===undefined){table.push(s);idx=table.length;index.set(s,idx);}
  return idx;
 };
 return {table,intern};
}

function emitItems(items,intern,{skipHeader=false,shiftBackref=ref=>ref,replaceIndex,replacement}={}) {
 const tokens=[];
 for(let i=0;i<items.length;i++){
  if(skipHeader&&i<2)continue;
  if(i===replaceIndex&&replacement){
   tokens.push(...replacement);
   continue;
  }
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

/** Build ClientService.updateEntryExitWithHouseholdMembers directly from a fresh getEntryExit response. */
export function buildAddHouseholdMembersRpc({moduleBaseUrl,wire,entryExitBody,intent,snapshot,householdId}) {
 const parsed=parseRawEntryExit(entryExitBody);
 const {items,anchor}=analyzeEntryExit(parsed,{enrollmentId:intent.enrollmentId,projectStartDate:snapshot.projectStartDate});
 const {hhItemIndex,hhSlot,objectsBeforeHousehold}=anchor;
 let replaceIndex,replacement;
 if(householdId!==undefined){
  if(hhSlot.kind==='boxed'){
   if(hhSlot.payload!==householdId)unsupported('household-id-mismatch');
  }else{
   // Inserting Integer(householdId) adds 1 object after objectsBeforeHousehold; ensure no later backref points past it.
   for(let i=hhItemIndex+1;i<items.length;i++){
    if(items[i].kind==='backref'&&-items[i].ref>objectsBeforeHousehold)unsupported('household-backref-shift');
   }
   replaceIndex=hhItemIndex;
  }
 }
 const {table,intern}=createStringTable([
  moduleBaseUrl,wire.policy,RPC_INTERFACE,'updateEntryExitWithHouseholdMembers',
  SP_ENTRY_EXIT_TYPE,ARRAY_LIST_TYPE,'Z',
 ]);
 // Pre-intern response strings in their original order so wire table layout stays canonical.
 for(const s of parsed.strings)intern(s);
 if(replaceIndex!==undefined)replacement=[String(intern(INTEGER_TYPE)),String(householdId)];
 const eeTokens=emitItems(items,intern,{replaceIndex,replacement});
 const intIdx=String(intern(INTEGER_TYPE));
 const listIdx=String(intern(ARRAY_LIST_TYPE));
 const listTokens=[listIdx,String(intent.memberClientIds.length),...intent.memberClientIds.flatMap(cid=>[intIdx,String(cid)])];
 const data=['1','2','3','4','3','5','6','7',...eeTokens,...listTokens,'1',''];
 return {
  url:moduleBaseUrl+'service/ClientService',
  headers:wire.headers,
  body:['7','0',String(table.length),...table,...data].join('|'),
 };
}

/** Build ClientService.createEntryExitReview (1 member) or createEntryExitReviewWithHouseholdMembers (2+ members)
 * directly from a fresh getEntryExit response and live pointInTimeId/reviewTypeId picklist IDs. */
export function buildCreateInterimUpdateRpc({moduleBaseUrl,wire,entryExitBody,intent,snapshot,pointInTimeId,reviewTypeId}) {
 if(!Number.isSafeInteger(pointInTimeId)||pointInTimeId<=0||!Number.isSafeInteger(reviewTypeId)||reviewTypeId<=0)unsupported('review-picklist-ids');
 const reviewMs=Date.parse(intent.reviewDate);
 if(!Number.isSafeInteger(reviewMs))unsupported('invalid-review-date');
 const parsed=parseRawEntryExit(entryExitBody);
 const {items,anchor}=analyzeEntryExit(parsed,{enrollmentId:intent.enrollmentId,projectStartDate:snapshot.projectStartDate});
 const single=intent.clientIds.length===1&&intent.clientIds[0]===intent.clientId;
 const others=intent.clientIds.filter(cid=>cid!==intent.clientId);
 if(!single&&others.length!==intent.clientIds.length-1)unsupported('interim-members');

 const prefix=single
  ? [moduleBaseUrl,wire.policy,RPC_INTERFACE,'createEntryExitReview',SP_ENTRY_EXIT_REVIEW_TYPE]
  : [moduleBaseUrl,wire.policy,RPC_INTERFACE,'createEntryExitReviewWithHouseholdMembers',SP_ENTRY_EXIT_REVIEW_TYPE,ARRAY_LIST_TYPE];
 const {table,intern}=createStringTable(prefix);
 const boolIdx=String(intern(BOOLEAN_TYPE));
 const eeTypeIdx=String(intern(SP_ENTRY_EXIT_TYPE));
 for(const s of parsed.strings)intern(s);
 const intIdx=String(intern(INTEGER_TYPE));
 const dateIdx=String(intern(DATE_TYPE));

 // Embedding SpEntryExit inside SpEntryExitReview:
 // obj #1 = SpEntryExitReview, obj #2 = Boolean(true) (shared with SpEntryExit.active -> -2),
 // obj #3 = SpEntryExit, obj #k (k>=3 in standalone getEntryExit) -> obj #(k+1).
 const shiftBackref=ref=>ref===-1?-3:ref===-2?-2:ref-1;
 const eeBody=emitItems(items,intern,{skipHeader:true,shiftBackref});
 const entryExitIdRef=String(-(anchor.idItem.objId+1));

 const reviewTokens=[
  '5',            // SpEntryExitReview/594863492 (obj #1)
  boolIdx,'1',    // active = true (obj #2)
  '0','0',        // dateAdded, dateUpdated
  eeTypeIdx,'-2', // entryExit (obj #3), entryExit.active = -2
  ...eeBody,
  entryExitIdRef, // entryExitId (backref to SpEntryExit.entryExitId)
  '0','0',        // entryExitReviewId, groupId
  intIdx,String(pointInTimeId),
  '0','0','0','0',
  dateIdx,encodeGwtLong(reviewMs),
  '0',
  intIdx,String(reviewTypeId),
  '0','0','0','0','0',
 ];
 const tail=single
  ? ['']
  : [String(intern(ARRAY_LIST_TYPE)),String(others.length),...others.flatMap(cid=>[intIdx,String(cid)]),''];
 const header=single?['1','2','3','4','1','5']:['1','2','3','4','2','5','6'];
 const data=[...header,...reviewTokens,...tail];
 return {
  url:moduleBaseUrl+'service/ClientService',
  headers:wire.headers,
  body:['7','0',String(table.length),...table,...data].join('|'),
 };
}

/** Build ClientService.updateEntryExit (standalone 1 member) or updateEntryExitWithHouseholdMembers(..., false)
 * directly from a fresh getEntryExit response and live HUD-filtered exit picklist IDs. */
export function buildSaveExitRpc({moduleBaseUrl,wire,entryExitBody,input,snapshot,destinationId,reasonLeavingId,rentalSubsidyTypeId=null}) {
 if(!Number.isSafeInteger(destinationId)||destinationId<=0||!Number.isSafeInteger(reasonLeavingId)||reasonLeavingId<=0)unsupported('exit-picklist-ids');
 if(rentalSubsidyTypeId!==null&&(!Number.isSafeInteger(rentalSubsidyTypeId)||rentalSubsidyTypeId<=0))unsupported('exit-subsidy-id');
 const exitMs=Date.parse(input.exitDate);
 if(!Number.isSafeInteger(exitMs))unsupported('invalid-exit-date');
 const parsed=parseRawEntryExit(entryExitBody);
 const {items,anchor}=analyzeEntryExit(parsed,{enrollmentId:input.enrollmentId,projectStartDate:snapshot.projectStartDate});
 const entryDateIdx=anchor.hhItemIndex-7;
 const destIdIdx=entryDateIdx-1;
 const exitDateIdx=entryDateIdx+3;
 const destOtherIdx=entryDateIdx+8;
 const providerIdx=entryDateIdx+9;
 // Locate typeEntryExit (SpPicklistValue/12449620) after SpProvider, verifying the exact 9-slot tail before it:
 // -9 reasonLeavingOther, -8 null, -7 reasonLeavingId, -6 null, -5 rentalSubsidyTypeId, -4..-1 nulls, 0 SpPicklistValue
 const typeIdx=items.findIndex((x,i)=>i>providerIdx&&x.kind==='object'&&x.type===SP_PICKLIST_VALUE_TYPE);
 if(typeIdx<providerIdx+12)unsupported('exit-type-anchor');
 const reasonOtherIdx=typeIdx-9,reasonIdIdx=typeIdx-7,subsidyIdIdx=typeIdx-5;
 for(const idx of [destIdIdx,exitDateIdx,destOtherIdx,reasonOtherIdx,typeIdx-8,reasonIdIdx,typeIdx-6,subsidyIdIdx,typeIdx-4,typeIdx-3,typeIdx-2,typeIdx-1]){
  if(items[idx]?.kind!=='null')unsupported('exit-slot-not-null:'+idx);
 }
 // Compute exact oldObjId -> newObjId remapping so boxed insertions shift any later backrefs accurately.
 const destOtherText=input.destinationDetails?.kind==='other'?input.destinationDetails.explanation:'';
 const reasonOtherText=input.reasonForLeavingOther??'';
 if(/[|\\\x00-\x1f]/.test(destOtherText)||/[|\\\x00-\x1f]/.test(reasonOtherText))unsupported('exit-other-escape');

 const others=input.clientIds.filter(cid=>cid!==input.clientId);
 const standalone=others.length===0&&snapshot.members.length===1&&snapshot.members[0].clientId===input.clientId&&snapshot.members[0].enrollmentId===input.enrollmentId;
 const prefix=standalone
  ? [moduleBaseUrl,wire.policy,RPC_INTERFACE,'updateEntryExit',SP_ENTRY_EXIT_TYPE]
  : [moduleBaseUrl,wire.policy,RPC_INTERFACE,'updateEntryExitWithHouseholdMembers',SP_ENTRY_EXIT_TYPE,ARRAY_LIST_TYPE,'Z'];
 const {table,intern}=createStringTable(prefix);
 for(const s of parsed.strings)intern(s);
 const intIdx=String(intern(INTEGER_TYPE));
 const dateIdx=String(intern(DATE_TYPE));
 const destOtherStrIdx=String(intern(destOtherText));
 const reasonOtherStrIdx=String(intern(reasonOtherText));

 const replacements=new Map([
  [destIdIdx,[intIdx,String(destinationId)]],
  [exitDateIdx,[dateIdx,encodeGwtLong(exitMs)]],
  [destOtherIdx,[destOtherStrIdx]],
  [reasonOtherIdx,[reasonOtherStrIdx]],
  [reasonIdIdx,[intIdx,String(reasonLeavingId)]],
 ]);
 if(rentalSubsidyTypeId!==null)replacements.set(subsidyIdIdx,[intIdx,String(rentalSubsidyTypeId)]);

 const objMap=new Map();
 let newObj=0;
 for(let i=0;i<items.length;i++){
  if(replacements.has(i)){
   if(replacements.get(i).length===2)newObj++;
   if(items[i].objId)objMap.set(items[i].objId,newObj);
  }else if(items[i].objId){
   newObj++;
   objMap.set(items[i].objId,newObj);
  }
 }

 const eeTokens=[];
 for(let i=0;i<items.length;i++){
  if(replacements.has(i)){eeTokens.push(...replacements.get(i));continue;}
  const item=items[i];
  if(item.kind==='boxed')eeTokens.push(String(intern(item.type)),item.type===DATE_TYPE?item.payload.long:String(item.payload));
  else if(item.kind==='object')eeTokens.push(String(intern(item.type)));
  else if(item.kind==='string')eeTokens.push(String(intern(item.value)));
  else if(item.kind==='backref'){
   const mapped=objMap.get(-item.ref);
   if(!mapped)unsupported('exit-unmapped-backref');
   eeTokens.push(String(-mapped));
  }
  else eeTokens.push('0');
 }
 const data=standalone
  ? ['1','2','3','4','1','5',...eeTokens,'']
  : ['1','2','3','4','3','5','6','7',...eeTokens,String(intern(ARRAY_LIST_TYPE)),String(others.length),...others.flatMap(cid=>[intIdx,String(cid)]),'0',''];
 return {
  url:moduleBaseUrl+'service/ClientService',
  headers:wire.headers,
  body:['7','0',String(table.length),...table,...data].join('|'),
 };
}

function parseForwardDto(body,allowedTypes,{allowControlStrings=false}={}) {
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
    const item={kind:'boxed',type:s,payload,objId:objCount};
    items.push(item);objsById.set(objCount,item);
   }else if(TYPE_SIGNATURE.test(s)){
    objCount++;
    const item={kind:'object',type:s,objId:objCount};
    items.push(item);objsById.set(objCount,item);
    if(s===ARRAY_LIST_TYPE||s.startsWith('[L')){
     if(i+1>=forward.length||!Number.isSafeInteger(forward[i+1])||forward[i+1]<0)unsupported('invalid-array-len');
     items.push({kind:'len',value:forward[++i]});
    }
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
 return {strings,items,objsById};
}

function skipPicklistValue(items,idx) {
 const item=items[idx];
 if(!item)unsupported('picklist-eof');
 if(item.kind==='null'||item.kind==='backref')return idx+1;
 if(item.kind!=='object'||item.type!==SP_PICKLIST_VALUE_TYPE)unsupported('expected-picklist-value');
 // SpPicklistValue has 28 fields; field 16 (offset +16) is SpPicklist (24 fields if non-null object).
 let pos=idx+1;
 for(let f=1;f<=28;f++){
  const cur=items[pos];
  if(!cur)unsupported('picklist-value-truncated');
  if(f===16&&cur.kind==='object'&&cur.type===SP_PICKLIST_TYPE){
   pos+=1+24;
  }else{
   pos++;
  }
 }
 if(pos>items.length)unsupported('picklist-value-overflow');
 return pos;
}

function extractPicklistValueFromData(picklistBody,picklistCode,valueName) {
 const parsed=parseForwardDto(picklistBody,ALLOWED_PICKLIST_TYPES,{allowControlStrings:true});
 const {items,objsById}=parsed;
 const resolveInt=it=>it?.kind==='boxed'&&it.type===INTEGER_TYPE?it.payload:it?.kind==='backref'?resolveInt(objsById.get(-it.ref)):null;
 const resolveBool=it=>it?.kind==='boxed'&&it.type===BOOLEAN_TYPE?Boolean(it.payload):it?.kind==='backref'?resolveBool(objsById.get(-it.ref)):null;
 const readPicklistCodeAt=idx=>{
  const it=items[idx];
  if(it?.kind==='object'&&it.type===SP_PICKLIST_TYPE&&items[idx+2]?.kind==='string')return items[idx+2].value;
  if(it?.kind==='backref'){
   const target=objsById.get(-it.ref);
   if(target?.kind==='object'&&target.type===SP_PICKLIST_TYPE){
    const tIdx=items.indexOf(target);
    if(tIdx>=0&&items[tIdx+2]?.kind==='string')return items[tIdx+2].value;
   }
  }
  return null;
 };
 const hits=[];
 // Walk each PicklistData/3492091038 entry: values (ArrayList<SpPicklistValue>) followed by picklist (SpPicklist).
 for(let i=0;i<items.length;i++){
  if(items[i].kind!=='object'||items[i].type!=='com.bowmansystems.sp5.core.client.dto.PicklistData/3492091038')continue;
  let pos=i+1;
  if(items[pos]?.kind!=='object'||items[pos].type!==ARRAY_LIST_TYPE||items[pos+1]?.kind!=='len')unsupported('picklist-data-list');
  const count=items[pos+1].value;
  pos+=2;
  const entries=[];
  for(let k=0;k<count;k++){
   const start=pos;
   const end=skipPicklistValue(items,start);
   entries.push({start,end});
   pos=end;
  }
  const pdCode=readPicklistCodeAt(pos);
  if(pdCode===picklistCode){
   for(const {start,end} of entries){
    if(items[start].kind!=='object'||items[start].type!==SP_PICKLIST_VALUE_TYPE)continue;
    const active=resolveBool(items[start+1]);
    const isHeader=resolveBool(items[start+9]);
    const name=items[start+14]?.kind==='string'?items[start+14].value:null;
    const plOffset=items[start+16]?.kind==='object'&&items[start+16].type===SP_PICKLIST_TYPE?24:0;
    const valueId=resolveInt(items[start+18+plOffset]);
    if(name===valueName&&active===true&&isHeader!==true&&Number.isSafeInteger(valueId)&&valueId>0){
     hits.push({start,end,valueId});
    }
   }
  }
  i=pos;
 }
 if(hits.length!==1)unsupported('picklist-value-not-unique:'+picklistCode+':'+valueName);
 const hit=hits[0];
 const rawSlice=[];
 const pushResolved=idx=>{
  const it=items[idx];
  if(it.kind==='backref'){
   const target=objsById.get(-it.ref);
   if(!target)unsupported('picklist-backref-missing');
   if(target.kind==='boxed'){rawSlice.push({kind:'boxed',type:target.type,payload:target.payload});return;}
   if(target.kind==='object'&&target.type===SP_PICKLIST_TYPE){
    const tIdx=items.indexOf(target);
    if(tIdx<0||tIdx+25>items.length)unsupported('picklist-parent-missing');
    for(let j=tIdx;j<tIdx+25;j++)pushResolved(j);
    return;
   }
   unsupported('picklist-backref-type:'+target.type);
  }else if(it.kind==='boxed'){
   rawSlice.push({kind:'boxed',type:it.type,payload:it.payload});
  }else if(it.kind==='object'){
   rawSlice.push({kind:'object',type:it.type});
  }else if(it.kind==='string'){
   rawSlice.push({kind:'string',value:it.value});
  }else if(it.kind==='null'){
   rawSlice.push({kind:'null'});
  }else{
   unsupported('picklist-unexpected-item');
  }
 };
 for(let j=hit.start;j<hit.end;j++)pushResolved(j);
 return {valueId:hit.valueId,slice:rawSlice};
}

function createEscapedStringTable(prefix) {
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

/** Build ClientService.updateClient(SpClient) directly from fresh getClient + getPicklistData responses.
 * Falls back fail-closed (throws GwtDtoUnsupportedError) on any structural drift. */
export function buildUpdateClientSexRpc({moduleBaseUrl,wire,clientBody,picklistBody,clientId,sex,expected,newAlias}) {
 if(!Number.isSafeInteger(clientId)||clientId<=0)unsupported('client-id');
 const parsed=parseForwardDto(clientBody,ALLOWED_TYPES,{allowControlStrings:true});
 const {items,objsById}=parsed;
 if(items[0]?.kind!=='object'||items[0].type!==SP_CLIENT_TYPE)unsupported('client-root');
 const resolveInt=it=>it?.kind==='boxed'&&it.type===INTEGER_TYPE?it.payload:it?.kind==='backref'?resolveInt(objsById.get(-it.ref)):null;
 const resolveBool=it=>it?.kind==='boxed'&&it.type===BOOLEAN_TYPE?Boolean(it.payload):it?.kind==='backref'?resolveBool(objsById.get(-it.ref)):null;
 const resolveStr=it=>it?.kind==='null'?'':it?.kind==='string'?it.value:undefined;

 if(resolveBool(items[1])!==true)unsupported('client-inactive');
 if(resolveInt(items[4])!==clientId)unsupported('client-id-mismatch');
 if(resolveStr(items[7])!==expected.firstName||resolveStr(items[8])!==expected.lastName||resolveStr(items[9])!==expected.middleName)unsupported('client-name-mismatch');

 const provIdx=items.findIndex((x,i)=>i>9&&x.kind==='object'&&x.type===SP_PROVIDER_TYPE);
 if(provIdx<10||provIdx+142>=items.length)unsupported('client-provider-anchor');
 // SpProvider has 137 fields; immediately after: +137 providerId, +138 null, +139 providerUpdatingId, +140 searchAlias, +141 sex
 if(items[provIdx+138]?.kind!=='null')unsupported('client-post-provider-anchor');
 const pid1=resolveInt(items[provIdx+137]),pid2=resolveInt(items[provIdx+139]);
 if(!Number.isSafeInteger(pid1)||pid1<=0||!Number.isSafeInteger(pid2)||pid2<=0)unsupported('client-provider-id-anchor');

 const searchAliasIdx=provIdx+140;
 const sexStart=provIdx+141;
 if(resolveStr(items[searchAliasIdx])!==expected.search_alias)unsupported('client-alias-mismatch');
 const sexEnd=skipPicklistValue(items,sexStart);
 const sexIdIdx=sexEnd;
 if(items[sexIdIdx]?.kind!=='null'&&resolveInt(items[sexIdIdx])===null)unsupported('client-sex-id-slot');
 const socSecNoIdx=sexIdIdx+1;
 if(resolveStr(items[socSecNoIdx])!==expected.socSecNo)unsupported('client-ssn-mismatch');
 // Verify suffix after ssnDataQualityValue (+4) and ssnDataQualityValueId
 const ssnDqEnd=skipPicklistValue(items,sexIdIdx+4);
 const suffixIdx=ssnDqEnd+1;
 if(resolveStr(items[suffixIdx])!==expected.suffix)unsupported('client-suffix-mismatch');

 const replacement=extractPicklistValueFromData(picklistBody,'HUD_SEX',sex);
 const tbl=createEscapedStringTable([moduleBaseUrl,wire.policy,RPC_INTERFACE,'updateClient',SP_CLIENT_TYPE]);
 for(const s of parsed.strings)tbl.intern(s);

 const tokens=[];
 const objMap=new Map();
 let newObj=0;
 const emitItem=it=>{
  if(it.kind==='boxed'){
   newObj++;
   if(it.objId)objMap.set(it.objId,newObj);
   tokens.push(String(tbl.intern(it.type)),it.type===DATE_TYPE?it.payload.long:String(it.payload));
  }else if(it.kind==='object'){
   newObj++;
   if(it.objId)objMap.set(it.objId,newObj);
   tokens.push(String(tbl.intern(it.type)));
  }else if(it.kind==='string'){
   tokens.push(String(tbl.intern(it.value)));
  }else if(it.kind==='null'){
   tokens.push('0');
  }else if(it.kind==='backref'){
   const oldId=-it.ref;
   const mapped=objMap.get(oldId);
   if(mapped){tokens.push(String(-mapped));return;}
   // Inline any boxed primitive originally defined inside the replaced sex object!
   const target=objsById.get(oldId);
   if(target?.kind==='boxed'){
    newObj++;
    objMap.set(oldId,newObj);
    tokens.push(String(tbl.intern(target.type)),target.type===DATE_TYPE?target.payload.long:String(target.payload));
    return;
   }
   unsupported('client-unmapped-backref');
  }else{
   unsupported('client-unexpected-item');
  }
 };

 for(let i=0;i<items.length;i++){
  if(i===searchAliasIdx&&newAlias!==undefined){
   tokens.push(String(tbl.intern(newAlias)));
   continue;
  }
  if(i===sexStart){
   for(const rep of replacement.slice)emitItem(rep);
   i=sexEnd-1;
   continue;
  }
  if(i===sexIdIdx){
   newObj++;
   tokens.push(String(tbl.intern(INTEGER_TYPE)),String(replacement.valueId));
   continue;
  }
  emitItem(items[i]);
 }
 return {
  url:moduleBaseUrl+'service/ClientService',
  headers:wire.headers,
  body:['7','0',String(tbl.table.length),...tbl.table,'1','2','3','4','1','5',...tokens,''].join('|'),
 };
}
