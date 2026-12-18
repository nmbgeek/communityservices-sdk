import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachSessionWire,
  buildPicklistDataRequest,
  buildProviderPreferencesRequest,
  clearSessionWire,
  decodeGwtDate,
  decodeGwtHouseholdClientIds,
  decodeGwtPicklistData,
  decodeProviderPreferences,
  getSessionWire,
  readClientRecordHql,
  setSessionWire,
} from '../browser/gwt-wire.mjs';
import {
  buildAddHouseholdMembersRpc,
  buildCreateInterimUpdateRpc,
  buildSaveExitRpc,
  buildUpdateClientSexRpc,
  decodeGwtLongToken,
  encodeGwtLong,
  GwtDtoUnsupportedError,
  SP_ENTRY_EXIT_TYPE,
} from '../browser/gwt-dto.mjs';
import {
  buildDirectServiceSaveRpcs,
  buildFundBalanceQuery,
  decodeServiceSnapshot,
} from '../browser/gwt-service.mjs';
import {validateStoredExitDetails} from '../browser/exit-details.mjs';
import {attachAuthentication} from '../browser/session-authentication.mjs';
import {createPlaywrightGwtSession} from '../browser/playwright-session.mjs';
import {createClientProfileUi} from '../browser/client-profile-ui.mjs';
import {createClientWorkflows} from '../browser/client-workflows.mjs';
import {createDateOfBirthUi} from '../browser/date-of-birth-ui.mjs';
import {createHouseholdExitUi} from '../browser/household-exit.mjs';
import {createHouseholdUi} from '../browser/households-ui.mjs';
import {createServiceUi} from '../browser/service-ui.mjs';
import {createEnrollmentWorkflow} from '../browser/enrollment-workflow.mjs';
import {createProgramDiscovery} from '../browser/program-discovery.mjs';
import {createExitDeletionUi} from '../browser/exit-deletion.mjs';
import {createNeedUi} from '../browser/need-ui.mjs';
import {createSessionMode, getPathServiceRules} from '../browser/index.mjs';
import {createInMemoryGwtMutationStore, GwtEnrollmentHelpers} from '../dist/esm/index.js';

const BASE = 'https://wscs.wellsky.com/tenant-a/com.bowmansystems.sp5.core.ServicePoint/';
const CONNECTION = {tenant: 'tenant-a', moduleBaseUrl: BASE, scope: 'https://wscs.wellsky.com/tenant-a'};
const WIRE = {
  policy: '27670D7CEE17FCA7531E8DC06A5BA627',
  headers: {
    'content-type': 'text/x-gwt-rpc; charset=UTF-8',
    'x-gwt-module-base': BASE,
    'x-gwt-permutation': '0123456789ABCDEF0123456789ABCDEF',
  },
};

// Minimal synthetic SpEntryExit response matching live WellSky GWT-RPC wire structure.
function makeEntryExitResponse({enrollmentId = 500, clientId = 10, startDate = '2026-10-15T16:00:00Z', householdId = null, extraType} = {}) {
  const startLong = encodeGwtLong(Date.parse(startDate));
  const strings = [
    SP_ENTRY_EXIT_TYPE,
    'java.lang.Boolean/476441737',
    'com.bowmansystems.sp5.model.client.SpClient/2969274061',
    '',
    'java.lang.Integer/3438268394',
    'java.util.Date/3385151746',
    'SyntheticFirst',
    'SyntheticLast',
    'com.bowmansystems.sp5.model.client.SpProvider/4292377036',
    'Synthetic Program',
    ...(extraType ? [extraType] : []),
  ];
  // Forward order tokens:
  // obj 1: SpEntryExit, obj 2: Boolean(true), obj 3: SpClient, obj 4: Boolean(false),
  // obj 5: Int(clientId), obj 6: Date(startDate), obj 7: Int(enrollmentId), [optional Int(householdId)], obj N: SpProvider
  const forward = [
    1, 2, 1,       // SpEntryExit, active=true
    3, -2, 4, 2, 0, 5, clientId, 7, 8, // SpClient minimal fields
    6, `'${startLong}'`, 5, enrollmentId, // entryDate, entryExitId
    0,             // groupUid
    0,             // exitDate
    0,             // exitSubgroupId
    0,             // groupId
    0,             // reserved zero
    ...(householdId === null ? [0] : [5, householdId]), // householdId
    0,             // destinationOther
    9, 10, -2, -4, // SpProvider (backrefs to obj 2 & obj 4, both before householdId!)
    ...(extraType ? [11] : []),
  ];
  return `//OK[${forward.reverse().join(',')},${JSON.stringify(strings)},0,7]`;
}

function mappedOk(rows) {
  const strs = [
    'com.bowmansystems.sp5.core.client.ui.MappedQueryResults/340212582',
    'java.util.ArrayList/4159755760',
    'java.util.HashMap/1797211028',
    'java.lang.String/2004016611',
    'java.lang.Integer/3438268394',
    'java.lang.Boolean/476441737',
    'java.util.Date/3385151746',
  ];
  const intern = s => {
    const i = strs.indexOf(s);
    if (i >= 0) return i + 1;
    strs.push(s);
    return strs.length;
  };
  const fwd = [1, 2, rows.length];
  for (const row of rows) {
    const entries = Object.entries(row);
    fwd.push(3, entries.length);
    for (const [k, v] of entries) {
      fwd.push(4, intern(k));
      if (v === null || v === undefined) fwd.push(0);
      else if (typeof v === 'boolean') fwd.push(6, v ? 1 : 0);
      else if (typeof v === 'number') fwd.push(5, v);
      else if (v instanceof Date) fwd.push(7, `'${encodeGwtLong(v.getTime())}'`);
      else fwd.push(4, intern(String(v)));
    }
  }
  fwd.push(0, rows.length - 1, 5, rows.length);
  return `//OK[${fwd.reverse().join(',')},${JSON.stringify(strs)},0,7]`;
}

test('encodeGwtLong and decodeGwtLongToken round-trip zero, positive, and negative timestamps', () => {
  for (const ms of [0, 1, -1, 579596400000, 1797543753170, -631152000000, -2208988800000]) {
    const encoded = encodeGwtLong(ms);
    assert.equal(decodeGwtLongToken(encoded), ms);
  }
  assert.throws(() => encodeGwtLong(1.5));
  assert.throws(() => decodeGwtLongToken(''));
  assert.throws(() => decodeGwtLongToken('bad!char'));
});

test('decodeGwtDate decodes null, positive, and pre-1970 GWT Date payloads and rejects invalid responses', () => {
  assert.equal(decodeGwtDate('//OK[0,[],0,7]'), null);
  const pos = Date.parse('1988-05-14T07:00:00Z');
  assert.equal(decodeGwtDate(`//OK['${encodeGwtLong(pos)}',1,["java.util.Date/3385151746"],0,7]`), pos);
  const neg = Date.parse('1955-03-09T07:00:00Z');
  assert.equal(decodeGwtDate(`//OK['${encodeGwtLong(neg)}',1,["java.util.Date/3385151746"],0,7]`), neg);
  assert.throws(() => decodeGwtDate('//EX[2,1,["SpException"],0,7]'));
  assert.throws(() => decodeGwtDate('//OK[1,["java.lang.String/2004016611"],0,7]'));
});

test('decodeGwtHouseholdClientIds decodes empty and populated LinkedHashMap responses', () => {
  assert.deepEqual(
    decodeGwtHouseholdClientIds('//OK[0,0,1,["java.util.LinkedHashMap/3008245022"],0,7]', 10),
    {hasHouseholds: false, clientIds: [10]},
  );
  // Populated LinkedHashMap with 1 household containing clients 10, 11, 12.
  const strings = [
    'java.util.LinkedHashMap/3008245022',
    'com.bowmansystems.sp5.core.client.dto.HouseholdRelationshipInfo/1234',
    '(10) Head, Synthetic',
    '(11) Adult, Synthetic',
    '(12) Child, Synthetic',
  ];
  // Forward: [1(map), 0(accessOrder), 1(entryCount), ..., 2(info), 3(label), 2, 4, 2, 5] -> reversed:
  const body = `//OK[5,2,4,2,3,2,1,0,1,${JSON.stringify(strings)},0,7]`;
  assert.deepEqual(
    decodeGwtHouseholdClientIds(body, 10),
    {hasHouseholds: true, clientIds: [10, 11, 12]},
  );
  assert.throws(() => decodeGwtHouseholdClientIds('//OK[1,0,1,["java.util.LinkedHashMap/3008245022"],0,7]', 10));
});

test('attachSessionWire adopts initial authentication generation and clears on reauthenticate', async () => {
  const listeners = new Map();
  const page = {
    url: () => BASE + 'index.html#mainPage',
    on(event, fn) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(fn); },
    off(event, fn) { listeners.get(event)?.delete(fn); },
    locator: () => ({count: async () => 0}),
  };
  attachSessionWire(page, BASE);
  // Simulate GWT request during initial login (before attachAuthentication runs).
  const reqBody = `7|0|5|${BASE}|${WIRE.policy}|com.bowmansystems.sp5.core.client.services.GenericService|getEntryExit|I|1|2|3|4|1|5|10|`;
  for (const fn of listeners.get('request')) {
    fn({url: () => BASE + 'service/ClientService', postData: () => reqBody, allHeaders: async () => WIRE.headers});
  }
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(getSessionWire(page, BASE), WIRE);

  // attachAuthentication adopts the login wire into the new session UUID.
  const auth = attachAuthentication(page, async () => {}, async () => false, CONNECTION);
  assert.deepEqual(getSessionWire(page, BASE), WIRE);

  // reauthenticate invalidates the old wire.
  await auth.reauthenticate();
  assert.equal(getSessionWire(page, BASE), undefined);
  auth.close();
  clearSessionWire(page);
});

