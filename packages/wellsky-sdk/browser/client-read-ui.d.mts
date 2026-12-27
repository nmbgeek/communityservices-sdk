import type {Page} from 'playwright-core';
import type {UiConnection} from './connection.mjs';

export type ClientReadFailure = 'unsupported'|'invalid-input'|'tenant-mismatch'|'session-interrupted'|
  'unauthorized'|'unavailable'|'incomplete'|'ambiguous'|'truncated';
export class ClientReadError extends Error {
  constructor(reason:ClientReadFailure);
  readonly code:'CLIENT_READ_FAILED';
  readonly reason:ClientReadFailure;
  readonly reviewRequired:true;
}

export interface ClientSearchCriterion {
  firstName?:string;
  lastName?:string;
  /** Calendar YYYY-MM-DD. Requires an indexed identifier or name. */
  dob?:string;
  /** Nine exact positions, including X for unknown digits. */
  ssn?:string;
  /** Four digits. Requires a last name. */
  ssnLast4?:string;
}

export interface BrowserClientIdentity {
  clientId:number;
  firstName:string;
  middleName:string;
  lastName:string;
  suffix:string;
  dob:string|null;
  ssn:string;
  ssnLast4:string|null;
  ssnDataQuality:string;
  veteranStatus:string;
}

export interface ClientReadDiagnostic {
  stage:'search'|'identity'|'household';
  status:ClientReadFailure|'found'|'empty'|'candidates';
  durationMs:number;
}

/** Empty means only that this bounded UI read completed with no visible matches. */
interface ReviewRequired {
  readonly transport:'browser';
  readonly reviewRequired:true;
}
export interface ClientReadUi {
  readonly connection:UiConnection;
  readonly capabilities:Readonly<ReviewRequired & {
    readOnly:true; requiresRest:false;
    searchClients:true; readIdentity:true; readHouseholdPeers:true;
    dobOnlySearch:false; enrollments:false; assessments:false; writes:false;
  }>;
  /** Union of exact criteria. Returns all counted pages or fails without a partial list. */
  searchClients(input:ClientSearchCriterion|readonly ClientSearchCriterion[]):Promise<ReviewRequired & {
    status:'candidates'|'empty'; candidates:BrowserClientIdentity[];
  }>;
  readIdentity(clientId:number):Promise<ReviewRequired & {status:'found';identity:BrowserClientIdentity}>;
  readHouseholdPeers(clientId:number):Promise<ReviewRequired & {status:'found'|'empty';clientIds:number[]}>;
}
export function createClientReadUi(options:{
  page:Page;
  tenant:string;
  onDiagnostic?:(event:ClientReadDiagnostic)=>void;
}):ClientReadUi;
