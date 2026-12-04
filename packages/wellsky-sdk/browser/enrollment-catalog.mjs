import {encodeAnswers, flattenQuestions} from '../dist/esm/index.js';

const hasCatalog = question => ['lookup', 'provider'].includes(question.questionType);
const choiceKey = (id, value) => JSON.stringify([id, String(value)]);
const writeIds = {endpoint: 'standalone', writeLabel: (_question, option) => String(option.id)};

// A catalog can change independently of the form that consumes it. Everything
// else, including the picklist ID and nested question layout, stays in the hash.
export function questionStructure(questions) {
  return questions.map(question => ({
    ...question,
    ...(hasCatalog(question) ? {options: []} : {}),
    children: questionStructure(question.children),
  }));
}

export function formStructure(forms, phases, hash) {
  return hash([forms.provider.providerId, ...phases.map(phase => {
    const {assessment, definition} = forms[phase];
    return [assessment, definition.tenant, definition.assessmentCode, questionStructure(definition.questions)];
  })]);
}

export function usesLookupChoices(definition, assessment) {
  const answers = assessment.answers ?? {};
  const rows = assessment.subassessments ?? [];
  const hasAnswers = Object.keys(answers).length > 0 || rows.length > 0;
  return definition.questions.some(question => {
    if (hasCatalog(question)) {
      return Object.hasOwn(answers, question.fieldName) || (question.mandatory && hasAnswers);
    }
    return question.questionType === 'sub_assessment' && rows.some(row =>
      row.parentField === question.fieldName && question.children.some(child =>
        hasCatalog(child) && Object.hasOwn(row.answers ?? {}, child.fieldName)));
  });
}

function sameOption(current, original) {
  const matches = current?.options.filter(option =>
    option.id === original.id && option.code === original.code &&
    option.picklistId === original.picklistId && option.picklistCode === original.picklistCode);
  return matches?.length === 1 ? matches[0] : undefined;
}

// Keep original option IDs for authoritative readback. A step checks only the
// choices it is about to send, so a removed choice can still be reconciled.
export function bindCatalogChoices({original, current, input, previousLabel, currentLabel, compare, previousDefinition, fail}) {
  const issues = new Map();
  const currentQuestions = new Map(flattenQuestions(current.questions).map(({question}) => [question.questionId, question]));
  const reject = (question, value) => issues.set(choiceKey(question.questionId, value), question.fieldName);

  function bind(questions, answers, allowNew) {
    for (const [field, answer] of Object.entries(answers ?? {})) {
      const question = questions.find(item => item.fieldName === field);
      if (!question) continue;
      const live = currentQuestions.get(question.questionId);

      if (question.questionType === 'provider') {
        // Some provider fields accept raw IDs without a picklist.
        if (!question.options.length && !live?.options.length) continue;
        const id = Number(answer?.value);
        const old = question.options.find(option => option.id === id);
        if (live?.options.filter(option => option.id === id).length !== 1 || (old && !sameOption(live, old))) {
          reject(question, answer?.value);
        }
        continue;
      }
      if (question.questionType !== 'lookup' || (!compare && !allowNew)) continue;

      let sent, resolved;
      try {
        [sent] = encodeAnswers([question], {[field]: answer}, writeIds);
      } catch (error) {
        if (allowNew && error.kind === 'unknown_picklist_value') continue;
        throw error;
      }
      if (!sent) continue;
      try {
        if (live) [resolved] = encodeAnswers([live], {[field]: answer}, writeIds);
      } catch (error) {
        if (!['unknown_picklist_value', 'validation'].includes(error.kind)) throw error;
      }

      // A journaled name-only choice survives a rename if the same ID and
      // code still exist and nobody else took the old name.
      const selectedByName = field !== 'HUD_RACEETHNICITY' && answer.option?.code === undefined;
      const name = selectedByName ? answer.option?.name ?? answer.value : undefined;
      const renamed = !allowNew && !resolved && typeof name === 'string' &&
        !live?.options.some(option => option.name?.trim() === name.trim());
      const old = question.options.find(option => String(option.id) === sent.answer_value);
      if (!old || !sameOption(live, old) || (!renamed && resolved?.answer_value !== sent.answer_value)) {
        reject(question, sent.answer_value);
        if (resolved) reject(question, resolved.answer_value);
      }
    }
  }

  function bindInput(definition, allowNew) {
    bind(definition.questions, input.answers, allowNew);
    for (const row of input.subassessments ?? []) {
      const parent = definition.questions.find(question => question.fieldName === row.parentField);
      if (parent) bind(parent.children, row.answers, allowNew);
    }
  }
  bindInput(original, false);
  if (previousDefinition) bindInput(previousDefinition, true);

  const namesByQuestion = new Map();
  function writeLabel(question, old) {
    const live = currentQuestions.get(question.questionId);
    const option = compare ? sameOption(live, old) : old;
    const selected = option && currentLabel?.(live, option);
    if (!selected && !compare) return undefined;
    if (selected) {
      if (!namesByQuestion.has(live)) {
        const counts = new Map();
        for (const item of live.options) {
          // HUD categories share names with the combination entries the write endpoint accepts.
          if (live.fieldName === 'HUD_RACEETHNICITY' && !item.code?.startsWith('RACE_ETH_COMBO_')) continue;
          const name = currentLabel(live, item);
          counts.set(name, (counts.get(name) ?? 0) + 1);
        }
        namesByQuestion.set(live, counts);
      }
      if (namesByQuestion.get(live).get(selected) === 1) return selected;
    }
    reject(question, old.id);
    // This fallback compiles the saved plan for readback. check() blocks sending it.
    return previousLabel?.(question, old) ?? String(old.id);
  }

  function requireChoices(fields) {
    if (fields.length) fail('select a current picklist choice', {code: 'PICKLIST_CHOICE_REQUIRED', fields: [...new Set(fields)]});
  }
  return {
    writeLabel: currentLabel || previousLabel ? writeLabel : undefined,
    checkAll: () => requireChoices([...issues.values()]),
    check: cells => requireChoices(cells.map(cell => issues.get(choiceKey(cell.question_id, cell.answer_value))).filter(Boolean)),
  };
}
