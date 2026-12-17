# Discover programs and manage enrollments

[Documentation index](README.md) · [Agent guide](../AGENTS.md)

The snippets are integration fragments. Your application supplies existing client and household IDs, stable source keys, and assessment plans. Use the [durable client and household helpers](durable-records.md) before enrolling new people. Client identity decisions and household membership remain separate from program participation.

## Programs, assessments and form definitions

```js
import {readProgramCatalog, flattenQuestions} from '@choiceapps/communityservices-sdk';
import {createProgramDiscovery} from '@choiceapps/communityservices-sdk/browser';
const catalog = await readProgramCatalog(api); // Counted REST pages, active/operational by default.
const discovery = createProgramDiscovery({page: session.page});
const configuration = await discovery.getProviderAssessments({providerId});
const entry = configuration.defaults.find(d => d.location === 'showVaEntry');
if (entry?.resolution !== 'resolved') throw new Error('Entry assessment not resolved');
const definition = await api.assessments.getDefinition({
  clientId:metadataClientId, assessmentCode:entry.assessment.code,
});
const questions = flattenQuestions(definition.questions); // Includes subassessment children.
const picklists = await api.picklists.list({clientId:metadataClientId, assessmentCode:entry.assessment.code});
```

Provider lists include agencies and parent organizations as well as programs. Listing a provider does not establish permission to enroll or provide services. Swagger lacks provider-to-assessment assignments, so the browser adapter reads Provider Admin display settings and the published catalog. It distinguishes assessment-tab assignment from entry/interim/exit defaults and leaves ambiguous names unresolved. `listAssessments()` returns the published top-level catalog. Browser discovery requires administrative read access and shares the page lock with the other helpers.

REST form metadata includes question paths, mandatory flags, current option IDs/codes/names, and nested subassessment definitions without recorded client answers. It requires a permitted client context and does not reproduce every UI conditional rule or historical picklist version. See [program discovery findings](capabilities.md) and [example](../examples/program-discovery.ts).

## Enrollment workflow from program discovery

`createEnrollmentWorkflow` composes the provider catalog, current program assessment defaults, question/picklist metadata, REST enrollment and answer writes, and the durable GWT interim helper. It accepts an **existing client ID**. It does not create clients or infer program eligibility, answers, conditional applicability, or which verification types a program requires.

The shared `entryExitTypes` constant and `EntryExitType` type are used by both the workflow and member-entry-date port. They accept `HUD`, `Basic`, `Standard`, `RHY`, `VA`, `Basic Center Program Entry/Exit`, `PATH`, `Quick Call`, and `Transitional Living Program Entry/Exit`. `type` identifies the Entry/Exit category; `assessmentCode` identifies its assessment instrument. The workflow sends the selected type unchanged to REST. The generated REST methods accept a string; neither contract guarantees that the server permits every type for a given provider.

HUD and VA retain built-in provider display locations. For another type, supply `assessmentLocations` when constructing the workflow. First inspect `getProviderAssessments({providerId}).defaults`, including each item's `label`, then map the desired type's entry, interim, and optional exit phases to their exact `location` values. These values are display-control identifiers, not assessment names, IDs, or codes. The workflow resolves the instruments from fresh provider discovery on every operation. It rejects missing, duplicate, unset, or unresolved defaults before record writes and never falls back to another type.

```ts
const workflow = createEnrollmentWorkflow({
  api, discovery, helpers, store,
  assessmentLocations: {
    PATH: {
      entry: selectedPathEntry.location,
      interim: selectedPathInterim.location,
      exit: selectedPathExit.location,
    },
  },
});
```

`assessmentLocations` is a partial map keyed by `EntryExitType`. Each supplied mapping requires nonempty `entry` and `interim` locations; `exit` is required for `discoverExit` and household exits. A supplied HUD or VA mapping replaces that type's built-in mapping. Keep the same configuration across retries and use separate workflow instances when providers need different location mappings. Existing journal checks still reject changed instruments or definitions. All nine types have synthetic entry, later-member, selected-member interim and exit coverage, including uncertain-write guards. Live checks have verified Standard UI preparation and member-date validation; they do not certify every provider's configuration for every type. The November 2, 2026 report of type rejection was traced to the SDK's former HUD/VA restriction, not a reproduced WellSky server failure.

```ts
import {
  openEnrollmentSession, createProgramDiscovery,
  createEnrollmentWorkflow, createFileGwtMutationStore,
  createDateOfBirth, createDateOfBirthUi,
} from '@choiceapps/communityservices-sdk/browser';

const store = createFileGwtMutationStore('/private/application/hmis-journal');
const session = await openEnrollmentSession({ chromium, store });
try {
  const workflow = createEnrollmentWorkflow({
    api, // WellSkyClient with the deployment's explicitly measured mobile date correction.
    discovery: createProgramDiscovery({ page: session.page }),
    helpers: session.helpers,
    store,
    birthDates: createDateOfBirth({
      api, store, ui: createDateOfBirthUi({page: session.page}),
    }),
  });
  const context = { clientId, providerId, type: 'HUD' as const, entryDate };
  const catalog = await workflow.discover(context);
  // Render catalog.entry.definition and catalog.interim.definition in the application.
  const entry = await workflow.createEnrollment({
    ...context, key: `${sourceEnrollmentId}:entry`, assessment: entryPlan,
  });
  const interim = await workflow.createInterim({
    key: `${sourceEnrollmentId}:review:${sourceReviewId}`,
    enrollmentKey: `${sourceEnrollmentId}:entry`, clientId, reviewDate,
    assessment: interimPlan,
  });
} finally {
  await session.close();
}
```

An assessment plan has these fields:

