import {createBusinessObjectsInbox, type UiSession} from '@choiceapps/communityservices-sdk/browser';

export async function readDeliveredReports(session: UiSession, titles: readonly string[]) {
  const inbox = createBusinessObjectsInbox({page: session.page});
  const availableTitles = await inbox.listReports();
  const downloads = await inbox.downloadReports(titles);
  return {availableTitles, downloads};
}