test('validateStoredExitDetails enforces rental subsidy, Other, and legacy subsidy rules', () => {
  assert.deepEqual(
    validateStoredExitDetails({destination: 'Completed (HUD)', destinationOther: null, reasonForLeaving: 'Completed program', reasonForLeavingOther: null, rentalSubsidyType: null, legacySubsidy: null}),
    {destinationDetails: null, reasonForLeavingOther: null},
  );
  assert.deepEqual(
    validateStoredExitDetails({destination: 'Rental by client, with ongoing housing subsidy (HUD)', destinationOther: '', reasonForLeaving: 'Other', reasonForLeavingOther: 'Moved out', rentalSubsidyType: 'GPD TIP housing subsidy', legacySubsidy: null}),
    {destinationDetails: {kind: 'rental-subsidy', rentalSubsidyType: 'GPD TIP housing subsidy'}, reasonForLeavingOther: 'Moved out'},
  );
  assert.throws(() => validateStoredExitDetails({destination: 'Completed', destinationOther: null, reasonForLeaving: 'Completed program', reasonForLeavingOther: null, rentalSubsidyType: null, legacySubsidy: 'Old subsidy'}), /legacy subsidy/);
  assert.throws(() => validateStoredExitDetails({destination: 'Rental by client, with ongoing housing subsidy', destinationOther: null, reasonForLeaving: 'Completed program', reasonForLeavingOther: null, rentalSubsidyType: null, legacySubsidy: null}), /subsidy form mismatch/);
});

test('buildAddHouseholdMembersRpc and buildCreateInterimUpdateRpc pass GwtEnrollmentHelpers validation and fail closed on drift', async () => {
  const entryBody = makeEntryExitResponse({enrollmentId: 500, clientId: 10, startDate: '2026-10-15T16:00:00Z', householdId: null});
  const addRpc = buildAddHouseholdMembersRpc({
    moduleBaseUrl: BASE,
    wire: WIRE,
    entryExitBody: entryBody,
    intent: {kind: 'add-household-members', clientId: 10, enrollmentId: 500, memberClientIds: [11, 12]},
    snapshot: {projectStartDate: '2026-10-15T16:00:00Z'},
    householdId: 99,
  });
  assert.equal(addRpc.url, BASE + 'service/ClientService');
  assert.ok(addRpc.body.includes('|updateEntryExitWithHouseholdMembers|'));
  assert.ok(addRpc.body.includes('|99|'));

  // 1-member interim uses createEntryExitReview; 3-member interim uses createEntryExitReviewWithHouseholdMembers.
  const int1 = buildCreateInterimUpdateRpc({
    moduleBaseUrl: BASE,
    wire: WIRE,
    entryExitBody: entryBody,
    intent: {kind: 'create-interim-update', clientId: 10, enrollmentId: 500, clientIds: [10], reviewDate: '2026-10-20T16:00:00Z'},
    snapshot: {projectStartDate: '2026-10-15T16:00:00Z'},
    pointInTimeId: 18273,
    reviewTypeId: 20648,
  });
  assert.ok(int1.body.includes('|createEntryExitReview|'));
  assert.ok(!int1.body.includes('|createEntryExitReviewWithHouseholdMembers|'));

  const int3 = buildCreateInterimUpdateRpc({
    moduleBaseUrl: BASE,
    wire: WIRE,
    entryExitBody: entryBody,
    intent: {kind: 'create-interim-update', clientId: 10, enrollmentId: 500, clientIds: [10, 11, 12], reviewDate: '2026-10-20T16:00:00Z'},
    snapshot: {projectStartDate: '2026-10-15T16:00:00Z'},
    pointInTimeId: 18273,
    reviewTypeId: 20648,
  });
  assert.ok(int3.body.includes('|createEntryExitReviewWithHouseholdMembers|'));

  // Verify GwtEnrollmentHelpers accepts both generated payloads!
  const store = createInMemoryGwtMutationStore();
  let attached = false;
  const makeSnap = () => ({
    source: 'gwt-rpc', tenant: 'tenant-a', sessionId: 's1', revision: attached ? 'r2' : 'r1',
    clientId: 10, enrollmentId: 500, projectStartDate: '2026-10-15T16:00:00Z',
    householdClientIds: [10, 11, 12],
    members: attached ? [{clientId: 10, enrollmentId: 500}, {clientId: 11, enrollmentId: 501}, {clientId: 12, enrollmentId: 502}] : [{clientId: 10, enrollmentId: 500}],
    reviews: [],
  });
  const helpers = new GwtEnrollmentHelpers({
    tenant: 'tenant-a',
    moduleBaseUrl: BASE,
    store,
    session: {
      readEnrollment: async () => makeSnap(),
      prepare: async (intent, snapshot) => ({intent, sessionId: snapshot.sessionId, revision: snapshot.revision, capturedAt: Date.now(), ...addRpc}),
      send: async () => { attached = true; return {status: 200, body: '//OK[0,[],0,7]'}; },
    },
  });
  const res = await helpers.addHouseholdMembers({clientId: 10, enrollmentId: 500, memberClientIds: [11, 12], householdId: 99});
  assert.equal(res.outcome, 'written');

  // Fail closed on unknown GWT class signature, mismatched enrollment date, or mismatched existing householdId.
  const drifted = makeEntryExitResponse({extraType: 'com.bowmansystems.sp5.model.client.SpNewThing/999'});
  assert.throws(() => buildAddHouseholdMembersRpc({
    moduleBaseUrl: BASE, wire: WIRE, entryExitBody: drifted,
    intent: {kind: 'add-household-members', clientId: 10, enrollmentId: 500, memberClientIds: [11]},
    snapshot: {projectStartDate: '2026-10-15T16:00:00Z'}, householdId: 99,
  }), GwtDtoUnsupportedError);

  const wrongHh = makeEntryExitResponse({householdId: 88});
  assert.throws(() => buildAddHouseholdMembersRpc({
    moduleBaseUrl: BASE, wire: WIRE, entryExitBody: wrongHh,
    intent: {kind: 'add-household-members', clientId: 10, enrollmentId: 500, memberClientIds: [11]},
    snapshot: {projectStartDate: '2026-10-15T16:00:00Z'}, householdId: 99,
  }), GwtDtoUnsupportedError);
});

test('wired dobUi.read, householdUi.confirmNoHouseholds, and readClientRecordHql execute nav-free', async () => {
  const dobMs = Date.parse('1990-07-04T07:00:00Z');
  let gotoCalls = 0;
  const page = {
    url: () => BASE + 'index.html#mainPage',
    goto: async () => { gotoCalls++; },
    setDefaultTimeout: () => {},
    locator: () => ({count: async () => 0}),
    evaluate: async (fn, arg) => {
      if (typeof arg === 'number') {
        const d = new Date(arg);
        return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      }
      if (arg?.url?.endsWith('service/ClientService') && arg.body.includes('|getClientDateOfBirth|')) {
        return {status: 200, body: `//OK['${encodeGwtLong(dobMs)}',1,["java.util.Date/3385151746"],0,7]`};
      }
      if (arg?.url?.endsWith('service/HouseholdService') && arg.body.includes('|getCurrentClientHouseholds|')) {
        return {status: 200, body: '//OK[0,0,1,["java.util.LinkedHashMap/3008245022"],0,7]'};
      }
      if (arg?.url?.endsWith('service/MetaQueryService') && arg.body.includes('FROM SpClient')) {
        return {status: 200, body: mappedOk([{clientId: 10, active: true, firstName: 'A', middleName: null, lastName: 'B', suffix: null, search_alias: '', socSecNo: '', nameDataQuality: 'Full Name Reported', ssnDataQuality: '', veteranStatus: 'No (HUD)', sex: 'Female'}])};
      }
      throw new Error('Unexpected evaluate: ' + JSON.stringify(arg));
    },
  };
  setSessionWire(page, BASE, WIRE);

  const dobUi = createDateOfBirthUi({page});
  assert.equal(await dobUi.read(10), '1990-07-04');

  const hhUi = createHouseholdUi({page});
  await hhUi.confirmNoHouseholds(10);

  const profile = await readClientRecordHql(page, BASE, WIRE, 10);
  assert.equal(profile.sex, 'Female');
  assert.equal(profile.firstName, 'A');
  assert.equal(gotoCalls, 0);
});

test('wired playwright-session prepares add-household-members and create-interim-update nav-free', async () => {
  let gotoCalls = 0;
  const entryBody = makeEntryExitResponse({enrollmentId: 500, clientId: 10, startDate: '2026-10-15T16:00:00Z', householdId: null});
  const handleRpc = ({url, body}) => {
    if (url.endsWith('service/ClientService') && body.includes('|getEntryExit|')) return {status: 200, body: entryBody};
    if (url.endsWith('service/HouseholdService')) return {status: 200, body: '//OK[0,0,1,["java.util.LinkedHashMap/3008245022"],0,7]'};
    if (url.endsWith('service/MetaQueryService')) {
      if (body.includes('FROM SpHouseholdRelationship')) return {status: 200, body: mappedOk([{clientId: 10}, {clientId: 11}])};
      if (body.includes('EEPOINTINTIME_INTERIM') && body.includes('FROM SpPicklistValue')) {
        return {status: 200, body: mappedOk([{id: 18273, code: 'EEPOINTINTIME_INTERIM'}, {id: 20648, code: 'EEREVIEWTYPE_UPDATE'}])};
      }
      if (body.includes('FROM SpEntryExitReview')) return {status: 200, body: mappedOk([])};
      if (body.includes('e.destinationOther')) {
        return {status: 200, body: mappedOk([{
          enrollmentId: 500, clientId: 10, projectExitDate: new Date('2026-10-20T16:00:00Z'),
          destination: 'Completed program', destinationCode: 'DEST', destinationOther: null,
          reasonForLeaving: 'Completed program', reasonForLeavingCode: 'REASON', reasonForLeavingOther: null,
          rentalSubsidyType: null, legacySubsidy: null, exitSubgroupId: 'ex-1',
        }])};
      }
      if (body.includes('e.exitSubgroupId IN')) {
        return {status: 200, body: mappedOk([{exitSubgroupId: 'ex-1', clientId: 10, enrollmentId: 500}])};
      }
      if (body.includes('FROM SpEntryExit')) {
        return {status: 200, body: mappedOk([{enrollmentId: 500, clientId: 10, projectStartDate: new Date('2026-10-15T16:00:00Z'), groupId: null, householdId: null, providerId: 2, enrollmentType: 'HUD'}])};
      }
    }
    throw new Error('Unexpected RPC: ' + url + ' :: ' + body);
  };
  const page = {
    url: () => BASE + 'index.html#mainPage',
    goto: async () => { gotoCalls++; },
    setDefaultTimeout: () => {},
    locator: () => ({count: async () => 0}),
    evaluate: async (fn, arg) => {
      if (arg === undefined || Array.isArray(arg)) return false; // closeDialogs DOM check
      if (arg?.requests) return arg.requests.map(handleRpc);
      return handleRpc(arg);
    },
  };
  setSessionWire(page, BASE, WIRE);
  const session = createPlaywrightGwtSession({page, tenant: 'tenant-a', moduleBaseUrl: BASE});

  const snapshot = await session.readEnrollment({clientId: 10, enrollmentId: 500});
  assert.equal(snapshot.enrollmentId, 500);
  assert.deepEqual(snapshot.exits[0].exitDetails, {destinationDetails: null, reasonForLeavingOther: null});

  const prepAdd = await session.prepare({kind: 'add-household-members', clientId: 10, enrollmentId: 500, memberClientIds: [11]}, snapshot, 99);
  assert.ok(prepAdd.body.includes('|updateEntryExitWithHouseholdMembers|'));

  const prepInt = await session.prepare({kind: 'create-interim-update', clientId: 10, enrollmentId: 500, clientIds: [10], reviewDate: '2026-10-18T16:00:00Z'}, snapshot);
  assert.ok(prepInt.body.includes('|createEntryExitReview|'));
  assert.equal(gotoCalls, 0);
});

