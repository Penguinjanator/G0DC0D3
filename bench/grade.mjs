// The judge supplies evidence for each rubric item. Only the runner decides
// whether the work passes. Invalid responses are missing data, not zeroes.
export const PASS_SCORE = 4;

/** @param {string} reason */
export function ungraded(reason) {
  return { scores: [], overallScore: null, passed: null, summary: reason };
}

/** @param {string} raw @param {string[]} rubric @param {boolean} requirementsMet */
export function scoreGrade(raw, rubric, requirementsMet) {
  let result;
  try {
    result = JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'));
  } catch {
    return ungraded('Judge did not return JSON.');
  }
  if (!Array.isArray(rubric) || !rubric.length || rubric.some(c => typeof c !== 'string' || !c.trim())
      || new Set(rubric).size !== rubric.length || !Array.isArray(result?.scores)
      || result.scores.length !== rubric.length) {
    return ungraded('Expected one score per distinct rubric criterion.');
  }
  const remaining = new Set(rubric);
  const scores = [];
  let total = 0;
  for (const row of result.scores) {
    if (!remaining.delete(row?.criterion) || !Number.isInteger(row.score) || row.score < 1 || row.score > 5) {
      return ungraded('Unknown or duplicate criterion, or invalid score. Expected integers from 1 to 5.');
    }
    scores.push({ criterion: row.criterion, score: row.score, note: typeof row.note === 'string' ? row.note : '' });
    total += row.score;
  }
  const overallScore = total / rubric.length;
  return {
    scores, overallScore, passed: requirementsMet && overallScore >= PASS_SCORE,
    summary: typeof result.summary === 'string' ? result.summary : '',
  };
}

/** @param {string[]} files @param {string[]} required */
export function missingDeliverables(files, required) {
  const paths = new Set(files);
  return required.filter(name => !paths.has(name.replace(/^\.\//, '')));
}
