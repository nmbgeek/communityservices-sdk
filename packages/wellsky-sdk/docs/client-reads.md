# Review clients during a REST outage

[Capabilities](capabilities.md) · [Example](../examples/client-reads.mts) · [Types](../browser/client-read-ui.d.mts)

Keep the write queue held. Route only approved search, identity and current-household read jobs to a separate review queue. Select this path explicitly for a connectivity incident. A 401, 403, restricted record, uncertain write or wrong tenant must never trigger a change of credentials, provider or transport to get around an access decision.

Use a dedicated [signed-in UI session](browser-session.md) with the same tenant and authorized provider context. Portal reachability alone proves neither access nor parity. The adapter needs no REST client, API token or REST preflight.

```ts
import { chromium } from 'playwright-core';
import { openUiSession, createClientReadUi } from '@choiceapps/communityservices-sdk/browser';

const session = await openUiSession({ chromium, tenant, envFile, passwordRecovery: false });
try {
  const reader = createClientReadUi({ page: session.page, tenant });
  const search = await reader.searchClients([{ firstName, lastName }, { firstName: lastName, lastName: firstName }]);
  await queueForStaffReview(search);
} finally {
  await session.close();
}
```

Each call holds the shared page lock through every page and candidate. Use the dedicated page only with SDK helpers. Calls reject if the application moves to another tenant or the session expires. Reauthenticate separately before a fresh read. The reader never submits a profile form or automatically attempts password recovery.

## Interpreting the results

Every successful result contains `transport: 'browser'` and `reviewRequired: true`. Preserve that envelope. Never feed a browser result into an automatic no-match, creation, merge, eligibility or enrollment decision. Reads are separate observations and can race with staff changes.

- `searchClients(criteria)` accepts one criterion or a union of up to 32. Supply exact spelling, punctuation, normalized and swapped variants separately. Within a criterion, fields must all match. Use first and last name, either name with calendar `dob`, nine-position `ssn` (including X placeholders and at least four known digits), or `lastName` with `ssnLast4`. Name comparison ignores case. DOB is checked on Summary after a bounded lookup. DOB-only and fuzzy searches are unsupported. If a required query cannot run, retain the original matching inputs and hold the full decision for REST or staff review.
- The browser requests active IDs in ascending order, 25 per page, and verifies counts, offsets and duplicates. It rejects over 100 IDs before DOB filtering, including across the union. Distinct candidate IDs and visible matching fields are returned for the application's own ranking. `status: 'empty'` means a complete zero-match result **only for the requested browser criteria**. REST visibility and matching equivalence remain unknown.
- `readIdentity(clientId)` checks the active ID, Summary DOB and visible Client Record fields. It opens the form and cancels without saving. Keep middle name, suffix, SSN positions, last four digits when known, SSN quality and veteran label in the protected review process. A blank or masked field cannot verify a match.
- `readHouseholdPeers(clientId)` uses the UI's current-households service, checks the Household tab and active IDs, and returns sorted distinct peer IDs excluding the target. An empty map needs the explicit no-households message. Review join and departure dates independently before relying on membership. The UI service has not been verified against REST date boundaries.
- `ClientReadError.reason` distinguishes incomplete, ambiguous, truncated, unauthorized, interrupted, unavailable and unsupported reads from completed results. Preserve the job on any exception. Never catch an error and return an empty array. The optional `onDiagnostic` receives only stage, status and elapsed milliseconds. Keep names, IDs, query text, tokens, response bodies, screenshots and browser traces out of logs.

## Coverage and recovery

The adapter's `capabilities` describe browser reads only. The signed-in enrollment catalog is a separate [enrollment workflow](enrollments.md) capability. It cannot confirm stored assessment answers, definitions, subassessment rows, current living situation or scores. Those REST dependencies and all mutation and verification requirements remain in place. Preserve the original mutation journal, source keys and intent. Reconcile any uncertain result against the target before resuming the original workflow. Never replay a write through a different transport.

Intercepted fixtures exercise these paths. Before enabling **any** automatic decisions, compare authorized synthetic training results under matching tenant, provider and visibility settings, including empty, restricted, partial-SSN, DOB-only, multiple-page, duplicate-name and joined or departed household cases. Check result IDs, fields, counts, search variants and final rankings. This adapter has no switch to waive review.

Track vendor connectivity separately. After TCP and TLS recover, verify REST login, a provider read and one authorized client search. Route new reads back to REST explicitly. Reconcile the newest eligible job for each assessment and existing staff choices before releasing exhausted work or dependent writes. See [recovery](troubleshooting.md).
