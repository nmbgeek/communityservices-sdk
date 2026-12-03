// Native Re-join uses a date picker. Keep the exact REST timestamp it produced so
// an earlier Entry on that calendar day can use the verified interval across workflows.
export function isNativeRejoinDate(records, householdId, clientId, joined, requested, readMemberships) {
  if (joined.slice(0, 10) !== requested.slice(0, 10)) return false;
  // Older integrations recognized native 12:00Z joins without a per-member receipt.
  if (joined.endsWith('T12:00:00.000Z')) return true;
  return records.some(record => {
    if (record?.householdId !== householdId || !Array.isArray(record.finished) || !record.finished.includes(clientId)) return false;
    if (record.rejoinedAt?.[clientId] === joined) return true;
    // Older includeMembers receipts kept the final roster but no per-member timestamp.
    // Verify its complete history for this person against the current REST read.
    if (record.version !== 1 || record.stage !== 'verified' || record.attempt || record.rejoinedAt || record.memberHistory ||
        record.target?.householdId !== householdId || !Array.isArray(record.target.members) || !readMemberships) return false;
    const saved = record.target.members.filter(member => member?.clientId === clientId);
    const current = saved.filter(member => member.isActive === true && !member.dateEnded);
    if (current.length !== 1 || current[0].head !== false || current[0].dateJoined !== joined) return false;
    if (!saved.some(member => member.isActive === true && typeof member.dateEnded === 'string' &&
        member.dateEnded.slice(0, 10) < requested.slice(0, 10))) return false;
    const live = readMemberships().filter(member => member.clientId === clientId);
    const intervals = members => members.map(m => JSON.stringify([m.dateJoined, m.dateEnded, m.isActive, m.head, m.relationship])).sort();
    const observed = intervals(live);
    return saved.length === live.length && intervals(saved).every((interval, index) => interval === observed[index]);
  });
}

/** Append a membership interval without resending an ended row through WellSky's household PUT.
 * WellSky identifies PUT rows by client ID; duplicate IDs in one payload overwrite history.
 * Read the complete household before each saved step and reconcile an attempted write by reading.
 */
