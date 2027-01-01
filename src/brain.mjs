import { environmentSecrets, redactOutboundText } from './privacy.mjs';
import { sha256, stableJson } from './stable-json.mjs';
import { SKILL_SLUG_RE } from './skills.mjs';

const PREFERENCE_PATTERNS = [
  /\b(?:always|please always|make sure to always)\s+([^.!?\n]{8,180})/i,
  /\b(?:never|do not ever|don't ever|please never)\s+([^.!?\n]{8,180})/i,
  /\b(?:i prefer|we prefer|prefer using|prefer to)\s+([^.!?\n]{8,180})/i,
  /\b(?:remember that|note that|for future reference[,:]?)\s+([^.!?\n]{8,180})/i,
  /\b(?:from now on[,:]?|going forward[,:]?)\s+([^.!?\n]{8,180})/i,
  /\b(?:actually[,:]?\s+(?:use|switch to|keep|stick with)|use\s+[^.!?\n]{2,60}\s+instead of)\s+([^.!?\n]{4,160})/i,
];

function scrub(text, extraSecrets) {
  const base = redactOutboundText(String(text || ''), extraSecrets || environmentSecrets()).text;
  return base
    .replace(/(\b(?:api[_-]?key|token|secret|password|passwd|pwd)\s*[:=]\s*)['"]?[^\s'"]{4,}['"]?/gi, '$1[redacted secret]')
    .replace(/((?:^|\s)(?:-p|--password(?:=|\s+)|-u\s+[^\s:]+:))['"]?[^\s'"]{4,}['"]?/gi, '$1[redacted secret]')
    .trim();
}

function stripUntrustedBlocks(text) {
  return String(text || '')
    .replace(/<attached_file\b[^>]*>[\s\S]*?<\/attached_file>/gi, '')
    .replace(/```[\s\S]*?```/g, '')
    .trim();
}

export function slugifySkillName(raw, fallback = 'saved-workflow') {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/^✦\s*conclave\s*:\s*/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (cleaned && SKILL_SLUG_RE.test(cleaned)) return cleaned;
  return fallback;
}

/**
 * Deterministic, 0ms, zero-token episodic memory extractor.
 * Extracts durable user preferences, verified coding recipes, and Conclave council decisions
 * without storing noisy one-off chatter or any secrets.
 */
export function extractEpisodicMemories(task, events = [], { extraSecrets = null, since = null } = {}) {
  if (!task || task.fixtureId || task.crewMember) return [];
  const list = Array.isArray(events) ? events : [];
  const scope = task.sourcePath ? `project:${task.sourcePath}` : 'global';
  const results = [];
  const seenTitles = new Set();

  const add = (item) => {
    const title = scrub(item.title, extraSecrets).replace(/[\r\n]+/g, ' ').slice(0, 118);
    const content = scrub(item.content, extraSecrets).slice(0, 1400);
    if (!title || content.length < 16) return;
    const key = title.toLowerCase();
    if (seenTitles.has(key)) return;
    seenTitles.add(key);
    results.push({
      scope: item.scope || scope,
      title,
      content,
      kind: item.kind || 'fact',
      importance: Number.isFinite(item.importance) ? item.importance : 0.65,
      sourceTaskId: task.id || null,
      tags: item.tags || ['auto-learned'],
    });
  };

  // 1. Durable user preferences / conventions stated in objective or follow-ups (strip attached files & code blocks first!)
  const userTexts = [
    stripUntrustedBlocks(task.objective || ''),
    ...(Array.isArray(task.followups) ? task.followups.map(f => stripUntrustedBlocks(f?.message || '')) : []),
  ].slice(since?.messages || 0).filter(Boolean);
  const INTERROGATIVE_PREFIX_RE = /^(?:do|does|did|should|would|could|can|will|what|which|why|how|when|where|who|is|are|am|have|has|if|whether)\b/i;
  for (const raw of userTexts) {
    const cleanRaw = scrub(raw, extraSecrets);
    // Split into sentences preserving terminal punctuation so questions ("Do I prefer ...?") are never saved as durable assertions.
    const sentences = cleanRaw.match(/[^.!?\n]+[.!?\n]*/g) || [cleanRaw];
    let matchedPref = false;
    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim();
      if (!sentence || sentence.endsWith('?') || INTERROGATIVE_PREFIX_RE.test(sentence)) continue;
      for (const re of PREFERENCE_PATTERNS) {
        const m = re.exec(sentence);
        if (!m) continue;
        // Guard against negated/hedged clauses like "I don't always want terse answers" or
        // "I do not necessarily always want terse answers" being flipped into positive preferences.
        const beforeMatch = sentence.slice(0, m.index).replace(/[\u2018\u2019]/g, "'");
        const leadingClause = beforeMatch.split(/[,;:.!?]|\b(?:but|however|though|although)\b/i).at(-1) || '';
        if (/\b(?:do not|don't|dont|does not|doesn't|doesnt|did not|didn't|didnt|will not|won't|wont|cannot|can't|cant|should not|shouldn't|shouldnt|would not|wouldn't|wouldnt|not|never|no longer|hardly|rarely|seldom)\b/i.test(leadingClause)) continue;
        const statement = m[0].trim();
        if (statement.length < 14 || statement.length > 220) continue;
        // Skip ephemeral references like "always return JSON" from internal prompts
        if (/planner|decision envelope|agent\.spawn/i.test(statement)) continue;
        const shortTopic = (m[1] || statement).trim().split(/\s+/).slice(0, 6).join(' ');
        add({
          scope,
          kind: 'preference',
          importance: 0.85,
          title: `Preference: ${shortTopic}`,
          content: `Owner preference observed in "${task.title || 'session'}": ${statement}.`,
          tags: ['auto-learned', 'preference'],
        });
        matchedPref = true;
        break;
      }
      if (matchedPref) break;
    }
  }

  // 1b. Promote distilled mid-session user constraints from Anchored Compaction semantic memory
  const distilledPrefs = Array.isArray(task.workingSummary?.semantic?.constraintsAndPrefs)
    && since?.notes !== sha256(stableJson(task.workingSummary.semantic.constraintsAndPrefs))
    ? task.workingSummary.semantic.constraintsAndPrefs
    : [];
  for (const rawPref of distilledPrefs.slice(0, 2)) {
    const cleanPref = scrub(rawPref, extraSecrets).replace(/\s+/g, ' ').trim();
    if (cleanPref.length < 16 || cleanPref.length > 240) continue;
    const topic = cleanPref.split(/\s+/).slice(0, 6).join(' ');
    add({
      scope,
      kind: 'convention',
      importance: 0.8,
      title: `Convention: ${topic}`,
      content: `Distilled from "${task.title || 'session'}": ${cleanPref}`,
      tags: ['auto-learned', 'convention', 'compacted'],
    });
  }

  // 2. Conclave 2.0 Council Decision / Verdict episode
  const conclaveDone = [...list].reverse().find(e => e.type === 'conclave.completed');
  if (conclaveDone?.data && !(conclaveDone.seq <= since?.seq)) {
    const lastReply = [...list].reverse().find(e => e.type === 'model.response' && typeof e.data?.response?.text === 'string');
    const verdictExcerpt = scrub(String(lastReply?.data?.response?.text || ''), extraSecrets).replace(/\s+/g, ' ').trim().slice(0, 700);
    const specs = (conclaveDone.data.specialists || []).map(s => s.name || s.slug).join(', ');
    if (verdictExcerpt.length >= 40) {
      add({
        scope,
        kind: 'decision',
        importance: 0.8,
        title: `Conclave Verdict: ${scrub(task.title || task.objective || 'Council', extraSecrets).replace(/^✦\s*Conclave:\s*/i, '').slice(0, 80)}`,
        content: `Mode: ${conclaveDone.data.modeLabel || conclaveDone.data.mode} (${conclaveDone.data.rounds || 2} rounds${specs ? ` · ${specs}` : ''}).\nSummary: ${verdictExcerpt}`,
        tags: ['auto-learned', 'conclave'],
      });
    }
  }

  // 3. Verified Coding / Project Episode (files modified + tests/checks passed or completed cleanly)
  const modifiedFiles = new Set();
  const passedChecks = [];
  let newEdits = false;
  for (const ev of list) {
    if (ev.type === 'tool.completed' && ev.data?.status === 'succeeded') {
      if (['repo.write', 'repo.patch', 'repo.delete', 'repo.move'].includes(ev.data.name) && ev.data?.result?.path) {
        modifiedFiles.add(ev.data.result.path);
        if (!(ev.seq <= since?.seq)) newEdits = true;
      }
      if (ev.data.name === 'process.run' && ev.data?.result?.exitCode === 0 && ev.data?.args?.command) {
        const cmd = scrub(String(ev.data.args.command), extraSecrets).slice(0, 120);
        if (!passedChecks.includes(cmd)) passedChecks.push(cmd);
      }
    }
  }
  if (newEdits && task.status === 'completed') {
    const lastReply = [...list].reverse().find(e => e.type === 'model.response' && typeof e.data?.response?.text === 'string');
    const summaryLine = scrub(String(lastReply?.data?.response?.text || ''), extraSecrets).replace(/\s+/g, ' ').trim().slice(0, 480);
    const filesLine = [...modifiedFiles].slice(0, 10).join(', ');
    const checksLine = passedChecks.slice(0, 4).join(' ; ');
    add({
      scope,
      kind: 'episode',
      importance: passedChecks.length > 0 ? 0.72 : 0.6,
      title: `Episode: ${scrub(task.title || task.objective || 'Workspace task', extraSecrets).slice(0, 88)}`,
      content: [
        `Objective: ${scrub(String(task.objective || ''), extraSecrets).slice(0, 240)}`,
        `Modified files: ${filesLine}`,
        ...(checksLine ? [`Verified commands: ${checksLine}`] : []),
        ...(summaryLine ? [`Outcome: ${summaryLine}`] : []),
      ].join('\n'),
      tags: ['auto-learned', 'episode'],
    });
  }

  return results.slice(0, 4);
}

/**
 * Distills a completed task or Conclave run into a clean, reusable slash-command Skill (`/<slug>`).
 */
export function distillTaskToSkill({ task, events = [], name = '', description = '', mode = null, instructions = '', extraSecrets = null } = {}) {
  if (!task) throw Object.assign(new Error('Task is required to create a skill.'), { code: 'INVALID_SKILL', status: 400 });
  const list = Array.isArray(events) ? events : [];
  const slug = slugifySkillName(name || task.title || task.objective || 'custom-workflow');
  const rawDesc = String(description || task.title || task.objective || '').replace(/\s+/g, ' ').trim();
  const cleanDesc = scrub(rawDesc, extraSecrets).slice(0, 180) || `Reusable workflow distilled from ${slug}`;
  const customBody = scrub(String(instructions || '').trim(), extraSecrets).slice(0, 6000);
  if (customBody) {
    const effectiveMode = mode || (task.planMode ? 'plan' : (task.workspaceKind === 'conversation' ? 'any' : 'build'));
    const body = customBody.includes('$ARGUMENTS')
      ? customBody
      : `# ${scrub(task.title || slug, extraSecrets)}\n\n## Target Input\n$ARGUMENTS\n\n## Instructions\n${customBody}`;
    return { name: slug, description: cleanDesc, mode: effectiveMode, body };
  }

  const toolsUsed = [...new Set(
    list
      .filter(e => e.type === 'tool.completed' && e.data?.status === 'succeeded' && e.data?.name)
      .map(e => e.data.name)
  )].slice(0, 12);

  const passedCommands = [...new Set(
    list
      .filter(e => e.type === 'tool.completed' && e.data?.name === 'process.run' && e.data?.result?.exitCode === 0 && e.data?.args?.command)
      .map(e => scrub(String(e.data.args.command), extraSecrets).slice(0, 140))
  )].slice(0, 5);

  const conclaveDone = [...list].reverse().find(e => e.type === 'conclave.completed');
  const lastReply = [...list].reverse().find(e => e.type === 'model.response' && typeof e.data?.response?.text === 'string');
  const outcomePreview = scrub(String(lastReply?.data?.response?.text || ''), extraSecrets).slice(0, 900).replace(/```/g, '``\u200b`');

  const lines = [
    `# ${scrub(task.title || slug, extraSecrets)}`,
    '',
    '## Target Input',
    '$ARGUMENTS',
    '',
    '## Reusable Playbook',
    scrub(String(task.objective || ''), extraSecrets).slice(0, 1200) || 'Apply this workflow to the target input above.',
  ];

  if (conclaveDone?.data) {
    const specs = (conclaveDone.data.specialists || []).map(s => `- \`${s.slug}\` (${s.name || s.slug})`).join('\n');
    lines.push(
      '',
      `## Conclave Council Pattern (${conclaveDone.data.modeLabel || conclaveDone.data.mode}, ${conclaveDone.data.rounds || 2} rounds)`,
      specs || '- Parallel multi-specialist synthesis',
      'Coordinate these specialists concurrently, cross-check assumptions, and synthesize a single verified deliverable.'
    );
  }

  if (toolsUsed.length) {
    lines.push('', '## Proven Tools & Steps', `Use these verified capabilities as needed: ${toolsUsed.map(t => `\`${t}\``).join(', ')}.`);
  }

  if (passedCommands.length) {
    lines.push('', '## Verification Checks', ...passedCommands.map(cmd => `- Run \`${scrub(cmd, extraSecrets)}\``));
  }

  if (outcomePreview) {
    lines.push('', '## Reference Output Standard (Excerpt)', '```markdown', outcomePreview, '```');
  }

  const effectiveMode = mode || (task.planMode ? 'plan' : (task.workspaceKind === 'conversation' ? 'any' : 'build'));
  return {
    name: slug,
    description: cleanDesc,
    mode: effectiveMode,
    body: lines.join('\n').trim(),
  };
}
