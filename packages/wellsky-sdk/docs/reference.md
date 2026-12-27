# Public helper reference

[Documentation index](README.md) · [Generated HTTP methods](../API.md)

Only the package export paths below are supported import entry points. Declaration links are files for inspection, not extra runtime import paths. The documentation check compares this inventory with the built runtime exports.

## REST and shared helpers

Import from `@choiceapps/communityservices-sdk`, `@choiceapps/communityservices-sdk/v3`, or `@choiceapps/communityservices-sdk/v2`. The root selects V3 and also exports the testing helpers. Each version supplies its own generated HTTP models and fixed version header.

Runtime exports at the root: `SubassessmentRecordsetError`, `MobileAnswerPreflightError`, `writeMobileAnswersChecked`, `createReadBackWriteLabelResolver`, `createCatalogWriteLabelResolver`, `AmbiguousCommitError`, `AssessmentMetadata`, `AuthError`, `CooldownError`, `DefinitionDriftError`, `FakeControl`, `FakeWellSkyClient`, `GwtEnrollmentConflictError`, `GwtEnrollmentHelpers`, `SubassessmentEditor`, `TenantMismatchError`, `ThrottledError`, `UnknownPicklistValueError`, `UpstreamError`, `ValidationError`, `WellSkyClient`, `WellSkyError`, `apiVersion`, `buildAssessmentDefinition`, `compareDefinition`, `createFakeWellSkyClient`, `createInMemoryGwtMutationStore`, `createWellSkyClient`, `encodeAnswers`, `encodeNewSubassessmentRow`, `flattenQuestions`, `mapBulk`, `operationRoutes`, `parseRestInstant`, `readEnrollmentVerifications`, `readOutcome`, `readProgramCatalog`, `resolvePicklistOption`, `semanticHash`, `specSha256`, `toItems`, `verifyWrite`.

| Contract | Declaration | Guide |
| --- | --- | --- |
| HTTP clients and generated models | [V3](../dist/esm/generated/v3.d.ts), [V2](../dist/esm/generated/v2.d.ts) | [REST](rest-client.md), [API table](../API.md) |
| Authentication, transport, responses and errors | [Runtime](../dist/esm/runtime.d.ts) | [Configuration](configuration.md), [recovery](troubleshooting.md) |
| Configured questions | `configuredAssessmentQuestions` extracts the declared fields from one REST response. | [Assessments](assessments.md) |
| Metadata and picklists | [Metadata](../dist/esm/metadata.d.ts) | [Assessments](assessments.md) |
| Checked mobile inserts and exact lookup labels | [Preflight](../dist/esm/mobile-preflight.d.ts), [readback labels](../dist/esm/write-labels.d.ts), [catalog labels](../dist/esm/picklist-labels.d.ts) | [Assessments](assessments.md) |
| Answer encoding | [Encoding](../dist/esm/encoding.d.ts) | [Dates and answers](dates-and-answers.md) |
| Write verification | [Verification](../dist/esm/verification.d.ts) | [REST](rest-client.md) |
| Program catalog | [Program discovery](../dist/esm/program-discovery.d.ts) | [Enrollments](enrollments.md) |
| Enrollment verification intervals | [Snapshot](../dist/esm/enrollment-verifications.d.ts) | [Assessments](assessments.md) |
| Low-level GWT enrollment sessions | [GWT](../dist/esm/gwt-enrollments.d.ts) | [Browser sessions](browser-session.md) |

## Browser helpers

A full `readEnrollment` navigates through the client chart and closes open dialogs.
When editing multiple independent rows, call `enrollmentSession.readEnrollmentIdentity(target)`
after the initial full read to check the same active client and enrollment, provider and
enrollment type without closing the editor. It reads fresh server data using the existing
page session and rejects a missing or changed context. Check the displayed client and
row separately before each save. Use a full read outside the editor for membership,
exit, review or revision checks. Custom readers may omit the identity method.

Import from `@choiceapps/communityservices-sdk/browser` in server-side ESM. These helpers use the tenant supplied by your application. Browser interfaces require `playwright-core`; some orchestration helpers use REST plus injected UI ports rather than directly launching a browser.