test('exitHousehold uses single-open saveExit(input, beforeSave) and bypasses readExitDetails when exitDetails is present', async () => {
  const store = createInMemoryGwtMutationStore();
  const entryDate = '2026-10-15T16:00:00Z';
  const exitDate = '2026-10-20T16:00:00Z';
  const entries = [];
  const exits = new Map();
  let validateCalls = 0, saveCalls = 0, readDetailCalls = 0, providerCalls = 0;

  const q = (id, name, type, extra = {}) => ({questionId: id, fieldName: name, questionType: type, description: name, displayOrder: id, mandatory: false, showOnPrevious: true, picklistId: null, options: [], children: [], ...extra});
  const metadata = [q(1, 'TOTAL', 'int')];
  const answers = new Map([[1, []], [2, []]]);

  const api = {
    tenant: 'tenant-a',
    baseUrl: 'https://api.example',
    clients: {get: async ({path}) => ({count: 1, values: [{clientId: path.clientId, isActive: true}]})},
    providers: {
      get: async ({path}) => {
        providerCalls++;
        return {providerId: path.providerId, providerName: 'Synthetic', active: true, operational: true, hudCompliant: true, parentProviderID: null, providerGrantType: null, dateAdded: '2026-01-01', dateUpdated: '2026-01-01'};
      },
      list: async () => assert.fail('should use providers.get'),
    },
    households: {
      get: async () => ({count: 1, values: [{householdId: 30, isActive: true, clients: [{clientId: 1, headofhouseholdStatus: true, isActive: true, dateJoined: '2026-01-01T00:00:00Z', dateLeft: null}, {clientId: 2, headofhouseholdStatus: false, isActive: true, dateJoined: '2026-01-01T00:00:00Z', dateLeft: null}]}]}),
    },
    enrollments: {
      listForClient: async ({path}) => ({count: entries.filter(e => e.clientId === path.clientId).length, values: entries.filter(e => e.clientId === path.clientId)}),
      createEntryAssessment: async ({body}) => { entries.push({enrollmentId: 50, clientId: body.clientId, enrollmentProvider: body.providerId, type: body.type, projectStartDate: body.projectStartDate, isActive: true, grouped: false}); },
    },
    assessments: {
      getDefinition: async ({assessmentCode, effectiveDate}) => ({tenant: 'tenant-a', assessmentCode, effectiveDate, retrievedAt: new Date().toISOString(), picklistEffectiveDate: 'current', questions: structuredClone(metadata), unresolvedPicklists: []}),
      get: async ({path, query}) => {
        const list = answers.get(path.clientId).filter(a => Date.parse(a.date) <= Date.parse(query.dateEffective));
        const latest = list.at(-1);
        return [{question_id: 1, virt_field_name: 'TOTAL', question_type: 'int', answer_value: latest?.value ?? null, date_effective: latest?.date?.slice(0, 19) ?? null, client_id: latest ? path.clientId : null}];
      },
      create: async ({path, query, body}) => {
        for (const item of body) answers.get(path.clientId).push({value: item.answer_value, date: query.dateEffective});
      },
    },
    assessmentsMobile: {
      addAnswer: async ({path, query, body}) => {
        for (const item of body) answers.get(path.clientId).push({value: item.answer_value, date: query.dateEffective});
      },
    },
  };

  const enrollmentSession = {
    async readEnrollment(target) {
      const e = entries.find(x => x.enrollmentId === target.enrollmentId && x.clientId === target.clientId);
      const group = entries.filter(m => e.grouped ? m.grouped : m.enrollmentId === e.enrollmentId);
      return {
        source: 'gwt-rpc', tenant: 'tenant-a', sessionId: 's1', revision: 'r1', ...target,
        providerId: e.enrollmentProvider, enrollmentType: e.type, projectStartDate: e.projectStartDate,
        householdClientIds: [1, 2],
        members: group.map(m => ({clientId: m.clientId, enrollmentId: m.enrollmentId})),
        reviews: [],
        exits: group.map(m => structuredClone(exits.get(m.clientId) ?? {
          clientId: m.clientId, enrollmentId: m.enrollmentId, projectExitDate: null,
          destination: null, destinationCode: null, reasonForLeaving: null, reasonForLeavingCode: null,
          exitSubgroupId: null, clientIds: [m.clientId], enrollmentIds: [m.enrollmentId],
        })),
      };
    },
  };

  const helpers = {
    async addHouseholdMembers(input) {
      entries[0].grouped = true;
      entries.push({enrollmentId: 51, clientId: 2, enrollmentProvider: 2, type: 'HUD', projectStartDate: entryDate, isActive: true, grouped: true});
      return {outcome: 'written', snapshot: await enrollmentSession.readEnrollment(input)};
    },
    async createInterimUpdate() { throw new Error('unused'); },
  };

  const exitUi = {
    supportsBeforeSave: true,
    async readExitDetails() { readDetailCalls++; return {destinationDetails: null, reasonForLeavingOther: null}; },
    async validateExit() { validateCalls++; },
    async saveExit(input, beforeSave) {
      saveCalls++;
      if (typeof beforeSave === 'function') await beforeSave();
      for (const cid of input.clientIds) {
        const e = entries.find(x => x.clientId === cid);
        exits.set(cid, {
          clientId: cid, enrollmentId: e.enrollmentId, projectExitDate: input.exitDate,
          destination: input.destination, destinationCode: 'DEST',
          reasonForLeaving: input.reasonForLeaving, reasonForLeavingCode: 'REASON',
          exitSubgroupId: 'sub-1', clientIds: [...input.clientIds], enrollmentIds: [50, 51],
          exitDetails: {destinationDetails: null, reasonForLeavingOther: null},
        });
      }
    },
  };

  const wf = createEnrollmentWorkflow({
    api,
    discovery: {
      getProviderAssessments: async ({providerId}) => ({
        providerId,
        defaults: [
          {location: 'showHudEntry', resolution: 'resolved', assessment: {assessmentId: 1, code: 'ENTRY', name: 'Entry'}},
          {location: 'showHudInterim', resolution: 'resolved', assessment: {assessmentId: 2, code: 'INTERIM', name: 'Interim'}},
          {location: 'showHudExit', resolution: 'resolved', assessment: {assessmentId: 3, code: 'EXIT', name: 'Exit'}},
        ],
      }),
    },
    helpers,
    store,
    enrollmentSession,
    exitUi,
  });

  await wf.createHouseholdEnrollment({
    key: 'hh-entry', householdId: 30, headClientId: 1, providerId: 2, type: 'HUD', entryDate,
    members: [
      {clientId: 1, assessment: {answers: {TOTAL: {value: 1}}}},
      {clientId: 2, assessment: {answers: {TOTAL: {value: 2}}}},
    ],
  });
  // Provider lookup was shared across both members (preflight + execution = 1 call total).
  assert.equal(providerCalls, 1);

  await wf.exitHousehold({
    key: 'hh-exit', enrollmentKey: 'hh-entry', headClientId: 1, exitDate,
    destination: 'Completed program', reasonForLeaving: 'Completed program',
    members: [
      {clientId: 1, assessment: {answers: {TOTAL: {value: 3}}}},
      {clientId: 2, assessment: {answers: {TOTAL: {value: 4}}}},
    ],
  });
  // Single-open saveExit avoided validateExit, and snapshot exitDetails avoided exitUi.readExitDetails!
  assert.equal(validateCalls, 0);
  assert.equal(saveCalls, 1);
  assert.equal(readDetailCalls, 0);
  assert.equal(providerCalls, 2); // 1 for entry + 1 for exit
});


