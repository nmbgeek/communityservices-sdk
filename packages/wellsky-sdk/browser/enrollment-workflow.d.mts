import type {EntryExitType} from './entry-exit-types.mjs';
export type {EntryExitType} from './entry-exit-types.mjs';
import type {BirthDateHistoryReason,DateOfBirth} from './date-of-birth.mjs';
import type {FormWriteLabels, PicklistCatalogSnapshot, Answers, AssessmentDefinition, EncodingOptions, GwtEnrollmentHelpers, Provider, WellSkyClient} from '../dist/esm/index.js';
import type {UiMutationStore,EnrollmentReader} from './index.mjs';
import type {ProviderAssessmentItem, ProgramDiscovery} from './program-discovery.mjs';
import type {HouseholdExitUi,HouseholdExitDetailInput} from './household-exit.mjs';
import type {MemberEntryDatePort} from './member-entry-date.mjs';

export interface EnrollmentSubassessmentPlan {
  /** Stable source row key, retained across retries. */
  key:string;
  parentField:string;
  answers:Answers;
}
export interface EnrollmentEndDatePlan {
  parentField:string;
  recordsetId:number;
  /** Used to reject an end date before the stored row's start. */
  startDateField:string;
  endDateField:string;
  endDate:string;
}
/** Every editable top-level field needs an answer, subassessment operation,
 * explicit applicability reason, or a nonempty value to carry forward.
 * The application determines applicability and required verification types. */
