import {isDeepStrictEqual} from 'node:util';
import {completeQuestions, mobileRowPost, rejectedPost} from './enrollment-workflow-recovery.mjs';

const viewNames = ['current', 'dated', 'scoped'];
const positive = id => Number.isSafeInteger(id) && id > 0;

export async function readReplacementViews({api, path, at, readAt, providerName, type, normalizeRows, datedQuestions}) {
    const dated = datedQuestions ?? await api.assessments.get({path, query: {dateEffective: readAt}});
    const scoped = await api.enrollments.getAssessment({path, query: {
        dataCollectionPoint: 'entry', providerName, enrollmentType: type, startDate: at,
    }});
    return {dated: normalizeRows(completeQuestions(dated, true), 'dated'), scoped: normalizeRows(completeQuestions(scoped, true), 'scoped')};
}

/** Track both recordsets until a verified deactivation leaves only the replacement.
 * Each view has its own baseline because current and historical reads can have different neighbors. */
export async function applyEntryRowReplacements({api, path, target, at, providerId, type, record,
    verifyReplacementVisibility, readViews, persist, verifyEnrollment, ensureCurrent, markAttempted,
    failureDetails = () => ({}), makeError}) {
    const expected = structuredClone({current: record.before.rows, ...record.rowBaselines});
    const fail = reason => { throw makeError(reason, {code: 'ENTRY_REPLACEMENT_CONFLICT'}); };
    const uncertain = (name, cause) => makeError('uncertain entry correction requires reconciliation', {
        step: name, code: 'ENTRY_CORRECTION_UNCERTAIN', status: record.steps[name]?.failure?.status, cause,
    });

    function setReplacement(views, plan, id) {
        for (const name of viewNames) views[name][plan.parentField][id] = plan.expectedRow;
    }
    function removeOriginal(views, plan) {
        for (const name of viewNames) delete views[name][plan.parentField][plan.id];
    }

    for (const plan of record.rowPlans) {
        const original = record.before.rows[plan.parentField]?.[plan.id];
        if (!original || !viewNames.every(name => isDeepStrictEqual(original, expected[name]?.[plan.parentField]?.[plan.id]))) {
            fail('original entry row differs across current, dated and enrollment reads');
        }
        if (plan.replacementId !== undefined) {
            if (!positive(plan.replacementId) || record.steps['append:' + plan.id]?.state !== 'verified' ||
                viewNames.some(name => Object.hasOwn(expected[name][plan.parentField], plan.replacementId))) {
                fail('invalid journaled entry row replacement');
            }
            setReplacement(expected, plan, plan.replacementId);
        }
        if (record.steps['deactivate:' + plan.id]?.state === 'verified') {
            if (!plan.replacementId) fail('missing journaled replacement ID for deactivated entry row');
            removeOriginal(expected, plan);
        }
    }

    async function checkBaseline() {
        if (!isDeepStrictEqual(await readViews(), expected)) fail('entry rows changed since replacement preflight');
    }
    async function verifyMobileOriginal(plan) {
        const parents = completeQuestions(await api.assessmentsMobile.getAnswers({path}), true)
            .filter(question => question?.virt_field_name === plan.parentField || question?.question_id === plan.questionId);
        const parent = parents[0];
        if (parents.length !== 1 || parent.virt_field_name !== plan.parentField || parent.question_id !== plan.questionId || parent.question_type !== 'sub_assessment' ||
            parent.client_id != null && parent.client_id !== target.clientId ||
            !Array.isArray(parent.sub_assessment_answer_list) ||
            parent.sub_assessment_answer_list.filter(row => row?.recordset_id === plan.id).length !== 1) {
            fail('original entry row must be visible by ID under its mobile parent');
        }
    }

    async function attempt(name, send, inspect, retry401 = false) {
        let cause;
        if (!record.steps[name] || retry401) {
            await ensureCurrent();
            await verifyEnrollment();
            await checkBaseline();
            // Spend the retry before the request, including if the process stops before its acknowledgement.
            record.steps[name] = retry401 ? {state: 'attempted', retried401: true} : {state: 'attempted'};
            await persist();
            markAttempted();
            try { await send(); } catch (error) {
                cause = error;
                const failure = failureDetails(error);
                if (Object.keys(failure).length) {
                    record.steps[name].failure = failure;
                    if (name.startsWith('deactivate:') && failure.status === 401 && failure.kind === 'auth') {
                        record.steps[name].deactivationPostRejected = rejectedPost(error, mobileRowPost);
                    }
                    await persist();
                }
            }
        }
        // Verify the completed change even when the response was lost or a prior attempt is pending.
        let result;
        try { result = inspect(await readViews()); } catch (error) {
            throw uncertain(name, cause ? new AggregateError([cause, error], 'Correction write and reconciliation read failed') : error);
        }
        if (!result) throw uncertain(name, cause);
        record.steps[name] = {state: 'verified'};
        return result;
    }

    for (const plan of record.rowPlans) {
        if (plan.unchanged) continue;
        const append = 'append:' + plan.id, deactivate = 'deactivate:' + plan.id;
        if (!plan.replacementId) {
            if (!record.steps[append]) await verifyMobileOriginal(plan);
            const parent = {question_id: plan.questionId, question_type: 'sub_assessment',
                virt_field_name: plan.parentField, answer_value: '', subAssessmentQuestionAnswers: [plan.body]};
            const id = await attempt(append, () => api.enrollments.updateEntryAssessment({
                query: {enrollment_id: target.enrollmentId},
                body: {providerId, type, projectStartDate: at, assessmentCode: record.assessmentCode,
                    assessmentQuestions: [...record.requiredRowBody, parent]},
            }), observed => {
                const prior = expected.current[plan.parentField];
                const added = Object.keys(observed.current[plan.parentField]).filter(id => !Object.hasOwn(prior, id));
                if (added.length !== 1 || !positive(Number(added[0]))) return false;
                const candidate = Number(added[0]);
                if (viewNames.some(name => Object.hasOwn(expected[name][plan.parentField], candidate))) return false;
                const after = structuredClone(expected);
                setReplacement(after, plan, candidate);
                return isDeepStrictEqual(observed, after) && candidate;
            });
            plan.replacementId = id;
            setReplacement(expected, plan, id);
            await persist();
        }
        const previous = record.steps[deactivate];
        if (previous?.state === 'verified') continue;
        // 0.18.2 recorded only kind and status on this specific deactivation step.
        const retry401 = previous?.state === 'attempted' && !Object.hasOwn(previous, 'retried401') &&
            previous.failure?.status === 401 && previous.failure.kind === 'auth' &&
            (!Object.hasOwn(previous, 'deactivationPostRejected') || previous.deactivationPostRejected === true) &&
            isDeepStrictEqual(await readViews(), expected);
        if (!previous || retry401) {
            if (!retry401) await checkBaseline();
            if (verifyReplacementVisibility && await verifyReplacementVisibility({...target, providerId, assessmentCode: record.assessmentCode, parentField: plan.parentField,
                originalRecordsetId: plan.id, replacementRecordsetId: plan.replacementId}) !== true) {
                throw makeError('replacement visibility has not been verified for the intended provider', {
                    code: 'ENTRY_REPLACEMENT_VISIBILITY_UNVERIFIED', step: deactivate,
                });
            }
            await verifyMobileOriginal(plan);
        }
        const after = structuredClone(expected);
        removeOriginal(after, plan);
        await attempt(deactivate, () => api.assessmentsMobile.addAnswer({
            path, query: {dateEffective: at}, body: [{question_id: plan.questionId, question_type: 'sub_assessment',
                virt_field_name: plan.parentField, answer_value: '',
                subAssessmentQuestionAnswers: [{recordset_id: plan.id, isDeleted: true, subAssessments: []}]}],
        }), observed => isDeepStrictEqual(observed, after), retry401);
        removeOriginal(expected, plan);
        await persist();
    }
    await checkBaseline();
}