function makePicklistDataResponse(entries) {
  // Build a valid PicklistData[] GWT-RPC response for unit tests.
  const strs = [
    '[Lcom.bowmansystems.sp5.core.client.dto.PicklistData;/181020494',
    'com.bowmansystems.sp5.core.client.dto.PicklistData/3492091038',
    'java.util.ArrayList/4159755760',
    'com.bowmansystems.sp5.model.client.SpPicklistValue/12449620',
    'com.bowmansystems.sp5.model.client.SpPicklist/1400690460',
    'java.lang.Boolean/476441737',
    'java.lang.Integer/3438268394',
  ];
  const intern = s => {
    const i = strs.indexOf(s);
    if (i >= 0) return i + 1;
    strs.push(s);
    return strs.length;
  };
  const fwd = [1, entries.length];
  for (const {code, values} of entries) {
    fwd.push(2); // PicklistData
    fwd.push(3, values.length); // ArrayList
    for (const v of values) {
      fwd.push(4); // SpPicklistValue (28 fields)
      for (let f = 1; f <= 28; f++) {
        if (f === 1) fwd.push(6, v.active === false ? 0 : 1);
        else if (f === 5) fwd.push(v.code ? intern(v.code) : 0);
        else if (f === 8) fwd.push(v.displayOrder != null ? 7 : 0, ...(v.displayOrder != null ? [v.displayOrder] : []));
        else if (f === 9) fwd.push(6, v.isHeader ? 1 : 0);
        else if (f === 14) fwd.push(intern(v.name));
        else if (f === 18) fwd.push(7, v.id);
        else fwd.push(0);
      }
    }
    fwd.push(5); // SpPicklist (24 fields)
    for (let f = 1; f <= 24; f++) {
      if (f === 2) fwd.push(intern(code));
      else if (f === 13) fwd.push(7, 1);
      else fwd.push(0);
    }
  }
  return `//OK[${fwd.reverse().join(',')},${JSON.stringify(strs)},0,7]`;
}

function makeExitReadyEntryExit({enrollmentId = 500, clientId = 10, startDate = '2026-10-15T16:00:00Z'} = {}) {
  const startLong = encodeGwtLong(Date.parse(startDate));
  const strings = [
    SP_ENTRY_EXIT_TYPE,
    'java.lang.Boolean/476441737',
    'com.bowmansystems.sp5.model.client.SpClient/2969274061',
    '',
    'java.lang.Integer/3438268394',
    'java.util.Date/3385151746',
    'SyntheticFirst',
    'SyntheticLast',
    'com.bowmansystems.sp5.model.client.SpProvider/4292377036',
    'Synthetic Program',
    'com.bowmansystems.sp5.model.client.SpPicklistValue/12449620',
    'EETYPE_HUD',
    'HUD',
  ];
  // Match exact SpEntryExit field anchors:
  // entryDateIdx-1 = destinationId (0), entryDateIdx+3 = exitDate (0), entryDateIdx+8 = destinationOther (0),
  // entryDateIdx+9 = SpProvider, followed by 9 nulls before SpPicklistValue (typeEntryExit).
  const forward = [
    1, 2, 1, // obj 1 SpEntryExit, obj 2 Boolean(true)
    3, -2, 4, 2, 0, 5, clientId, 7, 8, // obj 3 SpClient, obj 4 Boolean(false), obj 5 Int(clientId)
    0, // destinationId (null before entryDate)
    6, `'${startLong}'`, // entryDate
    5, enrollmentId, // entryExitId
    0, // groupUid
    0, // exitDate
    0, // exitSubgroupId
    0, // groupId
    0, // reserved
    0, // householdId (anchor.hhItemIndex)
    0, // destinationOther
    9, 10, -2, -4, 0, 0, // SpProvider (with backrefs to -2, -4)
    0, 0, 0, 0, 0, 0, 0, 0, 0, // -9 reasonOther .. -1 before SpPicklistValue
    11, -2, 0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 0, 0, 13, -5, // SpPicklistValue + backref to Int(clientId) AFTER destIdIdx!
  ];
  return `//OK[${forward.reverse().join(',')},${JSON.stringify(strings)},0,7]`;
}

function makeSyntheticServiceResponse({
  clientId = 986, serviceId = 403, needId = 404, groupId = 352, providerId = 13705, serviceCodeId = 183,
  needStatusId = 541, needOutcomeId = null,
  startIso = '2026-12-01T17:00:00Z', endIso = '2026-12-01T17:00:00Z',
  faStartIso = null, faEndIso = null, faAmount = 100, faTypeId = 23396,
  serviceNote = 'Synthetic note', ssvfTypeName = 'Shallow Subsidy', occupiedDependentSlot = false,
} = {}) {
  const strs = [
    'com.bowmansystems.sp5.model.client.SpNeedService/1907906373',
    'java.lang.Boolean/476441737',
    'java.lang.Integer/3438268394',
    'com.bowmansystems.sp5.model.client.SpServiceCode/1067446744',
    'com.bowmansystems.sp5.model.client.SpNeed/1239554244',
    'com.bowmansystems.sp5.model.client.SpNeedServiceGroup/1392622290',
    'com.bowmansystems.sp5.model.client.SpProviderSpecificService/3606644574',
    'com.bowmansystems.sp5.model.client.SpProvider/4292377036',
    'com.bowmansystems.sp5.model.client.SpPicklistValue/12449620',
    'com.bowmansystems.sp5.model.client.SpUser/3671786198',
    'java.util.Date/3385151746',
    'java.lang.Double/858496421',
  ];
  const intern = s => { const i = strs.indexOf(s); if (i >= 0) return i + 1; strs.push(s); return strs.length; };
  const dateTok = iso => iso === null ? [0] : [11, `'${encodeGwtLong(Date.parse(iso))}'`];
  const intTok = n => n === null ? [0] : [3, n];
  const fwd = [];
  // Items 0..6: SpNeedService header (obj 1 = SpNeedService, obj 2 = Boolean(true), obj 3 = Int(clientId))
  fwd.push(1, 2, 1, 0, 0, 0, 3, clientId);
  // SpServiceCode (30 items: sc+0..sc+29; obj 4 = SpServiceCode, sc+11 = Boolean(false) = obj 5!)
  const scStart = fwd.length;
  fwd.push(4, -2, -2, intern('BH-3800.7000'), 0, 0, 0, 0, 0, intern('Rent'), intern('Service'), 2, 0); // sc+0..sc+11 (obj 5 = Boolean(false))
  for (let k = 12; k < 30; k++) {
    if (k === 22) fwd.push(3, serviceCodeId);
    else if (k === 29) fwd.push(3, 5069);
    else fwd.push(0);
  }
  void scStart;
  // SpNeedService.serviceCodeId right after SpServiceCode
  fwd.push(3, serviceCodeId);
  // SpNeed (37 items: need+0..need+36, followed by needId on SpNeedService = groupIdx - 1 => groupIdx - needIdx === 38!)
  fwd.push(5); // need+0
  fwd.push(-2); // need+1 (Boolean true)
  fwd.push(0, 0, 0, 0); // need+2..5
  fwd.push(3, clientId); // need+6
  fwd.push(-4); // need+7 (SpServiceCode backref)
  fwd.push(3, serviceCodeId); // need+8
  fwd.push(-2); // need+9
  for (let k = 10; k <= 17; k++) fwd.push(0);
  fwd.push(3, needId); // need+18
  fwd.push(0, 0); // need+19..20
  fwd.push(...intTok(needOutcomeId)); // need+21
  fwd.push(0, 0); // need+22..23
  // Count objects before need+24: obj1..3 (header), obj4..7 (SpServiceCode: sc, boolF, sc+22, sc+29), obj8 (svcCodeId),
  // obj9 (SpNeed), obj10 (clientId), obj11 (serviceCodeId), obj12 (needId), [optional obj13 needOutcomeId], next is need+24!
  const needProvCreateObj = needOutcomeId === null ? 13 : 14;
  fwd.push(3, 3); // need+24 (providerCreatingId)
  fwd.push(3, providerId); // need+25
  fwd.push(0); // need+26
  fwd.push(-needProvCreateObj); // need+27 -> backref to need+24 (shifts by -1 when needOutcomeId is inserted!)
  fwd.push(0, 0, 0); // need+28..30
  fwd.push(...intTok(needStatusId)); // need+31
  fwd.push(0, 0, 0, 0, 3, 3614); // need+32..36
  fwd.push(3, needId); // need+37 = groupIdx - 1
  // SpNeedServiceGroup + 13 items before SpProviderSpecificService:
  // provSvcIdx-13 = groupId, -12 = serviceId, -4 = endDate, -2 = providerId, -1 = startDate
  fwd.push(6); // groupIdx
  fwd.push(3, groupId); // provSvcIdx-13
  fwd.push(3, serviceId); // provSvcIdx-12
  fwd.push(0, 0, 0, 0, 0, 0, 0); // -11..-5
  fwd.push(...dateTok(endIso)); // -4
  fwd.push(0); // -3
  fwd.push(3, providerId); // -2
  fwd.push(...dateTok(startIso)); // -1
  fwd.push(7); // provSvcIdx = SpProviderSpecificService
  // SpProvider (144 items: prov2Idx..prov2Idx+143)
  fwd.push(8);
  for (let k = 1; k < 144; k++) fwd.push(0);
  // SSVF note block starting at noteIdx = prov2Idx + 144:
  fwd.push(serviceNote === null ? 0 : intern(serviceNote)); // note+0
  fwd.push(-2); // note+1 = Boolean(true)
  for (let k = 2; k <= 9; k++) fwd.push(0);
  fwd.push(-5); // note+10 = Boolean(false)
  for (let k = 11; k <= 14; k++) fwd.push(0);
  fwd.push(-5); // note+15 = Boolean(false)
  fwd.push(0); // note+16
  for (let k = 17; k <= 22; k++) fwd.push(k === 18 && occupiedDependentSlot ? intern('occupied') : 0);
  fwd.push(faAmount === null ? 0 : 12, ...(faAmount === null ? [] : [faAmount])); // note+23
  fwd.push(...dateTok(faEndIso)); // note+24
  fwd.push(...dateTok(faStartIso)); // note+25
  fwd.push(0); // note+26
  fwd.push(...intTok(faTypeId)); // note+27
  fwd.push(0, 0); // note+28..29
  fwd.push(0); // note+30 (otherText)
  if (ssvfTypeName) {
    fwd.push(9); // note+31 = SpPicklistValue
    for (let f = 1; f <= 28; f++) fwd.push(f === 14 ? intern(ssvfTypeName) : 0);
  } else {
    fwd.push(0);
  }
  fwd.push(10, -needProvCreateObj); // SpUser + backref to need+24 (also shifts when needOutcomeId is inserted!)
  return `//OK[${fwd.reverse().join(',')},${JSON.stringify(strs)},0,7]`;
}

