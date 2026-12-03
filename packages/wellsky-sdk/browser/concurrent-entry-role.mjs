/**
 * A generic CE form read returns the person's most recent response across enrollments.
 * For interim and exit only, accept an inherited role from a simultaneous CE after proving
 * the pinned original Entry and the other Entry each have their own identifiable role.
 * The caller carries the recorded mandatory answer unchanged at the review effective time.
 */
export async function verifyConcurrentEntryRoles({
  clientId,
  expectedHeadClientId,
  entry,
  providerName,
  question,
  observations,
  reviewDate,
  explicitRole,
  list,
  readEntry,
  readTime,
  toItems,
  fail,
}) {
  const allowed = new Set();
  if (!entry || !question) return allowed;
  const selfOptions = question.options.filter((o) => o.code === "RELATIONHOH_SELF");
  if (selfOptions.length !== 1) return allowed;
  const self = String(selfOptions[0].id);
  const isHead = clientId === expectedHeadClientId;
  const mismatch = (option) => (String(option) === self) !== isHead;
  const foreign = observations.filter(
    ({ row }) => row?.answer_value != null && row.answer_value !== "" && mismatch(row.answer_value),
  );
  if (!foreign.length) return allowed;
  // A custom adapter without the scoped assessment reader retains the original role checks.
  if (!readEntry || !providerName) return allowed;

  const knownOption = (value) => question.options.some((o) => String(o.id) === String(value));
  if (
    foreign.some(
      ({ row, asOf }) =>
        row.client_id !== clientId ||
        row.question_id !== question.questionId ||
        row.question_type !== "lookup" ||
        !knownOption(row.answer_value) ||
        !Number.isFinite(readTime(row.date_effective)) ||
        readTime(row.date_effective) > asOf,
    )
  )
    return allowed;
  const records = (await list()).filter(
    (r) =>
      r.isActive &&
      r.enrollmentProvider === entry.context.providerId &&
      r.type === entry.context.type,
  );
  const pinned = records.find((r) => r.enrollmentId === entry.enrollmentId);
  const start = (r) => readTime(r.projectStartDate);
  const activeAt = (r, at) =>
    start(r) <= at && (r.projectExitDate == null || readTime(r.projectExitDate) >= at);
  if (
    !pinned ||
    start(pinned) !== readTime(entry.context.entryDate) ||
    !activeAt(pinned, readTime(reviewDate))
  )
    return allowed;
  const lookup = async (record) => {
    // The supported endpoint identifies an entry by person, provider, type and start instant.
    if (records.filter((r) => start(r) === start(record)).length !== 1) return null;
    const rows = toItems(
      await readEntry({
        path: { clientId, assessmentCode: entry.assessmentCode },
        query: {
          dataCollectionPoint: "entry",
          providerName,
          enrollmentType: record.type,
          startDate: record.projectStartDate,
        },
      }),
    ).filter((q) => q.virt_field_name === "HUD_RELATIONTOHOH");
    const row = rows[0];
    if (
      rows.length !== 1 ||
      row.client_id !== clientId ||
      row.question_id !== question.questionId ||
      row.question_type !== "lookup" ||
      !knownOption(row.answer_value) ||
      !Number.isFinite(readTime(row.date_effective)) ||
      readTime(row.date_effective) > start(record)
    )
      return null;
    return String(row.answer_value);
  };
  const others = records.filter(
    (r) => r.enrollmentId !== pinned.enrollmentId && foreign.some((o) => activeAt(r, o.asOf)),
  );
  if (!others.length) return allowed;
  const own = await lookup(pinned);
  if (own == null || mismatch(own)) return allowed;
  const roles = new Map();
  for (const other of others) roles.set(other.enrollmentId, await lookup(other));
  const explains = (other, { row, asOf }) =>
    activeAt(other, asOf) && activeAt(other, readTime(row.date_effective)) && roles.get(other.enrollmentId) === String(row.answer_value);
  if (!foreign.every((o) => others.some((other) => explains(other, o)))) return allowed;

  // The generic standard writer cannot separate conflicting responses at one person/form/instant.
  // A post-entry plan never changes the person's role to fix the role seen on a different CE.
  if (explicitRole || others.some((other) => start(other) === readTime(reviewDate))) {
    fail(
      "A concurrent CE Entry has a different role. This review cannot write a new relationship or share that Entry effective instant",
      { code: "CONCURRENT_CE_ROLE_WRITE_CONFLICT", fields: ["HUD_RELATIONTOHOH"] },
    );
  }
  for (const { row } of foreign) allowed.add(String(row.answer_value));
  return allowed;
}
