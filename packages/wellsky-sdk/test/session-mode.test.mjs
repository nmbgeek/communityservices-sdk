import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {createSessionMode, SessionModeError} from '../browser/index.mjs';
import {setSessionWire} from '../browser/gwt-wire.mjs';

const CHROME = process.env.WELLSKY_TEST_CHROME;
const BASE = 'https://wscs.wellsky.com/tenant-a/com.bowmansystems.sp5.core.ServicePoint/';
const WIRE = {
  policy: '27670D7CEE17FCA7531E8DC06A5BA627',
  headers: {
    'content-type': 'text/x-gwt-rpc; charset=UTF-8',
    'x-gwt-module-base': BASE,
    'x-gwt-permutation': '0123456789ABCDEF0123456789ABCDEF',
  },
};

const FIXTURE_HTML = `<!doctype html>
<html><body>
  <div id="header">
    <div class="header-useraccesslvl">System Admin II</div>
    <div id="ShadowModeAnchor.adminShadowUser" class="header-mode-anchor">Shadow Mode</div>
    <div id="shadowModeUserAnchor" style="display:none"></div>
    <div id="enterDataAsModeAnchor" style="display:none">Enter Data As</div>
    <div id="enterDataAsProviderAnchor" style="display:none"></div>
  </div>
  <div id="shadow-page" style="display:none">
    <h2>Search Shadow Mode Users</h2>
    <input id="UserSearchView.ftxtSearch" type="text" />
    <div id="shadow-results"></div>
  </div>
  <div id="eda-dialog" role="dialog" aria-label="Enter Data As Provider Search" style="display:none">
    <input id="ProviderSearchView.searchBox-textbox" aria-label="Search" type="text" />
    <div id="ProviderSearchView.btnSearch" role="button">Search</div>
    <label>Provider ID # <input id="eda-id-input" aria-label="Provider ID #" type="text" /></label>
    <div id="eda-id-submit" role="button">Submit</div>
    <div id="eda-results"></div>
    <div id="eda-exit" role="button">Exit</div>
  </div>
  <script>
    const users = [
      {id: 5465, username: 'anance', name: 'Synthetic Outreach'},
      {id: 5466, username: 'bcase', name: 'Synthetic Case'},
    ];
    const providers = [
      {id: 844, name: 'Synthetic PATH Street Outreach'},
      {id: 14259, name: 'Synthetic Coordinated Entry'},
    ];
    const shadowAnchor = document.getElementById('ShadowModeAnchor.adminShadowUser');
    const shadowUserAnchor = document.getElementById('shadowModeUserAnchor');
    const edaAnchor = document.getElementById('enterDataAsModeAnchor');
    const edaProviderAnchor = document.getElementById('enterDataAsProviderAnchor');
    const shadowPage = document.getElementById('shadow-page');
    const shadowInput = document.getElementById('UserSearchView.ftxtSearch');
    const shadowResults = document.getElementById('shadow-results');
    const edaDialog = document.getElementById('eda-dialog');
    const edaSearchBox = document.getElementById('ProviderSearchView.searchBox-textbox');
    const edaIdInput = document.getElementById('eda-id-input');
    const edaResults = document.getElementById('eda-results');

    async function rpc(service, method, extra) {
      const body = '7|0|5|' + location.origin + '/tenant-a/com.bowmansystems.sp5.core.ServicePoint/|27670D7CEE17FCA7531E8DC06A5BA627|com.bowmansystems.sp5.core.client.services.GenericService|' + method + '|I|1|2|3|4|1|5|' + (extra ?? '') + '|';
      return fetch(location.origin + '/tenant-a/com.bowmansystems.sp5.core.ServicePoint/service/' + service, {
        method: 'POST', headers: {'content-type': 'text/x-gwt-rpc; charset=UTF-8'}, body,
      });
    }

    shadowAnchor.onclick = () => {
      shadowPage.style.display = 'block';
      shadowResults.innerHTML = '';
    };
    shadowInput.addEventListener('keydown', async (e) => {
      if (e.key !== 'Enter') return;
      const q = shadowInput.value.trim().toLowerCase();
      await rpc('MetaQueryService', 'getMappedResults', 'SpUser');
      const hits = users.filter(u => u.username.toLowerCase().includes(q) || String(u.id) === q);
      if (!hits.length) { shadowResults.textContent = 'No matches'; return; }
      shadowResults.innerHTML = '<table>' + hits.map(u => '<tr><td><a href="#" data-uid="' + u.id + '" data-uname="' + u.username + '">' + u.username + ' (' + u.id + ')</a></td></tr>').join('') + '</table>';
      for (const a of shadowResults.querySelectorAll('a')) {
        a.onclick = async (ev) => {
          ev.preventDefault();
          const uid = Number(a.dataset.uid), uname = a.dataset.uname;
          const r = await rpc('AuthenticationService', 'shadowUser', uid);
          if (r.ok && (await r.text()).startsWith('//OK[')) {
            shadowPage.style.display = 'none';
            shadowUserAnchor.textContent = uname;
            shadowUserAnchor.style.display = 'block';
            edaAnchor.style.display = 'block';
          }
        };
      }
    });
    shadowUserAnchor.onclick = async () => {
      const r = await rpc('AuthenticationService', 'clearShadowMode', '');
      if (r.ok && (await r.text()).startsWith('//OK[')) {
        shadowUserAnchor.style.display = 'none';
        shadowUserAnchor.textContent = '';
        edaAnchor.style.display = 'none';
        edaProviderAnchor.style.display = 'none';
        edaProviderAnchor.textContent = '';
        edaProviderAnchor.removeAttribute('title');
      }
    };

    function renderProviders(list) {
      edaResults.innerHTML = '<table>' + list.map(p =>
        '<tr><td><img id="SpProviderSearchPopup.setProvider-imageLink_' + p.id + '" alt="Select" width="16" height="16" style="display:inline-block" /></td><td><a href="#">' + p.name + ' (' + p.id + ')</a></td></tr>'
      ).join('') + '</table>';
      for (const p of list) {
        const img = document.getElementById('SpProviderSearchPopup.setProvider-imageLink_' + p.id);
        img.onclick = async () => {
          const r = await rpc('AuthenticationService', 'enterDataAsProvider', p.id);
          if (r.ok && (await r.text()).startsWith('//OK[')) {
            edaDialog.style.display = 'none';
            edaProviderAnchor.textContent = p.name.slice(0, 18) + '...';
            edaProviderAnchor.setAttribute('title', p.name);
            edaProviderAnchor.style.display = 'block';
          }
        };
      }
    }
    edaAnchor.onclick = () => {
      edaDialog.style.display = 'block';
      renderProviders([providers[1]]); // Only 14259 initially visible; 844 requires search/submit!
    };
    document.getElementById('ProviderSearchView.btnSearch').onclick = () => {
      const q = edaSearchBox.value.trim().toLowerCase();
      renderProviders(providers.filter(p => p.name.toLowerCase().includes(q)));
    };
    document.getElementById('eda-id-submit').onclick = () => {
      const id = Number(edaIdInput.value.trim());
      renderProviders(providers.filter(p => p.id === id));
    };
    document.getElementById('eda-exit').onclick = () => { edaDialog.style.display = 'none'; };
    edaProviderAnchor.onclick = async () => {
      const r = await rpc('AuthenticationService', 'clearEnterDataAsMode', '');
      if (r.ok && (await r.text()).startsWith('//OK[')) {
        edaProviderAnchor.style.display = 'none';
        edaProviderAnchor.textContent = '';
        edaProviderAnchor.removeAttribute('title');
      }
    };
  </script>
</body></html>`;