function makeSyntheticFundInfoResponse(fundId = 12) {
  const strs = [
    'com.bowmansystems.sp5.core.client.dto.FundInfo/65832652',
    'com.bowmansystems.sp5.model.client.SpFund/2331492500',
    'java.lang.Boolean/476441737',
    'java.lang.Integer/3438268394',
    'VA',
    'com.bowmansystems.sp5.model.client.SpFundEnforcement/2345137065',
  ];
  // obj 1 = FundInfo, obj 2 = SpFund, obj 3 = Boolean(true), obj 4 = Int(fundId)
  const fwd = [1, 2, 3, 1, 4, fundId, 5, -3, 0, 6];
  return `//OK[${fwd.reverse().join(',')},${JSON.stringify(strs)},0,7]`;
}

test('decodeGwtPicklistData decodes active/header picklists and rejects malformed responses', () => {
  const req = buildPicklistDataRequest(BASE, WIRE, ['HUD_SEX', 'EEDESTINATION']);
  assert.equal(req.url, BASE + 'service/PicklistService');
  assert.ok(req.body.includes('|getPicklistData|'));
  const body = makePicklistDataResponse([
    {code: 'HUD_SEX', values: [{id: 1, code: 'SEX_F', name: 'Female', active: true}, {id: 2, code: 'SEX_H', name: '---Header---', active: true, isHeader: true}, {id: 3, code: 'SEX_OLD', name: 'Old', active: false}]},
    {code: 'EEDESTINATION', values: [{id: 10, code: 'D1', name: 'Completed (HUD)', active: true}]},
  ]);
  const map = decodeGwtPicklistData(body);
  assert.equal(map.get('HUD_SEX').length, 3);
  assert.deepEqual(map.get('HUD_SEX').filter(v => v.active && !v.isHeader).map(v => v.name), ['Female']);
  assert.equal(map.get('EEDESTINATION')[0].id, 10);
  assert.throws(() => decodeGwtPicklistData('//OK[1,["unknown/1"],0,7]'));
  assert.throws(() => buildPicklistDataRequest(BASE, WIRE, ['bad-code']));
});

test('readEnrollmentCohort batches multi-member reads into a single cohort pass', async () => {
  let batchCalls = 0;
  const ee500 = makeEntryExitResponse({enrollmentId: 500, clientId: 10});
  const ee501 = makeEntryExitResponse({enrollmentId: 501, clientId: 11});
  const handleRpc = ({url, body}) => {
    if (url.endsWith('service/ClientService') && body.includes('|getEntryExit|')) {
      return {status: 200, body: body.endsWith('|501|') ? ee501 : ee500};
    }
    if (url.endsWith('service/HouseholdService')) return {status: 200, body: '//OK[0,0,1,["java.util.LinkedHashMap/3008245022"],0,7]'};
    if (url.endsWith('service/MetaQueryService')) {
      if (body.includes('FROM SpEntryExitReview')) return {status: 200, body: mappedOk([])};
      if (body.includes('e.destinationOther')) {
        return {status: 200, body: mappedOk([
          {enrollmentId: 500, clientId: 10, groupId: 'g-1', projectExitDate: null, destination: null, destinationCode: null, destinationOther: null, reasonForLeaving: null, reasonForLeavingCode: null, reasonForLeavingOther: null, rentalSubsidyType: null, legacySubsidy: null, exitSubgroupId: null},
          {enrollmentId: 501, clientId: 11, groupId: 'g-1', projectExitDate: null, destination: null, destinationCode: null, destinationOther: null, reasonForLeaving: null, reasonForLeavingCode: null, reasonForLeavingOther: null, rentalSubsidyType: null, legacySubsidy: null, exitSubgroupId: null},
        ])};
      }
      if (body.includes('FROM SpEntryExit')) {
        return {status: 200, body: mappedOk([
          {enrollmentId: 500, clientId: 10, projectStartDate: new Date('2026-10-15T16:00:00Z'), groupId: 'g-1', householdId: 30, providerId: 2, enrollmentType: 'HUD'},
          {enrollmentId: 501, clientId: 11, projectStartDate: new Date('2026-10-15T16:00:00Z'), groupId: 'g-1', householdId: 30, providerId: 2, enrollmentType: 'HUD'},
        ])};
      }
    }
    throw new Error('Unexpected RPC: ' + url + ' :: ' + body);
  };
  const page = {
    url: () => BASE + 'index.html#mainPage',
    setDefaultTimeout: () => {},
    locator: () => ({count: async () => 0}),
    evaluate: async (fn, arg) => {
      if (arg === undefined || Array.isArray(arg)) return false;
      batchCalls++;
      if (arg?.requests) return arg.requests.map(handleRpc);
      return handleRpc(arg);
    },
  };
  setSessionWire(page, BASE, WIRE);
  const session = createPlaywrightGwtSession({page, tenant: 'tenant-a', moduleBaseUrl: BASE});
  const snaps = await session.readEnrollmentCohort([{clientId: 10, enrollmentId: 500}, {clientId: 11, enrollmentId: 501}]);
  assert.equal(snaps.length, 2);
  assert.equal(snaps[0].enrollmentId, 500);
  assert.equal(snaps[1].enrollmentId, 501);
  assert.equal(snaps[0].members.length, 2);
  // Base batch + group batch = 2 round trips for the entire cohort instead of 2 * N.
  assert.equal(batchCalls, 2);
});

test('client-workflows listAttachments runs nav-free when session wire is active', async () => {
  let gotoCalls = 0;
  const page = {
    url: () => BASE + 'index.html#mainPage',
    goto: async () => { gotoCalls++; },
    locator: () => ({count: async () => 0}),
    waitForFunction: async () => {},
    evaluate: async (fn, arg) => {
      if (arg?.url?.endsWith('service/MetaQueryService') && arg.body.includes('FROM SpClient')) {
        return {status: 200, body: mappedOk([{clientId: 10, active: true}])};
      }
      if (arg?.url?.endsWith('service/MetaQueryService') && arg.body.includes('SpFileAttachmentLink')) {
        return {status: 200, body: mappedOk([{attachmentId: 77, entityId: 10, entityType: 'CLIENT', entityName: 'Client Profile', name: 'id.pdf', extension: 'pdf', description: 'ID'}])};
      }
      throw new Error('Unexpected evaluate: ' + JSON.stringify(arg));
    },
  };
  setSessionWire(page, BASE, WIRE);
  const workflows = createClientWorkflows({page, store: createInMemoryGwtMutationStore()});
  const files = await workflows.listAttachments(10);
  assert.equal(files.length, 1);
  assert.equal(files[0].attachmentId, 77);
  assert.equal(gotoCalls, 0);
});

test('buildSaveExitRpc builds standalone and household exits with backref remapping and fails closed on drift', () => {
  const eeBody = makeExitReadyEntryExit({enrollmentId: 500, clientId: 10});
  const snapshot = {projectStartDate: '2026-10-15T16:00:00Z', members: [{clientId: 10, enrollmentId: 500}]};
  const standaloneRpc = buildSaveExitRpc({
    moduleBaseUrl: BASE, wire: WIRE, entryExitBody: eeBody,
    input: {clientId: 10, enrollmentId: 500, clientIds: [10], exitDate: '2026-10-20T16:00:00Z', destination: 'Other', reasonForLeaving: 'Other', destinationDetails: {kind: 'other', explanation: 'Moved'}, reasonForLeavingOther: 'Personal'},
    snapshot, destinationId: 101, reasonLeavingId: 202, rentalSubsidyTypeId: null,
  });
  assert.ok(standaloneRpc.body.includes('|updateEntryExit|'));
  assert.ok(!standaloneRpc.body.includes('|updateEntryExitWithHouseholdMembers|'));
  assert.ok(standaloneRpc.body.includes('|Moved|'));
  assert.ok(standaloneRpc.body.includes('|Personal|'));

  const hhRpc = buildSaveExitRpc({
    moduleBaseUrl: BASE, wire: WIRE, entryExitBody: eeBody,
    input: {clientId: 10, enrollmentId: 500, clientIds: [10, 11], exitDate: '2026-10-20T16:00:00Z', destination: 'Rental by client, with ongoing housing subsidy', reasonForLeaving: 'Completed program', destinationDetails: {kind: 'rental-subsidy', rentalSubsidyType: 'VASH'}},
    snapshot: {projectStartDate: '2026-10-15T16:00:00Z', members: [{clientId: 10, enrollmentId: 500}, {clientId: 11, enrollmentId: 501}]},
    destinationId: 105, reasonLeavingId: 205, rentalSubsidyTypeId: 305,
  });
  assert.ok(hhRpc.body.includes('|updateEntryExitWithHouseholdMembers|'));
  assert.ok(hhRpc.body.includes('|305|'));
  assert.ok(hhRpc.body.endsWith('|11|0|'));

  // Fails closed on invalid picklist IDs or control characters in Other text.
  assert.throws(() => buildSaveExitRpc({
    moduleBaseUrl: BASE, wire: WIRE, entryExitBody: eeBody,
    input: {clientId: 10, enrollmentId: 500, clientIds: [10], exitDate: '2026-10-20T16:00:00Z', destination: 'Other', reasonForLeaving: 'Completed program', destinationDetails: {kind: 'other', explanation: 'bad|pipe'}},
    snapshot, destinationId: 101, reasonLeavingId: 202,
  }), GwtDtoUnsupportedError);
});

