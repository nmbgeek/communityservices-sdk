import {BusinessObjectsError, createBusinessObjectsInbox, type UiSession} from '@choiceapps/communityservices-sdk/browser';

export async function readDeliveredReports(session: UiSession, titles: readonly string[]) {
  const inbox = createBusinessObjectsInbox({page: session.page});
  const availableTitles = await inbox.listReports();
  const downloads = await inbox.downloadReports(titles);
  return {availableTitles, downloads};
}

/** Classify pickup outcomes so the worker can handle a late delivery separately from a failed download. */
export async function readLatestCesExits(session: UiSession) {
  const inbox = createBusinessObjectsInbox({page: session.page});
  try {
    const [delivery] = await inbox.downloadReports(['CES Exits Last 30 Days']);
    if (!delivery) throw new Error('Missing SDK result for requested report');
    switch (delivery.status) {
      case 'downloaded':
        return {status: 'downloaded', filename: delivery.filename, bytes: delivery.bytes} as const;
      case 'missing':
        return {status: 'awaiting-delivery'} as const;
      case 'failed':
        return {status: 'download-failed', code: delivery.error.code} as const;
    }
  } catch (error) {
    if (error instanceof BusinessObjectsError && error.code === 'BI_INBOX_UNAVAILABLE') {
      return {status: 'inbox-unavailable'} as const;
    }
    throw error;
  }
}
