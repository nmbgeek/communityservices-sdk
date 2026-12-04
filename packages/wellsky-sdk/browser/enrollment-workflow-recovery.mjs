import {AuthError as CommonJsAuthError} from '../dist/cjs/errors.js';
import {AuthError,parseRestInstant} from '../dist/esm/index.js';

export const standardAnswerPost = 'POST /assessments/create/{clientId}/{assessmentCode}';
export const mobileRowPost = 'POST /assessmentsmobile/AddAssessmentAnswer/{clientId}/{assessmentCode}';

export function rejectedPost(error, operation) {
 return (error instanceof AuthError || error instanceof CommonJsAuthError) && error.status === 401 && error.operation === operation;
}

export function completeQuestions(response, allowSingle = false) {
 if (Array.isArray(response)) return response;
 if (!response || typeof response !== 'object') return [];
 const rows = response.value ?? response.values ?? (allowSingle && typeof response.virt_field_name === 'string' ? [response] : null);
 if (!Array.isArray(rows) || response.nextLink != null || response['@odata.nextLink'] != null ||
     ('values' in response && ('value' in response || response.count !== rows.length)) ||
     ['count','@odata.count'].some(key => key in response && response[key] !== rows.length)) return [];
 return rows;
}

export function blankTargets(response, targets, clientId) {
 const rows = completeQuestions(response);
 return targets.length > 0 && targets.every(target => {
  const matches = rows.filter(row => row && (row.virt_field_name === target.virt_field_name || row.question_id === target.question_id));
  if (matches.length !== 1) return false;
  const [row] = matches;
  return row.virt_field_name === target.virt_field_name && row.question_id === target.question_id &&
   row.question_type === target.question_type && (row.client_id === null || row.client_id === clientId) &&
   row.date_effective === null && (row.answer_value === null || row.answer_value === '') &&
   [row.answer_value_text,row.answer_value_code].every(value => value == null || value === '');
 });
}

export function hasPlannedRows(response, planned) {
 // Even a malformed envelope can provide evidence that a prior write partially landed.
 const lists = Array.isArray(response) ? [response] : [response?.value, response?.values];
 return lists.some(rows => Array.isArray(rows) && rows.some(q =>
  Array.isArray(q?.sub_assessment_answer_list) && q.sub_assessment_answer_list.length > 0 &&
  planned.some(row => row.parentField === q.virt_field_name || row.questionId === q.question_id)));
}

export function emptyRowParents(response, planned, clientId) {
 const rows = completeQuestions(response);
 const parents = new Map(planned.map(row => [row.parentField, row.questionId]));
 if (!parents.size || rows.some(row => !row || typeof row.virt_field_name !== 'string')) return false;
 for (const [field, id] of parents) {
  const matches = rows.filter(row => row.virt_field_name === field || row.question_id === id);
  if (matches.length !== 1) return false;
  const [parent] = matches;
  if (parent.virt_field_name !== field || parent.question_id !== id || parent.question_type !== 'sub_assessment' ||
      (parent.client_id != null && parent.client_id !== clientId) ||
      !Array.isArray(parent.sub_assessment_answer_list) || parent.sub_assessment_answer_list.length) return false;
 }
 return true;
}

// Get Help's old interim journal omitted the review date and the parent key. Its dated
// key is the only evidence linking that pending intent to a particular review day.
function sameReviewTarget(record, input) {
 if (record.reviewTarget) {
  return record.reviewTarget.enrollmentKey === input.enrollmentKey && record.reviewTarget.reviewDate === input.reviewDate;
 }
 return input.enrollmentKey.endsWith(':enrollment') &&
  input.key === input.enrollmentKey.slice(0, -':enrollment'.length) + ':interim:' + input.reviewDate.slice(0,10);
}

export async function unsubmittedInterim({record, entry, input, session, helpers, store, tenant}) {
 const connection = session?.connection;
 const context = entry?.context;
 if (!context || record.kind !== 'interim' || record.stage !== 'pending' || record.formSnapshot || entry.formSnapshot ||
     !Number.isSafeInteger(record.enrollmentId) || record.enrollmentId <= 0 || record.enrollmentId !== entry.enrollmentId ||
     !record.rows || Array.isArray(record.rows) || typeof record.rows !== 'object' ||
     Object.keys(record.steps).length || Object.keys(record.rows).length || record.reviewId || record.endSnapshots ||
     !sameReviewTarget(record,input) || context.clientId !== input.clientId ||
     ['clientId','providerId','type','entryDate'].some(key => context[key] !== record.context?.[key]) ||
     !connection?.moduleBaseUrl || connection.tenant !== tenant || typeof session.readEnrollment !== 'function' ||
     (helpers.moduleBaseUrl !== undefined && helpers.moduleBaseUrl !== connection.moduleBaseUrl)) return false;

 const scope = JSON.stringify([connection.moduleBaseUrl, tenant, record.enrollmentId]);
 return store.withLock(scope, async () => {
  const attempts = await store.read(scope);
  if (!Array.isArray(attempts) || attempts.length) return false;
  const {clientId} = input, {enrollmentId} = record;
  const snapshot = await session.readEnrollment({clientId,enrollmentId});
  return snapshot?.source === 'gwt-rpc' && snapshot.tenant === tenant &&
   snapshot.clientId === clientId && snapshot.enrollmentId === enrollmentId &&
   snapshot.grouped === false && snapshot.providerId === context.providerId && snapshot.enrollmentType === context.type &&
   parseRestInstant(snapshot.projectStartDate) === parseRestInstant(context.entryDate) &&
   snapshot.members?.length === 1 && snapshot.members[0].clientId === clientId && snapshot.members[0].enrollmentId === enrollmentId &&
   Array.isArray(snapshot.reviews) && snapshot.reviews.length === 0;
 });
}
