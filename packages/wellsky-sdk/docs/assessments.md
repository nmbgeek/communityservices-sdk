# Read and encode assessments

[Documentation index](README.md) · [Agent guide](../AGENTS.md)

## Assessments, questions, and picklists

```ts
const context = {
  clientId,
  assessmentCode: assessmentCodeFromYourConfiguration,
  effectiveDate: '2026-10-22',
};
const definition = await client.assessments.getDefinition(context);
const questions = await client.questions.list(context);
const question = await client.questions.get({ ...context, fieldName: fieldFromYourMapping });
const picklists = await client.picklists.list(context);
const option = await client.picklists.resolve({
  ...context,
  fieldName: fieldFromYourMapping,
  code: optionCodeFromYourConfiguration,
});
```

These are read-only operations. Definitions combine generic assessment reads with mobile metadata reads, preserving mandatory flags, nested questions, option IDs/codes/names, and unresolved lookups. Client answers and recordset data are excluded from definitions and their cache. Option catalogs can still contain private tenant labels; do not publish them.

Use `parentPath` to distinguish duplicate field names in different subassessments. Resolution prefers a supplied code, then a supplied name; missing or ambiguous options throw `UnknownPicklistValueError`. Picklists remain scoped to their questions so narrower allowed sets are not combined incorrectly.

The default metadata cache TTL is 60 seconds with 100 entries per client. Configure `metadataCacheTtlMs` and `metadataCacheMaxEntries`, pass `refresh: true`, or call `clearMetadataCache()`. Returned objects are copies. `compareDefinition(expected, definition)` compares expectations supplied by the application and reports added, removed, retyped, and newly mandatory fields.

WellSky requires a client context and known assessment code for these reads. There is no documented global assessment-list or standalone picklist-list endpoint. Mobile option metadata has no effective-date filter, so definitions explicitly identify its options as current even when the generic assessment read is dated. Metadata also does not provide a complete questionnaire branching engine.

Use the raw `assessments.get`, `assessmentsMobile.getAnswers`, and `enrollments.getAssessment` methods for recorded answers. Use `encodeAnswers` and `encodeNewSubassessmentRow` for endpoint-specific encoding. Mobile lookups use option IDs; standalone/enrollment lookups require an explicit `writeLabel` resolver with tenant-verified labels. Raw option names are not assumed to be valid write labels. Some HUD-marked choices require `(HUD)` in the full write label even when metadata `name` omits it. Do not infer this from trailing whitespace or append the suffix to every option. Use the catalog resolver below for exact labels without existing answers, or retain an explicitly verified callback; recorded `answer_value_text` also supplies evidence for observed options. Provider answers are refused for mobile writes because that endpoint can silently discard them. Answer-state code mappings and multi-value serialization are caller-supplied; a refusal is never converted to `No`.

## Resolve lookup labels before an answer exists

The browser enrollment session exposes `readPicklistOptions({clientId, optionIds})`. It reads the current GWT picklist catalog and returns complete, counted rows with `optionId`, `picklistId`, `code`, and the exact full `name`. It needs an authenticated session and client context, but no existing enrollment or answer. Only explicit positive option IDs are queried, in batches of 200; missing, duplicated or malformed results stop discovery.

```ts
import {flattenQuestions, createCatalogWriteLabelResolver} from '@choiceapps/communityservices-sdk';
const definition = await api.assessments.getDefinition({clientId, assessmentCode});
const optionIds = [...new Set(flattenQuestions(definition.questions)
  .filter(({question}) => question.questionType === 'lookup')
  .flatMap(({question}) => question.options.map(option => option.id)))];
const catalog = await session.enrollmentSession.readPicklistOptions({clientId, optionIds});
const writeLabel = createCatalogWriteLabelResolver(definition, catalog);
```

The resolver matches option ID, picklist ID and code, preserves the full catalog name, and permits only options already allowed by the question definition. HUD and non-HUD choices have distinct IDs. It never appends a suffix, guesses from whitespace, or broadens the question's allowed list. Missing identity evidence or a tenant mismatch throws before encoding. The immutable resolver returns `undefined` if called with changed option metadata.

