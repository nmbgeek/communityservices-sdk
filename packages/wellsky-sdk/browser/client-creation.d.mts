import type {WellSkyClient} from '../dist/esm/index.js';
import type {UiMutationStore} from './index.mjs';
export type VeteranStatus='Yes (HUD)'|'No (HUD)'|"Client doesn't know (HUD)"|'Client prefers not to answer (HUD)'|'Data not collected (HUD)';
export interface ClientCreationInput {
 sourceId:string;
 body:{firstName:string;lastName:string;dateEffective:string;middleName?:string;suffix?:string;search_alias?:string;nameDataQuality?:string;socSecNo?:string;ssnDataQuality?:string;veteranStatus?:VeteranStatus};
 /** Explicitly create a distinct person despite flagged candidates. Never merges. */allowDistinctClient?:boolean;
}
export interface ClientCreationResult {sourceId:string;clientId:number;outcome:'verified'|'already-present';}
export interface ClientCreateOptions {
 /** A complete independent search of the submitted identity. Required for changed normalized names or recovery without a receipt. */
 checkMissing?:()=>Promise<'missing'|'possible-match'|'incomplete'>;
 /** Ignore a candidate only when both its ID and its current record qualify. */
 excludedCandidateIds?:readonly number[];
 canExcludeCandidate?:(row:Readonly<Record<string,unknown>>)=>boolean;
}
export interface ClientCreator {
 create(input:ClientCreationInput, options?:ClientCreateOptions):Promise<ClientCreationResult>;
 /** Operator must verify this ID belongs to the attempted create before calling. No server write. */
 resolveCreated(input:ClientCreationInput&{clientId:number}):Promise<ClientCreationResult>;
 lookup(sourceId:string):Promise<{clientId:number|null;stage:'attempted'|'created'|'verified'}|null>;
}
export function createClientCreator(options:{
 api:WellSkyClient;store:UiMutationStore;
 normalizeNamePart?:(value:string)=>string;
 /** Only a first submission adopts the formatted capitalization. */
 formatNewName?:(value:string,field:'firstName'|'middleName'|'lastName'|'suffix')=>string;
}):ClientCreator;
