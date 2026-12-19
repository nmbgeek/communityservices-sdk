import {pageConnection} from './connection.mjs';
import {encodeGwtLong} from './gwt-dto.mjs';
import {attachSessionWire,getSessionWire,postGwtRpc} from './gwt-wire.mjs';
import {withPageLock} from './page-lock.mjs';

const RPC_INTERFACE='com.bowmansystems.sp5.core.client.services.GenericService';
const DATE_TYPE='java.util.Date/3385151746';
const ANSWER_ARRAY_TYPE='[Lcom.bowmansystems.sp5.core.client.dto.AssessmentAnswer;/3119455097';
const ANSWER_TYPE='com.bowmansystems.sp5.core.client.dto.AssessmentAnswer/3041355264';
const BOOLEAN_TYPE='java.lang.Boolean/476441737';
const INTEGER_TYPE='java.lang.Integer/3438268394';
const ANSWER_KIND_TYPE='com.bowmansystems.sp5.core.client.dto.AssessmentAnswer$AnswerType/494296279';
const RECORDSET_MARKER='com.bowmansystems.sp5.core.client.dto.Recordset/';

const ISO_DATE=/^(\d{4})-(\d{2})-(\d{2})$/;

export class SubassessmentUiError extends Error {
 constructor(code,message,options){
  super(message,options);
  this.name='SubassessmentUiError';
  this.code=code;
 }
}

function positiveId(value,label) {
 if(!Number.isSafeInteger(value)||value<1)throw new SubassessmentUiError('INVALID_INPUT',`${label} must be a positive integer`);
 return value;
}

/** Validate a strict calendar date (YYYY-MM-DD) and return UTC noon epoch ms (matching WellSky's UI picker). */
export function parseSubassessmentCalendarDateMs(endDate) {
 if(typeof endDate!=='string')throw new SubassessmentUiError('INVALID_INPUT','endDate must be YYYY-MM-DD');
 const m=ISO_DATE.exec(endDate);
 if(!m)throw new SubassessmentUiError('INVALID_INPUT','endDate must be YYYY-MM-DD');
 const y=Number(m[1]),mo=Number(m[2]),d=Number(m[3]);
 const ms=Date.UTC(y,mo-1,d,12,0,0,0);
 const check=new Date(ms);
 if(check.getUTCFullYear()!==y||check.getUTCMonth()!==mo-1||check.getUTCDate()!==d){
  throw new SubassessmentUiError('INVALID_INPUT','endDate is not a valid calendar date');
 }
 return ms;
}

/** Build an AssessmentDataService.addClientRecordsetAnswers GWT-RPC request updating only the end-date cell. */
export function buildSetRecordsetEndDateRpc({moduleBaseUrl,wire,clientId,recordsetId,endDateQuestionId,endDate}) {
 if(!wire?.policy||!wire?.headers)throw new SubassessmentUiError('WIRE_UNAVAILABLE','Active GWT-RPC wire context is unavailable');
 const cid=positiveId(clientId,'clientId');
 const rid=positiveId(recordsetId,'recordsetId');
 const qid=positiveId(endDateQuestionId,'endDateQuestionId');
 const endDateMs=parseSubassessmentCalendarDateMs(endDate);
 const strings=[
  moduleBaseUrl,
  wire.policy,
  RPC_INTERFACE,
  'addClientRecordsetAnswers',
  'I',
  DATE_TYPE,
  ANSWER_ARRAY_TYPE,
  ANSWER_TYPE,
  BOOLEAN_TYPE,
  INTEGER_TYPE,
  ANSWER_KIND_TYPE,
 ];
 const tokens=[
  '7','0',String(strings.length),...strings,
  '1','2','3','4','3','5','6','7',
  String(rid),'0','7','1',
  '8','9','1','0','0','0','0',
  '10',String(cid),'0','0',
  '10',String(qid),'0',
  '11','1','0','0',
  '6',encodeGwtLong(endDateMs),
  '0','0','0','0','0','',
 ];
 return {
  url:`${moduleBaseUrl}service/AssessmentDataService`,
  headers:wire.headers,
  body:tokens.join('|'),
 };
}

/** Direct GWT-RPC helper for subassessment recordset edits without UI navigation or modal clicks. */
export function createSubassessmentUi({page}) {
 const connection=pageConnection(page);
 const base=connection.moduleBaseUrl;
 const expectedPath=`${base}index.html`;
 attachSessionWire(page,base);

 const inModule=()=>{
  try{
   const url=new URL(page.url());
   return url.origin+url.pathname===expectedPath;
  }catch{
   return false;
  }
 };

 return {
  connection,
  /** True when the page is on the configured tenant application and has a live GWT-RPC wire context. */
  hasWire(){
   return inModule()&&Boolean(getSessionWire(page,base));
  },
  /** Set the end-date cell of an existing subassessment recordset via AssessmentDataService.addClientRecordsetAnswers. */
  async setEndDate({clientId,recordsetId,endDateQuestionId,endDate,timeoutMs=30000}){
   const cid=positiveId(clientId,'clientId');
   const rid=positiveId(recordsetId,'recordsetId');
   const qid=positiveId(endDateQuestionId,'endDateQuestionId');
   parseSubassessmentCalendarDateMs(endDate);
   return withPageLock(page,async()=>{
    if(!inModule())throw new SubassessmentUiError('PAGE_UNAVAILABLE','Configured WellSky application page required');
    const wire=getSessionWire(page,base);
    if(!wire)throw new SubassessmentUiError('WIRE_UNAVAILABLE','Active GWT-RPC wire context is unavailable');
    const req=buildSetRecordsetEndDateRpc({
     moduleBaseUrl:base,
     wire,
     clientId:cid,
     recordsetId:rid,
     endDateQuestionId:qid,
     endDate,
    });
    const response=await postGwtRpc(page,req,timeoutMs);
    if(response.status!==200){
     throw new SubassessmentUiError('GWT_RPC_FAILED',`Subassessment end-date RPC failed with HTTP ${response.status}`);
    }
    if(typeof response.body!=='string'||response.body.startsWith('//EX[')){
     throw new SubassessmentUiError('GWT_RPC_EXCEPTION','WellSky rejected the subassessment end-date RPC');
    }
    if(!response.body.startsWith('//OK[')||!response.body.includes(RECORDSET_MARKER)||!response.body.includes(String(rid))){
     throw new SubassessmentUiError('GWT_RPC_FAILED','Unexpected subassessment end-date RPC response');
    }
    return {
     source:'gwt-rpc',
     tenant:connection.tenant,
     clientId:cid,
     recordsetId:rid,
     endDateQuestionId:qid,
     endDate,
    };
   });
  },
 };
}