test('wired profileUi.inspect and householdExitUi listOptions/saveExit execute nav-free', async () => {
  let gotoCalls = 0, exitSavedBody = null;
  const eeBody = makeExitReadyEntryExit({enrollmentId: 500, clientId: 10});
  const profilePlBody = makePicklistDataResponse([
    {code: 'NAMEDATAQUALITY', values: [{id: 1, name: 'Full Name Reported'}]},
    {code: 'SSNDATAQUALITY', values: [{id: 2, name: 'Full SSN Reported'}]},
    {code: 'ENHANCEDYESNO', values: [{id: 3, name: 'No (HUD)'}]},
    {code: 'HUD_SEX', values: [{id: 4, name: 'Female'}, {id: 5, name: 'Male'}]},
  ]);
  const exitPlBody = makePicklistDataResponse([
    {code: 'EEREASONLEAVING', values: [{id: 201, name: 'Completed program'}]},
    {code: 'EEDESTINATION', values: [{id: 101, name: 'Rental by client, with ongoing housing subsidy (HUD)'}, {id: 102, name: 'Other'}]},
    {code: 'HUD_RENTALSUBSIDYTYPE', values: [{id: 301, name: 'VASH housing subsidy'}]},
  ]);
  const handleRpc = ({url, body}) => {
    if (url.endsWith('service/PicklistService')) {
      if (body.includes('HUD_SEX')) return {status: 200, body: profilePlBody};
      return {status: 200, body: exitPlBody};
    }
    if (url.endsWith('service/ClientService')) {
      if (body.includes('|getEntryExit|')) return {status: 200, body: eeBody};
      if (body.includes('|updateEntryExit|')) { exitSavedBody = body; return {status: 200, body: '//OK[0,[],0,7]'}; }
    }
    if (url.endsWith('service/HouseholdService')) return {status: 200, body: '//OK[0,0,1,["java.util.LinkedHashMap/3008245022"],0,7]'};
    if (url.endsWith('service/MetaQueryService')) {
      if (body.includes('FROM SpClient')) {
        return {status: 200, body: mappedOk([{clientId: 10, active: true, firstName: 'A', middleName: '', lastName: 'B', suffix: '', search_alias: '', socSecNo: '123456789', nameDataQuality: 'Full Name Reported', ssnDataQuality: 'Full SSN Reported', veteranStatus: 'No (HUD)', sex: 'Female'}])};
      }
      if (body.includes('FROM SpEntryExitReview')) return {status: 200, body: mappedOk([])};
      if (body.includes('e.destinationOther')) {
        return {status: 200, body: mappedOk([{enrollmentId: 500, clientId: 10, projectExitDate: null, destination: null, destinationCode: null, destinationOther: null, reasonForLeaving: null, reasonForLeavingCode: null, reasonForLeavingOther: null, rentalSubsidyType: null, legacySubsidy: null, exitSubgroupId: null}])};
      }
      if (body.includes('FROM SpEntryExit')) {
        return {status: 200, body: mappedOk([{enrollmentId: 500, clientId: 10, projectStartDate: new Date('2026-10-15T16:00:00Z'), groupId: null, householdId: null, providerId: 2, enrollmentType: 'HUD'}])};
      }
    }
    throw new Error('Unexpected RPC: ' + url + ' :: ' + body);
  };
  const page = {
    url: () => BASE + 'index.html#mainPage',
    goto: async () => { gotoCalls++; },
    setDefaultTimeout: () => {},
    waitForFunction: async () => {},
    locator: () => ({count: async () => 0}),
    evaluate: async (fn, arg) => {
      if (typeof arg === 'string') return undefined; // DST check
      if (arg === undefined || Array.isArray(arg)) return false;
      if (arg?.requests) return arg.requests.map(handleRpc);
      return handleRpc(arg);
    },
  };
  setSessionWire(page, BASE, WIRE);

  const profileUi = createClientProfileUi({page});
  const prof = await profileUi.inspect(10);
  assert.equal(prof.values.sex, 'Female');
  assert.equal(prof.values.socSecNo, '123456789');
  assert.deepEqual(prof.choices.sex, ['Female', 'Male']);

  const exitUi = createHouseholdExitUi({page});
  const opts = await exitUi.listOptions({clientId: 10, enrollmentId: 500});
  assert.equal(opts.destinations.length, 2);
  assert.deepEqual(opts.rentalSubsidyTypes, [{value: 'VASH housing subsidy', name: 'VASH housing subsidy'}]);

  let beforeSaveCalled = false;
  await exitUi.saveExit({
    clientId: 10, enrollmentId: 500, clientIds: [10], exitDate: '2026-10-20T16:00:00Z',
    destination: 'Rental by client, with ongoing housing subsidy', reasonForLeaving: 'Completed program',
    destinationDetails: {kind: 'rental-subsidy', rentalSubsidyType: 'VASH housing subsidy'},
  }, async () => { beforeSaveCalled = true; });
  assert.equal(beforeSaveCalled, true);
  assert.ok(exitSavedBody?.includes('|updateEntryExit|'));
  assert.equal(gotoCalls, 0);
});

test('gwt-service and wired serviceUi support context-free listFundingSources, nav-free inspect, direct complete, and fail-closed drift', async () => {
  const svcPicklists = new Map([
    ['STATUS', [{id: 541, code: 'STATUS_IN_PROGRESS', name: 'In Progress', active: true, isHeader: false}, {id: 543, code: 'STATUS_CLOSED', name: 'Closed', active: true, isHeader: false}]],
    ['SERVICEOUTCOME', [{id: 550, code: 'SERVICE_OUTCOME_FULLY_MET', name: 'Fully Met', active: true, isHeader: false}]],
    ['HUD_SSVFFINASSISTTYPE', [{id: 23396, code: 'SSVF_FA_SS', name: 'Shallow subsidy financial assistance', active: true, isHeader: false}]],
  ]);
  const initialBody = makeSyntheticServiceResponse({needStatusId: 541, needOutcomeId: null, faStartIso: null, faEndIso: null});
  const savedBody = makeSyntheticServiceResponse({needStatusId: 543, needOutcomeId: 550, faStartIso: '2026-12-01T17:00:00Z', faEndIso: '2026-12-31T17:00:00Z'});
  const fundInfoBody = makeSyntheticFundInfoResponse(12);

  // Decode works with and without serviceNote, and fails closed when a dependent picklist slot is occupied.
  const dec = decodeServiceSnapshot(initialBody, {clientId: 986, serviceId: 403, providerId: 13705}, svcPicklists, 'UTC');
  assert.equal(dec.snapshot.needStatus, 'In Progress');
  assert.equal(dec.snapshot.needOutcome, '');
  assert.equal(dec.snapshot.ssvfInformation.typeOfSsvfService, 'Shallow Subsidy');
  assert.throws(() => decodeServiceSnapshot(makeSyntheticServiceResponse({occupiedDependentSlot: true}), {clientId: 986, serviceId: 403, providerId: 13705}, svcPicklists, 'UTC'), GwtDtoUnsupportedError);

  const q = buildFundBalanceQuery({providerId: 13705, serviceCodeId: 183, codes: {FUND_COMPATIBLE_ALL: 1, FUND_COMPATIBLE_SELECTED: 2, FUND_COMPATIBLE_NOTSELECTED: 3, FUND_AVAILABILITY_ALLOCATED: 4, FUND_AVAILABILITY_OPENALL: 5}});
  assert.ok(q.includes('SpFundCycleBalanceView') && q.includes('compatibleCodeId = 183'));

  // Build direct RPCs when needOutcomeId shifts from null -> Integer(550) (verifying backref remapping!)
  const rpcs = buildDirectServiceSaveRpcs({
    moduleBaseUrl: BASE, wire: WIRE, serviceBody: initialBody,
    expectedContext: {clientId: 986, serviceId: 403, providerId: 13705, serviceNote: 'Synthetic note'},
    expected: {financialAssistancePeriod: {start: '2026-12-01T17:00:00Z', end: '2026-12-31T17:00:00Z'}, fundingSources: [{fundId: 12, fundCycleId: 12, name: 'VA', amount: 100}]},
    closedId: 543, fullyMetId: 550, fundInfos: [{body: fundInfoBody}],
  });
  assert.ok(rpcs.saveNeeds.body.includes('|saveNeeds|'));
  assert.ok(rpcs.saveService.body.includes('|saveService|'));
  assert.ok(rpcs.saveService.body.includes('|-14|')); // shifted from -13 to -14 after inserting needOutcomeId!
  assert.ok(rpcs.validateFunds.body.includes('|validateFundRequests|'));
  assert.ok(rpcs.saveFunds.body.includes('|saveFundingSources|'));

  // Wired serviceUi runs listFundingSources (context-free), inspect, and complete nav-free!
  let gotoCalls = 0, saved = false, beforeSaveCalls = 0;
  const plResp = makePicklistDataResponse([
    {code: 'STATUS', values: [{id: 541, code: 'STATUS_IN_PROGRESS', name: 'In Progress'}, {id: 543, code: 'STATUS_CLOSED', name: 'Closed'}]},
    {code: 'SERVICEOUTCOME', values: [{id: 550, code: 'SERVICE_OUTCOME_FULLY_MET', name: 'Fully Met'}]},
    {code: 'HUD_SSVFFINASSISTTYPE', values: [{id: 23396, code: 'SSVF_FA_SS', name: 'Shallow subsidy financial assistance'}]},
  ]);
  const handleRpc = ({url, body}) => {
    if (url.endsWith('service/PicklistService')) return {status: 200, body: plResp};
    if (url.endsWith('service/ServiceTransactionService')) {
      if (body.includes('|getService|')) return {status: 200, body: saved ? savedBody : initialBody};
      if (body.includes('|saveNeeds|') || body.includes('|saveService|')) return {status: 200, body: '//OK[0,[],0,7]'};
    }
    if (url.endsWith('service/FundManagerService')) {
      if (body.includes('|getFundInfoWithFundingCycle|')) return {status: 200, body: fundInfoBody};
      if (body.includes('|checkFundCompatibility|')) return {status: 200, body: '//OK[0,1,["java.util.ArrayList/4159755760"],0,7]'};
      if (body.includes('|validateFundRequests|')) return {status: 200, body: '//OK[0,3,0,2,1,["com.bowmansystems.sp5.core.client.dto.Pair/2771141758","java.lang.Boolean/476441737","java.util.ArrayList/4159755760"],0,7]'};
      if (body.includes('|saveFundingSources|')) { saved = true; return {status: 200, body: '//OK[0,1,["java.util.ArrayList/4159755760"],0,7]'}; }
    }
    if (url.endsWith('service/MetaQueryService')) {
      if (body.includes('FROM SpServiceCode')) return {status: 200, body: mappedOk([{id: 183, code: 'BH-3800.7000'}])};
      if (body.includes('FUND_COMPATIBLE_ALL')) return {status: 200, body: mappedOk([
        {id: 1, code: 'FUND_COMPATIBLE_ALL'}, {id: 2, code: 'FUND_COMPATIBLE_SELECTED'}, {id: 3, code: 'FUND_COMPATIBLE_NOTSELECTED'},
        {id: 4, code: 'FUND_AVAILABILITY_ALLOCATED'}, {id: 5, code: 'FUND_AVAILABILITY_OPENALL'},
      ])};
      if (body.includes('FROM SpFundCycleBalanceView')) {
        return {status: 200, body: mappedOk([{fundId: 12, fundCycleId: 12, name: 'VA', description: '', remainingBalance: null, submissionDeadline: null}])};
      }
      if (body.includes('FROM SpNeedServiceGroupFund')) {
        return {status: 200, body: mappedOk(saved ? [{allocationId: 9, fundId: 12, fundCycleId: 12, name: 'VA', amount: 100}] : [])};
      }
    }
    throw new Error('Unexpected RPC: ' + url + ' :: ' + body);
  };
  const page = {
    url: () => BASE + 'index.html#mainPage',
    goto: async () => { gotoCalls++; },
    waitForFunction: async () => {},
    locator: () => ({count: async () => 0}),
    evaluate: async (fn, arg) => {
      if (arg === undefined) return 'UTC';
      if (arg?.requests) return arg.requests.map(handleRpc);
      return handleRpc(arg);
    },
  };
  setSessionWire(page, BASE, WIRE);
  const svcUi = createServiceUi({page});
  const funds = await svcUi.listFundingSources({providerId: 13705, serviceCode: 'BH-3800.7000'});
  assert.equal(funds.length, 1);
  assert.equal(funds[0].name, 'VA');

  const done = await svcUi.complete(
    {clientId: 986, serviceId: 403, providerId: 13705, serviceNote: 'Synthetic note'},
    {financialAssistancePeriod: {start: '2026-12-01T17:00:00Z', end: '2026-12-31T17:00:00Z'}, fundingSources: [{fundId: 12, fundCycleId: 12, name: 'VA', amount: 100}], ssvfInformation: {typeOfSsvfService: 'Shallow Subsidy', ssvfFinancialAssistanceType: 'Shallow subsidy financial assistance', ssvfFinancialAssistanceAmount: 100}},
    async () => { beforeSaveCalls++; },
  );
  assert.equal(beforeSaveCalls, 1);
  assert.equal(done.needStatus, 'Closed');
  assert.equal(done.needOutcome, 'Fully Met');
  assert.equal(done.fundingSources[0].allocationId, 9);
  assert.equal(gotoCalls, 0);

  // Single-pass inspect -> complete reuses the fresh inspectFast result instead of doubling getService calls.
  let getServiceCount = 0;
  saved = false;
  const page2 = {
    ...page,
    evaluate: async (fn, arg) => {
      if (arg === undefined) return 'UTC';
      const reqs = arg?.requests ?? [arg];
      for (const r of reqs) if (r.url?.endsWith('service/ServiceTransactionService') && r.body?.includes('|getService|')) getServiceCount++;
      return arg?.requests ? arg.requests.map(handleRpc) : handleRpc(arg);
    },
  };
  setSessionWire(page2, BASE, WIRE);
  const svcUi2 = createServiceUi({page: page2});
  const ctx2 = {clientId: 986, serviceId: 403, providerId: 13705, serviceNote: 'Synthetic note'};
  await svcUi2.inspect(ctx2);
  assert.equal(getServiceCount, 1);
  await svcUi2.complete(
    ctx2,
    {financialAssistancePeriod: {start: '2026-12-01T17:00:00Z', end: '2026-12-31T17:00:00Z'}, fundingSources: [{fundId: 12, fundCycleId: 12, name: 'VA', amount: 100}], ssvfInformation: {typeOfSsvfService: 'Shallow Subsidy', ssvfFinancialAssistanceType: 'Shallow subsidy financial assistance', ssvfFinancialAssistanceAmount: 100}},
    async () => {},
  );
  // 1 during inspect + 0 redundant pre-save read + 1 post-save readback = 2 total!
  assert.equal(getServiceCount, 2);
});

