import test from 'node:test';
import assert from 'node:assert/strict';
import { runLongFormEval } from '../bench/long-form-eval.mjs';

test('Long-form evaluation release gate passes all scenarios under bounded budgets', async () => {
  const report = await runLongFormEval();
  for (const r of report.results) {
    assert.equal(r.passed, true, `Long-form eval case "${r.id}" failed: ${r.detail}`);
    assert.ok(Number.isInteger(r.calls) && r.calls <= r.budget);
    assert.equal(r.correctness, null, 'a scripted pass does not grade model quality');
    assert.equal(r.completeness, null);
  }
  assert.equal(report.results.find(r => r.id === 'context-retention-and-native-replay').calls, 0);
  assert.equal(report.results.find(r => r.id === 'interrupt-resume-and-outcome-unknown').interventions, 2);
  assert.equal(report.failed, 0);
  assert.equal(report.passed, 4);
});