Runtime exports: `BusinessObjectsError`, `createBusinessObjectsInbox`, `AttachmentConflictError`, `CoordinatedEntryEventConflictError`, `EnrollmentWorkflowError`, `EnrollmentReadError`, `MemberEntryDateInputError`, `entryExitTypes`, `LoginError`, `SessionInterruptedError`, `SessionModeError`, `createSessionMode`, `SubassessmentUiError`, `createSubassessmentUi`, `createFileGwtMutationStore`, `createPlaywrightEnrollmentHelpers`, `createPlaywrightGwtSession`, `createCasePlanUi`, `createCasePlans`, `createClientCreator`, `createClientProfile`, `normalizeProfileAlias`, `validProfileNameCorrection`, `createClientProfileUi`, `createClientReadUi`, `ClientReadError`, `createClientWorkflows`, `createCoordinatedEntryEventRecorder`, `createDateOfBirth`, `createDateOfBirthUi`, `createEnrollmentWorkflow`, `createHouseholdExitUi`, `createHouseholdUi`, `createHouseholds`, `createMemberEntryDatePort`, `createProgramDiscovery`, `createServiceRecorder`, `createServiceUi`, `getHouseholdOptions`, `getPathServiceRules`, `getSsvfServiceRules`, `openEnrollmentSession`, `openUiSession`, `validateBirthDate`, `resolveUiConnection`.

