// @ts-check
/**
 * Overseer Multi-Model Consensus Engine.
 *
 * Whenever a worker claims completion on a substantive deliverable and Consensus Mode is enabled,
 * every user-selected reviewer model independently inspects the objective, modified files, tool
 * evidence, and proposed final response in parallel. The deliverable only ships once quorum
 * (unanimous or majority) approves — otherwise concrete, deduplicated revision feedback is routed
 * back to the worker for the next revision round (bounded by `maxRounds`).
 */
import { auditCompletion } from './overseer.mjs';

/**
 * @typedef {Object} ConsensusVote
 * @property {string} providerId
 * @property {string} label
 * @property {'approve'|'needs_work'|'error'} verdict
 * @property {number|null} completenessScore
 * @property {string[]} gaps
 * @property {string} feedback
 * @property {string} reason
 */

/**
 * Run a parallel multi-model consensus review round across all selected reviewer providers.
 * @param {{
 *   reviewers: Array<{ id: string, label?: string, [key: string]: any }>,
 *   task: any,
 *   replyText: string,
 *   modifiedFiles?: string[],
 *   recentToolTrace?: string[],
 *   customInstructions?: string,
 *   quorum?: 'unanimous' | 'majority',
 *   round?: number,
 *   maxRounds?: number,
 *   privacy?: any,
 *   onOutbound?: any,
 *   extraSecrets?: any,
 *   signal?: AbortSignal,
 * }} opts
 * @returns {Promise<{
 *   ok: boolean,
 *   consensusReached: boolean,
 *   quorum: 'unanimous' | 'majority',
 *   round: number,
 *   maxRounds: number,
 *   approvedCount: number,
 *   rejectedCount: number,
 *   errorCount: number,
 *   totalReviewers: number,
 *   votes: ConsensusVote[],
 *   mergedFeedback: string,
 * }>}
 */
export async function evaluateOverseerConsensus({
  reviewers = [],
  task,
  replyText,
  modifiedFiles = [],
  recentToolTrace = [],
  customInstructions = '',
  quorum = 'unanimous',
  round = 1,
  maxRounds = 3,
  privacy = undefined,
  onOutbound = undefined,
  extraSecrets = undefined,
  signal = undefined,
}) {
  const effectiveQuorum = quorum === 'majority' ? 'majority' : 'unanimous';
  const uniqueReviewers = [];
  const seen = new Set();
  for (const r of reviewers) {
    if (!r || !r.id || seen.has(r.id)) continue;
    seen.add(r.id);
    uniqueReviewers.push(r);
  }
  if (!uniqueReviewers.length) {
    return {
      ok: false,
      consensusReached: true,
      quorum: effectiveQuorum,
      round,
      maxRounds,
      approvedCount: 0,
      rejectedCount: 0,
      errorCount: 0,
      totalReviewers: 0,
      votes: [],
      mergedFeedback: '',
    };
  }

  const consensusDirective = `Consensus Gate Round ${round}/${maxRounds} (${effectiveQuorum}). Approve only when evidence supports every requirement. Otherwise return needs_work with specific fixes.`;

  const settled = await Promise.all(uniqueReviewers.map(async (reviewer) => {
    try {
      const res = await auditCompletion({
        provider: reviewer,
        backupProviders: [],
        task,
        replyText,
        modifiedFiles,
        recentToolTrace,
        customInstructions, consensusDirective,
        privacy,
        onOutbound,
        extraSecrets,
        signal,
      });
      if (!res?.ok || (res.verdict !== 'approve' && res.verdict !== 'needs_work')) {
        return /** @type {ConsensusVote} */ ({
          providerId: reviewer.id,
          label: String(reviewer.label || reviewer.id),
          verdict: 'error',
          completenessScore: null,
          gaps: [],
          feedback: '',
          reason: String(res?.reason || 'Reviewer returned invalid or empty verdict').slice(0, 200),
        });
      }
      const verdict = res.verdict;
      return /** @type {ConsensusVote} */ ({
        providerId: reviewer.id,
        label: String(reviewer.label || reviewer.id),
        verdict,
        completenessScore: typeof res.completenessScore === 'number' ? res.completenessScore : null,
        gaps: Array.isArray(res.gaps) ? res.gaps.map(g => String(g).trim()).filter(Boolean).slice(0, 6) : [],
        feedback: String(res.guidance || '').trim().slice(0, 800),
        reason: String(res.reason || '').trim().slice(0, 240),
      });
    } catch (err) {
      return /** @type {ConsensusVote} */ ({
        providerId: reviewer.id,
        label: String(reviewer.label || reviewer.id),
        verdict: 'error',
        completenessScore: null,
        gaps: [],
        feedback: '',
        reason: String(/** @type {Error} */ (err)?.message || 'Reviewer error').slice(0, 200),
      });
    }
  }));

  const approvedCount = settled.filter(v => v.verdict === 'approve').length;
  const rejectedCount = settled.filter(v => v.verdict === 'needs_work').length;
  const errorCount = settled.filter(v => v.verdict === 'error').length;
  const validCount = approvedCount + rejectedCount;

  // Fail closed if zero valid votes were returned (e.g. empty/malformed JSON or all reviewers errored);
  // otherwise enforce strict unanimous or majority quorum across all valid votes.
  const consensusReached = validCount === 0
    ? false
    : effectiveQuorum === 'majority'
      ? approvedCount > validCount / 2
      : rejectedCount === 0;

  let mergedFeedback = '';
  if (!consensusReached) {
    const dissenters = settled.filter(v => v.verdict === 'needs_work');
    const blocks = dissenters.map(v => {
      const gapLines = v.gaps.length ? `Gaps: ${v.gaps.join('; ')}.` : '';
      const advice = v.feedback || v.reason || 'Address remaining defects and re-verify.';
      return `- [${v.label}]: ${[gapLines, advice].filter(Boolean).join(' ')}`;
    });
    mergedFeedback = [
      `[Overseer Consensus Gate · Round ${round}/${maxRounds} · ${approvedCount}/${validCount} approved (${effectiveQuorum} required)]`,
      'Consensus was NOT reached. Address every reviewer concern below, re-verify your changes with tools/tests, and present an updated final response:',
      ...blocks,
    ].join('\n').slice(0, 1800);
  }

  return {
    ok: validCount > 0,
    consensusReached,
    quorum: effectiveQuorum,
    round,
    maxRounds,
    approvedCount,
    rejectedCount,
    errorCount,
    totalReviewers: uniqueReviewers.length,
    votes: settled,
    mergedFeedback,
  };
}