`createEnrollmentWorkflow` uses this catalog automatically when its `enrollmentSession` has `readPicklistOptions` and `writeLabel` is omitted. This covers standard entry/interim/exit batches, mandatory carry-forward and `correctEntry`. Explicit callbacks take precedence and skip automatic catalog reads. Legacy custom sessions without this reader still need a callback. Raw REST clients do not acquire UI access implicitly. See [the typed example](../examples/catalog-write-labels.mts) and [read-only evidence](vendor-issues/lookup-write-labels.md).

## Resolve exact lookup write labels from readback

`createReadBackWriteLabelResolver` preserves the exact `answer_value_text` for an observed question/option pair, including a HUD suffix and whitespace. It does not infer labels from trailing spaces or `hudVisibility`: retained readbacks include suffixed and unsuffixed labels with the same visibility flag.

```ts
import {createReadBackWriteLabelResolver} from '@choiceapps/communityservices-sdk';
const writeLabel = createReadBackWriteLabelResolver(definition, [
  {tenant: api.tenant, response: recordedAnswers},
]);
// Supply writeLabel to encodeAnswers or createEnrollmentWorkflow.
```

Supply authorized assessment reads from the definition's tenant. The helper matches question ID, field name and option ID, rejects conflicting labels and mixed tenants, and returns an immutable resolver tagged with its tenant. The enrollment workflow checks that tenant. The resolver returns `undefined` for unobserved or changed options, so normal encoding refuses them. Refresh the definition and observations after metadata changes.

This is an evidence-backed resolver, not a complete label catalog. Unobserved options still need an authoritative readback or another independently verified resolver. Do not write answers merely to discover labels. See [the typed example](../examples/checked-assessment-writes.mts).

## Yes/no answer acceptance

`encodeAnswers` encodes a `yes_no` value of `true` or `"Yes"` as `"Yes"`, and `false` or `"No"` as `"No"`. Which endpoint persists that value matters more than the encoding.

Reproduced on November 2, 2026 in a sandbox tenant with synthetic clients:

- **Mobile `AddAssessmentAnswer` does not store yes/no values.** Requests with `"Yes"`, `"1"`/`"0"`, and `"true"`/`"false"` returned success and created a row at the intended effective date, but its value read back empty through both the generic and mobile reads. An integrator's 30-answer entry batch showed the same result.
- **Mobile writes are insert-only per question and effective date.** A second mobile write to any question that already has a row at that date returned HTTP 400 `An error occurred while saving the entity changes`. This affected yes/no and integer questions alike, so a mobile retry cannot repair an empty yes/no row.
- **A failed mobile batch can still save part of its answers.** An integrator's November 2, 2026 report describes a 15-answer batch returning HTTP 400 with only the score total saved. GitLab issue #2 reports a captured entity-save error and no prior rows; separate retained notes describe a send shortly after household enrollment and do not retain a before-write snapshot. These accounts do not establish the same pre-write state. Later sends of the batch failed with the insert-only error above because that row existed. On November 3, the same byte-identical batch returned 200 and read back completely on fresh synthetic clients with no enrollment, an enrolled single adult, and an enrolled household head; batches with and without the score total question, and in either order, also succeeded. The cause is unknown; a race with enrollment creation is possible but unproven. Treat a failed mobile write as uncertain and reconcile it from a read, as the enrollment workflow does; never resend it.
- **Standard `assessments.create` stores `"Yes"`/`"No"`.** It rejects `"true"`/`"false"`. It updates existing rows at the same effective date, including empty yes/no rows created by mobile writes, and changed only the answers it was sent in a full before/after comparison.
- **Every standard write must include every mandatory answer**, even one already recorded at that date; otherwise it returns `All mandatory answers are not provided`. A conditionally mandatory lookup that does not apply can be sent as `""`; it is stored empty at that date.
- **Generic reads omit yes/no answers at exactly their effective instant.** `assessments.get` with `dateEffective` equal to the saved instant returns `null` for those yes/no answers while other types read normally. One second later returns the saved value. The standard create response has the same omission. Mobile reads return the value, but they have no date filter and show only the latest row, so a later record hides the date being checked.
- **Mobile row writes drop yes/no and provider answers too.** In new Coordinated Entry Event rows, a yes/no result and a provider location were missing after a successful mobile write, while the standard endpoint saved both. `encodeNewSubassessmentRow` refuses answered provider children for mobile and omits unanswered ones. See [Coordinated Entry Events](coordinated-entry-events.md).
- **The mobile date correction does not apply to standard writes.** A standard create sent the uncorrected instant and stored it unchanged.