test('Tier 4A: buildUpdateClientSexRpc and wired profileUi.updateSex execute nav-free with cross-object backref inlining', async () => {
  // Build a realistic SpClient/2969274061 response where veteranStatus references boxed Integer(2) defined inside sex.
  const makeClientBody = ({sexName = 'Female', sexCode = 'HUD_SEX_FEMALE', sexId = 30051, alias = ''} = {}) => {
    const strings = [
      'com.bowmansystems.sp5.model.client.SpClient/2969274061',
      'java.lang.Boolean/476441737',
      '',
      'java.lang.Integer/3438268394',
      'java.util.Date/3385151746',
      'SyntheticFirst',
      'SyntheticLast',
      'com.bowmansystems.sp5.model.client.SpProvider/4292377036',
      'com.bowmansystems.sp5.model.client.SpPicklistValue/12449620',
      sexCode,
      sexName,
      'ENHANCEDYESNO_NO',
      'No (HUD)',
      ...(alias ? [alias] : []),
    ];
    const aliasIdx = alias ? 14 : 3;
    const fwd = [
      1, 2, 1, 3, 2, 0, 4, 995, 5, "'aKGpFMx'", 5, "'aKGpJW8'", 6, 7, 3,
      // obj #1 SpClient, #2 Bool(1), #3 Bool(0), #4 Int(995), #5 Date, #6 Date
      0, // nameDataQualityValue = null
      8, ...Array(136).fill(0), // SpProvider (137 items total: type + 136 fields), obj #7
      4, 3, // +137 providerId (obj #8)
      0,    // +138 null
      -8,   // +139 providerUpdatingId
      aliasIdx, // +140 searchAlias
      // +141 sex SpPicklistValue (29 items: type + 28 fields)
      9, -2, -3, 0, 0, 10, 5, "'ZmdvVI7'", 5, "'ZmdvVI7'", 4, 2, // obj #9 SpPicklistValue, #10 Date, #11 Date, #12 Int(2)!
      -3, -3, -2, 0, -3, 11, 0, 0, 4, 1184, 4, sexId, 0, 0, 0, 0, -12, -2, 0, 0, 0, 0, // obj #13 Int(1184), #14 Int(sexId)
      4, sexId, // sexId slot (obj #15)
      3, 3, 3,  // socSecNo, socSecNoSearch, soundex
      0, 0,     // ssnDataQualityValue, ssnDataQualityValueId
      3,        // suffix
      3, -3, 0, 4, 5376, 0, 4, 5376,
      // veteranStatus SpPicklistValue referencing -12 (Int(2) defined inside sex!)
      9, -2, -2, 0, 0, 12, 5, "'SHK7tBl'", 5, "'SHK7tBl'", -12, -3, -3, -2, 0, -3, 13, 0, 0, 4, 289, 4, 2302, 0, 0, 0, 0, -12, -2, 0, 0, 0, 0,
      4, 2302,
    ];
    return `//OK[${[...fwd].reverse().join(',')},${JSON.stringify(strings)},0,7]`;
  };
  const plResp = makePicklistDataResponse([
    {code: 'NAMEDATAQUALITY', values: [{id: 1, code: 'NDQ_FULL', name: 'Full Name Reported'}]},
    {code: 'SSNDATAQUALITY', values: [{id: 2, code: 'SDQ_FULL', name: 'Full SSN Reported (HUD)'}]},
    {code: 'ENHANCEDYESNO', values: [{id: 2302, code: 'ENHANCEDYESNO_NO', name: 'No (HUD)'}]},
    {code: 'HUD_SEX', values: [{id: 30050, code: 'HUD_SEX_MALE', name: 'Male'}, {id: 30051, code: 'HUD_SEX_FEMALE', name: 'Female'}]},
  ]);
  const rpc = buildUpdateClientSexRpc({
    moduleBaseUrl: BASE,
    wire: WIRE,
    clientBody: makeClientBody(),
    picklistBody: plResp,
    clientId: 995,
    sex: 'Male',
    expected: {firstName: 'SyntheticFirst', middleName: '', lastName: 'SyntheticLast', suffix: '', search_alias: '', socSecNo: ''},
  });
  assert.ok(rpc.url.endsWith('service/ClientService'));
  assert.ok(rpc.body.includes('|updateClient|'));
  assert.ok(rpc.body.includes('|HUD_SEX_MALE|'));
  assert.ok(rpc.body.includes('|30050|'));

  // Wired profileUi.updateSex saves nav-free via ClientService.updateClient!
  let currentSex = 'Female', gotoCalls = 0, beforeCalls = 0, updateCalls = 0;
  const handle = ({url, body}) => {
    if (url.endsWith('service/MetaQueryService')) {
      return {status: 200, body: mappedOk([{clientId: 995, active: true, firstName: 'SyntheticFirst', middleName: '', lastName: 'SyntheticLast', suffix: '', search_alias: '', socSecNo: '', nameDataQuality: '', ssnDataQuality: '', veteranStatus: 'No (HUD)', sex: currentSex}])};
    }
    if (url.endsWith('service/PicklistService')) return {status: 200, body: plResp};
    if (url.endsWith('service/ClientService') && body.includes('|getClient|')) return {status: 200, body: makeClientBody()};
    if (url.endsWith('service/ClientService') && body.includes('|updateClient|')) {
      updateCalls++;
      currentSex = 'Male';
      return {status: 200, body: '//OK[0,[],0,7]'};
    }
    throw new Error('Unexpected RPC: ' + url + ' :: ' + body);
  };
  const page = {
    url: () => BASE + 'index.html#mainPage',
    goto: async () => { gotoCalls++; },
    waitForFunction: async () => {},
    locator: () => ({count: async () => 0}),
    evaluate: async (fn, arg) => arg?.requests ? arg.requests.map(handle) : handle(arg),
  };
  setSessionWire(page, BASE, WIRE);
  const ui = createClientProfileUi({page});
  const res = await ui.updateSex({
    clientId: 995,
    sex: 'Male',
    expected: {firstName: 'SyntheticFirst', middleName: '', lastName: 'SyntheticLast', suffix: '', search_alias: '', socSecNo: '', nameDataQuality: '', ssnDataQuality: '', veteranStatus: 'No (HUD)', sex: 'Female'},
    beforeSave: async () => { beforeCalls++; },
  });
  assert.equal(res.values.sex, 'Male');
  assert.equal(beforeCalls, 1);
  assert.equal(updateCalls, 1);
  assert.equal(gotoCalls, 0);
});

