import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSetRecordsetEndDateRpc,
  createSubassessmentUi,
  parseSubassessmentCalendarDateMs,
  SubassessmentUiError,
} from '../browser/subassessment-ui.mjs';
import {resolveUiConnection} from '../browser/connection.mjs';
import {setSessionWire, clearSessionWire} from '../browser/gwt-wire.mjs';

const TENANT = process.env.WELLSKY_TEST_TENANT || 'tenant-a';
const conn = resolveUiConnection({tenant: TENANT});
const WIRE = {
  policy: '27670D7CEE17FCA7531E8DC06A5BA627',
  headers: {
    'content-type': 'text/x-gwt-rpc; charset=UTF-8',
    'x-gwt-module-base': conn.moduleBaseUrl,
    'x-gwt-permutation': 'SYNTHETICPERM',
  },
};

function makeFakePage({url = `${conn.moduleBaseUrl}index.html#mainPage`, responder} = {}) {
  let currentUrl = url;
  const page = {
    url: () => currentUrl,
    setUrl: (next) => { currentUrl = next; },
    on: () => {},
    off: () => {},
    evaluate: async (_fn, arg) => responder(arg),
  };
  return page;
}

test('parseSubassessmentCalendarDateMs validates strict calendar dates and encodes UTC noon', () => {
  assert.equal(parseSubassessmentCalendarDateMs('2026-12-18'), Date.UTC(2026, 11, 18, 12, 0, 0, 0));
  assert.equal(parseSubassessmentCalendarDateMs('2024-02-29'), Date.UTC(2024, 1, 29, 12, 0, 0, 0));
  for (const bad of ['2026-02-29', '2026-02-30', '2026-13-01', '12/18/2026', '2026-12-18T12:00:00Z', '']) {
    assert.throws(
      () => parseSubassessmentCalendarDateMs(bad),
      (err) => err instanceof SubassessmentUiError && err.code === 'INVALID_INPUT',
    );
  }
});

test('buildSetRecordsetEndDateRpc encodes AssessmentDataService.addClientRecordsetAnswers payload', () => {
  const req = buildSetRecordsetEndDateRpc({
    moduleBaseUrl: conn.moduleBaseUrl,
    wire: WIRE,
    clientId: 1004,
    recordsetId: 13160,
    endDateQuestionId: 842,
    endDate: '2026-12-18',
  });
  assert.equal(req.url, `${conn.moduleBaseUrl}service/AssessmentDataService`);
  assert.deepEqual(req.headers, WIRE.headers);
  assert.equal(
    req.body,
    `7|0|11|${conn.moduleBaseUrl}|${WIRE.policy}|com.bowmansystems.sp5.core.client.services.GenericService|addClientRecordsetAnswers|I|java.util.Date/3385151746|[Lcom.bowmansystems.sp5.core.client.dto.AssessmentAnswer;/3119455097|com.bowmansystems.sp5.core.client.dto.AssessmentAnswer/3041355264|java.lang.Boolean/476441737|java.lang.Integer/3438268394|com.bowmansystems.sp5.core.client.dto.AssessmentAnswer$AnswerType/494296279|1|2|3|4|3|5|6|7|13160|0|7|1|8|9|1|0|0|0|0|10|1004|0|0|10|842|0|11|1|0|0|6|aKJBfoA|0|0|0|0|0|`,
  );
});

test('createSubassessmentUi sends GWT-RPC end-date write and fails closed on missing wire, off-origin, or //EX', async () => {
  let posted = null;
  const page = makeFakePage({
    responder: async (req) => {
      posted = req;
      return {
        status: 200,
        body: '//OK[1,9,0,0,13160,1,["com.bowmansystems.sp5.core.client.dto.Recordset/2109007710"],0,7]',
      };
    },
  });
  const ui = createSubassessmentUi({page});
  assert.equal(ui.hasWire(), false);
  await assert.rejects(
    () => ui.setEndDate({clientId: 1004, recordsetId: 13160, endDateQuestionId: 842, endDate: '2026-12-18'}),
    (err) => err instanceof SubassessmentUiError && err.code === 'WIRE_UNAVAILABLE',
  );
  assert.equal(posted, null);

  setSessionWire(page, conn.moduleBaseUrl, WIRE);
  assert.equal(ui.hasWire(), true);
  const res = await ui.setEndDate({
    clientId: 1004,
    recordsetId: 13160,
    endDateQuestionId: 842,
    endDate: '2026-12-18',
  });
  assert.deepEqual(res, {
    source: 'gwt-rpc',
    tenant: TENANT,
    clientId: 1004,
    recordsetId: 13160,
    endDateQuestionId: 842,
    endDate: '2026-12-18',
  });
  assert.equal(posted?.url, `${conn.moduleBaseUrl}service/AssessmentDataService`);

  // GWT exception response fails closed
  const exPage = makeFakePage({
    responder: async () => ({
      status: 200,
      body: '//EX[2,1,["com.bowmansystems.sp5.core.client.SpException/755457485","Unable to locate"],0,7]',
    }),
  });
  setSessionWire(exPage, conn.moduleBaseUrl, WIRE);
  const exUi = createSubassessmentUi({page: exPage});
  await assert.rejects(
    () => exUi.setEndDate({clientId: 1004, recordsetId: 13160, endDateQuestionId: 842, endDate: '2026-12-18'}),
    (err) => err instanceof SubassessmentUiError && err.code === 'GWT_RPC_EXCEPTION',
  );

  // Off-origin page fails closed before network call
  const offPage = makeFakePage({
    responder: async () => {
      throw new Error('must not post');
    },
  });
  setSessionWire(offPage, conn.moduleBaseUrl, WIRE);
  const offUi = createSubassessmentUi({page: offPage});
  offPage.setUrl('https://example.invalid/other');
  assert.equal(offUi.hasWire(), false);
  await assert.rejects(
    () => offUi.setEndDate({clientId: 1004, recordsetId: 13160, endDateQuestionId: 842, endDate: '2026-12-18'}),
    (err) => err instanceof SubassessmentUiError && err.code === 'PAGE_UNAVAILABLE',
  );

  clearSessionWire(page);
  assert.equal(ui.hasWire(), false);
});
