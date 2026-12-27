# Changelog

## 0.26.0 - 2026-12-27

- Add opt-in `createClientReadUi` for [review-only client searches, identity and current household reads](docs/client-reads.md) during a REST outage. Browser results always require review.
- Move V2, V3 and read-only Swagger checks to `https://csapi.wellsky.com/client-api-prod`. Automatic credential login and refresh use `CreateAuthKey` there. [Remove downstream rewrites](docs/rest-client.md#migrate-connection-overrides) and retain default tenant journals. Custom roots keep `SetAuthKey`. Both login routes discard error bodies.

## 0.25.0 - 2026-12-19

- Add `createSubassessmentUi` and `SubassessmentUiError` to `@choiceapps/communityservices-sdk/browser` for nav-free direct GWT-RPC subassessment end-date updates (`AssessmentDataService.addClientRecordsetAnswers`), updating only the target end-date cell without opening client charts, tabs, or dialogs while leaving all other answers on the recordset untouched.

## 0.24.4 - 2026-12-18

- Allow `createEnrollmentWorkflow` discovery, entry, and exit workflows to proceed when a provider has no default interim assessment configured (`resolution: 'unset'`, such as eligibility or pre-screen providers), while continuing to fail closed with `program assessment default unresolved` if `createInterim` / `createHouseholdInterim` is invoked.

## 0.24.3 - 2026-12-18

- Deduplicate shared `form-metadata` cache resolutions per household workflow run and serialize same-scope `store.withLock` calls inside `createFormMetadataCache` so multi-member concurrent preflight and write passes never collide on strict non-reentrant journal stores (such as Postgres `AsyncLocalStorage` advisory locks).
- Fall back from fast `SpClient` HQL profile inspection to the rendered Client Record UI dialog (`ui.inspect(clientId, { preferUi: true })`) whenever HQL disagrees with REST before raising `Client Record REST and UI disagree`, and allow `updateSex` to fall back to the UI dialog on HQL/expected mismatches.

## 0.24.2 - 2026-12-18

- Re-publish `0.24.1` changes for public npm after a transient registry timeout on `v0.24.1`.

## 0.24.1 - 2026-12-18

- Detect off-origin pages (such as an aborted WellSky logout redirect) and visible `Continue Session?` prompts in `session.ensureAuthenticated()` preflight so long-lived workers recover cleanly before starting a job.
- Reset WellSky's client-side GWT idle timer during `session.keepAlive()` (dismissing `Continue Session?` or reloading the tenant dashboard when alive and no dialog is open; opt-out via `{ resetIdleTimer: false }`) and during `session.ensureAuthenticated({ maxIdleMs })`, tracking `lastVerifiedAt` from login/reauth/UI timer resets rather than WellSky's background polling.

## 0.24.0 - 2026-12-18

- Preserve Okta IdP cookies across WellSky reauthentication by scoping `clearCookies` to the WellSky host when `WELLSKY_OKTA_ORIGIN` is configured, allowing silent Okta SSO re-entry without re-entering password or TOTP while falling back to full sign-in if the Okta session itself expired.
- Add `session.keepAlive()` on managed browser sessions to ping WellSky read-only without navigating or triggering a login when already expired (marking expiry so the next active operation refreshes cleanly).
- Add optional `{ probe?: boolean; maxIdleMs?: number }` to `session.ensureAuthenticated()` with passive `lastVerifiedAt` tracking so long-lived workers can detect and silently refresh idle-expired WellSky sessions before starting a job.

## 0.23.0 - 2026-12-18

- Execute `createClientProfileUi().updateSex` directly via fresh-DTO `ClientService.getClient` + `ClientService.updateClient` GWT-RPC (with cross-object backreference inlining and fail-closed UI fallback for unsafe name/alias characters or validation alerts).
- Execute `createProgramDiscovery().getProviderAssessments` nav-free via batched `DaAssessmentProvider` HQL and `ProviderPreferenceService.getProviderPreferencesByNames` (returning all 38 display settings with fail-closed UI fallback).
- Reuse fresh household cohort snapshots in `createHouseholdExitUi().saveExit` and `createEnrollmentWorkflow` member passes, parallelize household exit assessment writes with bounded concurrency, and deduplicate locked preflight active-client and DOB validation/carry-forward reads within a household run.
- Add static HUD 4.14 PATH service rules (`getPathServiceRules`), PATH (`body.pathInformation`) and Standard non-grant service support in `createServiceRecorder` and `createServiceUi` (including nav-free GWT decoding and single-pass `inspect` -> `complete` reuse).
- Execute `createExitDeletionUi().confirmDelete` directly via `ClientService.deleteExitData` when a session wire is active, execute `createNeedUi().list` nav-free with parallel `SpNeed`/`SpNeedService` HQL reads, and add opt-in `transport: 'rpc'` to `createSessionMode` for pure GWT-RPC/HQL callers.

## 0.22.0 - 2026-12-18

- Add `createSessionMode` and `SessionModeError` to `@choiceapps/communityservices-sdk/browser` for inspecting and switching WellSky **Shadow Mode** (`shadowUser`, `clearShadowMode`) and **Enter Data As / EDA** (`enterDataAs`, `clearEnterDataAs`), plus scoped automatic restoration via `withContext({ shadow?, enterDataAs? }, work)`.
- Document Shadow Mode vs. Enter Data As role rules and sandbox-verified service transaction field differences across Standard, PATH (`pathInformation.typeOfPathFundedService`, 13 HUD 4.14 options), and SSVF providers in [docs/session-mode.md](docs/session-mode.md).

## 0.21.0 - 2026-12-18

- Add batched multi-member `readEnrollmentCohort` on the Playwright enrollment session and use it across household interim and exit workflows to read an entire household in O(1) GWT-RPC round trips instead of per-member loops.
- Execute `createClientWorkflows` attachment reads/uploads and case-note reads nav-free when an active session wire is present, and parallelize REST client/mobile reads inside `createDateOfBirth` before UI verification.
- Add `PicklistService.getPicklistData` decoding to power nav-free `createClientProfileUi().inspect` (batched with `SpClient` HQL), nav-free `createHouseholdExitUi().listOptions`, and direct fresh-DTO GWT-RPC `createHouseholdExitUi().saveExit` (`updateEntryExit` / `updateEntryExitWithHouseholdMembers`) with fail-closed UI fallback.
- Add nav-free `createServiceUi().inspect`, direct GWT-RPC `createServiceUi().complete` (`saveNeeds`, `saveService`, `checkFundCompatibility`, `validateFundRequests`, `saveFundingSources` with exact backreference remapping and fail-closed UI fallback), context-free `listFundingSources({ providerId, serviceCode | serviceCodeId })`, and bounded-concurrency marker/readback REST calls in `createServiceRecorder`.

## 0.20.0 - 2026-12-17

- Capture the active browser session's GWT serialization policy and headers passively on login (invalidated on reauthentication) so enrollment reads, picklist label reads, DOB reads, household absence checks, Client Record post-save readback, and program catalog discovery execute directly over authenticated GWT-RPC / HQL without redundant page navigation.
- Read validated exit details (`destinationOther`, `reasonForLeavingOther`, `rentalSubsidyType`, and legacy subsidy check) directly from `SpEntryExit` HQL during enrollment reads, avoiding repeated Exit dialog opens while preserving UI fallback when any field is unexpected.
- Prepare `add-household-members` (`updateEntryExitWithHouseholdMembers`) and `create-interim-update` (`createEntryExitReview` / `createEntryExitReviewWithHouseholdMembers`) directly from fresh `ClientService.getEntryExit` DTOs and live picklist codes, with strict type-signature and backreference validation that falls back fail-closed to the UI dialog on any drift.
- Support single-open `exitUi.saveExit(input, beforeSave)` in `exitHousehold` so the Exit dialog is configured, validated, journaled, and saved in a single open; remove redundant navigation in `prepare()` for interim reviews.
- Deduplicate provider lookups, live lookup-catalog refreshes, and head/review enrollment snapshots within a household workflow run, and parallelize independent per-member REST preflight and post-mutation member assessment writes with bounded concurrency while keeping durable journals and page locks serialized.

## 0.19.0 - 2026-12-17

- Verify every visible Edit Exit Data caption before confirming exit deletion, add opt-in per-member confirmation (`confirmLinkedMembers`) for dated linked exits, tolerate explicitly blank retired lookups on untouched Entry correction rows, and scope Entry correction schema checks to edited subassessments (#37).
- Add opt-in read-only verification for an interrupted Client Record Sex save after a curly apostrophe is removed from First Name (`verifySexAfterApostropheRemoval`) (#38).
- Add opt-in restoration of stripped partial SSN `X` placeholders (`restorePartialSsnAfterSex`) and explicit operator clearing of stripped three-digit prefixes (`clearStrippedPartialAfterSex`) after a Client Record Sex save (#39).
- Broaden `normalizeProfileAlias` (used by `normalizeAliasParentheses`) to keep ASCII letters, digits and hyphens, strip combining marks and apostrophes, replace word separators with hyphens, and allow an empty result (#40).
- Add opt-in preservation of an intervening inherited alias change when reconciling a pending Sex save (`preserveChangedAlias`, `aliasValidationRejected`) (#41).
- Allow amending a verified standalone or household Interim Review at its original instant under a new workflow key (`amendReview`) without creating a second review (#42).
- Reduce redundant enrollment discovery, household head coverage and contact baseline reads by using exact provider lookups, sharing phase definitions within a discovery and sharing equivalent-instant preflight answer reads (#43).
- Reduce repeated household exit detail inspections to linear passes, reuse validated client/provider context during lookup catalog refreshes, and add single-use Client Record `planningScope` inspection reuse for immediate label updates (#44).
- Add `readEnrollmentIdentity` on the browser enrollment reader to recheck active client, enrollment, provider and type without closing an open Entry editor (#45).

## 0.18.3 - 2026-12-05

- Resume a standard Entry row correction after a recorded HTTP 401 on deactivation. Same-key retries reuse the verified replacement (#34).
- Allow individual and household reviews and exits to proceed when unrelated picklist options change. Verify legacy form snapshots against the original journal hash (#35).
- Reconcile historical Entry DOB backfills across the exact-second read boundary while preserving intervening revisions (#36).

## 0.18.2 - 2026-12-03

- Read clock option labels as strings when preparing individual and household Interim Reviews. This fixes the false “Review date option missing or ambiguous (Hour)” error before Save (#33).

## 0.18.1 - 2026-12-03

- Entry corrections and Coordinated Entry referral results verify replacement rows with the configured account, including an administrator account. A separate provider visibility check is optional.

## 0.18.0 - 2026-12-03

- Track standard Entry row replacements by their original logical key. Verify provider visibility before deactivating the old row and return the active recordset ID on replay (#32).
- Read back Interim Review dates and displayed clock options after participant selection for individual and household reviews (#33).

## 0.17.0 - 2026-12-03

- Add client creation and profile options for matching, approved name and alias corrections, and recovery after a missing creation receipt. [Client creation](docs/durable-records.md#map-a-source-person-to-a-client) · [Profile updates](docs/profiles.md#client-record-fields-and-sex)
- Support a verified DOB backfill on a historical Entry and confirmation of an exit by its displayed calendar date. [Historical DOB](docs/profiles.md#backdated-entry-with-a-later-dob) · [Exit reopening](docs/enrollments.md#delete-an-exit-and-reopen-enrollments)
- Recover a confirmed Entry answer rejection after checking the saved enrollment and blank answers. Replan a standalone Interim Review when both journals and the enrollment show it was never submitted. [Entry recovery](docs/enrollments.md#recover-a-rejected-entry-answer-submission) · [Interim recovery](docs/enrollments.md#replan-an-unsubmitted-standalone-interim-review)
- Add household journal and peer lookups, prefer an exact active roster during reuse, and expose redacted browser session diagnostics. [Household reuse](docs/durable-records.md#reuse-a-household-for-coordinated-entry) · [Browser diagnostics](docs/browser-session.md#reauthentication-and-interrupted-writes)

## 0.16.0 - 2026-12-03

- Use standard assessment writes by default for enrollment responses and new subassessment rows. Current Living Situation writes include the supported blank child fields and required top-level answers. Existing journals resume on their original route (#26, #27).
- Record a later Coordinated Entry referral result by writing a standard replacement, verifying its visibility under the intended provider, and deactivating the original by ID. In-place mobile row corrections and end-date edits now require an explicit choice (#31).
- Add `households.includeMembers` for mixed batches of first-time and returning members. Rejoins preserve the original membership periods and support a CE Entry earlier on the rejoin date (#28).
- Support opt-in concurrent CE member enrollments. The SDK pins the target enrollment ID, checks the role on each dated Entry, and identifies competing enrollments when answers conflict at the same instant (#29).
- Add `createBusinessObjectsInbox` to list delivered report titles across pages and download the newest matching delivery for each requested title (#30).

## 0.15.4 - 2026-11-26

- Add read-only household reuse by head, member IDs and dates. Add explicit separate creation and verify uncertain creates against the original attempt (#24).
- Limit unresolved household writes to the affected head or household. Add a read-only recovery check for operator-confirmed unapplied creates (#25).

## 0.15.3 - 2026-11-26

- Report a stable DOB history reason for a verified blank at backdated entry. Keep staff review and distinguish a blank from an earlier answer in a context that requires an exact timestamp (#19).

## 0.15.2 - 2026-11-26

- Exclude a household with a verified different head during containing-household selection (#20).
- Preview exit subgroups and check staff-confirmed exit dates and enrollment IDs before deletion (#22).
- Verify a matching DOB already in effect at a backdated entry and recheck both stored revisions on retry (#23).

## 0.15.1 - 2026-11-26

- Document the observed Client Record alias validation on Sex-only saves (#18).
- Distinguish blank, conflicting and unavailable historical DOB evidence at backdated entry. Verify staff-corrected entries without overwriting later revisions (#19).
- Reuse a unique containing household across disjoint membership intervals and verify the selection on retry (#20).
- Report attachment readiness and reauthentication signals. Repeat read-only preparation once when login recovers before an upload attempt (#21).

## 0.15.0 - 2026-11-25

- Add the browser SDK's `deleteExit` operation. It inactivates the selected exit, verifies that every linked enrollment reopened, and reconciles uncertain confirmations through the same journal.

## 0.14.4 - 2026-11-25

- Add opt-in, value-free diagnostics to Client Record updates. Events describe each call’s REST and UI writes, verification results, and first observed failure across same-key retries. Implements #17.
- Fix Windows file journals reporting a failed write after the record had already been saved. Password recovery can now confirm the saved attempt and restore the original password.

## 0.14.3 - 2026-11-25

- Wait for the WellSky username form to finish initializing before submission and recognize the labelled Google Authenticator link in Okta’s factor chooser. Accept both dashboard URL forms during sign-in, session checks, and password recovery. Fixes #16.

## 0.14.2 - 2026-11-25

- Expose `durableDiscovery` on individual and household workflow status when the operation captured form revisions. Entry status includes the original `entryDate`. Restarted workers can select discovery from the journal before rebuilding a plan, including a pending household or an Interim Review on a legacy entry. Fixes #15.

## 0.14.1 - 2026-11-25

- Allow a pinned Interim Review for a verified legacy enrollment when its original journal hash can be reproduced and only historical answer fields explain the difference within the declared form revision. A stale plan receives refreshed discovery before submission. Fixes #14.

## 0.14.0 - 2026-11-25

- Add optional durable assessment discovery for enrollment and household workflows. Workers can share configured forms and write labels across clients and select a captured revision for backdated enrollments.
- Return refreshed discovery when a plan's form changes. Attempted writes retain their original journal for reconciliation. Implements #13.

## 0.13.0 - 2026-11-24

- Support WellSky’s username-first Okta sign-in with TOTP. Configure `WELLSKY_OKTA_ORIGIN` to enable Okta and reuse the authenticated browser session for related operations.

## 0.12.2 - 2026-11-23

- Scope Interim Review controls to the target enrollment's nearest row and reject missing or duplicate controls before opening a review list. Cover both enrollment positions in nested tables. Fixes #11.
- Expose `SubassessmentRecordsetError` with distinct codes for missing mobile visibility and duplicate recordsets during end-date preflight. Document the mobile visibility prerequisite and preserve the no-write result for unresolved targets. Fixes #12.

## 0.12.1 - 2026-11-23

- Select Use System Date when the backdate popup blocks enrollment navigation, including when opening a client triggers the popup. Add regression coverage for both cases.

## 0.12.0 - 2026-11-16

- Route Race and Ethnicity enrollment answers through standard REST writes and verify the raw demographic text used by Summary. Add `createRaceEthnicity` for standalone updates and explicit current-answer repair, with durable retries and actual revision timestamps.
- Refuse Race and Ethnicity in `writeMobileAnswersChecked`; numeric mobile lookup writes can leave the UI blank. Legacy workflow journals require explicit repair before resuming when UI text is missing.
- Race answers and carry-forward require `readRaceEthnicity`; managed enrollment sessions supply it automatically. Custom readers must return the raw Summary demographic value. Future writes and writes older than the current race answer are refused before submission.

## 0.11.0 - 2026-11-16

- Add journaled Entry / Exit deletion through the numbered UI confirmation, with provider checks, fresh active-list verification, and reconciliation without automatic resend. Shelter-linked deletion remains unsupported.


## 0.10.0 - 2026-11-11

- Share all nine UI Entry/Exit types between enrollment workflows and the member-entry-date port; remove the port's stale HUD/VA-only restriction.
- Require read-only `validateMemberEntryDatePlan` before attachment, using known client IDs without inventing new enrollment IDs. Custom ports must implement the new preflight method. Add specific input/preflight error codes and preserve overall commit markers for prior attempts.
- Accept the UI's single-review RPC for one selected household member, including a non-head or the only open member. Retain group-RPC compatibility and require exact review participant verification.
- Preserve original operation/preparation errors, observed authentication HTTP status, available step, and separate reconnection failure on session interruption. Never replay an interrupted callback or uncertain mutation.
- Document same-key recovery for already-attached members and pending reviews, with all-type synthetic coverage and live capture/validation that made no record writes.

## 0.9.1 - 2026-11-11

- Keep the pinned Chromium download and full browser checks on GitHub Ubuntu 24.04 runners while using their preinstalled runtime libraries. Avoid the redundant APT/font installation that blocked 0.9.0 public publication when the Ubuntu mirror failed DNS resolution. SDK runtime behavior is unchanged from 0.9.0.

## 0.9.0 - 2026-11-11

- Expose native `householdId` on managed GWT enrollment list/detail reads, separately from `groupId`.
- Discover and adopt linked enrollments from the head's IDs using the recorded household association, with cohort-wide consistency and original-head checks. Explicit household IDs must match the enrollment record.
- Use pinned native household/group identity for existing-group interims and exits, allowing changed current membership while preserving original enrollment-head coverage. Creation and additions still validate current membership.
- Preserve existing adoption keys and legacy custom-reader behavior; discovery reports whether evidence is `native-enrollment` or `verified-membership`.
- Verify native reads on existing training Coordinated Entry groups and read-only adoption of open/exited groups with no-write retries. No live enrollment or assessment records were changed.

## 0.8.1 - 2026-11-11

- Recheck mobile scalar collisions immediately before the first scalar-stage attempt, including answers that appeared after enrollment or review creation. Refuse known collisions and unavailable evidence without sending the batch or marking that stage attempted; preserve earlier lifecycle writes and prior-attempt reconciliation.
- Give complete-cohort adoption, standalone adoption of grouped entries, and changed verified steps specific stable codes instead of `WORKFLOW_FAILED`.
- Generate the complete enrollment workflow error-code reference in `API.md`; fail generation for new constant refusal reasons without codes, including conditional branches.
- Clarify that household discovery verifies current membership, not the original historical association, and explicit IDs do not bypass active-membership validation.
- Record the additional reported adoption/interim/correction acceptance from GitLab issues #5–#7, and distinguish the issue #2 report from the successful follow-up batch controls. The upstream partial-commit cause remains unresolved; no score-specific batch splitting is introduced.

## 0.8.0 - 2026-11-11

- Resolve full lookup write labels without existing answers using `enrollmentSession.readPicklistOptions` and `createCatalogWriteLabelResolver`.
- Discover labels automatically in enrollment workflows when the configured session supports catalog reads and no explicit `writeLabel` override is supplied, including corrections and mandatory carry-forward.
- Match option ID, picklist ID and code; preserve full names including HUD suffixes, and reject incomplete or mismatched catalogs before writes. Read explicit option IDs in bounded batches.
- Read-only training verification matched 1,288 distinct catalog options to Coordinated Entry metadata from three synthetic clients, including the shared enhanced yes/no list and living-situation options. Live profile dropdowns matched the DOB-quality catalog labels. No new assessment writes were performed.

## 0.7.0 - 2026-11-10

- Add `createReadBackWriteLabelResolver` for exact observed lookup labels, including HUD suffixes. Unobserved options remain unresolved; no suffix is inferred from metadata.
- Expose `groupId` and `grouped` on GWT enrollment catalog rows and details without per-row reads.
- Add `discoverHouseholdEnrollment` and adoption from a head's client/enrollment IDs, requiring a unique verified household membership match.
- Add `registerEntryRows` to bind existing recordsets to adopted entry keys for in-place corrections.
- Add stable workflow error codes and per-operation `committed` markers, preserving uncertain prior writes and original causes.
- Add `writeMobileAnswersChecked` and enrollment-workflow scalar collision preflight for questions shared across instruments.
- Document missing diagnostics in 0.5.0 journals, the unsupported yes/no clear route, and integrator-reported 0.6.0 acceptance separately from local tests.

## 0.6.0 - 2026-11-10

- Reject yes/no fields in `correctEntry.clear` before any correction write or new journal entry. Correct synthetic fixtures that incorrectly accepted blank yes/no values. Setting `No` remains supported.
- Surface correction HTTP status and preserve allowlisted kind/status across retries without journaling response bodies. Retain write and read causes when reconciliation also fails.
- Add explicit `resolveEntryCorrection` with independent confirmation and two unchanged-state checks. Preserve attempted history, refuse partial/verified commits, and require a new key for corrected intent after rejection. Never reset a sent request automatically from a 4xx response.
- Clarify shared answers across assessment instruments, the public GWT enrollment catalog, and adoption for interims and scalar corrections. HUD label resolution and household-ID discovery still require authoritative metadata.
- Correct password recovery documentation: WellSky permits immediately resetting back to the previous password.

## 0.5.0 - 2026-11-10

- Use a configured GWT enrollment catalog for creation and member preflight. Prior household enrollments, including exited entries, no longer force the known-broken REST grouped list. Failed or incomplete reads never imply absence.
- Add `EnrollmentReadError` to distinguish a preflight non-commit from an unavailable read after a write attempt.
- Add `correctEntry` for explicit scalar answers/clears and in-place edits to rows created by the original entry workflow. Preserve row IDs, other values and same-key recovery; original entry retries respect verified corrections.
- Add read-only `adoptEnrollment` and `adoptHouseholdEnrollment` operations so manually entered enrollments can use the journaled exit workflows.
- Record integrator-reported November 10, 2026 sandbox acceptance of 0.4.1 individual and household exits. The newly added catalog, correction and adoption paths have synthetic coverage; they have not been independently exercised against a live tenant.

## 0.4.1 - 2026-11-10

- Pin GitHub verification and publication jobs to Ubuntu 24.04. The Ubuntu 26.04 runner selected by `ubuntu-latest` cannot install Chromium with the pinned Playwright version, which blocked public npm publication of 0.4.0. SDK behavior is unchanged.

## 0.4.0 - 2026-11-10

- Add `exitEnrollment` for standalone program enrollments, with durable save journaling, authoritative exit verification, conditional destination/reason details and per-person exit assessments. Linked household participants continue to use `exitHousehold`, including whole-household and selected-member exits.
- Support a standalone exit form without a household checkbox tree only when fresh enrollment data confirms exactly one participant. Initial acceptance covered synthetic regressions. Subsequent integrator-reported sandbox acceptance is recorded under capabilities on November 10, 2026.

## 0.3.0 - 2026-11-03

- Compare journaled attachment and case-note intents, and shelter stay identities, by canonical hash instead of key-order-sensitive JSON, so an identical retry no longer conflicts when a store such as Postgres `jsonb` reorders keys. Existing journals remain valid.
- Add an optional `enrollmentSession` reader to `createCurrentLivingSituationRecorder` and `createCoordinatedEntryEventRecorder`. It reads the enrollment through GWT, so clients in household enrollments, whose REST enrollment reads fail with `42703`, can be recorded. Journal hashes match the REST path.
- Export `parseRestInstant`, which parses REST read timestamps such as `2026-11-20 10:00:00-07` the same way on every engine and host timezone, treating a missing offset as UTC. `Date.parse` can return NaN for that form and reads a missing offset as local time.
- Document that a mobile batch which returned HTTP 400 once saved one of its answers. The batch itself did not fail again in sandbox retests, including enrolled single-adult and household clients; the cause is unknown and the workflow is unchanged.

## 0.2.0 - 2026-11-02

- Add opt-in private HTTP error-body capture and retain the original write failure as the cause of an uncertain enrollment stage. Failed writes still require reconciliation and are never replayed automatically.
- Add `yesNoWrites: 'standard'` with a `writeLabel` resolver to `createEnrollmentWorkflow`. Yes/no answers then leave the mobile batch and are written through `assessments.create` with every mandatory answer, in a separate `yesno` stage. The default `mobile` mode is unchanged, and an unfinished journal never switches modes.
- Verify the `yesno` stage with a generic read one second after the effective instant, because a read at the instant omits yes/no answers. Standard mode supports mandatory lookups only.
- Read subassessment rows in the enrollment workflow at the later of now and the record's date, and in the Current Living Situation and Coordinated Entry Event recorders one second after that, so yes/no answers saved at the event instant read back. Undated generic reads omitted rows dated after the server's current time, which left a live interim's new rows unverified.
- Add `createCoordinatedEntryEventRecorder`, which records one journaled Coordinated Entry Event row per event key through the standard assessment endpoint, keeping provider locations and yes/no results. It checks each event's follow-up answers: placement referrals require a location, and other follow-up answers are refused where they do not apply. `recordResult` adds a referral result later by updating only the result cells of the recorded row.
- The Current Living Situation and Coordinated Entry Event recorders share one internal row journal and reconciliation module. Current Living Situation behavior, error reasons and journal hashes are unchanged.
- `subassessments.setEndDate` sends only the end-date cell instead of the whole row, so rows with provider questions, such as Coordinated Entry Events, can be end-dated, and other answers are left untouched. It finds an end-date question that the row has never answered from the parent's question list.
- `encodeNewSubassessmentRow` omits an unanswered provider child for mobile rows instead of rejecting the row. Answered provider children are still refused.
- Document the November 2, 2026 yes/no findings: mobile writes store yes/no answers empty and only insert rows, and standard writes need every mandatory answer.

## 0.1.1 - 2026-11-02

- Accept Basic, Standard, RHY, Basic Center Program Entry/Exit, PATH, Quick Call, and Transitional Living Program Entry/Exit in enrollment workflows alongside HUD and VA. Added per-type assessment display location mappings, with current provider discovery and existing journal verification.

## 0.1.0 - 2026-10-28

Initial development release of `@choiceapps/communityservices-sdk`.

- Typed REST V2 and V3 clients with authentication, metadata, pagination, retry controls, and synthetic testing utilities.
- Browser sessions and GWT adapters configured by tenant and module URL. All configured tenants use the same operations.
- Enrollment, household, client profile, date of birth, case plan, attachment, service, independent need, shelter, inventory, and Current Living Situation workflows.
- Durable mutation journals, read-back verification, tenant consistency checks, and interrupted-session recovery.
- Neutral public helper and type names, without tenant-specific aliases or environment classification options.
- Shipped examples, documentation, and installed-package regression checks.