- `answers`: field names mapped to the SDK's `{value}`, `{option: {code|name}}`, or supported `{options}` selectors.
- `subassessments`: new rows with a stable `key`, `parentField`, and child `answers`. Results return `recordsetIds` keyed by those row keys. Equivalent duplicate rows are rejected, including reordered answer properties, equivalent dates and monetary representations.
- `endDates`: explicit `parentField`, `recordsetId`, `startDateField`, `endDateField`, and `endDate`. Interims and exits can close rows; entry plans cannot. The end must be on or after the stored start and enrollment, and strictly before that interim or exit timestamp. Closure readback verifies retained fields as well as the end date. A different existing end date is a conflict. To retain the row ID, pass `rowWriteMode: 'mobile-in-place'` alongside `endDates`. This explicitly allows mobile to update the original row, which can restrict its visibility to the writing provider. For a shared replacement, follow [the standard-write and deactivation procedure](assessments.md#replace-a-row-when-provider-visibility-matters).
- `carryForward`: fields or subassessment groups that already have values at this effective date. Unchanged verification groups should be carried forward instead of recreated.
- `notApplicable`: field names mapped to nonempty explanations. Every editable top-level question must have exactly one applicable coverage choice; multiple new rows and closures in the same group are allowed. Display labels and blanks need no answers. Child fields omitted from a new row are encoded as empty; the application must decide which child questions apply.

A replacement-income interim closes the original row using `entry.recordsetIds['earned-income']`, adds one new earned-income row with a new stable key and review-date start, and writes the new overall income answer and amount. The other groups carry forward. Supply timezone-qualified whole-second timestamps; body dates are never shifted. Scalar verification checks both the saved value and its effective timestamp. It uses the assessment API, not the known-defective complete-enrollment entry arrays.

DOB plans use `answers: {SVPPROFDOB: {value: '1984-02-29'}}`, a strict `YYYY-MM-DD` calendar date. Supply the `birthDates` adapter above whenever a plan answers or carries forward DOB. The workflow removes DOB from the assessment answer batch and runs the dedicated helper after other assessment writes. It preserves the enrollment/effective timestamp, verifies the client API and fresh UI, and returns `result.birthDate`. Household operations apply this to every selected member, including children joining later at their own entry date. All member DOBs are preflighted before enrollment creation or attachment.

For an unknown or declined DOB, answer `SVPPROFDOBTYPE` with its discovered option code and provide a `notApplicable.SVPPROFDOB` explanation. Do not submit a DOB value or carry forward an absent date. This preserves missing DOBs for each household member and does not require the calendar-date writer. See [quality-only DOB plans](profiles.md#unknown-or-declined-birth-date).

When an actual DOB exists and the discovered interim or exit instrument includes DOB, use `carryForward: ['SVPPROFDOB', ...otherUnchangedFields]` if DOB has not changed. If the instrument does not include DOB, leave it out of that plan. This reads the client API and UI even when the mobile answer value is blank, and creates no new DOB history row. Completed workflow retries verify the saved DOB without restoring earlier assessment values. An explicit DOB update uses the dedicated helper. Convert older workflow DOB timestamps to calendar dates before submitting the plan. To fill a blank on a backdated entry with a matching later DOB, configure `birthDates` with that assessment code and a fresh enrollment reader. The workflow supplies the entry identity, provider and type. See [historical DOB verification and backfill](profiles.md#backdated-entry-with-a-later-dob).

All cooperating writers must retain the same durable store and keys. The workflow pins program/assessment metadata, rejects changed intent or schema under an existing key, checks complete counted enrollment lists, and records each attempt before sending. It adopts a unique existing enrollment with the same client/provider/type/start and exact existing subassessment rows rather than duplicating them. Multiple matches fail. A lost response is reconciled by readback; an empty, partial or failed read does not authorize resending. Another unfinished workflow for the client blocks subsequent workflow keys until it is reconciled. Existing GWT helpers keep their separate durable review journal.

`await workflow.getStatus({clientId, key})` reads local progress and attempted/verified stages without making network requests. Its status describes the journal, not fresh server state. Retry the same intent to reconcile; do not delete the journal or change keys to bypass an uncertain write. The process is not a transaction: saved enrollment/review records remain when a later stage fails. Locks coordinate this integration on one host; unrelated users or integrations can still race it. These single-client methods populate one person's assessment per call; use the household methods below to coordinate linked enrollments and reviews.

See the [packaged enrollment example](../examples/enrollment-workflow.mts) for a typed application-owned plan builder. The optional browser export requires a dedicated authenticated application page with the administrative read access needed for program assessment discovery.

[Live workflow acceptance](capabilities.md) covers a new synthetic client, exact entry/interim UI values, all verification table pages, and repeated calls with zero REST writes or GWT creations. [DOB workflow acceptance](capabilities.md) covers a leap-day DOB, distinct household member DOBs, a later-entry newborn, and repeated entry/interim operations after later assessment changes.

### Reuse configured forms across workers

Pass a shared durable store and the effective instants of your program's form revisions when constructing the workflow. Each revision applies until the next one starts. Use the same revision IDs and dates on every worker serving that program.

```ts
const workflow = createEnrollmentWorkflow({
  ...dependencies,
  metadataCache: {
    store: formStore,
    revisions: [{ id: 'FY26', effectiveFrom: '2025-10-01T00:00:00Z' }],
  },
});
const catalog = await workflow.discover(context);
const assessment = { ...buildPlan(catalog.entry.definition), schemaRevision: catalog.schemaRevision };
await workflow.createEnrollment({ ...context, key, assessment });
```

Discovery and household member preflight share provider defaults, configured questions and exact catalog write labels. Client eligibility, provider availability, answers and enrollment verification still require live reads. Cached discovery returns configured questions. Use the existing client-scoped `api.assessments.getDefinition` to inspect fields from historical answer rows. Automatic write labels are available in `discovery.writeLabels`. Share the metadata store only among workers authorized to use the same catalog.

Add a revision at rollout and retain the old one for backdated work. Capture the phases you need with `discover` or `discoverExit` while the revision is active. WellSky exposes current browser defaults and labels. An uncaptured historical phase raises `FORM_REVISION_UNAVAILABLE`. To clear the configured provider, type and revision after an in-place change, call `workflow.invalidateMetadata({providerId, type, entryDate})`.

Pin each member's plan using its discovery's `schemaRevision`. A recognized schema error triggers one read-only refresh of the affected phase and its provider defaults. On `FORM_REVISION_CHANGED`, use `error.discovery` to rebuild a plan if the operation has not started. After a possible write, resume with the original key and intent. The workflow uses the original journal for reconciliation and blocks new submissions against a changed form.

#### When a picklist changes between Entry and a review or exit

Provider lists and other lookup catalogs can change while the enrollment stays open. An unused option can be added, removed, renamed or reordered without invalidating the Entry. For new writes the workflow resolves the selected options against the current catalog. When reconciling an attempted write it uses the original choice and reads back the stored answer.

`PICKLIST_CHOICE_REQUIRED` identifies the affected fields in `error.fields`. For a new operation, use current discovery to choose a valid option and rebuild the plan. For a partially written operation, retain the original key, intent and store while reconciling its recorded steps. Changing the intended answer on a pending operation requires a supported recovery path, such as [replanning a proven unsubmitted standalone Interim Review](#replan-an-unsubmitted-standalone-interim-review).

For an older verified Entry whose journal contains only a schema hash, supply `readLegacyFormSnapshot` if discovery can no longer reproduce the original hash. The callback receives `clientId`, `providerId`, `type`, `entryDate` and `schemaHash`. Return the discovery you saved for that Entry. For an older pending exit, the callback also receives `exitSchemaHash`. Use both hashes to retrieve the matching `discoverExit` result. The SDK verifies the archived discovery against the journal and compares its question structure with the current forms before proceeding.

```ts
const workflow = createEnrollmentWorkflow({
  ...dependencies,
  readLegacyFormSnapshot: ({schemaHash, exitSchemaHash}) =>
    savedDiscoveries.getByHash(schemaHash, exitSchemaHash),
});
```

#### Choosing discovery after a restart

Read `getStatus({clientId,key})` or `getHouseholdStatus({headClientId,key})` before rebuilding a plan. Both read the local journal. A missing key returns `null`. For a pending or verified operation, `durableDiscovery: true` means the operation captured form revisions. Legacy operations omit the field. An existing Interim Review has its own mode, even when its enrollment used legacy discovery.

Entry status also returns `entryDate`, the original journaled ISO instant. Household entry status uses the head’s entry instant. Use a member’s individual entry status for that member’s own start. When starting a new review on a legacy entry, compare the journaled entry instant and the proposed review instant against the application’s rollout schedule before selecting durable discovery.

A household records its revisions before the first member write. For adoptions created before 0.14.2, the SDK checks the individual adoption journals locally. It reports durable discovery when all members have matching adoption records with captured revisions. An incomplete older adoption may have insufficient evidence to identify its mode. In that case the field is absent.

#### Interim Reviews for entries created before durable discovery

A verified 0.13 entry can include historical subassessment fields in its journal hash. To start a new Interim Review, call `discover` for the review date and pass its `schemaRevision` on the assessment plan. If the entry hash differs, the SDK checks that both dates fall in the same currently active revision declared by the application. It checks live provider defaults, reads both forms in the enrolled client's context at the entry date, and rebuilds both the configured definition and the legacy definition from those responses. The original hash must match, and every configured field must retain its properties. The SDK also checks automatic write labels against the pinned review. A successful review receipt includes `legacyEntrySchemaVerified: true` when this check was needed.

If the SDK finds stale configured metadata, it refreshes the provider's forms once. `FORM_REVISION_CHANGED` carries the refreshed `error.discovery`. When `error.committed === false`, show the change to the caller, rebuild the plan, and pin the new revision. If the original hash cannot be reproduced, or the rollout dates rule out a match, the SDK refuses the review with no new write. After a possible write, resume with the original key and plan.

Keep the rollout dates accurate. The 0.13 hash cannot distinguish a historical-only child from a formerly configured child that still appears in a saved answer. An unrecorded removal can therefore look like an unchanged form. Historical questions stay out of the shared store, and the SDK preserves the verified entry journal.

### Yes/no answers

New workflows use `enrollments.createEntryAssessment` to open a standalone Entry. They record assessment responses through `assessments.create` at the requested effective time. This applies to scalar and yes/no answers and new subassessment rows for entry, member addition, interim, and exit. The standard writer sends verified lookup labels. The generic read returns option IDs. Supply an enrollment session with a picklist reader, or pass a tenant-verified `writeLabel` resolver.

Each standard submission includes the instrument's mandatory top-level answers. For a required lookup, supply an explicit answer, carry forward its recorded value, or give an application-approved explanation for leaving it blank. If a required lookup marked not applicable already has a value, the standard workflow carries its verified label and checks that value again before submission. The workflow verifies scalar values with a generic read one second after the requested instant so that yes/no values are visible. DOB uses its dedicated adapter. Explicit in-place operations on existing recordset IDs retain their documented endpoint.

The workflow journals the route before submitting each stage. Resuming with the same key uses the original routing, including for journals created before this default changed. An ambiguous write goes through read-back reconciliation. For integrations that explicitly need legacy mobile scalar and row writes, set `standardAssessmentWrites: false`. In that legacy mode, `standardSubassessmentFields` selects groups to write through standard assessments. New standard workflows use the standard endpoint for every group, including when a caller still supplies a list from an older integration. Mobile answers can be visible only to the writing provider. See [assessment write behavior](assessments.md#yesno-answer-acceptance).

### Recover a rejected Entry answer submission

Resume `createEnrollment` with the same input, key and store. If the pending `standardAnswers` step recorded HTTP 401 from its own standard assessment POST, the SDK checks the original enrollment ID, provider, type and start time, then reads the Entry assessment and the generic assessment at the saved and current times. A single retry requires an open enrollment and blank, identifiable questions across those reads. The SDK persists the retry attempt before sending it. A partial answer, an ambiguous write, or a second rejection leaves the step pending for reconciliation.

Older standalone journals sometimes retain only an attempted marker. When the application's original receipt identifies that same `standardAnswers` POST returning HTTP 401, pass `{priorStandardAnswersUnauthorized: true}` as the second argument to `createEnrollment`. An HTTP 401 during a later read or login supplies no evidence about the write.

An Entry journal using the legacy mobile `rows` stage can also retry once after its own recorded HTTP 401. Each target parent must have an empty row list in the generic assessment, the mobile projection and a final generic read. Evidence of a previously populated parent prevents resubmission. This path uses the endpoint recorded for that operation and can restrict row visibility to the writing provider. New workflows continue to record responses through standard assessments.

### Amend a verified Interim Review

Use a **new key** for each approved change. Keep the original enrollment key, review instant, selected clients and store. Pass `amendReview` to `createInterim` or on every selected member of `createHouseholdInterim`. Supply that person's verified `enrollmentId`, `reviewId` and `previousAnswers` for answers being replaced. The SDK checks the journal and the open enrollment through the enrollment reader. It skips review creation entirely. A differing scalar already at the review instant must match its supplied previous value. The standard assessment endpoint writes the change and the workflow checks the result. Protected fields retain their existing safeguards.

Retry an interrupted amendment with the **same** amendment key and plan. A changed target or unexpected baseline requires review. The checks cannot prevent another writer from racing the save. See the [household example](../examples/household-enrollment-workflow.mts).

### Replan an unsubmitted standalone Interim Review

Pass `{recoverUnsubmitted: true}` as the second argument to `createInterim` when updating the assessment plan for a pending standalone review without a pinned form snapshot. Keep its enrollment, review date, key and store. The SDK checks that the assessment and GWT journals contain no submission attempts and that the enrollment still has exactly one member and no reviews. New journals retain the enrollment key and review timestamp. A legacy journal can establish the same review day using the existing `<source>:enrollment` and `<source>:interim:YYYY-MM-DD` keys.

If an adopted Entry predates new optional subassessment groups, supply their field names in `addedSubassessments`. Removing those optional groups from the current Entry and Interim definitions must reproduce the original schema hash. The SDK saves both schema hashes so later reviews can use the verified definition.

## Correct an existing entry assessment

`correctEntry` patches an entry at its original effective timestamp. Supply the verified `createEnrollment` key as `enrollmentKey` and a new stable `key` for each correction. Configure `enrollmentSession`; built-in sessions discover exact lookup labels automatically. An explicit `writeLabel` callback overrides that discovery. A correction requires an open enrollment with no interim reviews or exit workflows.

```ts
const workflow = createEnrollmentWorkflow(dependencies);
const corrected = await workflow.correctEntry({
  key: sourceCorrectionId,
  enrollmentKey: sourceEnrollmentId,
  clientId,
  answers: changedScalarAnswers,
  clear: scalarFieldsNoLongerAsked,
  subassessments: [{
    key: originalEntryRowKey,
    parentField,
    answers: changedRowAnswers,
    clear: rowFieldsToClear,
  }],
});
```

`answers` uses the ordinary answer and option selectors. `clear` explicitly removes a recorded value; an omitted field stays unchanged. Yes/no fields cannot appear in `clear`: the SDK throws `UNSUPPORTED_YES_NO_CLEAR`, with the affected `fields`, before any correction write or new journal record. Use `{value: false}` to answer `No`; it does not mean blank. No alternative yes/no blanking route has been verified. Do not use `notApplicable` to clear an old answer. Every row key must identify an existing row returned by the original entry operation or explicitly bound with `registerEntryRows`. The row key identifies the same logical row across later corrections.

A historical row outside the patch may contain a retired lookup with a unique field name and question ID. Its stored answer must be explicitly blank, including any returned label or code. The original and replacement rows of a row correction require known fields. If choices change on an untouched subassessment, the SDK checks the journaled definition against the current form layout, scalar choices, and choices on edited subassessments. Revisioned forms must agree on the configured revision. Uncached forms must identify the same assessments at the original Entry instant.

Scalars use the standard assessment endpoint, which supports same-date updates. The batch includes every mandatory scalar, preserving its current value unless the patch explicitly answers or clears it. Missing mandatory values require an explicit answer, or an explicit clear for a supported non-yes/no type; lookup values require verified write labels. Readback checks one second after the original instant so stored yes/no values are visible.

By default, a changed row is appended through `enrollments.updateEntryAssessment` on the existing enrollment. The SDK copies untouched answers, sends lookup labels, and compares the resulting recordset in the current, Entry-dated, and enrollment-scoped reads. These reads use the configured credentials. An administrator can complete the correction with the existing login. The SDK then deactivates the original through mobile and verifies that its neighbors and the replacement are intact. Read the active ID from `corrected.recordsetIds[originalEntryRowKey]`. Replaying the registration, original enrollment, or correction follows the active binding.

To check what a specific provider can see, optionally supply `verifyReplacementVisibility`. It receives the client, enrollment, writing provider, assessment, parent field, and original and replacement IDs. When configured, it must return `true` before deactivation. If a correction stopped at this check, resume with the same key and store to reuse the saved replacement. An uncertain append or deactivation stays pending until readback establishes its outcome. Use `(await workflow.getStatus({clientId, key: correctionKey}))?.rowReplacements` to inspect the verified replacement ID and the journaled deactivation state (`pending`, `attempted` or `verified`).

If WellSky returned HTTP 401 on the original row’s deactivation POST, restore authentication and call `correctEntry` with the same key, intent and store. The journal must show the verified append and the authentication rejection for that specific POST. The SDK rechecks the enrollment and provider, both recordset IDs, the saved answers and neighboring rows. If the original is still active and those checks pass, it retries only deactivation once. If the original is already gone, it verifies the saved replacement and updates the logical row key. Timeouts and lost acknowledgements still require reconciliation. A 401 on a later read cannot authorize a write.

For integrations that require the existing recordset ID, `rowWriteMode: 'mobile-in-place'` explicitly selects the legacy route and its writing-provider visibility. An existing mobile correction journal keeps that route on replay. If an older mobile write returned HTTP 200 and reads still show the original value, use the [rejected correction procedure](#resolve-a-rejected-correction) when independent evidence establishes non-application. Once resolved, start a standard replacement with a new correction key.

Row patches accept lookup, text, numeric and date fields. DOB and household-head changes use their dedicated workflows. A mandatory DOB requires its dedicated date encoding and prevents this correction batch.

All changes are validated before the first write. Scalar and row batches have separate journal stages, so a partial correction is not rolled back. Retry the same intent and key to reconcile; an uncertain batch is never resent automatically. `getStatus({clientId, key})` reports correction progress. Verified corrections update the original entry's verification expectations, so retrying `createEnrollment` under its old key does not restore the old path. A later correction uses a new correction key. See the [typed example](../examples/entry-correction-workflow.mts).

## Resolve a rejected correction

An attempted correction stays pending until its outcome is established. A 4xx response or an unchanged read alone does not prove non-application, so the SDK does not automatically reset or resend it. New failures expose `code: 'ENTRY_CORRECTION_UNCERTAIN'`, `step`, and an available HTTP `status`. The first failure retains its original `cause`; a failed reconciliation read retains both errors in an `AggregateError`. Only allowlisted failure kind/status are persisted and returned by `getStatus`. Response bodies, messages, credentials and stacks are not written to the journal. Older journals cannot recover diagnostics they never saved.

If independent server or administrative evidence establishes that an attempted correction was not applied, call:

```ts
await workflow.resolveEntryCorrection({
  key: failedCorrectionKey,
  enrollmentKey,
  clientId,
  evidenceReference: independentReviewReference,
  confirmNotApplied: async evidence => rejectionReview.confirmNotApplied(evidence),
});
```

`rejectionReview` is application-owned. Its callback must be read-only and confirm non-application from independent evidence; do not implement it as `() => true` or infer its answer only from HTTP status and `matchesBefore`. The callback receives identities, effective date and sanitized step diagnostics. Do not call the same client's workflow methods from the callback: the client journal lock remains held.

The SDK verifies the complete saved pre-write state before and after confirmation and rechecks enrollment context. A partial application, changed state or unavailable read prevents resolution. Successful resolution marks the correction `rejected` while retaining its original intent, attempted steps, diagnostics and evidence reference. It makes no SDK record writes to WellSky. Repeating the same resolution returns `already-rejected`; submitting that correction key again throws `ENTRY_CORRECTION_REJECTED`. Use a new correction key for the corrected intent only after resolution. A verified successful correction cannot be rejected.

This also supports pending 0.5.0 journals, including those without failure metadata, when the required independent evidence exists. For these journals the callback can receive only a step name and state, with no failure kind or status. The caller must retain its own original failure evidence; the SDK cannot reconstruct it and must not resend the write to obtain diagnostics. A new validation failure that occurs before journaling needs no resolution.

## Household enrollment and interim assessments

Enrollment creation and member preflight use the complete GWT list when the configured `enrollmentSession` supplies `listEnrollments`. The built-in sessions supply it. This avoids the REST `42703` failure for clients with existing household enrollments, including exited enrollments and enrollments in other programs. Reads verify the client, tenant, row identities and count; a failed GWT read never falls back to REST or means an empty list. The current GWT reader refuses lists above 1,000 records. Legacy custom readers without this method retain the counted REST path.

An unreadable list throws `EnrollmentReadError` with `code: 'ENROLLMENT_READ_FAILED'`, `source`, `clientId`, and the original error as `cause`. `phase: 'preflight'` and `committed: false` mean this workflow has not attempted a server write. After a write attempt, the error reports `phase: 'reconciliation'` and `committed: 'unknown'`. Retain the existing key and journal in both cases. A lost write followed by a failed read is never a non-commit.

The same workflow exposes `createHouseholdEnrollment` and `createHouseholdInterim`. Supply `enrollmentSession: session.enrollmentSession` when constructing it. Initial household enrollment requires an existing household and at least two existing clients, including its head. Later interims and exits accept a nonempty subset of enrolled members. Establish household membership separately before enrollment.

```ts
const workflow = createEnrollmentWorkflow({
  api, discovery: createProgramDiscovery({page: session.page}),
  helpers: session.helpers, enrollmentSession: session.enrollmentSession, store,
  birthDates: createDateOfBirth({api, store, ui: createDateOfBirthUi({page: session.page})}),
});
const entry = await workflow.createHouseholdEnrollment({
  key: sourceEnrollmentId, householdId, headClientId,
  providerId, type: 'HUD', entryDate,
  members: [
    {clientId: headClientId, assessment: headEntryPlan},
    {clientId: memberClientId, assessment: memberEntryPlan},
  ],
});
const interim = await workflow.createHouseholdInterim({
  key: sourceReviewId, enrollmentKey: sourceEnrollmentId,
  headClientId, reviewDate,
  members: [
    {clientId: headClientId, assessment: headInterimPlan},
    {clientId: memberClientId, assessment: memberInterimPlan},
  ],
});
```

Each member receives their own assessment plan, enrollment ID, interim ID and verification recordset IDs in `result.members`. Use that member's returned IDs when closing and replacing verification rows. Interims accept a nonempty subset of currently enrolled members, including later entrants. The selected set is fixed under that interim key. Array order may change on retries; membership, dates and answers may not change under an existing key. The application still determines applicability, including child-specific questions and verification types.

All member plans are validated before record creation. The workflow creates the head's entry through REST, attaches members using the existing GWT helper, then populates their assessments individually. One household interim operation creates the linked reviews, followed by each person's assessment writes. Fresh browser reads verify every member's provider, type, entry date, enrollment identity and review membership. These reads avoid the sandbox server's broken grouped enrollment REST projection. Existing independent member enrollments or same-date reviews cause a conflict instead of being silently merged.

Client locks coordinate overlapping household and single-client operations. Durable household reservations block unrelated work after partial completion. A failed attachment, review or answer batch must be reconciled with the same keys and journal; no uncertain mutation is automatically resent. `getHouseholdStatus({headClientId,key})` reports local member progress and generated member keys, which can be passed to `getStatus({clientId,key})`. This is a resumable sequence, not an atomic transaction. The file store fails closed on a concurrent writer or leftover crash lock; inspect and reconcile such a lock before removing it.

See the typed [household example](../examples/household-enrollment-workflow.mts) and [live household verification](capabilities.md). The integration uses the configured tenant and uses an isolated authenticated page.

### Single-member household reviews and pending review recovery

A household interim may select exactly one enrolled member, including a non-head member or the only member still open. The UI can use `createEntryExitReview` for that single selection; a group RPC with one participant is also accepted. Multiple selected members require the group RPC. Preparation checks the final selection after configuring the review type/date, and verification requires the saved review's participant set to match exactly. Unselected members do not need no-op assessment plans.

For the pending single-member reviews reported against 0.9.1, upgrade and retry the original `createHouseholdInterim` input with the same key and durable store. The old built-in adapter aborted the single-member save request and failed during preparation; the GWT send-attempt journal is written only after preparation and validation succeed. An existing matching review is reused. A genuinely attempted but unverified write remains pending and is never resent automatically. A broader or different review created independently at that instant requires reconciliation; do not change keys or delete journals to bypass the conflict.

## Public enrollment reads

The managed session exposes a GWT-backed catalog independently of the workflow:

```ts
const {values: enrollments} =
  await session.enrollmentSession.listEnrollments({clientId});

const detail = await session.enrollmentSession.readEnrollment({
  clientId: headClientId, enrollmentId: headEnrollmentId,
});
// detail.members contains the complete linked clientId/enrollmentId pairs.
```

Use the session returned by `openEnrollmentSession`. Lists include open and exited entries, validate complete counts, and refuse more than 1,000 records. List rows and details include `groupId` and `grouped`. The flag describes a stored group link, including a group with one participant; it is not a member count and requires no per-row detail reads. These fields are required on managed catalog rows and optional on custom detail-reader contracts for compatibility. `groupId` is never a household ID. Managed lists and details also return `householdId`, read directly from the enrollment record; `null` means no recorded association. It is optional on custom reader contracts for compatibility. Use `discoverHouseholdEnrollment` below to verify that association across the complete cohort.

The same session also exposes `readPicklistOptions({clientId, optionIds})` for exact labels before answers exist. It uses fresh read context, validates counted results, and makes no record writes. Enrollment workflows use it automatically unless `writeLabel` is supplied. See [catalog lookup labels](assessments.md#resolve-lookup-labels-before-an-answer-exists).

## Individual enrollment exits

Use `exitEnrollment` to end a standalone person's program enrollment. It requires a verified `createEnrollment` entry in the same durable store. Supply `enrollmentSession: session.enrollmentSession` and `exitUi: createHouseholdExitUi({page: session.page})` when constructing the workflow. The same exit UI port serves individual and household forms.

Call `discoverExit` with the person's client, provider, type and entry date, then build their assessment plan from `catalog.exit.definition`.

```ts
const exit = await workflow.exitEnrollment({
  key: sourceExitId,
  enrollmentKey: sourceEnrollmentId,
  clientId,
  exitDate,
  destination: 'Rental by client, no ongoing housing subsidy',
  reasonForLeaving: 'Completed program',
  assessment: exitPlan,
});
```

The workflow verifies the exact enrollment and sole participant through fresh GWT reads, checks exit dates against entry and interim dates, and validates the assessment before saving. It journals one exit save attempt and verifies the date, destination, reason and conditional details before writing the assessment. Individual exits can have a null `exitSubgroupId`; the result preserves that value. The journal pins any returned subgroup identity on retries.

Retain the same key, intent and store after failures. A lost save response triggers readback, never an automatic resend. Use `getStatus({clientId, key})` to inspect local progress. Exit metadata and assessment writes are separate stages, so a saved exit can remain pending assessment verification. `endDates` closes only the explicitly selected verification rows; enrollment exit does not automatically end every verification record.

For a person in a linked household enrollment, use `exitHousehold` with that person as the only selected member. `exitEnrollment` rejects linked groups to preserve household head coverage. Neither method ends household membership. See the [typed individual exit example](../examples/individual-exit-workflow.mts). The integrator reported successful standalone exit and same-key no-write retry acceptance on November 10, 2026; see [reported sandbox acceptance](capabilities.md#integrator-reported-acceptance-november-10-2026).

## Adopt an enrollment entered manually in WellSky

Use `adoptEnrollment({key, clientId, enrollmentId})` for a standalone enrollment. For linked household enrollments, use `adoptHouseholdEnrollment({key, householdId, headClientId, members})`, where each member supplies both `clientId` and `enrollmentId`. Supply the complete linked cohort, including members already exited, and the original enrollment head. Adoption verifies authoritative GWT identities, program/type, entry dates, the native household/group association when available, original head relationships, and head coverage across all enrollment intervals. An explicit household ID must match the native enrollment field. Legacy custom readers without that field retain their current-household validation.

Adoption writes only to the local durable journal. It does not create, attach, exit or modify an HMIS record. Later entrants retain their own original entry dates. An enrollment already tracked under another entry key is rejected; use its existing key. Retry an interrupted adoption with the same inputs and store.

After standalone adoption, its key can be used as `enrollmentKey` for `createInterim`, scalar-only `correctEntry`, or `exitEnrollment`. After household adoption, the group key works with `createHouseholdInterim` and `exitHousehold`; use the returned member's `key` for that person's scalar-only `correctEntry`. Correction still requires an open entry without reviews or exits. Do not use an all-not-applicable `createEnrollment` call merely to link an existing entry: it can create an enrollment when no match exists. Exit assessment plans and normal household head rules still apply. Adoption initially returns empty `recordsetIds`. Use `registerEntryRows` below to bind verified existing recordsets before row corrections; a new invented key alone cannot identify a historical row. See [manual-entry exit examples](../examples/existing-enrollment-exits.mts).

### Discover a household from its head enrollment

```ts
const discovered = await workflow.discoverHouseholdEnrollment({
  headClientId, headEnrollmentId,
});
// Built-in reader: householdId, groupId, householdSource: "native-enrollment", providerId, type, members
const adopted = await workflow.adoptHouseholdEnrollment({
  key: sourceEnrollmentKey, headClientId, headEnrollmentId,
});
```

WellSky stores both `SpEntryExit.groupId` and `SpEntryExit.householdId`. With a built-in reader, discovery reads the household ID directly from the enrollment, verifies that every linked participant has the same household and group IDs, and rechecks the anchor before returning `householdSource: 'native-enrollment'`. It does not search current households to infer the association. Missing native IDs, mixed associations, incomplete cohorts or changed identities stop discovery. A present-but-null native household field never falls back to a membership guess.

Native adoption also verifies the original head using entry-time `HUD_RELATIONTOHOH` answers and checks that the head's enrollment covers every member's interval. An active non-head member can have a blank Entry relationship when the native enrollment identifies the complete group and the head has a verified Self answer on the identified question. An exited member requires a recorded role. New native adoptions without the original head evidence are refused. Existing verified journal keys retain their accepted head identity and intent hashes. Adoption only records identities locally; it makes no WellSky record writes.

Interims and exits for native-linked groups validate the recorded household/group IDs and enrolled participants without requiring them to remain in an active current household. Group identities are pinned in the journal; drift blocks later operations. This allows recorded groups to remain usable after current household membership changes. Enrollment-head replacement remains unsupported, and the original head must still cover the members' enrollment dates. Creation and later member additions continue to require valid current household membership.

Legacy custom detail readers that omit `householdId` retain the older unique-current-membership discovery, explicitly labeled `householdSource: 'verified-membership'`. That fallback does not prove a historical association. Upgrade those adapters to return the native `householdId` and `groupId` to use the new path. Existing keys whose original IDs agree remain valid; a conflicting historical guess is refused rather than silently rebound. See [native household evidence](vendor-issues/enrollment-household-identity.md).


### Register existing entry rows

```ts
await workflow.registerEntryRows({
  key: sourceRegistrationKey,
  enrollmentKey: adoptedEntryKey,
  clientId,
  rows: [{key: 'entry-ce', parentField, recordsetId: existingRecordsetId}],
});
// correctEntry can now reference key: 'entry-ce' with the same parentField.
```

Select explicit recordset IDs from authorized assessment reads. Registration verifies the enrollment, question definition, and each row's presence in both entry-time and current reads. It records the selected row and parent in the local journal. A verified standard correction updates the active recordset ID for that key. Replay the registration with its original inputs to get the active IDs. Same-key repeats return `already-present`; duplicate aliases, absent rows, rebinding, and pending operations are refused. Native entry row keys already work without registration. For household adoption, use each returned member's entry `key` and register that member's rows separately. Registration does not establish who originally created a row or make later edits eligible: `correctEntry` still enforces open-entry and no-review rules. See [the typed example](../examples/enrollment-discovery-and-correction.mts).

### Classify workflow failures

`EnrollmentWorkflowError` exposes a stable `code`, `operation`, and `committed`. Classify by code instead of message text. Pre-write validation, discovery and adoption failures report `committed: false`. Any attempted write, relevant prior attempt, or unreadable prior outcome remains `'unknown'`. The marker describes WellSky record writes for that operation, not local journal changes. `cause` preserves the original error where available.

A failed `resolveEntryCorrection` can have `committed: false` because resolution itself writes no WellSky records, while `originalCommitted: 'unknown'` describes the original correction. Never use a resolution error's marker to infer non-application of the original write. See [error codes and recovery](troubleshooting.md#workflow-error-codes).

## Household exits

Add `exitUi: createHouseholdExitUi({page: session.page})` to the workflow options. `discoverExit` returns the provider's entry, interim and exit definitions; use the exit definition to build each person's plan.

```ts
const exit = await workflow.exitHousehold({
  key: sourceExitId, enrollmentKey: sourceEnrollmentId,
  headClientId, exitDate,
  destination: 'Rental by client, no ongoing housing subsidy',
  reasonForLeaving: 'Completed program',
  members: [
    {clientId: headClientId, assessment: headExitPlan},
    {clientId: memberClientId, assessment: memberExitPlan},
  ],
});
```

This requires a verified household entry in the same durable workflow store. Supply only the members exiting on this date, including a single member if needed; the household head need not be selected. Use separate stable keys for exits on different dates. Every exit plan is validated before saving. The browser submits one shared exit, then authoritative GWT reads verify every member's exit date, destination, reason and exact linked exit group before individual assessment writes. The returned members include `projectExitDate`, `exitSubgroupId` and any new verification `recordsetIds`. Exit dates cannot precede entry or an existing interim.

To end the entire household's program enrollment, include every enrolled member who has not already exited. Already exited members retain their earlier dates. The existing head-coverage checks still apply.

Use `endDates` only for verification records that changed, with replacement rows in `subassessments`; use `carryForward` for unchanged groups. Ending enrollment does not automatically end all verification records. Stored dates are never shifted. Discovery and completeness checks do not decide individual eligibility or which verification types apply.

Reusing the same key and unchanged plans reconciles against fresh reads without repeating writes, including after a lost save response. A partial household exit, unexpected linked member, conflicting exit metadata, schema drift, or an uncertain uncommitted save fails closed. Do not change keys or delete journals to bypass these checks. This remains a non-atomic sequence and does not prevent unrelated integrations or users from editing concurrently.

The supplied Swagger has no exit mutation. The optional UI port exposes `listOptions({clientId,enrollmentId})` for available destination, reason and `rentalSubsidyTypes` choices. It opens the form and cancels without saving. Conditional exit details are shared by the selected members:

```ts
// Rental destination with an ongoing subsidy:
const subsidyDetails = {
  destination: 'Rental by client, with ongoing housing subsidy',
  destinationDetails: {
    kind: 'rental-subsidy' as const,
    rentalSubsidyType: 'RRH or equivalent subsidy',
  },
  reasonForLeaving: 'Completed program',
};
// Separate explanations for the destination and reason:
const otherDetails = {
  destination: 'Other',
  destinationDetails: {kind: 'other' as const, explanation: 'Application-provided destination explanation'},
  reasonForLeaving: 'Other',
  reasonForLeavingOther: 'Application-provided reason explanation',
};
// Spread the chosen details into exitHousehold alongside the key, date and member plans.
```

Subsidy types must match a currently available choice. Other explanations must contain 1 to 100 characters without leading/trailing whitespace or control characters. Missing, irrelevant or contradictory details fail before saving. The UI port fills each explanation beside its own labeled field and verifies the selected subsidy. `readExitDetails` reopens a saved member exit and reads its persisted details without saving. The workflow compares these details for every member on initial readback and retries; changed explanations or subsidy types conflict instead of being silently overwritten. Custom UI ports must implement `readExitDetails` to support conditional details. An unexpected legacy `Subsidy` form is still rejected because its storage contract has not been verified. Use the port through the journaled workflow, not as an independently idempotent writer. See the [typed exit example](../examples/household-exit-workflow.mts) and [live conditional-exit verification](capabilities.md).

For Coordinated Entry, choose the head and other Relationship to Head of Household answers from the Entry Assessment. For a read-only household lookup by head, member IDs and dates, use [membership-only reuse](durable-records.md#reuse-a-household-for-coordinated-entry).

## Later household members and staggered exits

`exitHousehold` and `createHouseholdInterim` accept selected members, including members added later. Continue supplying the original household `enrollmentKey` and `headClientId`. Each member retains their own enrollment ID and entry date. Exit subgroups are checked against the selected IDs; unselected enrollment dates, exits, conditional exit details and reviews are compared before and after a pending exit.

Head of household is fixed for the enrollment. A proposed or detected head change is a red flag, including after the original head exits. Using another member as the UI/RPC target never promotes that member, and a later entrant cannot become the enrollment head. When the discovered assessment includes `HUD_RELATIONTOHOH`, household workflow plans reject answers that promote another member, demote the original head, or clear the relationship. Interim and exit preflight also reject conflicting stored relationships in that assessment. These checks do not govern independent raw API writes.

An enrollment without a head of household is invalid data even when WellSky accepts it. Household helpers throw `EnrollmentWorkflowError` with an explicit `invalid enrollment data` reason when the designated head is absent or other members would remain enrolled beyond the head's exit. Preflight checks both existing records and the requested change before reserving or writing the operation, and readback checks the saved group. A head-only exit is allowed only after every other member has an exit at or before that date. A later child cannot join a group whose head has exited. Existing orphaned groups, including retries against them, require explicit reconciliation; the helper does not promote a replacement or silently repair dates. Closed groups with valid historical head coverage can still be retried without duplicate writes.

Selecting every enrolled member in one `exitHousehold` call saves their exit metadata through one UI-generated `updateEntryExitWithHouseholdMembers` GWT request. Per-member assessment writes follow through REST, so the complete workflow is not atomic. [Live required-head acceptance](capabilities.md) verifies blocked head-first exits, separate member exits, head-last and all-member exits, unchanged retries, and persisted UI forms on new synthetic clients.

When the discovered instrument exposes the head relationship question, the designated head must have a valid Self answer in the plan or at the assessment's effective date. Marking the question not applicable cannot substitute for a missing relationship. Standalone enrollment helpers treat the sole client as head. These guards cannot enforce constraints on writes made directly through WellSky or the raw REST/GWT APIs.

A head correction must be a separate, explicit retroactive correction, and the replacement must have the same first entry date as the original head. This workflow does not implement that correction or silently change its journal identity. An actual change of head during participation generally requires exiting all enrollments and creating a fresh enrollment with the new head. A fresh entry may establish relationships different from prior assessment history.

For a newborn or a child moving in later, establish the child in the existing household first, with the correct relationship and joined date. Then add a separate immutable operation:

```ts
const workflow = createEnrollmentWorkflow({
  api, discovery, helpers: session.helpers, store,
  birthDates: createDateOfBirth({api, store, ui: createDateOfBirthUi({page: session.page})}),
  enrollmentSession: session.enrollmentSession,
  exitUi: createHouseholdExitUi({page: session.page}),
  memberEntryDatePort: createMemberEntryDatePort({
    api, enrollmentSession: session.enrollmentSession,
  }),
});
const child = await workflow.addHouseholdMembers({
  key: sourceChildEntryId, enrollmentKey: sourceEnrollmentId, headClientId,
  entryDate: childEntryDate,
  members: [{clientId: childClientId, assessment: childEntryPlan}],
});
```

The later date must follow the original household entry, and an existing member must still be enrolled. The child must have joined the household on or before their own entry date. New client and household-member creation remain separate operations. The application supplies age-appropriate answers and explicit applicability reasons; the SDK does not infer them.

The workflow discovers and pins the new member's assessments, attaches the member through a fresh GWT request, then uses a date-only REST update for their enrollment. It verifies all linked enrollment dates and exits through GWT before populating answers and verification rows at the child's own entry date. Existing assessment dates are never rewritten. These stages are not atomic: a failure may leave a linked child awaiting the correct date or assessment completion. Keep the same journal and key to reconcile; an uncertain date update is never blindly resent.

Retries can verify an earlier entry, addition or exit after later household changes without creating duplicates. All cooperating writers must share the durable store. External changes to enrollment identity, selected exit membership, or pending-operation preserved state cause a conflict. The UI adapter scopes checkbox selection to the active dialog because the additional-members popup can overlay another visible household tree.

See the [typed lifecycle example](../examples/household-lifecycle-workflow.mts) and [sandbox verification](capabilities.md).

### Add a member who already has an open Coordinated Entry enrollment

Pass `allowConcurrentMemberEnrollments: true` to `createEnrollmentWorkflow` to admit a member who already has an open Entry with the same provider and enrollment type. For additions to a known WellSky household, set `requireNativeHouseholdForAddition: true` to verify its household and enrollment group before attachment. Prepare an existing standalone head with `adoptHouseholdEnrollment({key, householdId, headClientId, members: [{clientId: headClientId, enrollmentId}], prepareStandaloneHead: true})`. A verified `getHouseholdStatus` receipt includes `preparedStandaloneHead: true`. The first successful addition records the native enrollment group.

The workflow checks each other open Entry's relationship on the standard dated Entry assessment. A person can be Self on one open Entry and a member on another. A second Self or conflicting answers at a shared effective instant stop the operation before attachment. Use the conflict details' `competingClientIds` and `competingEnrollmentIds` to identify the records. If a later review inherits a different relationship, carry forward the relationship field so the workflow can check it against the original dated Entries.

Each household journal pins the member's target enrollment ID. After an interrupted addition, retry with the same operation key and shared store. The workflow checks that the new enrollment is distinct and that the other enrollment retains its original start date, open status and group membership before continuing.

### Identify roles on concurrent Coordinated Entry enrollments

If a client has several open Coordinated Entry enrollments, identify the relevant member enrollment ID and read the Entry assessment at that enrollment's original effective time. Use its `HUD_RELATIONTOHOH` option to establish the client's role on that Entry. The Household tab can show a different relationship, and an undated assessment read can show an answer from a later enrollment. If the available evidence cannot distinguish two Entries, resolve the target before submitting an attachment, date change, or review.

### Member-date preflight and recovery

SDK 0.10.0 accepts all nine UI Entry/Exit types in `createMemberEntryDatePort`, using the same exported `entryExitTypes` contract as the workflow. The port still sends only `{projectStartDate}` in its date update; changing the type is not part of that request. Existing cohort members may already be exited; only the target must remain open, and every other member's dates and exit metadata must remain unchanged.

Before attachment or a new operation journal is written, the workflow calls `validateMemberEntryDatePlan({providerId, type, entryDate, memberClientIds, cohortClientIds})`. This validates the inputs available before new enrollment IDs exist. The default port implements it automatically. **Custom ports must now implement this read-only method**, in addition to `validateMemberEntryDate` and `saveMemberEntryDate`; a missing method fails before attachment. Keep post-attachment validation too: new IDs, current server state and review chronology can only be verified afterwards. See [the typed preflight example](../examples/member-entry-date-preflight.mts).

Input refusals use `MemberEntryDateInputError` with `MEMBER_ENTRY_DATE_INPUT_INVALID` or `MEMBER_ENTRY_DATE_TYPE_UNSUPPORTED` and `committed: false`. Workflow failures from other custom plan checks use `MEMBER_ENTRY_DATE_PREFLIGHT_FAILED`. The workflow's overall marker remains `'unknown'` if the same operation previously attempted a write, even when its current failure is a validation refusal.

For a 0.9.1 non-HUD/VA addition that attached the member and then failed the type check, upgrade and retry the **same `addHouseholdMembers` key, input and store**. The workflow reconciles the existing attachment, keeps its enrollment ID, and proceeds to the later entry date and assessment. The type check failed before the date-attempt marker, so that case can resume. If a date PUT was actually attempted and its outcome is uncertain, the SDK will not resend it; resolve the saved date through authoritative readback or staff review first. An unverified date update reports `step: "memberEntryDate"` and preserves an observed HTTP status, including 401, on retries with the same journal. Creating another key or clearing the journal can duplicate or conflict with the existing attachment.


## Current Living Situation contacts

For street outreach and night-by-night shelter meaningful contacts, use the [Current Living Situation recorder](current-living-situation.md). Start always comes from program entry, information date comes from the contact, and end may be empty. Generic `subassessments` plans do not infer these event rules and can adopt an existing semantically matching row. They are not a distinct-contact recorder. Do not use the income replacement example to close or replace CLS contact history.

## Delete an exit and reopen enrollments

Use `createExitDeletion` with `createExitDeletionUi` from `@choiceapps/communityservices-sdk/browser`. The helper uses the trash icon in **Edit Exit Data** because the V2 and V3 REST contracts have no exit removal operation.

1. Supply an authenticated Playwright page and a durable mutation store.
2. Call `previewExit({clientId, enrollmentId, providerId})` to read the UTC exit timestamp, the linked enrollment IDs and the IDs with separate exits. If staff confirm the displayed WellSky calendar day, use `previewExit(target, {calendarDate: true})`. It returns `YYYY-MM-DD` using the date in the WellSky response, even if the equivalent UTC instant falls on the next day. An open target has a null exit date and an empty linked set. Preview validates the subgroups through reads alone.
3. After staff confirm the linked exit, call `deleteExit` with the authorized target and stable source `key`. Pass the preview's `exitDate` as `expectedExitDate` and `linkedEnrollmentIds` as `expectedEnrollmentIds`. For an existing exit, these conditions are compared against a fresh read before opening the confirmation UI. A difference raises `exit-date-changed` or `exit-members-changed` without confirming deletion.
4. Read `reopenedEnrollmentIds` from the result. Each returned enrollment stays active and has its exit data cleared. Members whose exits belong to a different subgroup keep their exits.

A verified confirmation returns `deleted`. If a fresh read verifies an uncertain confirmation, the helper returns `reconciled`. A replay of a verified operation returns `already-deleted` after a fresh read. A date-only confirmation can also encounter an already open target. After validating the complete subgroups, it returns `already-open` with an empty list. An exact timestamp confirmation on an already open target raises `exit-date-changed`.

If the operation fails after confirmation may have started, retry with the same input and journal. The helper records the attempt before clicking **Yes** and checks fresh enrollment state on retry. An unresolved attempt blocks a new deletion for overlapping enrollments. A legacy receipt that recorded only the target can reconcile a date-only confirmation of the same target and linked enrollments. The helper verifies the recorded outcome, then pins the newly confirmed day for future calls. `ExitDeletionError` reports a workflow conflict through its `reason` property.

On sites where one confirmation reopens only the selected member, set `confirmLinkedMembers: true` on `createExitDeletion` and supply both the confirmed date and the complete set of linked enrollment IDs. Before each click the helper journals the expected one-member change. It reads back the full roster, remaining exit details, and separate exits before selecting the next member. Resume with the same option, input, and journal. A missing intermediate receipt or an unexpected change raises `unresolved-delete`. The default permits one confirmation for the group.

See the [reopen enrollment example](../examples/exit-deletion.mts) and [browser declarations](../browser/exit-deletion.d.mts).

## Delete an Entry / Exit

Use `createEnrollmentDeletion` with `createEnrollmentDeletionUi` to delete one explicitly selected Entry / Exit record. WellSky calls this deleting in the UI; it marks the record inactive and hides it. This is separate from recording an exit date.

```ts
import {
  createEnrollmentDeletion, createEnrollmentDeletionUi,
  createFileGwtMutationStore,
} from '@choiceapps/communityservices-sdk/browser';

const deletion = createEnrollmentDeletion({
  ui: createEnrollmentDeletionUi({page: session.page}),
  store: createFileGwtMutationStore(privateJournalDirectory),
});
const result = await deletion.deleteEnrollment({
  key: sourceDeletionKey,
  clientId,
  enrollmentId,
  providerId,
});
```

The helper checks a complete active enrollment list, the provider, and the displayed client. It clicks the exact trash icon and accepts only the numbered "Please Confirm" prompt for that enrollment. It writes the durable journal before clicking Yes. WellSky generates the delete request through its own UI; the SDK does not replay captured GWT-RPC mutations. Fresh GWT-RPC reads verify that the target is absent and the client's other previously active enrollments remain present.

Keep the same key, input, and journal when resuming. The key is scoped to the client and deployment. Deletions for a client share a durable lock, and the built-in UI port holds the page lock throughout the operation. An unresolved attempt blocks another confirmation, including one with a new key for the same enrollment. If a fresh read finds the target absent, the original attempt can reconcile without a write. A failed read never proves deletion.

| Outcome | Meaning |
| --- | --- |
| `deleted` | One confirmation completed and fresh reads verified absence |
| `reconciled` | A pending or interrupted confirmation was resolved by fresh reads |
| `already-deleted` | The journal already recorded verified deletion and a fresh read still finds it absent |
| `already-absent` | The first read found no active target; no deletion was attempted and no prior deletion is claimed |

`EnrollmentDeletionError` has code `ENROLLMENT_DELETION_CONFLICT` and a `reason`, such as `provider-mismatch`, `intent-changed`, `unresolved-delete`, `record-reappeared`, or `unsupported-confirmation`. Transport and session failures can also propagate. Inspect pending attempts before taking any manual recovery action. Do not discard a journal to bypass an unresolved attempt.

Shelter-linked confirmation dialogs are rejected because they use a separate operation with additional effects. The helper deletes one selected record; it does not offer a household-wide delete or restore. Existing enrollment-workflow journals are retained and are not rewritten as active enrollments. External writers are not covered by the SDK's locks.

See the [public-import example](../examples/enrollment-deletion.mts) and [declarations](../browser/enrollment-deletion.d.mts).

### Deletion verification, November 16, 2026

A live sandbox check deleted one open, standalone Standard enrollment through the built-in UI port. The UI emitted exactly one `deleteEntryExit` request. Fresh counted GWT reads showed one fewer active enrollment, preserved the client's other enrollment, and the deleted record's trash icon was absent. Recreating the helper with the same journal and key returned `already-deleted` without another delete request. Preparation checks confirmed the actual popup uses `role="alertdialog"`, the title "Please Confirm", the numbered prompt, and Yes/No controls.

This verifies the tested standalone Standard path. It does not establish live behavior for household-linked records, other Entry / Exit types, exited records, or shelter-linked deletion. Local regressions cover interrupted responses, failed reads, mismatched context, changed intent, persistent journals, and confirmation refusal.

## Enrollment read boundaries

Each discovery verifies the exact active, operational provider. A missing or malformed direct lookup stops discovery. Within that discovery, phases using the same assessment code share the same dated definition. Preflight checks at the same client, form and instant share one answer read. Household coverage validates both the current intervals and the proposed change against one snapshot. The native membership check remains separate.

For a new standard contact the recorder captures the existing rows after preparing answers and before journaling the write. Verification, recovery and later attempts always read again.

## Household exit verification and discovery

A household exit verifies each selected member before and after the shared exit save. Before each member assessment the SDK checks the live linked exits, that member’s reviews and their individual exit details. A target-only reader falls back to checking the entire household. The SDK checks every selected member again before completing a multi-person exit. A changed exit or an uncertain save blocks replay.

When discovery requires a live picklist refresh in the same validation phase, the SDK keeps the just-validated client and program and fetches the current catalog. Separate phases, drift recovery and retries run their own checks.
