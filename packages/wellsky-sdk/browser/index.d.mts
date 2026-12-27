import type {UiConnection,UiConnectionOptions} from './connection.mjs';
import type {Browser, BrowserContext, BrowserType, Page} from 'playwright-core';
import type {PicklistCatalogSnapshot,GwtEnrollmentExit,GwtEnrollmentHelpers,GwtEnrollmentSession,GwtEnrollmentSnapshot,GwtMutationStore} from '../dist/esm/index.js';
export interface SessionDiagnostic {
  event: 'session-interrupted'|'reauth-started'|'reauth-succeeded'|'reauth-failed'|'wrong-application';
  /** Canonical route assembled from configured origins and allowlisted components. */
  url: string;
  phase: 'lifecycle'|'preflight'|'after-failure'|'explicit';
  trigger: SessionAuthenticationSignal|'explicit'|'none'|'sdk-interrupted'|'target-closed'|'page-crashed'|'browser-disconnected'|'page-closed'|'navigation-interrupted';
  page: 'blank'|'okta-authorize'|'okta-sign-in'|'okta-other'|'wellsky-dashboard'|'wellsky-client'|'wellsky-provider'|'wellsky-application'|'wellsky-tenant-root'|'wellsky-tenant-other'|'wellsky-other'|'other-origin'|'unknown';
}
export interface LoginOptions extends UiConnectionOptions {
  chromium: BrowserType;
  envFile?: string;
  onSessionDiagnostic?: (event:SessionDiagnostic)=>void;
  executablePath?: string;
  timeoutMs?: number;
  passwordRecovery?: false | PasswordRecoveryOptions;
}
/** Enabled by default with a private per-user file journal. Share a store across hosts. */
export interface PasswordRecoveryOptions {store?:UiMutationStore;appendCharacter?:string;}
export class LoginError extends Error {
  readonly code:'PASSWORD_EXPIRED'|'RECOVERY_UNCERTAIN'|'RECOVERY_CONFIGURATION'|'LOGIN_FAILED';
  readonly stage:string;
  readonly recoveryStage?:string;
}
export interface EnsureAuthenticatedOptions {
  /** Force a read-only server check even if no 401 or login prompt was seen yet. */
  probe?: boolean;
  /** Run a read-only server check and reset WellSky's client-side idle timer when idle for at least this many milliseconds since the last login, reauth, or UI timer reset. */
  maxIdleMs?: number;
}
export interface KeepAliveOptions {
  /** Reload the tenant dashboard (when no dialog is open) or dismiss the Continue Session dialog to reset WellSky's client-side idle timer. Defaults to true. */
  resetIdleTimer?: boolean;
}
export interface KeepAliveResult {
  alive: boolean;
  status?: number;
}
export interface UiSession {readonly connection:UiConnection;browser: Browser;context: BrowserContext;page: Page;passwordRecovery:'restored-original'|'not-needed';ensureAuthenticated(options?:EnsureAuthenticatedOptions):Promise<void>;keepAlive(options?:KeepAliveOptions):Promise<KeepAliveResult>;reauthenticate():Promise<void>;close():Promise<void>;}
export interface PlaywrightGwtOptions {page:Page;tenant:string;moduleBaseUrl:string;}
export interface PlaywrightEnrollmentSnapshot extends GwtEnrollmentSnapshot {providerId:number;enrollmentType:string;exits:readonly GwtEnrollmentExit[];groupId?:number|string|null;grouped?:boolean;householdId?:number|null;}
export interface EnrollmentListRow {
 enrollmentId:number;clientId:number;enrollmentProvider:number;type:string;
 projectStartDate:string;projectExitDate:string|null;isActive:boolean;
 /** An enrollment group pointer, not a household identifier or member count. */
 groupId:number|string|null;grouped:boolean;
 /** Native enrollment association, distinct from groupId and current household membership. */
 householdId?:number|null;
}
export interface EnrollmentListSnapshot {
 source:'gwt-rpc';tenant:string;clientId:number;count:number;values:EnrollmentListRow[];
}
export interface RaceEthnicityHistory {
 source:'gwt-rpc';tenant:string;clientId:number;questionId:number;
 answers:Array<{answerId:number;clientId:number;questionId:number;effectiveDate:string;optionId:number|null;categoryText:string}>;
}
export interface EnrollmentReader {
  /** Current raw demographic answer used by Summary. Earlier answers are not projected as verified. */
  readRaceEthnicity?(target:{clientId:number;questionId:number}):Promise<RaceEthnicityHistory>;
  readonly connection?:UiConnection;
  /** Exact full names for explicit REST option IDs; does not read existing answers. */
  readPicklistOptions?(target:{clientId:number;optionIds:readonly number[]}):Promise<PicklistCatalogSnapshot>;
  /** Fresh identity only after a full read of the same enrollment. Leaves the editor open. */
  readEnrollmentIdentity?(target:{clientId:number;enrollmentId:number}):Promise<Pick<PlaywrightEnrollmentSnapshot,'tenant'|'clientId'|'enrollmentId'|'providerId'|'enrollmentType'>>;
  readEnrollment(target:{clientId:number;enrollmentId:number}):Promise<PlaywrightEnrollmentSnapshot>;
  /** Batched authoritative read across multiple enrollment targets in one GWT-RPC pass. */
  readEnrollmentCohort?(targets:readonly {clientId:number;enrollmentId:number}[]):Promise<PlaywrightEnrollmentSnapshot[]>;
  /** Built-in sessions supply this complete, counted list, including exited entries.
   * Legacy custom readers without it retain REST list behavior. */
  listEnrollments?(target:{clientId:number}):Promise<EnrollmentListSnapshot>;
}
export interface EnrollmentCatalogReader extends EnrollmentReader {
 readRaceEthnicity(target:{clientId:number;questionId:number}):Promise<RaceEthnicityHistory>;
 readPicklistOptions(target:{clientId:number;optionIds:readonly number[]}):Promise<PicklistCatalogSnapshot>;
 listEnrollments(target:{clientId:number}):Promise<EnrollmentListSnapshot>;
}
export function openUiSession(options:LoginOptions):Promise<UiSession>;
/** The read-only enrollment session shares the page lock with mutation helpers. */
export function openEnrollmentSession(options:LoginOptions&{store:GwtMutationStore & UiMutationStore}):Promise<UiSession&{helpers:GwtEnrollmentHelpers;enrollmentSession:EnrollmentCatalogReader;workflows:ClientWorkflows}>;
export function createPlaywrightGwtSession(options:PlaywrightGwtOptions):Omit<GwtEnrollmentSession,'readEnrollment'>&EnrollmentCatalogReader;
export function createPlaywrightEnrollmentHelpers(options:PlaywrightGwtOptions&{store:GwtMutationStore}):GwtEnrollmentHelpers;