test('Tier 4B: buildProviderPreferencesRequest, decodeProviderPreferences, and wired programDiscovery run nav-free', async () => {
  const prefNames = [
    'ee_allow_multiple_entry', 'ee_allow_multiple_interim', 'ee_allow_multiple_exit', 'ee_allow_multiple_followup',
    'ee_allow_multiple_hud_entry', 'ee_allow_multiple_hud_interim', 'ee_allow_multiple_hud_exit', 'ee_allow_multiple_hud_followup',
    'ee_allow_multiple_hprp_entry', 'ee_allow_multiple_hprp_interim', 'ee_allow_multiple_hprp_exit', 'ee_allow_multiple_hprp_followup',
    'ee_allow_multiple_path_entry', 'ee_allow_multiple_path_interim', 'ee_allow_multiple_path_exit', 'ee_allow_multiple_path_followup',
    'ee_allow_multiple_rhy_entry', 'ee_allow_multiple_rhy_interim', 'ee_allow_multiple_rhy_exit', 'ee_allow_multiple_rhy_followup',
    'ee_allow_multiple_va_entry', 'ee_allow_multiple_va_interim', 'ee_allow_multiple_va_exit', 'ee_allow_multiple_va_followup',
    'ee_allow_multiple_basic_entry', 'ee_allow_multiple_basic_interim', 'ee_allow_multiple_basic_exit', 'ee_allow_multiple_basic_followup',
  ];
  const req = buildProviderPreferencesRequest(BASE, WIRE, 14259, prefNames);
  assert.ok(req.url.endsWith('service/ProviderPreferenceService'));
  assert.ok(req.body.includes('|getProviderPreferencesByNames|'));

  const makePrefsResp = (providerId, trueSet) => {
    const strs = [
      'java.util.ArrayList/4159755760',
      'com.bowmansystems.sp5.model.client.SpProviderPreference/3364765535',
      'com.bowmansystems.sp5.model.client.SpPreference/1767455424',
      'java.lang.Boolean/476441737',
      'java.lang.Integer/3438268394',
      'ClientPoint', 'bool',
      ...prefNames,
    ];
    const fwd = [1, prefNames.length];
    prefNames.forEach((name, idx) => {
      const nameIdx = 8 + idx;
      const val = trueSet.has(name) ? 1 : 0;
      fwd.push(
        2, 0, // SpProviderPreference, f1=null
        // f2=SpPreference (21 fields: 13=desc, 14=name, 16=product, 19=type)
        3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, nameIdx, nameIdx, 0, 6, 0, 0, 7, 0, 0,
        // f3..f18 of SpProviderPreference (f6=providerId, f11=boolValue)
        0, 0, 0, 5, providerId, 0, 0, 0, 0, 4, val, 0, 0, 0, 0, 0, 0, 0,
      );
    });
    return `//OK[${fwd.reverse().join(',')},${JSON.stringify(strs)},0,7]`;
  };

  const prefsBody = makePrefsResp(14259, new Set(['ee_allow_multiple_entry', 'ee_allow_multiple_interim']));
  const decodedPrefs = decodeProviderPreferences(prefsBody, 14259);
  assert.equal(decodedPrefs.size, 28);
  assert.equal(decodedPrefs.get('ee_allow_multiple_entry'), true);
  assert.equal(decodedPrefs.get('ee_allow_multiple_exit'), false);

  let gotoCalls = 0;
  const handle = ({url, body}) => {
    if (url.endsWith('service/ProviderPreferenceService')) return {status: 200, body: prefsBody};
    if (url.endsWith('service/MetaQueryService') && body.includes('FROM DaAssessmentProvider')) {
      return {status: 200, body: mappedOk([
        {assessmentId: 1363, name: 'CE Entry 2026', code: 'CE_ENTRY_2026', visible: true, showEntry: true},
        {assessmentId: 1064, name: 'CE Update 2024', code: 'CE_UPDATE_2024', visible: false, showInterim: true, showExit: true},
      ])};
    }
    throw new Error('Unexpected RPC: ' + url);
  };
  const page = {
    url: () => BASE + 'index.html#mainPage',
    goto: async () => { gotoCalls++; },
    waitForFunction: async () => {},
    locator: () => ({count: async () => 0}),
    evaluate: async (fn, arg) => arg?.requests ? arg.requests.map(handle) : handle(arg),
  };
  setSessionWire(page, BASE, WIRE);
  const discovery = createProgramDiscovery({page});
  const result = await discovery.getProviderAssessments({providerId: 14259});
  assert.equal(gotoCalls, 0);
  assert.equal(result.defaults.length, 38);
  const entry = result.defaults.find(d => d.location === 'showEntry');
  const exit = result.defaults.find(d => d.location === 'showExit');
  assert.equal(entry.resolution, 'resolved');
  assert.equal(entry.allowMultiple, true);
  assert.equal(entry.assessment.code, 'CE_ENTRY_2026');
  assert.equal(exit.resolution, 'resolved');
  assert.equal(exit.allowMultiple, false);
  assert.equal(exit.assessment.code, 'CE_UPDATE_2024');
});

test('Tier 5 & 6: static PATH rules, wired exit-deletion deleteExitData, nav-free needUi.list, and RPC session mode', async () => {
  const pathRules = getPathServiceRules();
  assert.equal(pathRules.serviceTypes.length, 13);
  assert.ok(pathRules.serviceTypes.includes('Re-engagement'));
  assert.ok(pathRules.serviceTypes.includes('One-time for eviction prevention'));
  assert.throws(() => getPathServiceRules({typeOfPathFundedService: 'Unknown'}), /Unknown Type of PATH/);

  // Wired exit-deletion posts ClientService.deleteExitData(enrollmentId) nav-free!
  const calls = [];
  let beforeConfirmCalls = 0;
  const page = {
    url: () => BASE + 'index.html#mainPage',
    setDefaultTimeout: () => {},
    goto: async () => { throw new Error('unexpected navigation'); },
    waitForFunction: async () => {},
    locator: () => ({count: async () => 0, isVisible: async () => false, locator: () => ({count: async () => 0})}),
    getByRole: () => ({isVisible: async () => false}),
    evaluate: async (fn, arg) => {
      if (arg && typeof arg === 'object' && typeof arg.url === 'string') {
        calls.push(arg);
        if (arg.url.endsWith('service/ClientService') && arg.body.includes('|deleteExitData|')) {
          return {status: 200, body: '//OK[0,1,["com.bowmansystems.sp5.model.client.SpEntryExit/3620680162"],0,7]'};
        }
        if (arg.url.endsWith('service/MetaQueryService') && arg.body.includes('FROM SpNeed ')) {
          return {status: 200, body: mappedOk([{needId: 10, clientId: 99, providerId: 14259, serviceCodeId: 5, needDate: new Date('2026-10-01T12:00:00Z'), note: null, amount: null, status: 'Closed', outcome: 'Fully Met', reasonUnmet: null}])};
        }
        if (arg.url.endsWith('service/MetaQueryService') && arg.body.includes('FROM SpNeedService ')) {
          return {status: 200, body: mappedOk([{serviceId: 20, needId: 10}])};
        }
        if (arg.url.endsWith('service/MetaQueryService') && arg.body.includes('FROM SpUser')) {
          return {status: 200, body: mappedOk([{userId: 5465, userName: 'anance', active: true}])};
        }
        if (arg.url.endsWith('service/MetaQueryService') && arg.body.includes('FROM SpProvider')) {
          return {status: 200, body: mappedOk([{providerId: 844, name: 'Synthetic PATH', active: true}])};
        }
        if (arg.url.endsWith('service/AuthenticationService')) {
          return {status: 200, body: '//OK[0,[],0,7]'};
        }
        throw new Error('Unexpected RPC: ' + arg.url);
      }
      // readMode DOM inspect
      return {accessLevel: 'System Admin II', shadowModeAvailable: true, shadowedUser: null, enterDataAsAvailable: false, enterDataAsProvider: null};
    },
  };
  setSessionWire(page, BASE, WIRE);

  // 1. Exit deletion nav-free
  const delUi = createExitDeletionUi({page});
  await delUi.confirmDelete({key: 'del-1', clientId: 99, enrollmentId: 555, providerId: 14259}, async () => { beforeConfirmCalls++; });
  assert.equal(beforeConfirmCalls, 1);
  assert.ok(calls.some(c => c.body.includes('|deleteExitData|I|1|2|3|4|1|5|555|')));

  // 2. Need UI list nav-free
  const needUi = createNeedUi({page});
  const needs = await needUi.list({clientId: 99});
  assert.equal(needs.length, 1);
  assert.equal(needs[0].needId, 10);
  assert.equal(needs[0].serviceCount, 1);

  // 3. Session mode RPC transport withContext
  const mode = createSessionMode({page, transport: 'rpc'});
  const inside = await mode.withContext({shadow: {username: 'anance'}, enterDataAs: {providerId: 844}}, async active => {
    assert.equal(active.shadowedUser, 'anance');
    assert.equal(active.enterDataAsProvider, 'Synthetic PATH');
    return 'ok';
  });
  assert.equal(inside, 'ok');
  const after = await mode.inspect();
  assert.equal(after.shadowedUser, null);
  assert.equal(after.enterDataAsProvider, null);
  assert.ok(calls.some(c => c.body.includes('|shadowUser|java.lang.Integer/3438268394|1|2|3|4|1|5|5|5465|')));
  assert.ok(calls.some(c => c.body.includes('|enterDataAsProvider|java.lang.Integer/3438268394|1|2|3|4|1|5|5|844|')));
  assert.ok(calls.some(c => c.body.includes('|clearEnterDataAsMode|')));
  assert.ok(calls.some(c => c.body.includes('|clearShadowMode|')));
});