export function createMembershipAdder({
  api,
  ui,
  store,
  scope,
  loadJournal,
  hash,
  id,
  member,
  snapshot,
  toItems,
  body,
  journalHead,
}) {
  const read = async (householdId) => {
    const rows = toItems(await api.households.get({ path: { householdId } }));
    if (rows.length !== 1 || rows[0].householdId !== householdId)
      throw Error("Household readback ambiguous");
    return snapshot(rows[0], false);
  };
  const membersHash = (members) => hash(members.map((m) => hash(m)).sort());
  const fail = (code, message) => {
    throw Object.assign(Error(message), { code });
  };
  const open = (m) => m.isActive === true && !m.dateEnded;
  const omit = (members, one) => members.filter((m) => m !== one);
  const day = (s) => s.slice(0, 10);
  return async (input) => {
    const { key, householdId, headClientId } = input;
    id(householdId);
    id(headClientId);
    if (typeof key !== "string" || !key.trim() || key.length > 200 || !Array.isArray(input.members))
      throw Error("Stable key and household members required");
    const wanted = input.members
      .map((m) => ({ ...member(m, true), head: false }))
      .sort((a, b) => a.clientId - b.clientId);
    if (
      new Set(wanted.map((m) => m.clientId)).size !== wanted.length ||
      wanted.some((m) => m.clientId === headClientId || m.relationship === "Self")
    )
      throw Error("Distinct non-head household members required");
    return store.withLock(scope, async () => {
      const entries = await loadJournal();
      const operationHash = hash(["include-members", key]);
      const intentHash = hash({ headClientId, householdId, wanted });
      const records = entries.filter(e => e.keyHash === operationHash);
      if (records.length > 1 || entries.some(e => e.keyHash === hash(key))) {
        throw Error("Household key conflicts with earlier intent");
      }
      let record = records[0];
      if (record && record.intentHash !== intentHash)
        throw Error("Household key conflicts with earlier intent");
      if (
        entries.some(
          (e) =>
            e.keyHash !== operationHash &&
            !e.selected &&
            ["planned", "attempted"].includes(e.stage) &&
            (journalHead(e) === headClientId || (e.householdId ?? e.receiptId) === householdId),
        )
      )
        throw Error("Another household write is unresolved for this household or head");
      const persist = async () => {
        if (!entries.includes(record)) entries.push(record);
        await store.write(scope, structuredClone(entries));
      };
      let household = await read(householdId);
      const verifyHead = () => {
        if (household.members.filter((m) => m.clientId === headClientId && open(m)).length !== 1)
          fail(
            "HOUSEHOLD_HEAD_NOT_MEMBER",
            "The enrollment head is no longer a current member of this household",
          );
      };
      verifyHead();
      if (!wanted.length) return { key, outcome: "already-present", added: 0, household };
      let added = 0;
      const alreadyVerified = record?.stage === "verified";
      if (!record)
        record = {
          version: 1,
          keyHash: operationHash,
          intentHash,
          householdId,
          headClientId,
          stage: "planned",
          finished: [],
        };
      for (const target of wanted) {
        const current = () =>
          household.members.filter((m) => m.clientId === target.clientId && open(m));
        const previous = household.members.filter((m) => m.clientId === target.clientId);
        if (current().length > 1)
          fail(
            "HOUSEHOLD_MEMBERSHIP_AMBIGUOUS",
            "Several active memberships match the requested person",
          );
        const nativeJoinOnRequestedDay = current().length === 1 && isNativeRejoinDate(entries, householdId, target.clientId, current()[0].dateJoined, target.dateJoined, () => household.members)
          && previous.some(m => m.isActive && m.dateEnded && day(m.dateEnded) < day(target.dateJoined));
        if (record.attempt?.clientId !== target.clientId && current().some(m => m.dateJoined > target.dateJoined) && !nativeJoinOnRequestedDay)
          fail(
            "HOUSEHOLD_MEMBERSHIP_CHANGED",
            "The current membership begins after the requested addition date",
          );
        if (record.finished.includes(target.clientId)) {
          const saved = record.memberHistory?.[target.clientId]
            ?? (record.target && membersHash(record.target.members.filter(m => m.clientId === target.clientId)));
          if (current().length !== 1 || saved && membersHash(previous) !== saved)
            fail("HOUSEHOLD_MEMBERSHIP_CHANGED", "A previously verified membership has changed");
          continue;
        }
        if (!record.attempt && current().length) {
          (record.memberHistory ??= {})[target.clientId] = membersHash(previous);
          record.finished.push(target.clientId);
          continue;
        }
        const verify = () => {
          const attempt = record.attempt;
          const newInterval = current()[0];
          return (
            attempt &&
            attempt.clientId === target.clientId &&
            current().length === 1 &&
            newInterval.head === false &&
            newInterval.relationship === target.relationship &&
            (attempt.rejoin
              ? day(newInterval.dateJoined) === day(target.dateJoined)
              : newInterval.dateJoined === target.dateJoined) &&
            hash(household.householdType) === attempt.typeHash &&
            membersHash(omit(household.members, newInterval)) === attempt.before
          );
        };
        if (!record.attempt) {
          const rejoin = previous.some((m) => m.isActive);
          // Training REST accepted a sparse PUT here but changed the deleted row's start and
          // left it inactive. Preserve that history for the supported manual selection in WellSky.
          if (previous.length && !rejoin)
            fail(
              "HOUSEHOLD_DELETED_MEMBERSHIP",
              "Only a deleted membership remains. Verify or add a new active membership in Manage Household in WellSky, then retry",
            );
          if (
            rejoin &&
            (!ui.rejoinMember ||
              !previous.some((m) => m.isActive === true && m.dateEnded) ||
              previous.some(
                (m) => m.isActive && (!m.dateEnded || day(m.dateEnded) >= day(target.dateJoined)),
              ))
          )
            fail(
              "HOUSEHOLD_REJOIN_HISTORY_REVIEW",
              "The prior active membership must end before the requested rejoin date",
            );
          const clients = toItems(await api.clients.get({ path: { clientId: target.clientId } }));
          if (
            clients.length !== 1 ||
            clients[0].clientId !== target.clientId ||
            clients[0].isActive !== true
          )
            throw Error("Active client required");
          const before = membersHash(household.members);
          const typeHash = hash(household.householdType);
          const beforeSave = async () => {
            household = await read(householdId);
            verifyHead();
            if (
              before !== membersHash(household.members) ||
              typeHash !== hash(household.householdType)
            )
              throw Error("Household changed before membership was saved");
            record.stage = "attempted";
            record.attempt = { clientId: target.clientId, rejoin, before, typeHash };
            await persist();
          };
          let error;
          try {
            if (rejoin) await ui.rejoinMember({ headClientId, householdId, ...target }, beforeSave);
            else {
              await beforeSave();
              await api.households.update({
                path: { householdId },
                body: body({
                  householdId,
                  householdType: household.householdType,
                  members: [target],
                }),
              });
            }
          } catch (cause) {
            error = cause;
          }
          if (!record.attempt) throw error ?? Error("No household save was attempted");
          household = await read(householdId);
          verifyHead();
          if (!verify() && error) throw error;
          added++;
        }
        if (!verify())
          fail(
            "HOUSEHOLD_MEMBERSHIP_UNVERIFIED",
            "The additional membership and preserved household history could not be verified",
          );
        (record.memberHistory ??= {})[target.clientId] = membersHash(
          household.members.filter(m => m.clientId === target.clientId)
        );
        if (record.attempt.rejoin)
          (record.rejoinedAt ??= {})[target.clientId] = current()[0].dateJoined;
        record.finished.push(target.clientId);
        delete record.attempt;
        record.stage = "planned";
        await persist();
      }
      if (!alreadyVerified) {
        record.stage = "verified";
        record.target = household;
        await persist();
      }
      return { key, outcome: added ? "verified" : "already-present", added, household };
    });
  };
}
