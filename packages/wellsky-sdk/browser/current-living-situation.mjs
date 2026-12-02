import {createCatalogWriteLabelResolver, createReadBackWriteLabelResolver, encodeAnswers, encodeNewSubassessmentRow, flattenQuestions, parseRestInstant, toItems} from '../dist/esm/index.js';
import {createRowRecorder, rowHelpers, object, positive, nonempty} from './subassessment-row-recorder.mjs';

const fail = reason => { throw new CurrentLivingSituationConflictError(reason); };
export class CurrentLivingSituationConflictError extends Error {
    constructor(reason) { super(`Current Living Situation: ${reason}`); this.name = 'CurrentLivingSituationConflictError'; this.code = 'CURRENT_LIVING_SITUATION_CONFLICT'; this.reason = reason; }
}
const {instant, exactFields, childIndex} = rowHelpers(fail);
function normalize(raw) {
    exactFields(raw, ['key', 'clientId', 'enrollmentId', 'assessmentCode', 'informationDate', 'livingSituation', 'endDate', 'verifiedBy', 'additionalAnswers']);
    if (!nonempty(raw.key) || !positive(raw.clientId) || !positive(raw.enrollmentId) || !nonempty(raw.assessmentCode) || !object(raw.livingSituation) || (raw.endDate !== undefined && raw.endDate !== null && raw.endDate !== '')) fail('invalid-input');
    if (raw.verifiedBy !== undefined && !object(raw.verifiedBy) || raw.additionalAnswers !== undefined && !object(raw.additionalAnswers)) fail('invalid-input');
    return {key: raw.key, clientId: raw.clientId, enrollmentId: raw.enrollmentId, assessmentCode: raw.assessmentCode, informationDate: instant(raw.informationDate), livingSituation: structuredClone(raw.livingSituation), endDate: '', ...(raw.verifiedBy !== undefined ? {verifiedBy: structuredClone(raw.verifiedBy)} : {}), additionalAnswers: structuredClone(raw.additionalAnswers ?? {})};
}
function compile(definition, fields, input, entryDate, tenant, standardWrites) {
    const {parent, index} = childIndex(definition, input.assessmentCode, fields.parentField, tenant);
    for (const role of ['startDate', 'endDate', 'informationDate']) if (index.get(fields[role])?.questionType !== 'date') fail('date-field-unavailable');
    if (index.get(fields.livingSituation)?.questionType !== 'lookup') fail('living-situation-picklist-unavailable');
    if (index.get(fields.endDate).mandatory === true) fail('platform-requires-end-date');
    const reserved = Object.values(fields);
    if (Object.keys(input.additionalAnswers).some(field => reserved.includes(field))) fail('reserved-field-override');
    const answers = {...input.additionalAnswers, [fields.startDate]: {value: entryDate}, [fields.endDate]: {value: ''}, [fields.informationDate]: {value: input.informationDate}, [fields.livingSituation]: input.livingSituation};
    if (input.verifiedBy !== undefined) {
        const question = index.get(fields.verifiedBy);
        if (!question || !['textbox', 'textarea', 'lookup', ...(standardWrites ? ['provider'] : [])].includes(question.questionType)) fail('verified-by-representation-unsupported');
        if (['textbox', 'textarea'].includes(question.questionType) && (!('value' in input.verifiedBy) || typeof input.verifiedBy.value !== 'string' || !input.verifiedBy.value.trim())) fail('verified-by-text-required');
        answers[fields.verifiedBy] = input.verifiedBy;
    }
    const encoded = encodeAnswers(parent.children, answers, {endpoint: standardWrites ? 'standalone' : 'mobile', writeLabel: (_question, option) => String(option.id)});
    if (!encoded.some(q => q.virt_field_name === fields.livingSituation && q.answer_value)) fail('living-situation-required');
    for (const q of index.values()) {
        if (q.mandatory === true && !encoded.some(answer => answer.virt_field_name === q.fieldName && answer.answer_value !== '')) fail(`platform-required-field:${q.fieldName}`);
    }
    // Do not invent answers for omitted optional questions. Verify every answer sent.
    return {parent, encoded, answers};
}

