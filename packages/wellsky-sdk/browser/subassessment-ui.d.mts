import type {Page} from 'playwright-core';
import type {UiConnection} from './connection.mjs';

export type SubassessmentUiErrorCode =
 | 'INVALID_INPUT'
 | 'PAGE_UNAVAILABLE'
 | 'WIRE_UNAVAILABLE'
 | 'GWT_RPC_FAILED'
 | 'GWT_RPC_EXCEPTION';

export class SubassessmentUiError extends Error {
 readonly code: SubassessmentUiErrorCode;
 constructor(code: SubassessmentUiErrorCode, message: string, options?: ErrorOptions);
}

export interface SubassessmentEndDateInput {
 clientId: number;
 recordsetId: number;
 /** WellSky question_id of the subassessment's end-date child field (e.g. MONTHLYINCOMEEND). */
 endDateQuestionId: number;
 /** Calendar end date (YYYY-MM-DD), encoded as UTC noon matching WellSky's UI picker. */
 endDate: string;
 timeoutMs?: number;
}

export interface SubassessmentEndDateResult {
 source: 'gwt-rpc';
 tenant: string;
 clientId: number;
 recordsetId: number;
 endDateQuestionId: number;
 endDate: string;
}

export interface SubassessmentUi {
 readonly connection: UiConnection;
 hasWire(): boolean;
 setEndDate(input: SubassessmentEndDateInput): Promise<SubassessmentEndDateResult>;
}

export function createSubassessmentUi(options: {page: Page}): SubassessmentUi;
