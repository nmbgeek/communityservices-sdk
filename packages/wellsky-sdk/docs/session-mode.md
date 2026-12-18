# Shadow Mode and Enter Data As (EDA)

[Documentation index](README.md) · [Browser sessions](browser-session.md) · [Helper reference](reference.md)

WellSky Community Services (HMIS) controls provider-scoped visibility and data entry through two distinct session modes in the web UI header:

- **Enter Data As (EDA):** Available to non-System-Admin roles (for example, Case Manager and Agency Admin roles). Selecting a provider scopes newly recorded answers, assessments, and services to that provider's visibility and grant-specific UI forms.
- **Shadow Mode:** Available to System Admin accounts (for example, `System Admin II`). System Admin roles do **not** expose Enter Data As directly in the header; they must first **shadow** a user who has Enter Data As access, and then select a provider via that shadowed user's **Enter Data As** control.

The SDK exposes both flows through `createSessionMode({ page })` from `@choiceapps/communityservices-sdk/browser`.

## Inspecting and switching modes

`createSessionMode` drives WellSky's actual header controls (`Shadow Mode` and `Enter Data As`) and verifies the underlying `AuthenticationService` GWT-RPC responses (`shadowUser`, `clearShadowMode`, `enterDataAsProvider`, `clearEnterDataAsMode`) along with the updated header state. Driving the UI controls keeps both the server session and WellSky's client-side GWT session state synchronized.

```js
import { createSessionMode } from '@choiceapps/communityservices-sdk/browser';

const mode = createSessionMode({ page: session.page });

const current = await mode.inspect();
// {
//   accessLevel: 'System Admin II',
//   shadowModeAvailable: true,
//   shadowedUser: null,
//   enterDataAsAvailable: false,
//   enterDataAsProvider: null,
// }

// System Admin accounts shadow an authorized user first, then activate Enter Data As:
if (current.shadowModeAvailable && !current.enterDataAsAvailable) {
  await mode.shadowUser({ username: targetUsername });
}
await mode.enterDataAs({ providerId: targetProviderId });

// Always restore when finished:
await mode.clearEnterDataAs();
await mode.clearShadowMode();
```

## Scoped execution with `withContext`

Prefer `mode.withContext(...)` so Shadow Mode and Enter Data As are automatically restored in `finally`, even when the callback throws:

```js
await mode.withContext(
  {
    shadow: { username: targetUsername }, // or { userId }
    enterDataAs: { providerId: targetProviderId }, // or { providerName }
  },
  async (activeMode) => {
    // activeMode.shadowedUser and activeMode.enterDataAsProvider are verified active here
    // Perform provider-scoped reads or forms...
  },
);
```

- For non-System-Admin accounts that already have `enterDataAsAvailable: true`, omit `shadow` and pass only `{ enterDataAs: { providerId } }`.
- Calling `enterDataAs` while `enterDataAsAvailable` is `false` fails closed with `SessionModeError` (`code: 'ENTER_DATA_AS_UNAVAILABLE'`).
- `shadowUser` accepts `{ username }` or `{ userId }`. When an active session wire is present, the helper resolves the active `SpUser` record first and rejects missing, inactive, or ambiguous users with `SessionModeError` (`code: 'USER_NOT_FOUND'`).
- `enterDataAs` accepts `{ providerId }` or `{ providerName }` and requires an exact, unambiguous match in the Enter Data As Provider Search dialog (`code: 'PROVIDER_NOT_FOUND'` otherwise).
- All transitions serialize on the page lock and require an authenticated application page with no open dialogs (`code: 'DIALOG_OPEN'`).
- By default (`transport: 'ui'`), `createSessionMode({ page })` drives the header UI controls so WellSky's client-side GWT memory stays synchronized for subsequent UI forms. For pure HQL / direct GWT-RPC workflows that do not interact with DOM forms, opt into `createSessionMode({ page, transport: 'rpc' })` to post `AuthenticationService` RPCs directly without opening search dialogs.

## Provider-scoped service transaction fields (Standard vs. PATH vs. SSVF)

Reproduced in a sandbox tenant on 2026-12-18 using Shadow Mode + Enter Data As across three provider grant types (`providerGrantType` on `GET /providers/{providerId}`):

| Provider grant type | Standard service fields | Apply Funds panel | Grant-specific UI fields | REST support (`POST /services/create`, `GET /services/complete/{id}`) |
| --- | --- | --- | --- | --- |
| Standard (`null`) | Start/End dates, Service Type, Service Notes, Service Costs, Conditional Commitment / Support Docs, Follow Up Information, Need Status / Outcome / Not-Met Reason | Only when configured | None | Standard service fields (`serviceNote`, `serviceCosts`, `followUpInformation`, etc.) |
| **PATH** (`"PATH"`) | All standard service fields | Visible in UI (generally unused for PATH) | **`Type of PATH FUNDED Service Provided`** (single `<select>`, 13 HUD 4.14 options, no dependent sub-fields or assistance-period dates) | Supported via `pathInformation: { typeOfPathFundedService }` |
| **SSVF** (`"SSVF"`) | All standard service fields | Visible in UI (used for VA/grant funding allocations) | `Type of SSVF Service` (+ 4 conditional follow-ups), `SSVF Financial Assistance Type`, `SSVF Financial Assistance Amount`, plus UI-only `SSVF Financial Assistance Start Date` / `End Date` | Partial via `ssvfInformation`; assistance-period dates, Closed/Fully Met need outcome, and funding allocations require UI/GWT completion. See [services](services.md) and [SSVF rules](../SSVF.md) |

### Verified HUD PATH Funded Service options (4.14)

Observed on the `Type of PATH FUNDED Service Provided` select control for a `providerGrantType: "PATH"` Street Outreach provider (sandbox 2026-12-18):

1. `Re-engagement`
2. `Screening`
3. `Clinical assessment`
4. `Habilitation/rehabilitation`
5. `Community Mental Health`
6. `Substance Use Treatment`
7. `Case management`
8. `Residential supportive services`
9. `Housing minor renovation`
10. `Housing moving assistance`
11. `Housing eligibility determination`
12. `Security deposits`
13. `One-time for eviction prevention`

PATH referrals (HUD 4.16: `typeOfPathReferral` and `ifAnyTypeOfPathReferralMadeSelectOutcome`) are stored on the separate `/referrals` contract (`PathReferralInformationViewModel`), not on service transactions.
