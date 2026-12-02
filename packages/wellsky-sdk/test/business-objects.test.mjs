import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {createBusinessObjectsInbox} from '../browser/index.mjs';

const tenant = process.env.WELLSKY_TEST_TENANT ?? 'tenant-b';
const url = `https://wscs.wellsky.com/${tenant}/com.bowmansystems.sp5.core.ServicePoint/index.html`;
const shell = process.env.WELLSKY_TEST_CHROME;

test('lists existing deliveries and downloads the newest match for each title in one popup', {skip: !shell}, async () => {
  const filler = ['Delivered copy'];
  const browser = await chromium.launch({executablePath: shell, headless: true});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    let launches = 0;
    const downloads = [];
    let nextPages = 0;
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
        <button id="Inbox-title-inner" onclick="fetch('/messages?pagesize=3').then(() => {document.querySelector('ul').hidden=false;})">Inbox</button>
        <div class="sapMScrollCont" style="height:50px;overflow:auto">
        <ul class="sapMList" hidden>
          <li class="sapMLIBActionable"><button class="sapMSLITitle" data-id="new">CE Report - 22.csv</button></li>
          <li class="sapMLIBActionable"><button class="sapMSLITitle" data-id="old">CE Report - 21.csv</button></li>
          ${filler.map(name => `<li class="sapMLIBActionable"><button class="sapMSLITitle">${name}</button></li>`).join('')}
        </ul></div>
        <div class="BILP-InboxHeaderText"><span></span></div>
        <button id="view">View</button>
        <script>
          let delivery;
          document.querySelector('ul').onclick = e => {
            delivery = e.target.dataset.id;
            document.querySelector('.BILP-InboxHeaderText span').textContent = e.target.textContent;
          };
          const scroller = document.querySelector('.sapMScrollCont');
          let more = true;
          scroller.onscroll = async () => {
            if (!more || scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 2) return;
            more = false;
            const response = await fetch('/messages?page=2&pagesize=3');
            const {entries} = await response.json();
            setTimeout(() => {
              for (const entry of entries) {
                const row = document.createElement('li');
                row.className = 'sapMLIBActionable';
                row.innerHTML = '<button class="sapMSLITitle" data-id="other">Report (Other).csv</button>';
                document.querySelector('ul').append(row);
              }
            }, 50);
          };
          document.getElementById('view').onclick = () => location.href = '/view.do?id=' + delivery;
        </script>`);
      if (pathname === '/messages') {
        if (new URL(route.request().url()).searchParams.get('page') !== '2') return route.fulfill({json:{entries: [{}, {}, {}]}});
        nextPages++;
        return route.fulfill({json: {entries: [{}]}});
      }
      if (pathname === '/view.do') {
        const id = new URL(route.request().url()).searchParams.get('id');
        downloads.push(id);
        return route.fulfill({headers: {'Content-Disposition': 'attachment; filename="delivery.csv"'}, body: id});
      }
      return route.abort();
    });
    await page.goto(url);
    const inbox = createBusinessObjectsInbox({page});
    assert.deepEqual(await inbox.listReports(), ['CE Report - 22.csv', 'CE Report - 21.csv', ...filler, 'Report (Other).csv']);
    const result = await inbox.downloadReports(['CE Report', 'Report (Other)', 'Missing']);
    assert.deepEqual(result.map(row => row.status), ['downloaded', 'downloaded', 'missing']);
    assert.deepEqual(downloads, ['new', 'other']);
    assert.equal(result[0].bytes.toString(), 'new');
    assert.equal(result[1].filename, 'delivery.csv');
    assert.equal(nextPages, 2, 'the listing and batch each fetch the second page once');
    assert.equal(launches, 2, 'listing and the entire batch should each open one popup');
    assert.deepEqual(context.pages(), [page]);
  } finally {
    await browser.close();
  }
});