async function prepareStandard({api, enrollmentSession, writeLabel}, input, {parent, answers}, definition) {
    if (typeof api?.assessments?.create !== 'function') fail('standard-writer-required');
    const path = {clientId: input.clientId, assessmentCode: input.assessmentCode};
    const dateEffective = new Date(Date.parse(input.informationDate) + 1000).toISOString();
    const response = await api.assessments.get({path, query: {dateEffective}});
    const rows = toItems(response);
    if (!Array.isArray(rows) || object(response) && 'count' in response && response.count !== rows.length) fail('incomplete-assessment-read');
    if (!writeLabel && enrollmentSession?.readPicklistOptions) {
        const optionIds = [...new Set(flattenQuestions(definition.questions).flatMap(({question}) => question.options.map(option => option.id)))];
        const catalog = await enrollmentSession.readPicklistOptions({clientId: input.clientId, optionIds});
        if (catalog.clientId !== input.clientId) fail('picklist-catalog-client-mismatch');
        writeLabel = createCatalogWriteLabelResolver(definition, catalog);
    }
    writeLabel ??= createReadBackWriteLabelResolver(definition, [{tenant: api.tenant, response}]);
    const required = [];
    for (const q of definition.questions.filter(q => q.mandatory && !['label', 'blank'].includes(q.questionType) && q !== parent)) {
        // Only required lookup carry-forward has been verified for the standard contact payload.
        if (q.questionType !== 'lookup') fail('mandatory-answer-unavailable');
        const matches = rows.filter(row => row.question_id === q.questionId && row.virt_field_name === q.fieldName && row.question_type === q.questionType);
        if (matches.length !== 1) fail('mandatory-answer-unavailable');
        const {answer_value: value, date_effective: recorded} = matches[0];
        const hasValue = value !== null && value !== undefined && value !== '';
        if (hasValue || recorded) {
            const at = parseRestInstant(recorded);
            if (!Number.isFinite(at) || at > Date.parse(input.informationDate)) fail('mandatory-answer-unavailable');
        }
        let encoded = '';
        if (hasValue) {
            const option = q.options.find(option => String(option.id) === String(value));
            encoded = option && writeLabel(q, option);
            if (!encoded) fail('mandatory-answer-label-unavailable');
        }
        required.push({question_id: q.questionId, question_type: q.questionType, virt_field_name: q.fieldName, answer_value: encoded});
    }
    const children = encodeNewSubassessmentRow(parent, answers, {endpoint: 'standalone', writeLabel}).subAssessments;
    return [...required, {question_id: parent.questionId, question_type: 'sub_assessment', virt_field_name: parent.fieldName, answer_value: '', subAssessmentQuestionAnswers: [{subAssessments: children}]}];
}

/** One new recordset per contact key, even when two contacts have identical answers. */
export function createCurrentLivingSituationRecorder({api, store, fields: mapping, enrollmentSession, standardWrites = true, writeLabel}) {
    if (!store?.withLock || !store?.read || !store?.write) fail('api-and-store-required');
    if (typeof standardWrites !== 'boolean' || writeLabel !== undefined && typeof writeLabel !== 'function') fail('invalid-input');
    exactFields(mapping, ['parentField', 'startDate', 'endDate', 'informationDate', 'livingSituation', 'verifiedBy']);
    const fields = structuredClone(Object.fromEntries(Object.entries(mapping).filter(([, value]) => value !== undefined)));
    if (['parentField', 'startDate', 'endDate', 'informationDate', 'livingSituation'].some(role => !nonempty(fields[role])) || fields.verifiedBy !== undefined && !nonempty(fields.verifiedBy) || new Set(Object.values(fields)).size !== Object.keys(fields).length) fail('invalid-field-mapping');
    return createRowRecorder({api, store, enrollmentSession, fail, kind: 'current-living-situation', noun: 'contact', dateKey: 'informationDate', parentField: fields.parentField, normalize,
        compile(definition, input, enrollment) {
            const {parent, encoded, answers} = compile(definition, fields, input, enrollment.entryDate, api.tenant, standardWrites);
            return {parent, answers, expected: encoded, empty: [], intent: {fields, encoded},
                body: [{question_id: parent.questionId, question_type: 'sub_assessment', virt_field_name: fields.parentField, answer_value: '', subAssessmentQuestionAnswers: [{recordset_id: 0, isDeleted: false, subAssessments: encoded}]}]};
        },
        ...(standardWrites ? {prepare: (input, compiled, definition) => prepareStandard({api, enrollmentSession, writeLabel}, input, compiled, definition)} : {}),
        write: (input, body) => {
            const request = {path: {clientId: input.clientId, assessmentCode: input.assessmentCode}, query: {dateEffective: input.informationDate}, body};
            return standardWrites ? api.assessments.create(request) : api.assessmentsMobile.addAnswer(request);
        },
    });
}
