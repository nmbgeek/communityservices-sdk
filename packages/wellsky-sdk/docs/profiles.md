# Update Client Profile fields and birth dates

[Documentation index](README.md) · [Agent guide](../AGENTS.md)

These helpers require a REST client and dedicated authenticated page for the same tenant, plus a durable mutation store. The snippets assume those dependencies and application-owned client IDs.

## Client Record fields and Sex

A Sex save can strip the five X placeholders from an existing last-four SSN. Pass the original nine-character value in `restorePartialSsnAfterSex` to allow a single repair. Both live views must show exactly the remaining four digits and the requested Sex. The original pattern must reproduce both journal hashes. The helper rechecks both views and protected fields before dispatch and verifies the result without repeating the Sex save.

For an already failed save that stripped six trailing Xs from a three-digit prefix, an operator may explicitly approve clearing those digits. After checking the original receipt, pass the exact earlier pattern in `clearStrippedPartialAfterSex.approvedOriginal` on the same request. Never enable this as a default. The original hashes are retained, the quality label stays unchanged, and an uncertain write requires readback. Keep these options out of logs.

The tenant-configured `createClientProfile` helper updates Client Profile > Client Record. REST saves names, suffix, alias, SSN, name/SSN data quality and veteran status. The separate Sex field is saved through a fresh Client Record UI form, using the application's current GWT serializer. REST legacy `svpprofgender` does not update this Sex field.

```ts
import {createClientProfile, createClientProfileUi}
  from '@choiceapps/communityservices-sdk/browser';

const profile = createClientProfile({
  api: client, store, ui: createClientProfileUi({page: session.page}),
});
const current = await profile.read(clientId); // Values and live picklist choices.
await profile.update({
  clientId, key: 'source-profile-change-42',
  dateEffective: '2026-10-23T16:00:00Z',
  changes: {middleName: 'Synthetic', sex: 'Female'},
});
```

Use the same key, input and durable store for retries. The helper verifies fresh UI and REST values, preserves the entire Client Record in REST updates, and journals attempts before sending. This avoids an observed WellSky behavior where omitting SSN from a partial update clears it. A Sex-only change does not send a REST update. Picklist values and text lengths are validated before writes; blank strings explicitly clear optional text. Conflicting keys, unexpected field changes and unresolved saves block replay. Journal entries hold hashes rather than plaintext profile values, but returned values contain personal information and need application-level protection.

REST changes require a timezone-qualified `dateEffective`; Sex uses the current UI audit context. The two writes are not atomic. DOB, DOB quality, legacy Gender, race/ethnicity, phone and email are outside this helper's changes. Use the Birth dates helper below for the separately verified DOB conversion and existing-answer correction path. The Client Record helper does not apply any DOB correction. Use [Race and Ethnicity](assessments.md#race-and-ethnicity-combinations) for verified race writes and explicit repair. Existing assessment helpers remain separate from Client Record updates.

On sc211, pressing Save validates the existing Name and Alias together, even for a Sex-only edit. With the synthetic alias `Alex (AJ) Example` the dialog stayed open and displayed “enter valid characters for the name and alias” before sending a write request. Changing the alias to `Alex AJ Example` allowed the intercepted request to proceed. This observation covers literal parentheses on that tenant.

Use `profile.update(input, {normalizeAliasParentheses: true})` only when the application authorizes normalizing an inherited alias during a required save. This option now applies a broader rule than parentheses removal. Inspect `normalizeProfileAlias(alias)` for the exact spelling. It removes combining marks and apostrophes, preserves ASCII letters, digits and hyphens, and replaces runs of other characters between words with a hyphen. An alias without supported characters becomes empty. This rule does not apply to client names. An explicit alias edit takes precedence. If the requested fields already match, the original alias stays intact. For a Sex-only change the browser saves the corrected alias and Sex together, then verifies both. A pending corrective save is reconciled from fresh REST and UI reads.

To recover a failed name update containing curly apostrophes, pass the original key, client ID and effective instant with the straight-apostrophe spelling in `changes`. Set `correctNameApostrophes.originalChanges` in the second argument to the originally attempted name fields. Include the first HTTP status when available. If the corrected spelling is already present, the SDK verifies it read-only. A corrective PUT also requires `approvedBefore` with the staff-confirmed previous values of every changed name field. The SDK checks the original intent, protected fields and agreement across repeated REST and UI reads. It archives the earlier attempt under the same key. `validProfileNameCorrection(entry)` validates those correction links in a stored journal entry.