export interface EnrollmentAssessmentPlan {
  /** Revision returned by discovery when building this plan. */
  schemaRevision?:string;
  /** SVPPROFDOB requires {value:'YYYY-MM-DD'} and the birthDates dependency. Other date answers remain timestamps. */
  answers?:Answers;
  subassessments?:EnrollmentSubassessmentPlan[];
  /** Changes the original rows in place. New standard workflows require rowWriteMode before making this mobile write. */
  endDates?:EnrollmentEndDatePlan[];
  rowWriteMode?:'mobile-in-place';
  notApplicable?:Record<string,string>;
  carryForward?:string[];
}
/** Exact location identifiers returned by getProviderAssessments, not assessment codes. */
export interface EnrollmentAssessmentLocations {entry:string;interim:string;exit?:string;}
export interface EnrollmentDiscoveryInput {
  clientId:number;
  providerId:number;
  type:EntryExitType;
  /** Timezone-qualified timestamp with whole-second precision. */
  entryDate:string;
}
export interface EnrollmentWorkflowDiscovery {
  formRevision?:string;
  schemaRevision?:string;
  writeLabels?:FormWriteLabels;
  /** Current exact label catalog when automatic browser discovery is available. */
  picklistOptions?:PicklistCatalogSnapshot;
  provider:Provider;
  entry:{assessment:ProviderAssessmentItem;definition:AssessmentDefinition};
  interim:{assessment:ProviderAssessmentItem;definition:AssessmentDefinition}|null;
}
export interface EnrollmentWorkflowInput extends EnrollmentDiscoveryInput {
  key:string;
  assessment:EnrollmentAssessmentPlan;
}
export interface InterimWorkflowInput {
  /** Edit a previously verified Update with a new key. A differing answer at that
   * instant must still match the supplied baseline. Requires standard writes. */
  amendReview?:{enrollmentId:number;reviewId:number;previousAnswers?:Answers};
  key:string;
  /** Key of a verified entry in the same durable store and client scope. */
  enrollmentKey:string;
  clientId:number;
  reviewDate:string;
  assessment:EnrollmentAssessmentPlan;
}
/** A standalone enrollment created or adopted by createEnrollment in this store. */
export interface ExitEnrollmentInput extends HouseholdExitDetailInput {
  key:string;
  enrollmentKey:string;
  clientId:number;
  exitDate:string;
  destination:string;
  reasonForLeaving:string;
  assessment:EnrollmentAssessmentPlan;
}
export interface EntryRowCorrection {
 /** Original subassessment row key from createEnrollment, never a new row key. */
 key:string;parentField:string;answers?:Answers;clear?:string[];
}
export interface EntryCorrectionInput {
 key:string;enrollmentKey:string;clientId:number;
 answers?:Answers;
 /** Explicit clears; an omitted field stays unchanged. Clear is distinct from No. */
 clear?:string[];
 /** Standard replaces the bound row. Mobile explicitly requests an in-place write with provider-only visibility. */
 rowWriteMode?:'standard'|'mobile-in-place';
 subassessments?:EntryRowCorrection[];
}
export interface EntryCorrectionResult extends EnrollmentWorkflowResult {enrollmentKey:string;}
export interface EntryCorrectionFailure {
 status?:number;
 kind?:'http'|'auth'|'timeout'|'network'|'aborted'|'protocol'|'validation'|'throttled'|'cooldown';
}
export interface EntryCorrectionResolution {
 kind:'not-applied';evidenceReference:string;resolvedAt:string;
}
export interface EntryCorrectionResolutionEvidence {
 key:string;enrollmentKey:string;clientId:number;enrollmentId:number;effectiveDate:string;matchesBefore:true;
 steps:Array<{name:string;state:'attempted'|'verified';failure?:EntryCorrectionFailure}>;
}
export interface ResolveEntryCorrectionInput {
 key:string;enrollmentKey:string;clientId:number;
 /** Opaque reference to independent non-application evidence, not a response body. */
 evidenceReference:string;
 /** Read-only confirmation using independent server/administrative evidence.
  * A 4xx response plus matchesBefore alone is not sufficient. */
 confirmNotApplied:(evidence:EntryCorrectionResolutionEvidence)=>boolean|Promise<boolean>;
}
export interface ResolveEntryCorrectionResult {
 key:string;enrollmentKey:string;clientId:number;outcome:'rejected'|'already-rejected';resolution:EntryCorrectionResolution;
}
export interface AdoptEnrollmentInput {key:string;clientId:number;enrollmentId:number;}
export interface AdoptHouseholdEnrollmentInput {
 key:string;householdId:number;headClientId:number;
 /** Complete linked cohort, including already exited participants. IDs are explicit, not inferred. */
 members:Array<{clientId:number;enrollmentId:number}>;
 /** Prepare a verified, open standalone head for its first addition to this existing household. */
 prepareStandaloneHead?:true;
}
export interface HouseholdEnrollmentDiscoveryInput {headClientId:number;headEnrollmentId:number;}
export type HouseholdEnrollmentDiscoveryResult = HouseholdEnrollmentDiscoveryInput & {
 householdId:number;providerId:number;type:string;members:Array<{clientId:number;enrollmentId:number}>;
} & ({householdSource:'native-enrollment';groupId:number|string}|{householdSource:'verified-membership';groupId?:never});
export interface AdoptHouseholdEnrollmentFromHeadInput extends HouseholdEnrollmentDiscoveryInput {key:string;}
export interface RegisterEntryRowsInput {
 key:string;enrollmentKey:string;clientId:number;
 rows:Array<{key:string;parentField:string;recordsetId:number}>;
}
export interface RegisterEntryRowsResult {
 key:string;enrollmentKey:string;clientId:number;enrollmentId:number;outcome:'verified'|'already-present';recordsetIds:Record<string,number>;
}
export interface EnrollmentWorkflowResult {
  key:string;
  outcome:'verified'|'already-present';
  clientId:number;
  enrollmentId:number;
  assessmentCode:string;
  /** The subassessment plan's stable row keys map to stored recordset IDs. */
  recordsetIds:Record<string,number>;
  effectiveDate:string;
  /** Fresh client API and UI verification of the member's calendar DOB. */
  birthDate?:{clientId:number;dateOfBirth:string;effectiveDate:string};
}
export interface InterimWorkflowResult extends EnrollmentWorkflowResult {
  reviewId:number;
  /** The SDK verified this review against a legacy entry journal and the pinned configured forms. */
  legacyEntrySchemaVerified?:true;
}
export interface ExitWorkflowResult extends EnrollmentWorkflowResult {projectExitDate:string;exitSubgroupId:string;}
/** An individual exit may have no linked exit subgroup. */
export interface ExitEnrollmentResult extends EnrollmentWorkflowResult {projectExitDate:string;exitSubgroupId:string|null;}
export interface ExitWorkflowDiscovery extends EnrollmentWorkflowDiscovery {exit:{assessment:ProviderAssessmentItem;definition:AssessmentDefinition};}
export interface EnrollmentWorkflowStatus {
  /** Present when the journal establishes durable discovery for this operation. */
  durableDiscovery?:true;
  /** Original journaled entry instant. Present on entry status. */
  entryDate?:string;
  key:string;
  kind:'entry'|'interim'|'exit'|'correction';
  stage:'pending'|'verified'|'rejected';
  assessmentCode:string;
  enrollmentId?:number;
  reviewId?:number;
  projectExitDate?:string;
  exitSubgroupId?:string|null;
  recordsetIds:Record<string,number>;
  steps:{name:string;state:'attempted'|'verified';failure?:EntryCorrectionFailure}[];
  /** Verified standard append receipts for this correction, including those awaiting deactivation. */
  rowReplacements?:Array<{key:string;parentField:string;originalRecordsetId:number;replacementRecordsetId:number;deactivation:'pending'|'attempted'|'verified'}>;
  resolution?:EntryCorrectionResolution;
}
export interface EnrollmentWorkflow {
  invalidateMetadata(input:Omit<EnrollmentDiscoveryInput,'clientId'>):Promise<void>;
  discover(input:EnrollmentDiscoveryInput):Promise<EnrollmentWorkflowDiscovery>;
  discoverExit(input:EnrollmentDiscoveryInput):Promise<ExitWorkflowDiscovery>;
  /** Legacy standalone journals can attest to the original standard answer POST returning HTTP 401. */
  createEnrollment(input:EnrollmentWorkflowInput,options?:{priorStandardAnswersUnauthorized?:boolean}):Promise<EnrollmentWorkflowResult>;
  /** Replan only an unsubmitted standalone review. Optional new group fields must reproduce the original schema when removed. */
  createInterim(input:InterimWorkflowInput,options?:{recoverUnsubmitted?:boolean;addedSubassessments?:readonly string[]}):Promise<InterimWorkflowResult>;
  /** Standalone participant only. Linked household participants use exitHousehold. */
  exitEnrollment(input:ExitEnrollmentInput):Promise<ExitEnrollmentResult>;
  /** Patch an open entry at its original timestamp, before any review or exit. */
  correctEntry(input:EntryCorrectionInput):Promise<EntryCorrectionResult>;
  /** Bind explicit existing row IDs to stable keys without writing HMIS records. */
  registerEntryRows(input:RegisterEntryRowsInput):Promise<RegisterEntryRowsResult>;
  /** Resolve a unique current household satisfying full-cohort membership/head/date checks. */
  discoverHouseholdEnrollment(input:HouseholdEnrollmentDiscoveryInput):Promise<HouseholdEnrollmentDiscoveryResult>;
  /** Verify unchanged state and independently confirmed rejection; keeps the attempt history. */
  resolveEntryCorrection(input:ResolveEntryCorrectionInput):Promise<ResolveEntryCorrectionResult>;
  /** Verify an existing standalone entry and journal it without an HMIS write. */
  adoptEnrollment(input:AdoptEnrollmentInput):Promise<EnrollmentWorkflowResult>;
  /** Verify all existing linked entries, original head and dates; no HMIS writes. */
  adoptHouseholdEnrollment(input:AdoptHouseholdEnrollmentInput|AdoptHouseholdEnrollmentFromHeadInput):Promise<HouseholdEnrollmentResult>;
  /** Reads the local journal only. A verified journal is not fresh server verification. */
  getStatus(input:{clientId:number;key:string}):Promise<EnrollmentWorkflowStatus|null>;
  createHouseholdEnrollment(input:HouseholdEnrollmentInput):Promise<HouseholdEnrollmentResult>;
  addHouseholdMembers(input:HouseholdMemberAdditionInput):Promise<HouseholdEnrollmentResult>;
  createHouseholdInterim(input:HouseholdInterimInput):Promise<HouseholdInterimResult>;
  exitHousehold(input:HouseholdExitInput):Promise<HouseholdExitResult>;
  /** Local progress only. Member keys can be passed to getStatus for individual steps. */
  getHouseholdStatus(input:{headClientId:number;key:string}):Promise<HouseholdWorkflowStatus|null>;
}
export interface HouseholdMemberPlan {clientId:number;assessment:EnrollmentAssessmentPlan;}
export interface HouseholdEnrollmentInput extends Omit<EnrollmentDiscoveryInput,'clientId'> {
  key:string;
  /** Existing household with all selected clients already joined at entry. */
  householdId:number;
  headClientId:number;
  /** At least two unique clients, including the head. Order is immaterial. */
  members:HouseholdMemberPlan[];
}
export interface HouseholdMemberAdditionInput {
  key:string;
  /** Stable key of the original verified household enrollment. */
  enrollmentKey:string;
  headClientId:number;
  /** Later than the original entry. Applies to the selected new clients only. */
  entryDate:string;
  /** At least one new client in the existing household, excluding the head. */
  members:HouseholdMemberPlan[];
}
export interface HouseholdInterimInput {
  key:string;
  enrollmentKey:string;
  headClientId:number;
  reviewDate:string;
  /** Nonempty selected subset of the enrolled cohort, including a singleton. The head may be excluded. */
  members:Array<HouseholdMemberPlan & Pick<InterimWorkflowInput,'amendReview'>>;
}
export interface HouseholdExitInput extends HouseholdExitDetailInput {
  key:string;
  enrollmentKey:string;
  headClientId:number;
  exitDate:string;
  /** Exact available labels from exitUi.listOptions. Shared only by selected members. */
  destination:string;
  reasonForLeaving:string;
  /** Nonempty selected subset of the enrolled cohort, including a singleton. The head may be excluded.
   * Assessment answers remain per person; unselected enrollments and exits are preserved. */
  members:HouseholdMemberPlan[];
}
export interface HouseholdEnrollmentResult {
  groupId?:number|string;
  householdSource?:'native-enrollment';
  key:string;
  outcome:'verified'|'already-present';
  householdId:number;
  headClientId:number;
  members:EnrollmentWorkflowResult[];
}
export interface HouseholdInterimResult extends Omit<HouseholdEnrollmentResult,'members'> {members:InterimWorkflowResult[];}
export interface HouseholdExitResult extends Omit<HouseholdEnrollmentResult,'members'> {members:ExitWorkflowResult[];}
export interface HouseholdWorkflowStatus {
  /** The original single-person enrollment was prepared for its first addition. */
  preparedStandaloneHead?:true;
  /** Present when the journal establishes durable discovery for this operation. */
  durableDiscovery?:true;
  /** Original journaled entry instant. Present on entry status. */
  entryDate?:string;
  groupId?:number|string;
  householdSource?:'native-enrollment';
  key:string;
  kind:'entry'|'addition'|'interim'|'exit';
  stage:'pending'|'verified';
  householdId:number;
  headClientId:number;
  members:Array<{clientId:number;key:string}&Partial<Omit<InterimWorkflowResult&ExitWorkflowResult,'clientId'|'key'>>>;
}
export interface EnrollmentWorkflowOptions {
  /** Require a native household and group receipt before attaching an additional member. */
  requireNativeHouseholdForAddition?:boolean;
  /** Permit a non-head on another open CE to receive a distinct member enrollment. */
  allowConcurrentMemberEnrollments?:boolean;
  activeMembershipsOnly?:boolean;
  /** Each revision applies from its UTC instant until the next revision. Capture a revision while its forms are live. */
  metadataCache?:{store:UiMutationStore;revisions:readonly {id:string;effectiveFrom:string}[]};
  /** Return the archived discover() result, or discoverExit() result when exitSchemaHash is present. The SDK verifies the snapshot against the journal. */
  readLegacyFormSnapshot?:(entry:EnrollmentDiscoveryInput & {schemaHash:string;exitSchemaHash?:string})=>Promise<EnrollmentWorkflowDiscovery | ExitWorkflowDiscovery | undefined>;
  /** HUD/VA have built-in mappings. Other types require locations from current provider discovery.
   * A mapping replaces all built-in locations for that type. Retain it across retries. */
  assessmentLocations?:Partial<Record<EntryExitType,EnrollmentAssessmentLocations>>;
  api:Pick<WellSkyClient,'tenant'|'clients'|'providers'|'enrollments'|'assessments'|'assessmentsMobile'|'subassessments'>&Partial<Pick<WellSkyClient,'households'>>;
  discovery:Pick<ProgramDiscovery,'getProviderAssessments'>;
  helpers:Pick<GwtEnrollmentHelpers,'createInterimUpdate'>&Partial<Pick<GwtEnrollmentHelpers,'addHouseholdMembers'>>;
  store:UiMutationStore;
  /** Required for SVPPROFDOB answers or carry-forward. Share this workflow's durable store. */
  birthDates?:DateOfBirth;
  /** Race and Ethnicity answers/carry-forward require readRaceEthnicity.
   * Required for exits and household operations. Household creation/additions also need api.households and helpers.addHouseholdMembers; native-linked adoption/reviews/exits do not. */
  enrollmentSession?:EnrollmentReader;
  /** Required for exitEnrollment and exitHousehold; the workflow owns its durable write journal. */
  exitUi?:HouseholdExitUi;
  /** Required to set the later entry date for newly attached household members. */
  memberEntryDatePort?:MemberEntryDatePort;
  /** New workflows use standard assessment writes for scalars and new rows. Set false for legacy routing. */
  standardAssessmentWrites?:boolean;
  /** In explicit legacy mobile mode, send these row groups through standard assessments. New standard workflows send all row groups there. */
  standardSubassessmentFields?:readonly string[];
  /** Optional additional provider access check. When supplied, it must return true before deactivation. */
  verifyReplacementVisibility?:(target:{clientId:number;enrollmentId:number;providerId:number;assessmentCode:string;parentField:string;originalRecordsetId:number;replacementRecordsetId:number})=>Promise<boolean>;
  /** Override the yes/no writer. Explicit mobile selects the legacy workflow when standardAssessmentWrites is omitted. */
  yesNoWrites?:'mobile'|'standard';
  /** Explicit tenant-verified override. When omitted, a configured readPicklistOptions reader supplies exact catalog labels automatically. */
  writeLabel?:EncodingOptions['writeLabel'];
}
export class EnrollmentWorkflowError extends Error {
  readonly discovery?:EnrollmentWorkflowDiscovery|ExitWorkflowDiscovery;
  readonly nextAction?:'staff-review';
  /** For DOB_HISTORICAL_BACKFILL_UNSUPPORTED, distinguishes a verified blank from an exact-date requirement. */
  readonly dobHistoryReason?:BirthDateHistoryReason;
  readonly reason:string;
  readonly code:string;
  readonly committed:false|'unknown';
  readonly operation?:string;
  readonly competingClientIds?:number[];
  readonly competingEnrollmentIds?:number[];
  /** Resolution-call failure does not establish the original correction's outcome. */
  readonly originalCommitted?:'unknown';
  readonly reauthenticated?:boolean;
  readonly fields?:string[];
  readonly status?:number;
  /** Failed durable stage, when known. The original write error is available as cause in memory. */
  readonly step?:string;
  constructor(reason:string,options?:ErrorOptions&{step?:string;code?:string;fields?:string[];competingClientIds?:number[];competingEnrollmentIds?:number[];status?:number;committed?:false|'unknown'});
}
/** An unavailable list is never evidence that no enrollment exists. */
export class EnrollmentReadError extends EnrollmentWorkflowError {
 readonly code:'ENROLLMENT_READ_FAILED';
 readonly clientId:number;
 readonly source:'rest'|'gwt-rpc';
 readonly phase:'preflight'|'reconciliation';
 /** false only when this workflow has not attempted a server write. */
 readonly committed:false|'unknown';
 constructor(options:{clientId:number;source:'rest'|'gwt-rpc';writeAttempted:boolean;cause?:unknown});
}
/** Tenant-configured. Retain stable keys and one durable store for all cooperating writers.
 * A partial or uncertain write requires reconciliation; no automatic write replay occurs. */
export function createEnrollmentWorkflow(options:EnrollmentWorkflowOptions):EnrollmentWorkflow;
