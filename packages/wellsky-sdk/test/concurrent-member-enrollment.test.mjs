import { createInMemoryGwtMutationStore } from "@choiceapps/communityservices-sdk";
import { createEnrollmentWorkflow } from "@choiceapps/communityservices-sdk/browser";
import test, {mock} from "node:test";
import assert from "node:assert/strict";

const tenant = process.env.WELLSKY_TEST_TENANT ?? "tenant-b";
const targetStart = "2026-09-02T16:00:00.000Z";
const otherStart = "2026-10-23T16:00:00.000Z";
const addition = "2026-12-01T17:00:00.000Z";
const field = "HUD_RELATIONTOHOH";
const options = [
  { id: 1, code: "RELATIONHOH_SELF", name: "Self (head of household)" },
  { id: 2, code: "RELATIONHOH_HEAD_CHILD", name: "Head of household's child" },
];
const question = {
  questionId: 9,
  questionType: "lookup",
  fieldName: field,
  options,
  description: field,
  displayOrder: 1,
  mandatory: true,
  showOnPrevious: true,
  picklistId: 10,
  children: [],
};

async function fixture({ otherRole = 1, otherDate = otherStart, reuseOther = false, standalone = false, loseAttachment = false } = {}) {
  const record = (clientId, enrollmentId, group, start) => ({
    clientId,
    enrollmentId,
    group,
    projectStartDate: start,
    enrollmentProvider: 20,
    type: "HUD",
    isActive: true,
    projectExitDate: null,
  });
  const records = [
    record(1, 11, 10, targetStart),
    record(2, 12, 10, targetStart),
    record(3, 33, 30, otherDate),
  ];
  if (standalone) {
    records[0].group = null;
    records.splice(1, 1);
  }
  const roleAnswers = [
    { clientId: 1, time: targetStart, role: 1 },
    { clientId: 2, time: targetStart, role: 2 },
    { clientId: 3, time: otherDate, role: otherRole },
  ];
  const pair = ({ clientId, enrollmentId }) => ({ clientId, enrollmentId });
  const readEnrollment = ({ clientId, enrollmentId }) => {
    const row = records.find((r) => r.clientId === clientId && r.enrollmentId === enrollmentId);
    if (!row) throw Error("missing test enrollment");
    const cohort = records.filter((r) => r.group === row.group);
    return {
      ...pair(row),
      source: "gwt-rpc",
      tenant,
      providerId: 20,
      enrollmentType: "HUD",
      projectStartDate: row.projectStartDate,
      groupId: row.group,
      grouped: cohort.length > 1,
      householdId: row.group,
      householdClientIds: [1, 2, 3],
      members: cohort.map(pair),
      reviews: [],
      exits: cohort.map((m) => ({
        ...pair(m),
        projectExitDate: m.projectExitDate,
        clientIds: [m.clientId],
        enrollmentIds: [m.enrollmentId],
      })),
    };
  };
  let attachments = 0;
  const add = mock.fn(async (target) => {
    assert.equal(target.householdId, 10);
    if (standalone) records.find(record => record.enrollmentId === 11).group = 10;
    if (!records.some((r) => r.group === 10 && r.clientId === 3)) {
      if (reuseOther) records.find((r) => r.enrollmentId === 33).group = 10;
      else records.push(record(3, 13, 10, addition));
      attachments++;
      if (loseAttachment) throw Error("Lost attachment response");
    }
    return { outcome: "verified", snapshot: readEnrollment(target) };
  });
  const api = {
    tenant,
    clients: { get: async ({ path }) => ({ clientId: path.clientId, isActive: true }) },
    providers: {
      list: async () => ({
        count: 1,
        values: [
          {
            providerId: 20,
            providerName: "Program",
            active: true,
            operational: true,
            hudCompliant: true,
            parentProviderID: null,
            providerGrantType: null,
            dateAdded: "2025-01-01",
            dateUpdated: "2025-01-01",
          },
        ],
      }),
    },
    households: {
      get: async () => ({
        householdId: 10,
        isActive: true,
        clients: [1, 2, 3].map((clientId) => ({
          clientId,
          isActive: true,
          headofhouseholdStatus: clientId === 1,
          dateJoined: targetStart,
          dateLeft: null,
        })),
      }),
    },
    assessments: {
      getDefinition: async ({ assessmentCode, effectiveDate }) => ({
        tenant,
        assessmentCode,
        effectiveDate,
        retrievedAt: addition,
        picklistEffectiveDate: "current",
        questions: [question],
        unresolvedPicklists: [],
      }),
      get: async ({ path, query }) => {
        const answer = roleAnswers
          .filter(
            (a) =>
              a.clientId === path.clientId &&
              (!query?.dateEffective || Date.parse(a.time) <= Date.parse(query.dateEffective)),
          )
          .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))[0];
        return [
          {
            client_id: path.clientId,
            question_id: 9,
            question_type: "lookup",
            virt_field_name: field,
            answer_value: answer ? String(answer.role) : null,
            date_effective: answer?.time ?? null,
          },
        ];
      },
    },
    assessmentsMobile: {
      addAnswer: mock.fn(async ({ path, query, body }) => {
        for (const row of body)
          roleAnswers.push({
            clientId: path.clientId,
            time: query.dateEffective,
            role: Number(row.answer_value),
          });
      }),
    },
  };
  api.enrollments = {
    getAssessment: mock.fn(async ({path, query}) => api.assessments.get({path, query: {dateEffective: query.startDate}})),
  };
  const standardWrite = mock.fn(async ({path,query,body}) => {
    for (const row of body) {
      const option = options.find(option => option.name === row.answer_value);
      assert.ok(option, 'standard lookup must use the verified label');
      roleAnswers.push({clientId: path.clientId, time: query.dateEffective, role: option.id});
    }
  });
  api.assessments.create = standardWrite;
  const workflow = createEnrollmentWorkflow({
    writeLabel: (_question, option) => option.name,
    api,
    store: createInMemoryGwtMutationStore(),
    allowConcurrentMemberEnrollments: true,
    requireNativeHouseholdForAddition: true,
    discovery: {
      getProviderAssessments: async ({ providerId }) => ({
        providerId,
        defaults: ["entry", "interim"].map((phase, i) => ({
          location: ["showHudEntry", "showHudInterim"][i],
          resolution: "resolved",
          assessment: {
            assessmentId: i + 1,
            code: phase.toUpperCase(),
            name: phase,
            assignedToAssessmentTab: true,
          },
        })),
      }),
    },
    helpers: { addHouseholdMembers: add, createInterimUpdate: async target => ({
      snapshot: {...readEnrollment(target), reviews:[{reviewId:19, type:"Update", clientIds:target.clientIds, reviewDate:target.reviewDate}]},
    }) },
    enrollmentSession: {
      readEnrollment,
      listEnrollments: async ({ clientId }) => {
        const values = records.filter((r) => r.clientId === clientId);
        return { source: "gwt-rpc", clientId, tenant, count: values.length, values };
      },
    },
    memberEntryDatePort: {
      validateMemberEntryDatePlan: mock.fn(),
      validateMemberEntryDate: mock.fn(),
      saveMemberEntryDate: mock.fn(),
    },
  });
  await workflow.adoptHouseholdEnrollment({
    key: "original",
    householdId: 10,
    headClientId: 1,
    members: records.filter(row => row.clientId !== 3).map(pair),
    ...(standalone ? {prepareStandaloneHead:true} : {}),
  });
  const input = {
    key: "addition",
    enrollmentKey: "original",
    headClientId: 1,
    entryDate: addition,
    members: [
      {
        clientId: 3,
        assessment: { answers: { [field]: { option: { code: "RELATIONHOH_HEAD_CHILD" } } } },
      },
    ],
  };
  return { workflow, input, records, roleAnswers, add, write: standardWrite, mobileWrite: api.assessmentsMobile.addAnswer,
    scopedRead:api.enrollments.getAssessment, get attachments(){return attachments;} };
}


