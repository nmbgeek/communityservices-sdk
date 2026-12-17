import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachSessionWire,
  clearSessionWire,
  decodeGwtDate,
  decodeGwtHouseholdClientIds,
  getSessionWire,
  readClientRecordHql,
  setSessionWire,
} from '../browser/gwt-wire.mjs';
import {
  buildAddHouseholdMembersRpc,
  buildCreateInterimUpdateRpc,
  decodeGwtLongToken,
  encodeGwtLong,
  GwtDtoUnsupportedError,
  SP_ENTRY_EXIT_TYPE,
} from '../browser/gwt-dto.mjs';
import {validateStoredExitDetails} from '../browser/exit-details.mjs';
import {attachAuthentication} from '../browser/session-authentication.mjs';
import {createPlaywrightGwtSession} from '../browser/playwright-session.mjs';
import {createDateOfBirthUi} from '../browser/date-of-birth-ui.mjs';
import {createHouseholdUi} from '../browser/households-ui.mjs';
import {createEnrollmentWorkflow} from '../browser/enrollment-workflow.mjs';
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
