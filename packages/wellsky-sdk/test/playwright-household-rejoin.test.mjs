import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {createHouseholdUi} from '../browser/households-ui.mjs';

const app = 'https://fixture.invalid/synthetic/com.bowmansystems.sp5.core.ServicePoint/index.html';
const target = {householdId: 20, headClientId: 1, clientId: 3, relationship: 'Child', dateJoined: '2026-12-02T12:00:00Z'};

function householdCard(id) {
  return `<tbody><tr><td>(${id}) Household</td><td><button role="button" data-manage="${id}">Manage Household</button></td></tr></tbody>`;
}

function householdDialog(id) {
  const members = [30, 3].map(client => `<tr><td>(${client}) Former member</td><td><button title="Re-join Household" data-client="${client}">Rejoin</button></td></tr>`).join('');
  return `<section role="dialog" data-household="${id}" hidden><h3>Household Information - (${id})</h3>
    <button title="Expand Previous Household Members Panel" data-expand>Previous members</button>
    <table hidden>${members}</table><button data-exit>Exit</button></section>`;
}

const html = `<!doctype html><div id="client"></div>
  <button role="tab">Households</button><button>Search Existing Households</button>
  <table>${[200, 20].map(householdCard).join('')}</table>${[200, 20].map(householdDialog).join('')}
  <section role="dialog" id="rejoin" hidden>
    ${['Month','Day','Year'].map(part => `<label>Date Client re-joined Household ${part}<input></label>`).join('')}
    <label for="head">Head of Household</label><select id="head"><option>No</option><option>Yes</option></select>
    <label for="relation">Relationship to Head of Household</label><select id="relation"><option>Other</option><option>Child</option></select>
    <button id="ClientRejoinedHouseholdPopup.save" data-save>Save</button>
    <button id="ClientRejoinedHouseholdPopup.cancel" data-cancel>Cancel</button>
  </section>
  <script>
    window.events = [];
    const form = document.getElementById('rejoin');
    window.addEventListener('hashchange', () => {
      if (location.hash === '#loadClient;clientId=1') document.getElementById('client').textContent = 'Client - (1)';
    });
    document.addEventListener('click', ({target}) => {
      const dialog = target.closest('[data-household]');
      if (target.hasAttribute('data-manage')) {
        document.querySelector('[data-household="' + target.dataset.manage + '"]').hidden = false;
        events.push(['manage', Number(target.dataset.manage)]);
      } else if (target.hasAttribute('data-expand')) {
        dialog.querySelector('table').hidden = false;
        target.title = 'Minimize Previous Household Members Panel';
      } else if (target.hasAttribute('data-client')) {
        form.hidden = false;
        events.push(['member', Number(dialog.dataset.household), Number(target.dataset.client)]);
      } else if (target.hasAttribute('data-save') || target.hasAttribute('data-cancel')) {
        events.push([target.hasAttribute('data-save') ? 'save' : 'cancel']);
        form.hidden = true;
      } else if (target.hasAttribute('data-exit')) {
        events.push(['exit', Number(dialog.dataset.household)]);
        dialog.hidden = true;
      }
    });
  </script>`;

for (const commit of [true, false]) {
  test(`native household rejoin ${commit ? 'saves after' : 'cancels on failure of'} the journal callback`, {skip: !process.env.WELLSKY_TEST_CHROME}, async t => {
    const browser = await chromium.launch({executablePath: process.env.WELLSKY_TEST_CHROME, headless: true});
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('**/*', route => route.fulfill({contentType: 'text/html', body: html}));
    await page.goto(app);
    const action = createHouseholdUi({page}).rejoinMember(target, async () => {
      const fields = await page.locator('#rejoin input, #rejoin select').evaluateAll(inputs => inputs.map(input => input.value));
      assert.deepEqual(fields, ['12', '02', '2026', 'No', 'Child']);
      await page.evaluate(() => window.events.push(['journal']));
      if (!commit) throw Error('journal unavailable');
    });
    if (commit) await action;
    else await assert.rejects(action, /journal unavailable/);
    assert.deepEqual(await page.evaluate(() => window.events), [
      ['manage', 20], ['member', 20, 3], ['journal'], [commit ? 'save' : 'cancel'], ['exit', 20],
    ]);
    assert.equal(await page.getByRole('dialog').count(), 0);
  });
}