test('createSessionMode validates inputs and fails closed before touching the page', async () => {
  const page = {
    url: () => BASE + 'index.html#mainPage',
    locator: () => { throw new Error('must not touch page'); },
    evaluate: () => { throw new Error('must not touch page'); },
  };
  const mode = createSessionMode({page});
  await assert.rejects(mode.shadowUser({}), err => err instanceof SessionModeError && err.code === 'INVALID_INPUT');
  await assert.rejects(mode.shadowUser({username: 'a', userId: 1}), err => err instanceof SessionModeError && err.code === 'INVALID_INPUT');
  await assert.rejects(mode.shadowUser({userId: -5}), err => err instanceof SessionModeError && err.code === 'INVALID_INPUT');
  await assert.rejects(mode.shadowUser({username: 'bad name with spaces'}), err => err instanceof SessionModeError && err.code === 'INVALID_INPUT');
  await assert.rejects(mode.enterDataAs({}), err => err instanceof SessionModeError && err.code === 'INVALID_INPUT');
  await assert.rejects(mode.enterDataAs({providerId: 1, providerName: 'X'}), err => err instanceof SessionModeError && err.code === 'INVALID_INPUT');
  await assert.rejects(mode.enterDataAs({providerId: 0}), err => err instanceof SessionModeError && err.code === 'INVALID_INPUT');
  await assert.rejects(mode.withContext({}, async () => {}), err => err instanceof SessionModeError && err.code === 'INVALID_INPUT');
});