New enrollment workflows send scalar answers, including yes/no values, and new subassessment rows through the standard assessment endpoint. Provide verified lookup labels or a configured enrollment session with a picklist reader. The SDK verifies stored answers at their effective time and resumes existing journals through the routes they recorded. See [enrollment answers](enrollments.md#yesno-answers).

## Shared questions across assessment instruments

An entry assessment and a standalone form can reference the same stored question. Changing `assessmentCode` does not make a second answer at the same client/question/effective instant available for a mobile insert. The integrator reported this for `HPTARGETINGSCORETOTAL` on an entry and form 1002: when the stored value differed, the mobile batch was rejected. Compare question identifiers and effective dates, not only form names.

Read the existing answer before planning a mobile scalar insert. If it already exists at that instant with another value, use a supported standard correction/update path after resolving the original operation; do not move its timestamp to evade the collision. Raw `assessmentsMobile.addAnswer` remains a raw write and performs no implicit read or cross-form collision check. Never switch endpoints to retry an uncertain batch.

Use `writeMobileAnswersChecked(api, request)` for an explicit scalar collision check before a raw mobile batch. It accepts the ordinary mobile request with a required timezone-qualified, whole-second `query.dateEffective`. It reads the supplied instrument one second after that instant so yes/no rows are visible, then matches question identity and effective date. A row at the target instant blocks the entire batch even when its value is identical or empty. Missing, invalid or newer readback evidence also blocks the write. Older answers allow the insert.

```ts
import {writeMobileAnswersChecked, MobileAnswerPreflightError} from '@choiceapps/communityservices-sdk';
await writeMobileAnswersChecked(api, {
  path: {clientId, assessmentCode},
  query: {dateEffective: originalEffectiveInstant},
  body: encodedMobileAnswers,
});
```

`MobileAnswerPreflightError` has a stable `code`, affected `fields`, and `committed: false`. A collision uses `MOBILE_ANSWER_EXISTS`; unavailable evidence uses `MOBILE_PREFLIGHT_UNAVAILABLE`. The helper checks scalars, including questions shared across instruments, but does not detect duplicate subassessment rows. It makes one write after a successful preflight and does not retry or journal it. An error from that write retains its original type and possible uncertain outcome. Reads and writes are not atomic against other users. Pass the original instant; the SDK transport applies any configured mobile date correction.

Enrollment workflow plans check scalar collisions before creating an enrollment and again immediately before the first scalar batch. An answer can appear during enrollment/review creation or from another writer after the earlier read. If the complete requested scalar state already matches, the workflow verifies it without another insert. If only some rows occupy the instant, or their values conflict, it refuses before marking the scalar stage attempted. Unavailable evidence also blocks that first attempt.

If an earlier enrollment, review or exit stage was already attempted, this refusal still has `committed: 'unknown'` for the overall operation and `step: 'scalars'`. Keep the existing key and journal; the enrollment may already exist. Reconcile the stored answers before resuming. Previously attempted scalar stages retain their normal uncertain-write reconciliation and are never resent or split automatically. No read-before-write check eliminates changes after the last read.

## Race and ethnicity combinations

Use the enrollment workflow or `createRaceEthnicity` for `HUD_RACEETHNICITY` writes. The standard assessment endpoint populates both the combination lookup and the category-code text used by the Summary and assessment widgets. The mobile endpoint can store the correct lookup while leaving that text empty, including for a single selection. API lookup read-back alone does not verify the UI.

`encodeAnswers` resolves categories to the tenant's `RACE_ETH_COMBO_*` option, including single selections. A single White selection resolves to `RACE_ETH_COMBO_WHI`. Category order is normalized, duplicates are removed, and missing combinations or mixtures with missing-answer states fail validation. Standard encoding requires an exact catalog-backed `writeLabel`; raw labels and numeric IDs are not substitutes for the helper's verification.

```ts
import {createRaceEthnicity} from '@choiceapps/communityservices-sdk/browser';

const race = createRaceEthnicity({
  api, enrollmentSession: session.enrollmentSession, store,
});
await race.update({
  key: sourceOperationKey, clientId, assessmentCode, effectiveDate,
  answer: {options: [{code: 'RACE_ETH_HSP'}, {code: 'RACE_ETH_WHI'}]},
});
```

The helper discovers current metadata and exact lookup labels, preserves the values of mandatory lookup questions, journals before the standard REST write, and verifies both the lookup and the raw demographic text through the authenticated browser session. It does not require an enrollment. `openEnrollmentSession` supplies the reader; custom readers must implement `readRaceEthnicity` using the raw Summary demographic value, not `getClientQuestionAnswers`, which reconstructs text even for broken answers. Use a dedicated page and a shared durable store. Race updates share the enrollment workflow client lock, including entry corrections. Retain the original key and input when retrying; ambiguous writes are never resent automatically.

To repair the **current** saved selection without choosing a different one, call `race.repair({key, clientId, assessmentCode, effectiveDate})`. Supply the existing answer's effective second. This is explicit maintenance, not an automatic bulk repair. It leaves other assessment values unchanged, but mandatory fields can acquire a new dated revision because the standard endpoint requires them in the request. A same-second race correction can also produce a new server answer ID and a timestamp one millisecond later. The receipt includes both `requestedEffectiveDate` and actual `effectiveDate`; retain the requested value for retries.

Raw demographic verification exposes the current answer. A newer race answer blocks an older correction or write before submission. Future race writes are also refused because the Summary cannot verify them yet. Arbitrary historical repair and blank clearing are unsupported. Use the person's explicit category, doesn't-know, prefers-not-to-answer, or data-not-collected choice. The helper supports lookup mandatory fields; an instrument with another mandatory field type fails before writing.

Enrollment entry, interim, exit, and member-addition plans route Race and Ethnicity through standard writes automatically, independently of `yesNoWrites`. They require an authoritative enrollment reader for race answers and carry-forward. Legacy workflow journals with missing UI text fail with `RACE_ETHNICITY_REPAIR_REQUIRED`; explicitly repair the current answer, then resume with the same workflow key. `correctEntry` also verifies the raw text for race corrections. `writeMobileAnswersChecked` rejects this field with `MOBILE_RACE_ETHNICITY_UNSUPPORTED` before any request. Raw generated REST methods remain low-level and can still reproduce the vendor defect.

See the [typed example](../examples/race-ethnicity.mts) and [declarations](../browser/race-ethnicity.d.mts).

### Sandbox verification, November 16, 2026

Synthetic single- and multiple-selection standard writes populated Summary. The SDK's standalone updater and explicit repair helper independently verified the raw demographic text and visible Summary; same-key repeats returned `already-present`. A mobile-written control reproduced the blank Summary despite a correct lookup. Repair populated the UI and exposed the server's one-millisecond revision in its receipt. The integrated enrollment workflow also populated Summary and repeated without another write. Does-not-know, prefers-not-to-answer, and data-not-collected choices populated Summary through the SDK helper. Existing affected client records were inspected read-only and were not repaired during development.

## Mobile effective-date correction

Live testing found that `POST /assessmentsmobile/AddAssessmentAnswer` recorded effective dates seven hours earlier than the requested instant, with `Z`, explicit offsets, and no suffix. Winter and summer test dates both shifted seven hours in that session. Standalone assessment writes preserved the requested instant. The project maintainers report that WellSky servers run on Mountain Standard Time (UTC−7, no daylight saving), which matches the constant seven-hour shift and the UTC−7 DOB conversion. WellSky has not documented this as an API contract, so the SDK still does not infer the correction.

For a deployment with a measured mobile shift, configure `mobileAssessmentDateCorrectionMinutes` on `WellSkyClient`. For example, **420 adds seven hours to the outgoing mobile query**, compensating for a verified upstream subtraction of seven hours. The default is unset and preserves raw behavior; the SDK never infers a correction from the host timezone or tenant name.

With correction enabled, supply an ISO timestamp with `Z` or an explicit numeric offset. Invalid calendar dates, ambiguous timestamps, and correction values outside integer minutes from -840 to 840 are rejected before authentication/network activity. Only the mobile write's `dateEffective` query is corrected. Read queries, standalone/enrollment writes, and date values inside answer bodies are unchanged. Do not pre-adjust dates as well as configuring the client.

Verify `date_effective` through a generic assessment read and check UI history after writes. Generic reads return date answers such as `2026-11-20 10:00:00-07`. `Date.parse` handles that form differently across JavaScript engines, returning NaN on some, and reads a value without an offset as host-local time. Compare instants with `parseRestInstant` from the package root, which treats a missing offset as UTC. Revalidate the correction when upstream behavior changes, including seasonal clock changes; it is a measured compatibility setting, not automatic timezone handling. Mobile reads can omit UI-visible combination answers, so an empty mobile answer alone does not prove absence. Standard standalone writes are preferable for scalar answers when that endpoint fits the application; mobile remains necessary for verified in-place recordset updates. Mobile scalar writes only insert a row for a question and date; see [yes/no answer acceptance](#yesno-answer-acceptance).

## Read verification records at enrollment

`readEnrollmentVerifications` explicitly reads the current generic assessment and filters the four standard groups: income, non-cash benefits, health insurance, and disabilities. This avoids the observed complete-enrollment entry projection defect, which excluded records near enrollment even when they were created correctly through the UI.

```ts
import { readEnrollmentVerifications } from '@choiceapps/communityservices-sdk';

const snapshot = await readEnrollmentVerifications(client, {
  clientId,
  assessmentCode, // Your instrument must expose all four verification groups.
  enrollmentDate: '2026-10-18T12:00:00-04:00',
});

const income = snapshot.groups.find(g => g.fieldName === 'MONTHLYINCOME');
// income.records contains the original recordset IDs and answer fields.
// income.excluded explains each exclusion as "not_started" or "ended".
```

Available from the root, V2, and V3 entry points in ESM and CommonJS. The helper makes one assessment GET, without `dateEffective`, and forwards `signal`, `timeoutMs`, and `correlationId`. An effective-date read can omit backdated records, so selection uses each row's own start/end values instead of its answer effective timestamp or `isActive` flag.

Intervals are inclusive: **start <= enrollment <= end**, with null/empty ends open. Comparisons use exact instants, including fractional seconds; end dates are not rounded to the end of a calendar day. Supply an enrollment timestamp with `Z` or a numeric offset. Offset-bearing ISO and WellSky SQL-style row dates such as `2026-10-18 09:00:00-07` are supported. No host timezone, seven-hour correction, or date-only timezone is inferred. Invalid input fails before a read. Missing/duplicate groups or date fields, invalid/ambiguous intervals, and duplicate record IDs produce protocol errors instead of silently implying zero records. Present empty groups return empty arrays.

Results contain detached copies of the original records and dates, plus `source: 'current-assessment'`. The helper never writes, changes stored dates, verifies HUD badges, merges overlapping records, or changes the raw complete-enrollment response. It returns the currently accessible record versions filtered by dates, not an audit-history reconstruction: later edits and access restrictions can affect what the assessment API exposes. No tenant-specific assessment code or expected type count is built in.

## Check an enrollment answer's provider visibility

In the WellSky UI, open the same client, Entry, assessment, and effective date first as the writing provider and then under the intended provider's restricted account. Check the value of the specific question or row in each session. Record the provider context and whether each account could see that value. A successful REST read under the writing account establishes persistence only. Mobile answers can remain visible exclusively to the writing provider even when the provider's settings allow sharing.

## End-date an existing subassessment

```ts
const result = await client.subassessments.setEndDate({
  clientId,
  assessmentCode,
  parentField,
  recordsetId: 456,
  endDateField,
  endDate: '2026-10-22',
  effectiveDate: '2026-10-22T12:00:00-04:00',
  preflight: async (options) => { /* Apply your program's review-date and eligibility rules. */ },
});
```

This is generic recordset handling. It reads the current row and sends only the end-date cell to its existing `recordset_id` with `isDeleted: false`. When the row has never had an end date, the cell's question comes from the parent's question list. It then verifies the end date, every other row and cell of the subassessment, and the recordset list. It never deletes/recreates the row or retries the write. The result is a `WriteResult`, including `unverified` if the server silently ignores the update or changes another value.

The target must appear exactly once in the mobile assessment read for the supplied client, assessment, and effective date. A generic assessment read can expose a row that the mobile read omits; generic visibility does not satisfy this prerequisite. The SDK does not fall back to writing a generic-only row because that path has not been verified to preserve the exact target and other rows.

An unresolved target returns `failed`, `reason: 'preflight'`, and `committed: false`, with no write submitted. Its `SubassessmentRecordsetError` extends `ValidationError`, retains `fields: ['recordsetId']`, and identifies the mobile GET operation. The message explains the failure without including client or answer values. Callers can distinguish these cases through `error.code` and `error.reason`:

| Code | Reason | Meaning |
| --- | --- | --- |
| `SUBASSESSMENT_RECORDSET_NOT_VISIBLE` | `not_visible` | The mobile preflight read did not contain the target; this does not prove the record is absent from HMIS. |
| `SUBASSESSMENT_RECORDSET_AMBIGUOUS` | `duplicate` | The mobile preflight read contained multiple matches for the target. |

Resolve the read visibility or duplicate-match problem before trying again. Do not append a replacement or delete a row to bypass this preflight. Invalid input remains a normal `ValidationError`; a failed upstream read retains its original error.

On November 2, 2026, sandbox mobile updates that sent only the end-date cell kept the row's other answers, including provider-valued locations and yes/no answers that mobile cannot write itself, so rows with provider questions, such as Coordinated Entry Events, can be end-dated. Earlier versions resent every cell and refused those rows.

An October 22, 2026 sandbox probe confirmed that an existing recordset could be end-dated in place and retained the same ID. Application policy decides when historical records should end or be replaced; the SDK verifies the requested operation.

### Replace a row when provider visibility matters

In WellSky, Mobile Assessment answer writes can lock visibility to the writing provider even when that provider's settings allow sharing. Use the standard assessment or enrollment endpoint to save answers. In this replacement workflow, the mobile call only deactivates the original row by ID.

When a replacement needs the visibility of a standard assessment or enrollment answer, **create it through that standard endpoint and use mobile only to deactivate the original**. Choose the standard route and provider context that normally gives staff the intended access. The replacement gets a new `recordset_id`. If you need to keep the original ID and its history, use the in-place end-date procedure above.

For a journaled Entry correction, use [`correctEntry`](enrollments.md#correct-an-existing-entry-assessment) to track the active recordset ID across replacements and retries.

1. Read the original row and its neighbors with `client.assessments.get`. Record the client, assessment, parent question, original row ID, existing row IDs and stored answers. Confirm that the original is also identifiable in the mobile read. Save this evidence before submitting the replacement so you can identify a row created before an interruption.
2. Append one complete replacement with the original start date, the intended end date and all other answers. For a standalone assessment, use `client.assessments.create` at the intended effective time. For an existing Entry, use `client.enrollments.updateEntryAssessment` with its `enrollment_id`. Encode a new row with `encodeNewSubassessmentRow` and the standard endpoint's lookup labels. Supply the assessment's required answers, preserving their values. Reserve `createEntryAssessment` for opening an enrollment. Repeating it in training opened a second enrollment.
3. Read the assessment again. Identify exactly one new row ID, compare its dates and every other answer, and confirm the original and neighboring rows still match the first read. For an Entry, also read the enrollment assessment. The configured account, including an administrator account, can perform these checks. For a separate audit of another provider’s access, use the [provider visibility check](#check-an-enrollment-answers-provider-visibility).
4. Save the verified replacement ID and confirm that the original row still appears exactly once under the expected parent question in the mobile read. In a separate `client.assessmentsMobile.addAnswer` call for the same client, assessment and parent question, send only the original row for deactivation. Its entry in `subAssessmentQuestionAnswers` is `{ recordset_id: originalId, isDeleted: true, subAssessments: [] }`. Deactivation removes the original from assessment reads, including historical Entry reads. Reread the same standard assessment context and, for an Entry, the enrollment assessment. Verify that the original is absent, the replacement is intact, and the neighboring rows are unchanged.

The two writes can succeed independently. If a response is lost or the outcome is uncertain, reconcile against the saved baseline before continuing. If exactly one new row matches the intended replacement and passes the checks above, reuse its ID. If a successful read verifies that the original is absent and the replacement and neighbors are intact, the operation is complete. An empty read, a missing replacement, or a still-visible original does not prove the attempted write failed. Keep the operation pending until you can establish its outcome. Repeat a write only if you have independent evidence that the attempt did not commit.

On December 2, 2026, training tests covered disability, monthly income and non-cash benefits. Standalone assessment CREATE and enrollment Entry UPDATE each appended a dated row and left the original open. After standalone CREATE followed by mobile deactivation, standard reads showed the replacement and neighboring rows. The original ID disappeared even from the read dated before deactivation. These checks verified the stored rows under the writing account. Cross-provider sharing and reporting were outside the test.

## Current Living Situation history

The [contact recorder](current-living-situation.md) retains one row per meaningful contact, with program-entry start, contact information date, actual living-situation answer, and an open end. The complete-enrollment scalar is not the contact history. Optional Verified By may identify the recording program using its discovered question representation.
