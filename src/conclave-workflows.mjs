// Server-owned workflows. Layout, role prompts and execution order are not client input.
const freeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};
const boundary = 'Read-only: inspect workspace files and return text. No web browsing, file edits or test execution. Checks remain NOT RUN.';
const capabilities = { inspect: true, web: false, edit: false, execute: false };
const policy = { maxConcurrent: 2, localMaxConcurrent: 1, maxTurnsPerRole: 8, maxRevisions: 0 };
const drafter = { id: 'drafter', name: 'Writer', baseRole: 'builder', sigil: '◇', stage: 1, position: 3,
  stageLabel: '01 · Draft', description: 'Create a complete proposal or patch as text.',
  lens: 'Create a complete draft with explicit assumptions. Return patches as text; do not claim files were changed.' };
const reviewer = { id: 'reviewer', name: 'Reviewer', baseRole: 'reviewer', sigil: '⌖', stage: 2, position: 5,
  stageLabel: '02 · Review', description: 'Find concrete bugs and missing requirements.',
  lens: 'Audit the draft against the mission for correctness, security and missing requirements. Rank concrete findings by severity and cite evidence. Do not rewrite the whole draft.' };
const finalizer = { id: 'finalizer', name: 'Final brief', baseRole: 'strategist', sigil: '◎', stage: 3, position: 5,
  stageLabel: '03 · Resolve', description: 'Combine evidence and retain unresolved issues.' };

export const PAIR_REVIEW = freeze({
  id: 'pair-review', name: 'Pair Review', description: 'One writer, one reviewer, one bounded revision.',
  useCase: 'Everyday proposals, explanations and patch drafts.', cost: 'Light · 3 passes',
  order: 'Writer → Reviewer → Writer revises once', boundary, capabilities,
  mode: 'critique', policy: { ...policy, maxRevisions: 1 },
  slots: [{ ...drafter, stageLabel: '01 + 03 · Draft / revise' }, reviewer],
  edges: [['drafter', 'reviewer'], ['reviewer', 'drafter']],
  rounds: [{ label: 'Draft', roles: ['drafter'] }, { label: 'Review', roles: ['reviewer'] }],
  finalRole: 'drafter', finalLabel: 'Writer revision',
  finalDirective: 'Return the complete revised draft after this single review. Address valid findings once; list unresolved findings and checks NOT RUN. This is the final revision, not another review loop.',
});

export const INDEPENDENT_AUDIT = freeze({
  id: 'independent-audit', name: 'Independent Audit', description: 'Three independent lenses, one evidence-backed report.',
  useCase: 'Review supplied code, designs or requirements for gaps.', cost: 'Standard · 4 passes',
  order: 'Correctness + Security + Requirements → Combined findings', boundary, capabilities, mode: 'parallel', policy,
  slots: [
    { id: 'correctness', name: 'Correctness', baseRole: 'reviewer', sigil: '⌖', stage: 1, position: 0, stageLabel: '01 · Independent audit',
      description: 'Trace behavior, edge cases and regressions.', lens: 'Independently inspect correctness: logic, state transitions, concurrency and boundary cases. Cite concrete evidence. Do not invent findings or assume another reviewer checked anything.' },
    { id: 'security', name: 'Security', baseRole: 'reviewer', sigil: '◇', stage: 1, position: 3, stageLabel: '01 · Independent audit',
      description: 'Inspect trust boundaries and permissions.', lens: 'Independently inspect security: trust boundaries, input handling, permissions and data exposure. Give concrete exploit conditions and evidence; distinguish confirmed defects from hypotheses.' },
    { id: 'requirements', name: 'Requirements', baseRole: 'analyst', sigil: 'Δ', stage: 1, position: 6, stageLabel: '01 · Independent audit',
      description: 'Check requirements and acceptance criteria.', lens: 'Independently compare the supplied artifact to the stated requirements. Identify omitted behavior and missing verification with evidence. Do not turn unstated preferences into requirements.' },
    { ...finalizer, name: 'Combined findings', stage: 2, stageLabel: '02 · Combine', description: 'Deduplicate findings and preserve disagreements.' },
  ],
  edges: [['correctness', 'finalizer'], ['security', 'finalizer'], ['requirements', 'finalizer']],
  rounds: [{ label: 'Independent audits', roles: ['correctness', 'security', 'requirements'] }],
  finalRole: 'finalizer', finalLabel: 'Combined findings',
  finalDirective: 'Produce an audit report, not a rewritten implementation. Deduplicate identical findings, preserving evidence, severity, provenance and disagreements. A majority vote is not proof. Identify failed or missing reviews and checks NOT RUN; do not infer safety from silence.',
});