test('createSessionMode drives Shadow Mode, Enter Data As, clear, and scoped withContext in Chromium', {skip: !CHROME}, async () => {
  const browser = await chromium.launch({executablePath: CHROME, headless: true});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route('https://wscs.wellsky.com/**', async route => {
      const url = route.request().url();
      if (url.endsWith('index.html')) {
        return route.fulfill({status: 200, contentType: 'text/html', body: FIXTURE_HTML});
      }
      if (url.includes('/service/AuthenticationService')) {
        return route.fulfill({status: 200, contentType: 'application/json', body: '//OK[0,[],0,7]'});
      }
      if (url.includes('/service/MetaQueryService')) {
        const post = route.request().postData() || '';
        if (post.includes('FROM SpUser')) {
          const isMissing = post.includes('missing');
          const rows = isMissing
            ? '//OK[0,3,-1,0,0,2,1,["com.bowmansystems.sp5.core.client.ui.MappedQueryResults/340212582","java.util.ArrayList/4159755760","java.lang.Integer/3438268394"],0,7]'
            : '//OK[1,6,0,0,1,9,8,4,7,4,5465,6,5,4,3,3,1,2,1,["com.bowmansystems.sp5.core.client.ui.MappedQueryResults/340212582","java.util.ArrayList/4159755760","java.util.HashMap/1797211028","java.lang.String/2004016611","userId","java.lang.Integer/3438268394","userName","anance","java.lang.Boolean/476441737","active"],0,7]';
          // Let fixture fall back to DOM search when HQL isn't wired, or test both!
          return route.fulfill({status: 200, contentType: 'application/json', body: rows});
        }
        return route.fulfill({status: 200, contentType: 'application/json', body: '//OK[0,[],0,7]'});
      }
      return route.abort();
    });

    await page.goto(BASE + 'index.html');
    const mode = createSessionMode({page});

    // 1. System Admin starts with Shadow Mode only (no Enter Data As yet)
    const init = await mode.inspect();
    assert.deepEqual(init, {
      accessLevel: 'System Admin II',
      shadowModeAvailable: true,
      shadowedUser: null,
      enterDataAsAvailable: false,
      enterDataAsProvider: null,
    });
    await assert.rejects(mode.enterDataAs({providerId: 844}), err => err instanceof SessionModeError && err.code === 'ENTER_DATA_AS_UNAVAILABLE');

    // 2. Shadow user -> unlocks Enter Data As -> select provider by ID (using Provider ID # submit) and by name
    const s1 = await mode.shadowUser({username: 'anance'});
    assert.equal(s1.outcome, 'switched');
    assert.equal(s1.userId, 5465);
    assert.equal(s1.username, 'anance');
    assert.equal(s1.mode.enterDataAsAvailable, true);

    assert.equal((await mode.shadowUser({username: 'anance'})).outcome, 'already-active');

    const e1 = await mode.enterDataAs({providerId: 844});
    assert.equal(e1.outcome, 'switched');
    assert.equal(e1.providerId, 844);
    assert.equal(e1.providerName, 'Synthetic PATH Street Outreach');

    const e2 = await mode.enterDataAs({providerName: 'Synthetic Coordinated Entry'});
    assert.equal(e2.outcome, 'switched');
    assert.equal(e2.providerId, 14259);
    assert.equal((await mode.enterDataAs({providerName: 'Synthetic Coordinated Entry'})).outcome, 'already-active');

    // Missing provider closes dialog cleanly and throws PROVIDER_NOT_FOUND
    await assert.rejects(mode.enterDataAs({providerId: 99999}), err => err instanceof SessionModeError && err.code === 'PROVIDER_NOT_FOUND');
    assert.equal(await page.locator('[role=dialog]:visible').count(), 0);

    // 3. Clear EDA and Shadow Mode
    assert.equal((await mode.clearEnterDataAs()).outcome, 'cleared');
    assert.equal((await mode.clearEnterDataAs()).outcome, 'already-clear');
    assert.equal((await mode.clearShadowMode()).outcome, 'cleared');
    assert.equal((await mode.clearShadowMode()).outcome, 'already-clear');

    // 4. Scoped withContext restores both modes even when work() throws!
    await assert.rejects(
      mode.withContext({shadow: {userId: 5465}, enterDataAs: {providerId: 844}}, async active => {
        assert.equal(active.shadowedUser, 'anance');
        assert.equal(active.enterDataAsProvider, 'Synthetic PATH Street Outreach');
        throw new Error('work failed');
      }),
      /work failed/,
    );
    const restored = await mode.inspect();
    assert.equal(restored.shadowedUser, null);
    assert.equal(restored.enterDataAsProvider, null);
    assert.equal(restored.enterDataAsAvailable, false);

    // 5. Missing user fails closed via wired SpUser HQL check
    setSessionWire(page, BASE, WIRE);
    await assert.rejects(mode.shadowUser({username: 'missing'}), err => err instanceof SessionModeError && err.code === 'USER_NOT_FOUND');
  } finally {
    await browser.close();
  }
});
