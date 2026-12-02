import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {createBusinessObjectsInbox} from '../browser/index.mjs';

const tenant = process.env.WELLSKY_TEST_TENANT ?? 'tenant-b';
const url = `https://wscs.wellsky.com/${tenant}/com.bowmansystems.sp5.core.ServicePoint/index.html`;
const shell = process.env.WELLSKY_TEST_CHROME;

test('lists existing deliveries and downloads the newest match for each title in one popup', {skip: !shell}, async () => {
  const browser = await chromium.launch({executablePath: shell, headless: true});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    let launches = 0;
    const downloads = [];
    await context.route('**/*', async route => {
      const pathname = new URL(route.request().url()).pathname;
      const html = content => route.fulfill({contentType: 'text/html', body: content});
      if (pathname.endsWith('/index.html')) return html('<button class="query-business-object-icon" onclick="window.open(\'/bi-launch\')">BI</button>');
      if (pathname === '/bi-launch') {
        launches++;
        return html('<iframe id="launchpadFrame" src="/bi-frame"></iframe>');
      }
      if (pathname === '/bi-frame') return html('<iframe name="servletBridgeIframe" src="/bi-inbox"></iframe>');
      if (pathname === '/bi-inbox') return html(`
        <button id="Inbox-title-inner" onclick="document.querySelector('ul').hidden=false">Inbox</button>
        <ul class="sapMList" hidden>
          <li class="sapMLIBActionable"><button class="sapMSLITitle" data-id="new">CE Report - 22.csv</button></li>
          <li class="sapMLIBActionable"><button class="sapMSLITitle" data-id="old">CE Report - 21.csv</button></li>
          <li class="sapMLIBActionable"><button class="sapMSLITitle" data-id="other">Report (Other).csv</button></li>
        </ul>
        <div class="BILP-InboxHeaderText"><span></span></div>
        <button id="view">View</button>
        <script>
          let delivery;
          for (const button of document.querySelectorAll('[data-id]')) {
            button.onclick = () => {
              delivery = button.dataset.id;
              document.querySelector('.BILP-InboxHeaderText span').textContent = button.textContent;
            };
          }
          document.getElementById('view').onclick = () => location.href = '/view.do?id=' + delivery;
        </script>`);
      if (pathname === '/view.do') {
        const id = new URL(route.request().url()).searchParams.get('id');
        downloads.push(id);
        return route.fulfill({headers: {'Content-Disposition': 'attachment; filename="delivery.csv"'}, body: id});
      }
      return route.abort();
    });
    await page.goto(url);
    const inbox = createBusinessObjectsInbox({page});
    assert.deepEqual(await inbox.listReports(), ['CE Report - 22.csv', 'CE Report - 21.csv', 'Report (Other).csv']);
    const result = await inbox.downloadReports(['CE Report', 'Missing', 'Report (Other)']);
    assert.deepEqual(result.map(row => row.status), ['downloaded', 'missing', 'downloaded']);
    assert.deepEqual(downloads, ['new', 'other']);
    assert.equal(result[0].bytes.toString(), 'new');
    assert.equal(result[2].filename, 'delivery.csv');
    assert.equal(launches, 2, 'listing and the entire batch should each open one popup');
    assert.deepEqual(context.pages(), [page]);
  } finally {
    await browser.close();
  }
});