For a dispatched, unconfirmed Sex-only save, `verifySexAfterApostropheRemoval: {reviewedFirstName}` allows readback after someone removed one curly apostrophe from First Name. Pass the reviewed spelling with a straight apostrophe on the original keyed update. Two matching REST and UI reads must confirm Sex, the original spelling by hash, and all other fields. The helper retains the original hashes and records the verification in the journal. Any subsequent name update needs its own authorization and key.

### Diagnose a stopped profile update

Pass `onDiagnostic` to `createClientProfile` to receive structured verification events for `update`. Leave it unset to disable diagnostics. The callback runs after the journal lock is released. A thrown error or rejected listener promise leaves the update result and replay rules intact.

After a Save click the browser adapter reports `PROFILE_UI_NAME_ALIAS_CHARACTERS` for the specific name and alias validation message, or `PROFILE_UI_VALIDATION` for a general validation alert. These error codes omit the form values and alert text. A completed click or timeout alone leaves the save outcome unknown. Reopen the Client Record and compare Sex and Alias with the original intent and the REST readback before recovery.

```ts
const profile = createClientProfile({
  api: client, store, ui: createClientProfileUi({page: session.page}),
  onDiagnostic(event) {
    if (event.nextAction === 'staff-review') showSyncWarning(event);
  },
});
```

| Event evidence | How to use it |
| --- | --- |
| `phase`, `stage`, `reason`, `transport` | Identify the specific read, write, or comparison and the journal stage it reached. |
| `writes.rest`, `writes.ui` | Activity on this call through the reported check. `read-only` means no write on that transport. `dispatched` means the SDK observed a REST response or a completed UI Save click/adapter call. `unknown` means an attempt was recorded and dispatch could not be confirmed. Readback establishes whether the intended values were saved. |
| `firstFailure` | The earliest classified failure recorded with diagnostics enabled. It retains the stage, dispatch evidence, original HTTP status or browser failure when known. A later verification error has its own reason. |
| `comparison` | For a target comparison the flags describe requested and preserved fields on the reported transport. For `rest-ui` they describe agreement between the two reads. A list contains only allowlisted field names. An older or previously uninstrumented journal can report aggregate matches with `fieldDetail: 'unavailable'`. |
| `nextAction` | `verify-same-key` calls for a fresh read using the original inputs and journal. `staff-review` calls for reviewing the outstanding discrepancy or rejection. `none` means that check passed. Only the terminal `PROFILE_VERIFIED` event confirms the whole update. |

For example, a PUT rejected with HTTP 401 can be followed by a same-key read that still finds a mismatch. The second call reports `writes.rest: 'read-only'` and retains the rejection in `firstFailure`. A timed-out UI Save may instead verify on a later call. Neither case authorizes sending the failed write again.

Newly planned, instrumented operations keep operation-keyed comparison tags for unrequested fields in the private journal. Keep the same application key and protect the store. Events include only classified evidence and field names. Local input, lock, and journal errors are still returned to the caller. A process interruption or storage failure can leave the original attempt marker without optional failure detail.

## Birth dates

Use `createDateOfBirth` for DOB changes in the configured tenant. Its input is a calendar date, not an instant. The tested REST path converts DOB values to fixed UTC−7, while the browser formats dates in its own timezone. This helper encodes a REST DOB at `07:00:00Z`, verifies browser compatibility before sending, then requires matching client API and fresh UI dates. It does not change shared date encoding or shift the effective timestamp.

```ts
import {createDateOfBirth, createDateOfBirthUi}
  from '@choiceapps/communityservices-sdk/browser';

const birthDate = createDateOfBirth({
  api: client, store, ui: createDateOfBirthUi({page: session.page}),
});
await birthDate.update({
  clientId, key: 'source-dob-correction-42',
  assessmentCode: 'TCHCECHOHUDCOCESGENTRYFORRRH2026',
  dateOfBirth: '1984-02-29', effectiveDate: '2026-10-23T18:00:00Z',
  entry: {enrollmentId, assessmentName: 'TCHC ECHO HUD CoC & ESG Entry for RRH 2026'},
});
```

A new effective timestamp uses REST. Correcting the latest existing timestamp uses the UI because REST returned an entity-tracking error on that path. Supply the enrollment with that exact entry timestamp and assessment name. Its mandatory answers must already be complete. The helper checks browser timezone compatibility before REST writes.

Keep the same key, input and durable store for retries. Verification checks the current client API and fresh UI because mobile reads can omit a UI-created DOB. The helper also checks protected Client Record fields, including SSN and DOB quality, and other exposed assessment answers. The browser generates a fresh `addClientAnswersLinkedToEE` request for UI corrections.

An interrupted REST update that started with an empty DOB can repeat once. The original journal must record a blank DOB and unchanged protected fields. The helper checks that the requested instant has passed and that the current profile, fresh UI and dated assessment show the same DOB question is still blank. It records the retry before sending. Subsequent calls only reconcile the result.

