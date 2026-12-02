import {pageConnection} from './connection.mjs';
import {withPageLock} from './page-lock.mjs';

const reportingHost = 'https://boreports.servicept.com/**';
const deliverySelector = '.sapMLIBActionable .sapMSLITitle';
function isInboxPage(request) {
  return request.method() === 'GET' && new URL(request.url()).pathname.endsWith('/messages')
    && request.frame().name() === 'servletBridgeIframe';
}

// SAP appends another page when the inbox scrolling container reaches the bottom.
// Wait for the actual messages response and the rendered rows before examining the next page.
function createDeliveryPager(popup, inbox, pageSize) {
  const deliveries = inbox.locator(deliverySelector);
  let exhausted = false;
  return {
    deliveries,
    async more() {
      if (exhausted) return false;
      const before = await deliveries.count();
      if (!before || before % pageSize !== 0) {
        exhausted = true;
        return false;
      }
      const scroll = deliveries.last().locator('xpath=ancestor::*[contains(concat(" ",normalize-space(@class)," ")," sapMScrollCont ")][1]');
      await scroll.waitFor();
      // SAP can keep the previous scroll handler busy briefly after appending the new rows.
      // Cross the bottom edge after rendering; a second scroll is needed only if no read started.
      const scrollToBottom = () => scroll.evaluate(async el => {
        const painted = () => new Promise(resolve => requestAnimationFrame(resolve));
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 200);
        await painted();
        await painted();
        el.scrollTop = el.scrollHeight;
      });
      const started = popup.waitForRequest(isInboxPage, {timeout: 30_000});
      const [response] = await Promise.all([
        popup.waitForResponse(r => isInboxPage(r.request()), {timeout: 30_000}),
        started,
        (async () => {
          let timer;
          try {
            await scrollToBottom();
            const retry = new Promise(resolve => { timer = setTimeout(() => resolve(false), 1_500); });
            if (!await Promise.race([started.then(() => true), retry])) await scrollToBottom();
          } finally { clearTimeout(timer); }
        })(),
      ]);
      if (!response.ok()) throw Error('Could not load the next BI Inbox page.');
      const body = await response.json();
      if (!Array.isArray(body?.entries) || body.entries.length > pageSize) {
        throw Error('Unexpected BI Inbox page response.');
      }
      const count = body.entries.length;
      if (count) await deliveries.nth(before + count - 1).waitFor({state: 'attached'});
      exhausted = count < pageSize;
      return count > 0;
    },
  };
}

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
        let pageSize = 50;
        try {
          const [opened, clicked] = await Promise.allSettled([
            page.waitForEvent('popup', {timeout: 30_000}),
            page.locator('.query-business-object-icon').click({timeout: 30_000})
          ]);
          if (opened.status === 'rejected') throw opened.reason;
          popup = opened.value;
          if (clicked.status === 'rejected') throw clicked.reason;
          popup.setDefaultTimeout(30_000);
          popup.on('request', request => {
            if (!isInboxPage(request)) return;
            const requested = Number(new URL(request.url()).searchParams.get('pagesize'));
            if (Number.isSafeInteger(requested) && requested > 0) pageSize = requested;
          });
          inbox = popup.frameLocator('#launchpadFrame').frameLocator('iframe[name="servletBridgeIframe"]');
          const inboxButton = inbox.locator('#Inbox-title-inner');
          await inboxButton.waitFor({timeout: 60_000});
          const help = inbox.locator('.help4-footer .help4-close');
          if (await help.isVisible()) await help.click();
          await inboxButton.click();
          await inbox.locator(deliverySelector + ', .sapMListNoData:visible').first().waitFor();
        } catch (cause) {
          throw new BusinessObjectsError('BI_INBOX_UNAVAILABLE', 'Could not open the BusinessObjects BI Inbox.', {cause});
        }
        return await work(popup, inbox, createDeliveryPager(popup, inbox, pageSize));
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
      return withInbox(async (_popup, _inbox, pager) => {
        try {
          while (await pager.more()) { /* Load the next window of delivered titles. */ }
          return (await pager.deliveries.allTextContents()).map(title => title.trim()).filter(Boolean);
        } catch (cause) {
          throw new BusinessObjectsError('BI_INBOX_UNAVAILABLE', 'Could not list the complete BusinessObjects inbox.', {cause});
        }
      });
    },
    async downloadReports(titles) {
      if (!Array.isArray(titles) || titles.some(title => typeof title !== 'string' || !title.trim())) {
        throw new TypeError('Report titles must be nonempty strings.');
      }
      if (!titles.length) return [];
      const requested = [...titles];
      const results = [];
      while (results.length < requested.length) {
        await withInbox(async (popup, inbox, pager) => {
          for (const title of requested.slice(results.length)) {
            try {
              const escaped = title.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const match = new RegExp(`^${escaped}(?:\\s*[:-]\\s*\\d+)?(?:\\.csv)?$`, 'i');
              const label = popup.locator('.sapMSLITitle').filter({hasText: match});
              const item = inbox.locator('.sapMLIBActionable').filter({has: label}).first();
              while (!await item.count() && await pager.more()) { /* Search newly loaded titles. */ }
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