/** Durable JSON journal. Use a separate namespace from enrollment intents. */
export interface UiMutationStore {
  withLock<T>(scope:string,work:()=>Promise<T>):Promise<T>;
  read(scope:string):Promise<readonly unknown[]>;
  write(scope:string,records:readonly unknown[]):Promise<void>;
}
export interface BrowserAttachment {
  attachmentId:number;entityId:number|null;entityType:string;entityName:string;
  name:string;extension:string;description:string|null;
}
export type AttachmentConflictReason='intent-changed'|'duplicate-name'|'identity-changed'|'content-changed'|'unresolved';
export class AttachmentConflictError extends Error {
  constructor(reason:AttachmentConflictReason,message:string);
  readonly code:'ATTACHMENT_CONFLICT';
  readonly reason:AttachmentConflictReason;
}
export type SessionAuthenticationSignal='tenant-401'|'login-prompt'|'session-probe';
export type ClientReadinessReason='dialog-open'|'wrong-client'|'wrong-application'|'login-prompt'|'session-expired'|'loading'|'missing-client-heading'|'missing-mapped-request'|'profile-tab-unavailable'|'page-unavailable';
export interface BrowserCaseNote {noteId:number;goalId:number;clientId:number;noteDate:string;note:string;providerId:number;}
export interface ClientWorkflows {
 readonly connection?:import("./connection.mjs").UiConnection;
  listAttachments(clientId:number):Promise<BrowserAttachment[]>;
  downloadAttachment(input:{clientId:number;attachmentId:number}):Promise<Uint8Array>;
  uploadAttachment(input:{clientId:number;location:{kind:'profile'|'case-plans'}|{kind:'goal';goalId:number};file:{name:string;mimeType?:string;buffer:Uint8Array};description?:string}):Promise<{outcome:'written'|'reconciled'|'already-present';attachment:BrowserAttachment;checksum:string;preparationRecovery?:{authenticationSignal:SessionAuthenticationSignal;readinessReason?:ClientReadinessReason}}>;
  listCaseNotes(input:{clientId:number;goalId:number}):Promise<BrowserCaseNote[]>;
  createCaseNote(input:{key?:string;clientId:number;goalId:number;providerId:number;noteDate:string;note:string}):Promise<{outcome:'written'|'reconciled'|'already-present';note:BrowserCaseNote}>;
}
export function createClientWorkflows(options:{page:Page;store:UiMutationStore}):ClientWorkflows;
export function createFileGwtMutationStore(directory:string):GwtMutationStore & UiMutationStore;
export * from './service-recording.mjs';
export * from './ssvf-rules.mjs';
export * from './path-rules.mjs';
export * from './program-discovery.mjs';
export * from './enrollment-workflow.mjs';
export {entryExitTypes} from './entry-exit-types.mjs';
export * from './member-entry-date.mjs';
export * from './household-exit.mjs';
export * from './enrollment-deletion.mjs';
export * from './exit-deletion.mjs';

export class SessionInterruptedError extends Error {readonly code:'SESSION_INTERRUPTED';readonly authenticationSignal?:SessionAuthenticationSignal;readonly reauthenticated:boolean;readonly status?:number;readonly authenticationStatus?:number;readonly step?:string;readonly reauthenticationCause?:unknown;constructor(reauthenticated:boolean,options?:ErrorOptions&{authenticationSignal?:SessionAuthenticationSignal;authenticationStatus?:number;reauthenticationCause?:unknown});}
export * from './client-profile.mjs';
export * from './client-read-ui.mjs';
export * from './date-of-birth.mjs';
export * from './households.mjs';
export * from './client-creation.mjs';
export * from './case-plans.mjs';
export * from './need-recording.mjs';
export * from './shelters.mjs';
export * from './shelter-inventory.mjs';

export * from './current-living-situation.mjs';
export * from './coordinated-entry-event.mjs';

export {resolveUiConnection} from './connection.mjs';
export type {UiConnection,UiConnectionOptions} from './connection.mjs';

export * from './race-ethnicity.mjs';

export * from './business-objects.mjs';
export * from './session-mode.mjs';
export * from './subassessment-ui.mjs';
