// Structured choices carry user intent; never infer an answer from a default or free-form list.
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_QUESTION', status: 400 });

export function normalizeQuestions(questions) {
  const ids = new Set();
  return questions.map((q, index) => {
    const id = String(q.id || `q${index + 1}`).trim();
    const question = q.question.trim();
    const options = q.options.map(option => option.trim());
    if (!id || ids.has(id)) throw invalid('Question IDs must be nonempty and unique.');
    if (!question || options.some(option => !option) || new Set(options).size !== options.length) {
      throw invalid('Questions and options must be nonempty; options must be unique.');
    }
    ids.add(id);
    return { id, question, options, multiSelect: Boolean(q.multiSelect) };
  });
}

export function normalizeQuestionAnswers(questions, answers, skipped = false) {
  if (skipped) return questions.map(q => ({ id: q.id, question: q.question, selected: [] }));
  if (!Array.isArray(answers) || answers.length !== questions.length) throw invalid('Answer each question or choose Skip.');
  const byId = new Map();
  for (const answer of answers) {
    if (!answer || typeof answer !== 'object' || byId.has(answer.id) || !questions.some(q => q.id === answer.id)) {
      throw invalid('Answers must reference each active question exactly once.');
    }
    byId.set(answer.id, answer);
  }
  return questions.map(q => {
    const answer = byId.get(q.id);
    const selected = answer.selected ?? [];
    if (!Array.isArray(selected) || selected.some(value => typeof value !== 'string' || !q.options.includes(value))
      || new Set(selected).size !== selected.length) throw invalid('Select only the offered options, or enter a custom answer.');
    if (answer.other !== undefined && (typeof answer.other !== 'string' || answer.other.length > 1000)) {
      throw invalid('Custom answers must be text of at most 1000 characters.');
    }
    const other = (answer.other || '').trim();
    if (!selected.length && !other) throw invalid('Answer each question or choose Skip.');
    if (!q.multiSelect && selected.length + (other ? 1 : 0) !== 1) throw invalid('Choose one option or one custom answer for this question.');
    return { id: q.id, question: q.question, selected, ...(other ? { other } : {}) };
  });
}