for (const [roleName, otherRole, otherDate] of [
  ['head', 1, otherStart], ['member', 2, otherStart], ['member at the same instant', 2, addition],
]) {
  test(`attach a distinct member enrollment while the person is a ${roleName} elsewhere`, async () => {
    const f = await fixture({otherRole, otherDate});
    const original = structuredClone(f.records[2]);
    const result = await f.workflow.addHouseholdMembers(f.input);
    assert.equal(result.members[0].enrollmentId, 13);
    assert.deepEqual(f.records.find(row => row.enrollmentId === 33), original);
    const answers = structuredClone(f.roleAnswers);
    assert.equal((await f.workflow.addHouseholdMembers(f.input)).outcome, 'already-present');
    assert.deepEqual(f.roleAnswers, answers);
    assert.equal(f.records.filter(row => row.clientId === 3).length, 2);
    assert.equal(f.mobileWrite.mock.callCount(), 0);
  });
}

test('refuses to write when attachment reuses the independent enrollment', async () => {
  const f = await fixture({reuseOther: true});
  await assert.rejects(f.workflow.addHouseholdMembers(f.input), {code:'MEMBER_ENROLLMENT_ID_CONFLICT',competingClientIds:[3]});
  assert.equal(f.write.mock.callCount(), 0);
});

