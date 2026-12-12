import type {Page} from 'playwright-core';
import {createExitDeletion, createExitDeletionUi, createFileGwtMutationStore, type ExitDeletionInput, type ExitDeletionTarget, type ExitDeletionPreview} from '@choiceapps/communityservices-sdk/browser';

/** Set calendarDate when staff confirm the exit day shown in WellSky. */
export function previewEnrollmentExit(
  page: Page, journalDirectory: string, target: ExitDeletionTarget, options?: {calendarDate?: boolean},
) {
  return createExitDeletion({
    ui: createExitDeletionUi({page}),
    store: createFileGwtMutationStore(journalDirectory),
  }).previewExit(target, options);
}

/** Pass the preview that staff confirmed for this target. */
export function reopenConfirmedExit(
  page: Page, journalDirectory: string, target: ExitDeletionTarget & {key: string}, confirmed: ExitDeletionPreview, confirmLinkedMembers = false,
) {
  if (confirmed.exitDate === null) throw Error('The selected enrollment is already open');
  const deletion = createExitDeletion({
    ui: createExitDeletionUi({page}), store: createFileGwtMutationStore(journalDirectory), confirmLinkedMembers,
  });
  return deletion.deleteExit({
    ...target, expectedExitDate: confirmed.exitDate, expectedEnrollmentIds: confirmed.linkedEnrollmentIds,
  });
}

/** The target authorizes reopening every active enrollment linked to the selected exit. */
export async function reopenEnrollment(page: Page, journalDirectory: string, target: ExitDeletionInput) {
  const deletion = createExitDeletion({
    ui: createExitDeletionUi({page}),
    store: createFileGwtMutationStore(journalDirectory),
  });
  return deletion.deleteExit(target);
}
