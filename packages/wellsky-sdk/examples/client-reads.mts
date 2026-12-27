import type { Page } from 'playwright-core';
import { createClientReadUi, type ClientSearchCriterion } from '@choiceapps/communityservices-sdk/browser';

// Route only authorized read jobs here. Leave the writer and normal REST queue held.
export async function reviewSearch(page: Page, tenant: string, criteria: readonly ClientSearchCriterion[]) {
  const reader = createClientReadUi({ page, tenant });
  const search = await reader.searchClients(criteria);
  // Preserve the envelope even for an empty result. Failures propagate to the hold queue.
  return { action: 'staff-review' as const, search };
}

// Supply the ID selected by staff. Never select the first candidate automatically.
export async function reviewSelection(page: Page, tenant: string, clientId: number) {
  const reader = createClientReadUi({ page, tenant });
  const identity = await reader.readIdentity(clientId);
  const household = await reader.readHouseholdPeers(clientId);
  return { action: 'staff-review' as const, identity, household };
}