test('refuses conflicting client answers at an identical Entry instant before attachment', async () => {
  const f = await fixture({otherDate: addition});
  await assert.rejects(f.workflow.addHouseholdMembers(f.input), {code:'MEMBER_ENTRY_RELATIONSHIP_SHARED_INSTANT',competingClientIds:[3]});
  assert.equal(f.add.mock.callCount(), 0);
  assert.equal(f.write.mock.callCount(), 0);
});

test('a closed and an open Entry sharing a start instant make the scoped role read ambiguous', async () => {
  const f = await fixture();
  f.records.push({...f.records[2], enrollmentId: 34, projectExitDate: addition});
  await assert.rejects(f.workflow.addHouseholdMembers(f.input), {code:'CONCURRENT_ENTRY_ROLE_UNAVAILABLE',competingEnrollmentIds:[33]});
  assert.equal(f.add.mock.callCount(), 0);
  assert.equal(f.write.mock.callCount(), 0);
});

test('a lost first attachment retains the prepared head receipt and reconciles the new member ID', async () => {
  const f = await fixture({standalone:true, loseAttachment:true});
  const key = {key:'original', headClientId:1};
  await assert.rejects(f.workflow.addHouseholdMembers(f.input), /Lost attachment response/);
  const head = await f.workflow.getHouseholdStatus(key);
  assert.equal(head.preparedStandaloneHead, true);
  assert.equal(head.members[0].enrollmentId, 11);
  const result = await f.workflow.addHouseholdMembers(f.input);
  assert.equal(result.groupId, 10);
  assert.equal(result.members[0].enrollmentId, 13);
  assert.equal(f.attachments, 1);
  assert.equal(f.records.find(record=>record.enrollmentId===33).projectExitDate, null);
});

test('a review of the original Self Entry resolves both roles with their dated Entry reads', async () => {
  const f = await fixture();
  await f.workflow.adoptEnrollment({key:'individual', clientId:3, enrollmentId:33});
  await f.workflow.addHouseholdMembers(f.input);
  const review = await f.workflow.createInterim({
    key:'interim', enrollmentKey:'individual', clientId:3, reviewDate:'2026-12-02T15:00:00Z',
    assessment:{carryForward:[field]},
  });
  assert.equal(review.enrollmentId, 33);
  assert.equal(review.reviewId, 19);
  const reads=f.scopedRead.mock.calls.map(call=>call.arguments[0]);
  for (const start of [otherStart, addition]) {
    assert.ok(reads.some(({query}) => query.dataCollectionPoint==='entry' && query.startDate===start && query.providerName==='Program'));
  }
});

test('a distinct Self Entry is refused when this client already has an open Entry as Self', async () => {
  const f = await fixture();
  await assert.rejects(f.workflow.createEnrollment({
    key:'second-head', clientId:3, providerId:20, type:'HUD', entryDate:addition,
    assessment:{answers:{[field]:{option:{code:'RELATIONHOH_SELF'}}}},
  }), {code:'CONCURRENT_ENTRY_SELF_CONFLICT', competingClientIds:[3], competingEnrollmentIds:[33]});
  assert.equal(f.write.mock.callCount(), 0);
});