| Task | Contract | Methods or behavior |
| --- | --- | --- |
| Login, session, file journal, uploads and goal case notes | [Browser index](../browser/index.d.mts) | Session lifecycle, `onSessionDiagnostic`, attachment readiness and reauthentication signals, `uploadAttachment`, `createCaseNote` with optional source key |
| Shadow Mode and Enter Data As (EDA) | [Session mode](../browser/session-mode.d.mts) | `inspect`, `shadowUser`, `clearShadowMode`, `enterDataAs`, `clearEnterDataAs`, scoped `withContext`, and `SessionModeError` ([guide](session-mode.md)) |
| BusinessObjects inbox | [BusinessObjects](../browser/business-objects.d.mts) | List delivered titles and download the newest match for each requested title. |
| Client reads during an outage | [Client reads](../browser/client-read-ui.d.mts) | `createClientReadUi` exposes `capabilities`, `searchClients`, `readIdentity`, `readHouseholdPeers` and sanitized diagnostics. [Review and recovery](client-reads.md) |
| Client creation | [Client creation](../browser/client-creation.d.mts) | `create`, `lookup`, `resolveCreated`; no automatic demographic matching |
| Household management | [Households](../browser/households.d.mts) | `hasOperation`, `activePeers`, `create`, `read`, `includeMembers` (new or returning members), `addMembers`, `endMembers`, and `updateRelationships`. A rejoin preserves previous membership periods. |
| Client Notes, goals and action steps | [Case plans](../browser/case-plans.d.mts) | Create/update methods, supported value fields and record IDs |
| Profile fields and Sex | [Client profile](../browser/client-profile.d.mts) | `read`, `update`, opt-in `onDiagnostic` write and verification events, [alias preservation](profiles.md#preserve-an-intervening-alias-edit) |
| Calendar DOB | [Birth dates](../browser/date-of-birth.d.mts) | `read`, `validate`, `verify`, `update`, and [historical Entry backfill and staff-review reasons](profiles.md#backdated-entry-with-a-later-dob) |
| Provider assessment defaults | [Discovery](../browser/program-discovery.d.mts) | `listAssessments`, `getProviderAssessments` |
| Enrollment and household lifecycle | [Workflow](../browser/enrollment-workflow.d.mts) | Discovery, durable form revisions, `invalidateMetadata`, [archived picklist catalogs](enrollments.md#when-a-picklist-changes-between-entry-and-a-review-or-exit) via `readLegacyFormSnapshot`, entry, `correctEntry`, `resolveEntryCorrection`, `adoptEnrollment`, `adoptHouseholdEnrollment`, `discoverHouseholdEnrollment`, `registerEntryRows`, native household/group identity, opt-in concurrent member enrollments, interim and [verified amendments](enrollments.md#amend-a-verified-interim-review), `exitEnrollment`, `exitHousehold`, `getStatus` and `getHouseholdStatus` with the recorded discovery mode and original entry instant; `EntryExitType` and per-type `assessmentLocations` in [enrollments](enrollments.md) |
| Entry-date and exit UI ports | [Member entry](../browser/member-entry-date.d.mts), [exit](../browser/household-exit.d.mts) | Pre-attachment `validateMemberEntryDatePlan`, fresh cohort reads, all nine `EntryExitType` labels and targeted completion |
| Services and recovery diagnostics | [Service recording](../browser/service-recording.d.mts) | `record`, `recordBulk`, Funding Sources, `RecoveryDiagnostic` |
| SSVF conditional rules | [SSVF types](../browser/ssvf-rules.d.mts) | [Field rules](../SSVF.md) and dated option snapshots |

Use the [durable-record guide](durable-records.md) and [shipped examples](../examples/README.md) for integration sequences. A type declaration describes accepted inputs; the [capabilities](capabilities.md) page states what has live evidence and what remains unsupported.

## Testing helpers

Import from `@choiceapps/communityservices-sdk/testing`. Runtime exports: `FakeControl`, `FakeWellSkyClient`, `createFakeWellSkyClient`. The [testing declarations](../dist/esm/testing.d.ts) define scripted replies, request capture, and commit-then-error behavior. The fake transport never falls through to the real network.

Independent need recording and service-type discovery: [guide](independent-needs.md), [declarations](../browser/need-recording.d.mts).

Exports: `createNeedRecorder`, `createNeedUi`, `NeedConflictError`.

### Shelter stays

`readShelterProgram` reads the REST provider tracking method. `createShelters` provides journaled `checkIn`, `checkout`, `getProgram`, and explicit `cancelUnsubmittedCheckIn` operations. Cancellation never deletes server records and refuses attempted shelter saves. `createShelterUi` supplies fresh UI forms and counted GWT enrollment reads. `ShelterConflictError` reports `SHELTER_CONFLICT` with a stable `reason`.

See [shelter contracts](../browser/shelters.d.mts), [shelter workflow](shelters.md), and [upstream issues](vendor-issues/README.md). Bed operations require named beds, an existing household, and a persistent shared store. The helper does not complete all assessment questions or schedule inactivity exits.

`createShelterInventory` supplies read-only `listUnitLists` and `getInventory` operations on a dedicated application page. Results include named beds, occupants, held and unknown states, overflow, vacancy counts, observation timestamps, and explicit completeness. `ShelterInventoryError` exposes `SHELTER_INVENTORY_UNAVAILABLE` and a sanitized `reason`. See the [inventory guide](shelter-inventory.md) and [inventory types](../browser/shelter-inventory.d.mts) for identity limits and future-checkout behavior.

### Current Living Situation

`createCurrentLivingSituationRecorder` and `CurrentLivingSituationConflictError`: [contact guide](current-living-situation.md), [declarations](../browser/current-living-situation.d.mts). `record` writes one standard assessment row per meaningful contact and verifies its dates, answers, and recordset ID.

### Coordinated Entry Events

`createCoordinatedEntryEventRecorder` and `CoordinatedEntryEventConflictError`: [event guide](coordinated-entry-events.md), [declarations](../browser/coordinated-entry-event.d.mts). `record` creates one journaled CE Event row per event key through the standard assessment endpoint and verifies every answer, including provider locations and yes/no results. For a later referral result, `recordResult` writes a replacement and verifies the saved answers through the configured account before deactivating the original.

## Entry / Exit deletion

`createExitDeletion`, `createExitDeletionUi`, and `ExitDeletionError` support previewing an exit subgroup and reopening its linked enrollments with optional staff-confirmed date and membership checks. With both checks supplied, the factory option `confirmLinkedMembers: true` allows a separate confirmation for each member when WellSky reopens them individually. See the [exit deletion contract](enrollments.md#delete-an-exit-and-reopen-enrollments) and [declarations](../browser/exit-deletion.d.mts).

`createEnrollmentDeletion`, `createEnrollmentDeletionUi`, and `EnrollmentDeletionError`: [deletion contract](enrollments.md#delete-an-entry--exit), [declarations](../browser/enrollment-deletion.d.mts). `deleteEnrollment` confirms the selected record's UI deletion, journals before confirmation, and verifies absence through fresh active enrollment reads.

## Race and Ethnicity

`createRaceEthnicity` and `RaceEthnicityError`: [write and repair contracts](assessments.md#race-and-ethnicity-combinations), [declarations](../browser/race-ethnicity.d.mts). `update` writes explicit selections; `repair` retains the current selection. Managed enrollment sessions supply `readRaceEthnicity` for raw demographic verification.