export const DRAFT_REVIEW = freeze({
  id: 'draft-review', name: 'Draft & Review', description: 'One draft, two independent checks, one final brief.',
  useCase: 'Larger proposals that need both review and a verification plan.', cost: 'Standard · 4 passes',
  order: 'Writer → Reviewer + Test planner → Final brief', boundary, capabilities, mode: 'critique', policy,
  slots: [
    drafter,
    { ...reviewer, position: 1 },
    { id: 'test-planner', name: 'Test planner', baseRole: 'analyst', sigil: 'Δ', stage: 2, position: 7, stageLabel: '02 · Plan checks',
      description: 'Design reproducible checks and expected outcomes.', lens: 'Design reproducible smoke checks with commands or steps and expected outcomes. Label them NOT RUN; never invent test execution or passing results.' },
    finalizer,
  ],
  edges: [['drafter', 'reviewer'], ['drafter', 'test-planner'], ['reviewer', 'finalizer'], ['test-planner', 'finalizer']],
  rounds: [{ label: 'Draft', roles: ['drafter'] }, { label: 'Review & Test Planning', roles: ['reviewer', 'test-planner'] }],
  finalRole: 'finalizer', finalLabel: 'Final brief',
  finalDirective: 'Reconcile the draft, review and test plan. Preserve unresolved review findings and list executable checks as NOT RUN. Return the complete proposal and verification plan.',
});

const specialists = [1, 2, 3].map(n => ({
  id: `specialist-${n}`, name: `Specialist ${n}`, baseRole: 'explore', sigil: '◇', stage: 2,
  stageLabel: '02 · Investigate', position: 3 * n - 2,
  description: 'Work independently on the assigned part of the mission.',
  lens: 'Follow your part of the lead’s plan. Report evidence and uncertainties to the lead.',
}));

export const LEAD_TEAM = freeze({
  id: 'lead-team', name: 'Lead & Team', description: 'A lead splits the mission, then combines the reports.',
  useCase: 'Divide an investigation across one to three specialists.', cost: '3–5 passes',
  order: 'Lead plans → Specialists investigate → Lead answers', boundary, capabilities, mode: 'critique', policy,
  slots: [{ id: 'lead', name: 'Lead', baseRole: 'strategist', sigil: '◎', stage: 1, position: 3,
    stageLabel: '01 + 03 · Plan / finish', description: 'Assign the work and deliver the answer.',
    lens: 'Break the mission into distinct, independently answerable questions.' }, ...specialists],
  edges: specialists.flatMap(s => [['lead', s.id], [s.id, 'lead']]),
  rounds: [{ label: 'Team plan', roles: ['lead'] }, { label: 'Specialist reports', roles: specialists.map(s => s.id) }],
  finalRole: 'lead', finalLabel: 'Lead answer',
  finalDirective: 'Return as the team lead. Answer the original mission using the specialist reports as evidence. Distinguish the plan from completed work, reconcile disagreements and mention only reports marked missing. When asked for a verification check, include a reproducible step and expected result. Label unexecuted checks NOT RUN. Preserve any exact wording the owner requires.',
});

export const CONCLAVE_WORKFLOWS = Object.freeze([PAIR_REVIEW, INDEPENDENT_AUDIT, DRAFT_REVIEW, LEAD_TEAM]);
export const getConclaveWorkflow = id => CONCLAVE_WORKFLOWS.find(workflow => workflow.id === id) || null;

export function resolveConclaveWorkflow(input = {}) {
  if (!input.workflowId) return input;
  const invalid = message => Object.assign(new Error(message), { code: 'INVALID_CONCLAVE_WORKFLOW', status: 400 });
  const workflow = getConclaveWorkflow(input.workflowId);
  if (!workflow) throw invalid('Unknown Conclave workflow.');
  let slots = workflow.slots;
  if (workflow === LEAD_TEAM) {
    const count = input.specialistCount === undefined ? specialists.length : input.specialistCount;
    if (!Number.isInteger(count) || count < 1 || count > specialists.length) throw invalid('Choose one to three specialists.');
    slots = slots.slice(0, count + 1);
  }
  const assignments = input.workflowAssignments ?? {};
  if (!assignments || typeof assignments !== 'object' || Array.isArray(assignments)) throw invalid('Workflow assignments must map role IDs to model IDs.');
  for (const [id, providerId] of Object.entries(assignments)) {
    if (!slots.some(slot => slot.id === id) || typeof providerId !== 'string' || providerId.length > 128) {
      throw invalid('Invalid workflow role or model assignment.');
    }
  }
  const personas = slots.filter(slot => workflow.rounds.some(round => round.roles.includes(slot.id))).map(slot => {
    return { slug: slot.id, name: slot.name, baseRole: slot.baseRole, sigil: slot.sigil,
      lens: slot.lens, stance: slot.description, veto: '', providerId: assignments[slot.id]?.trim() || null };
  });
  return { ...input, workflowId: workflow.id, mode: workflow.mode, autoCast: false,
    formationName: workflow.name, agents: personas.map(p => p.slug), personas,
    synthesisProviderId: assignments[workflow.finalRole]?.trim() || null };
}
