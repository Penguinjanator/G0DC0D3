// Pure checks shared by the crew controller and the worker thread API.
import { sha256, stableJson } from './stable-json.mjs';

export const fault = (code, message) => Object.assign(new Error(message), { code });

export function contractHash(task) {
  const { objective, constraints, contractVersion, checks, checksContractVersion,
    acceptance, execution, providers, persona, policy } = task;
  return sha256(stableJson({ objective, constraints, followups: task.followups || [], contractVersion,
    checks, checksContractVersion, acceptance, execution, providers, persona, policy }));
}

/** @param {{text: string, finish: string}} response */
export function parseReview(response) {
  let review;
  try {
    if (typeof response.text !== 'string' || response.text.length > 10000 || response.finish !== 'done') throw new Error();
    review = JSON.parse(response.text);
    if (!review || Object.keys(review).some(key => !['verdict', 'findings'].includes(key)) || !['approve', 'changes_requested'].includes(review.verdict) || !Array.isArray(review.findings) || review.findings.length > 6) throw new Error();
    if (review.verdict === 'approve' && review.findings.length || review.verdict === 'changes_requested' && !review.findings.length) throw new Error();
    for (const finding of review.findings) if (!finding || Object.keys(finding).some(key => !['path','detail'].includes(key)) || typeof finding.path !== 'string' || finding.path.length > 400 || typeof finding.detail !== 'string' || !finding.detail.trim() || finding.detail.length > 1200) throw new Error();
  } catch { throw fault('INVALID_REVIEW', 'Return a JSON verdict with approve and no findings, or changes_requested with 1–6 {path, detail} findings.'); }
  return review;
}

/** @param {{snapshotHash: string, verification?: {status: string, snapshotHash?: string, checks?: {status: string}[]}}} candidate */
export function verifiedCandidate(candidate) {
  const verification = candidate?.verification;
  return Boolean(candidate?.snapshotHash && verification?.status === 'pass' &&
    verification.snapshotHash === candidate.snapshotHash &&
    Array.isArray(verification.checks) && verification.checks.length &&
    verification.checks.every(check => check?.status === 'pass'));
}
