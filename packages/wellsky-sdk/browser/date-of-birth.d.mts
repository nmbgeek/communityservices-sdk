import type {Page} from 'playwright-core';
import type {WellSkyClient} from '../dist/esm/index.js';
import type {EnrollmentReader,UiMutationStore} from './index.mjs';
/** Further classifies DOB_HISTORICAL_BACKFILL_UNSUPPORTED. */
export type BirthDateHistoryReason='blank-at-effective-date'|'exact-instant-required';
export interface BirthDateEntry {enrollmentId:number;assessmentName:string;}
export interface BirthDateUpdate {
 clientId:number;key:string;assessmentCode:string;
 /** Strict calendar date, not a timestamp. */dateOfBirth:string;
 /** Explicit instant. Never moved to avoid an existing-answer conflict. */effectiveDate:string;
 /** Required to correct a DOB at the same effective timestamp as this enrollment's entry. */entry?:BirthDateEntry;
 /** Required to backfill a historical DOB on a verified enrollment. */
 entryTarget?:{providerId:number;type:string};
 /** When set, require verification of this later revision. */
 laterEffectiveDate?:string;
 /** Effective instant of the dated answer in effect at entry, when already verified. */
 historicalEffectiveDate?:string;
}
export interface DateOfBirthUi {
 readonly connection?:import("./connection.mjs").UiConnection;
 validateRestDate(dateOfBirth:string):Promise<void>;
 read(clientId:number):Promise<string|null>;
 correctAtEntry(input:BirthDateUpdate&{expectedDateOfBirth:string|null;beforeSave:()=>Promise<void>}):Promise<void>;
}
export interface BirthDateSnapshot {clientId:number;dateOfBirth:string|null;effectiveDate:string|null;}
export interface DateOfBirth {
 readonly historicalEntryBackfill?:boolean;
 read(input:{clientId:number;assessmentCode:string}):Promise<BirthDateSnapshot>;
 /** Read-only preflight; allowEntryCorrection reserves no write and creates no enrollment. */
 validate(input:{clientId:number;assessmentCode:string;dateOfBirth:string;effectiveDate:string;allowEntryCorrection?:boolean}):Promise<BirthDateSnapshot&{historicalEffectiveDate?:string;historicalEntryBlank?:boolean}>;
 /** allowLater permits the same calendar value at a newer effective timestamp. */
 verify(input:{clientId:number;assessmentCode:string;dateOfBirth:string;effectiveDate:string;allowLater?:boolean;laterEffectiveDate?:string;historicalEffectiveDate?:string}):Promise<BirthDateSnapshot&{dateOfBirth:string;effectiveDate:string}>;
 update(input:BirthDateUpdate):Promise<{clientId:number;dateOfBirth:string;effectiveDate:string;method:'rest'|'ui'|'historical-read'|'historical-entry';laterEffectiveDate?:string;historicalEffectiveDate?:string;outcome:'verified'|'already-present'}>;
}
export function validateBirthDate(value:unknown):string;
export function createDateOfBirth(options:{api:WellSkyClient;ui:DateOfBirthUi;store:UiMutationStore;entryBackfill?:Pick<EnrollmentReader,'readEnrollment'>&{assessmentCode:string}}):DateOfBirth;
export function createDateOfBirthUi(options:{page:Page}):DateOfBirthUi;