### Backdated entry with a later DOB

If a matching DOB was already in effect at entry, the helper verifies it using reads alone (`method: 'historical-read'`). The current profile and fresh UI must agree with the requested DOB. The result's `effectiveDate` is the requested entry instant. Its `historicalEffectiveDate` and `laterEffectiveDate` identify the two stored revisions.

To fill a confirmed blank at entry with the same DOB as the later revision, configure the entry assessment and enrollment reader.

```ts
const birthDates = createDateOfBirth({
  api: client, store, ui: createDateOfBirthUi({page: session.page}),
  entryBackfill: {assessmentCode, readEnrollment: target => enrollmentSession.readEnrollment(target)},
});
await birthDates.update({
  key, clientId, assessmentCode, dateOfBirth, effectiveDate: entryDate,
  entry: {enrollmentId, assessmentName}, entryTarget: {providerId, type},
});
```

Pass this adapter as `birthDates` to let the enrollment workflow supply its discovered entry target. Its read-only preflight reports `historicalEntryBlank: true` for an eligible blank. At save time the adapter verifies the open enrollment's tenant, client, provider, type and exact start instant. It then submits only DOB through `enrollments.updateEntryAssessment` and rechecks the historical answer, later DOB, protected profile fields and other entry answers. A verified write returns `method: 'historical-entry'`. If the response is lost, retry the same key so the adapter can reconcile its single attempt.

At an exact effective second, a dated assessment read can still show the preceding DOB revision. For the current correction and the Entry backfill, the adapter can check one second later. The returned DOB must belong to the same client and question and carry the intended DOB and original effective timestamp. The adapter also checks that an observed intervening revision survives the backfill.

Without a configured backfill for that assessment, an entry-time blank raises `DOB_HISTORICAL_BACKFILL_UNSUPPORTED` with `dobHistoryReason: 'blank-at-effective-date'`. An operation requiring an exact timestamp reports `'exact-instant-required'` if the matching answer belongs to an earlier instant. Conflicting values raise `DOB_HISTORY_CONFLICT`. Missing or ambiguous evidence raises `DOB_HISTORY_EVIDENCE_UNAVAILABLE`. Each error includes `nextAction: 'staff-review'`.

## Unknown or declined birth date

When no DOB was supplied, record the actual quality response through assessment answers. Resolve `SVPPROFDOBTYPE` choices from current metadata: `DOBTYPE_DONTKNOW` means Client doesn't know; `DOBTYPE_REFUSED` means Client prefers not to answer. Do not call the calendar-date update helper or invent a date.

For the enrollment workflow, merge these field choices into the application's fully covered assessment plan:

```ts
const dobQualityFields = {
  answers: {SVPPROFDOBTYPE: {option: {code: 'DOBTYPE_DONTKNOW'}}},
  notApplicable: {SVPPROFDOB: "Client doesn't know their DOB; no date supplied"},
};
```

Use the declined code and matching explanation when that is the client's response. `notApplicable` is the workflow's explanation for skipping a field; it neither writes a date nor clears an existing one. Do not combine it with a DOB answer or DOB carry-forward. At interim or exit, carry forward an existing quality answer if appropriate, while continuing to explain the absent date. Other assessment fields still require their own explicit coverage and head-of-household guards still apply.

The DOB reader returns `dateOfBirth: null` for a genuinely absent date. In sandbox, both quality-only choices let complete-enrollment reads succeed in V2 and V3 without a DOB. See the [controlled vendor report](vendor-issues/enrollment-complete-target-error.md). A failed complete read must never trigger a replacement enrollment or a fabricated date.

### Preserve an intervening alias edit

For a pending Sex save, pass `preserveChangedAlias: true` to verify the original request when only the inherited alias changed. Both live views must agree twice and the journal must have comparison tags for every other protected field. A matching Sex is verified without a write. Set `aliasValidationRejected: true` only with a recorded name or alias validation rejection for this exact request. That permits one UI save for a still-blank Sex. This recovery never edits the alias or sends a REST update. A timeout alone cannot authorize another save.

## Planning an immediate label update

Optionally pass `{key, scope}` to `profile.read(clientId, {key, scope})` and use the same helper, update key and opaque object as `planningScope` in the update options. The helper can reuse its own form inspection for a new label change within five seconds. Use a new object for each operation.

A fresh REST read checks identity, protected fields and agreement with the form before writing. A Sex save must verify the original selection in the live editor. Custom UI implementations must honor `requireUnchangedSex` when opting into this workflow. Retries, changed targets, expired plans, alias repairs and other updates use the normal inspection. Post-write verification stays independent.
