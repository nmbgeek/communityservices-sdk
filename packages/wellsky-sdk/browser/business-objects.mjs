import {pageConnection} from './connection.mjs';
import {withPageLock} from './page-lock.mjs';

const reportingHost = 'https://boreports.servicept.com/**';

export class BusinessObjectsError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'BusinessObjectsError';
    this.code = code;
  }
}

/** Read recent deliveries from the authenticated account's BI Inbox. */
export function createBusinessObjectsInbox({page}) {
  const connection = pageConnection(page);
  async function withInbox(work) {
    return withPageLock(page, async () => {
      if (page.url().split('#', 1)[0] !== connection.moduleBaseUrl + 'index.html') {
        throw new BusinessObjectsError('BI_INBOX_UNAVAILABLE', 'The WellSky page left its configured tenant.');
      }
      const context = page.context();
      const allowReporting = route => route.continue();
      await context.route(reportingHost, allowReporting);
      let popup;
      try {
        let inbox;
        try {
          const [opened, clicked] = await Promise.allSettled([
            page.waitForEvent('popup', {timeout: 30_000}),
            page.locator('.query-business-object-icon').click({timeout: 30_000})
          ]);
          if (opened.status === 'rejected') throw opened.reason;
          popup = opened.value;
          if (clicked.status === 'rejected') throw clicked.reason;
          popup.setDefaultTimeout(30_000);
          inbox = popup.frameLocator('#launchpadFrame').frameLocator('iframe[name="servletBridgeIframe"]');
          const inboxButton = inbox.locator('#Inbox-title-inner');
          await inboxButton.waitFor({timeout: 60_000});
          const help = inbox.locator('.help4-footer .help4-close');
          if (await help.isVisible()) await help.click();
          await inboxButton.click();
          await inbox.locator('.sapMList').first().waitFor();
        } catch (cause) {
          throw new BusinessObjectsError('BI_INBOX_UNAVAILABLE', 'Could not open the BusinessObjects BI Inbox.', {cause});
        }
        return await work(popup, inbox);
      } finally {
        try {
          await popup?.close();
        } finally {
          await context.unroute(reportingHost, allowReporting);
        }
      }
    });
  }

  return {
    listReports() {
      return withInbox(async (_popup, inbox) =>
        (await inbox.locator('.sapMLIBActionable .sapMSLITitle').allTextContents())
          .map(title => title.trim()).filter(Boolean));
    },
    async downloadReports(titles) {
      if (!Array.isArray(titles) || titles.some(title => typeof title !== 'string' || !title.trim())) {
        throw new TypeError('Report titles must be nonempty strings.');
      }
      if (!titles.length) return [];
      const requested = [...titles];
      const results = [];
      while (results.length < requested.length) {
        await withInbox(async (popup, inbox) => {
          for (const title of requested.slice(results.length)) {
            try {
              const escaped = title.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const match = new RegExp(`^${escaped}(?:\\s*[:-]\\s*\\d+)?(?:\\.csv)?$`, 'i');
              const label = popup.locator('.sapMSLITitle').filter({hasText: match});
              const item = inbox.locator('.sapMLIBActionable').filter({has: label}).first();
              if (!await item.count()) {
                results.push({title, status: 'missing'});
                continue;
              }
              const deliveryTitle = (await item.locator('.sapMSLITitle').textContent()).trim();
              await item.click();
              await inbox.locator('.BILP-InboxHeaderText').getByText(deliveryTitle, {exact: true}).waitFor();
              const view = inbox.getByRole('button', {name: 'View', exact: true});
              const downloadEvent = popup.waitForEvent('download', {timeout: 60_000});
              const navigation = popup.waitForRequest(request => request.isNavigationRequest()
                && new URL(request.url()).pathname.endsWith('/view.do'), {timeout: 5_000})
                .then(() => true, () => false);
              const [download] = await Promise.all([downloadEvent, (async () => {
                await view.click();
                if (!await Promise.race([navigation, downloadEvent.then(() => true)])) await view.click();
              })()]);
              let result;
              try {
                const stream = await download.createReadStream();
                const chunks = [];
                for await (const chunk of stream) chunks.push(Buffer.from(chunk));
                result = {title, status: 'downloaded', deliveryTitle,
                  filename: download.suggestedFilename(), bytes: Buffer.concat(chunks)};
              } finally {
                await download.delete();
              }
              results.push(result);
            } catch (cause) {
              results.push({title, status: 'failed', error: new BusinessObjectsError(
                'BI_DOWNLOAD_FAILED', 'Could not download the selected BusinessObjects delivery.', {cause})});
              // A late download from this popup cannot be matched to the next title.
              break;
            }
          }
        });
      }
      return results;
    }
  };
}
