import path from 'node:path';
import { promises as fs } from 'node:fs';
import { allowsMemoryContext, allowsTaskLearning } from './privacy.mjs';

const VALID_MODES = new Set(['off', 'shadow', 'autopilot']);

function twinError(message, code = 'INVALID_TWIN', status = 400) {
  return Object.assign(new Error(message), { code, status });
}

const DIRECTIVE_SIGNALS = [
  { id: 'concise', regex: /\b(concise|short|brief|tl;dr|crisp|tight)\b/i, directive: 'Keep replies sharp, concise, and free of filler.' },
  { id: 'zen_ux', regex: /\b(zen|minimal|clean|declutter|clutter|sleek|dieter rams|steve jobs)\b/i, directive: 'Prefer calm, minimal UX — remove chrome before adding it.' },
  { id: 'real_testing', regex: /\b(smoke|real user|ringer|verify|test it|prove it|evidence|end-to-end)\b/i, directive: 'Verify changes end-to-end like a real user, not just unit mocks.' },
  { id: 'security_audit', regex: /\b(audit|security|csp|hardened|leak|privacy|zero.?day|sandbox)\b/i, directive: 'Audit security boundaries, CSP, and privacy leaks rigorously.' },
  { id: 'first_principles', regex: /\b(first principles|base truth|fact-based|empirical|data|benchmark|telemetry)\b/i, directive: 'Ground decisions in empirical telemetry and first-principles math.' },
  { id: 'ship_fast', regex: /\b(ship|merge|pr|push|build|let's do it|make it happen)\b/i, directive: 'Bias toward shipping working, tested increments over endless discussion.' },
];

function extractVoiceSamples(prompts = []) {
  const seen = new Set();
  const samples = [];
  for (const raw of prompts) {
    const cleaned = String(raw || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/https?:\/\/\S+/gi, '')
      .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '')
      .replace(/\b[a-f0-9]{20,}\b/gi, '')
      .replace(/\b(?:sk|pk|ghp|gho|xoxb|AIza)[A-Za-z0-9_-]{8,}\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length < 10 || cleaned.length > 180) continue;
    if (/^\[(?:Autopilot|Overseer Twin)\b/i.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    samples.push(cleaned);
    if (samples.length >= 8) break;
  }
  return samples;
}

export function analyzeUserHistory(tasks = [], getEvents = () => []) {
  const prompts = [];
  const commandCounts = new Map();
  const effortCounts = new Map();
  const modeCounts = new Map();

  // Exclusions precede the sampling limit so private/synthetic chats neither
  // train the profile nor crowd eligible owner conversations out of it.
  const eligible = (tasks || []).filter(task => task?.id && allowsTaskLearning(task)
    && !task.fixtureId && !task.crewMember && !String(task.title || '').startsWith('☾ '));
  for (const task of eligible.slice(0, 45)) {
    if (task.effort) effortCounts.set(task.effort, (effortCounts.get(task.effort) || 0) + 1);
    if (task.mode) modeCounts.set(task.mode, (modeCounts.get(task.mode) || 0) + 1);

    const obj = String(task.objective || '').trim();
    if (obj.length >= 12) prompts.push(obj);

    const events = getEvents(task.id) || [];
    for (const ev of events) {
      if (ev?.type === 'user.message') {
        if (ev.data?.source === 'autopilot') continue;
        const rawMsg = ev.data?.message ?? ev.data?.content ?? ev.content ?? '';
        const text = typeof rawMsg === 'string' ? rawMsg.trim() : '';
        if (/^\[(?:Autopilot|Overseer Twin)\b/i.test(text)) continue;
        if (text.length >= 8) prompts.push(text);
      }
      if (prompts.length >= 160) break;
    }
    if (prompts.length >= 160) break;
  }

  const signalHits = new Map();
  let totalChars = 0;
  let questionCount = 0;
  let exclamationCount = 0;

  for (const text of prompts) {
    totalChars += text.length;
    if (text.includes('?')) questionCount++;
    if (text.includes('!')) exclamationCount++;
    const cmds = text.match(/(?:^|\s)([!/][a-zA-Z0-9_-]{2,20})/g) || [];
    for (const c of cmds) {
      const clean = c.trim();
      commandCounts.set(clean, (commandCounts.get(clean) || 0) + 1);
    }
    for (const sig of DIRECTIVE_SIGNALS) {
      if (sig.regex.test(text)) {
        signalHits.set(sig.id, (signalHits.get(sig.id) || 0) + 1);
      }
    }
  }

  const sampleCount = prompts.length;
  const avgLength = sampleCount ? Math.round(totalChars / sampleCount) : 0;
  const topEffort = [...effortCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'medium';
  const topMode = [...modeCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'godmode';
  const favoriteCommands = [...commandCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([cmd]) => cmd);

  const detectedDirectives = DIRECTIVE_SIGNALS
    .filter(s => (signalHits.get(s.id) || 0) > 0)
    .sort((a, b) => (signalHits.get(b.id) || 0) - (signalHits.get(a.id) || 0))
    .map(s => s.directive);

  if (detectedDirectives.length === 0) {
    detectedDirectives.push(
      'Stay concise, practical, and action-oriented.',
      'Surface concrete tradeoffs before big architectural changes.',
      'Verify outputs directly instead of guessing.'
    );
  }

  const cadenceDesc = avgLength === 0
    ? 'Balanced, pragmatic collaborator'
    : avgLength < 95
      ? 'Fast, punchy, direct prompter who steers in tight iterative bursts'
      : avgLength < 260
        ? 'Clear, high-signal prompter combining direction with concrete constraints'
        : 'Detailed, architectural prompter who sets rich context up front';

  const toneNote = exclamationCount > sampleCount * 0.25
    ? 'High-energy, enthusiastic, builder-minded tone.'
    : questionCount > sampleCount * 0.45
      ? 'Inquisitive, exploratory, first-principles questioning style.'
      : 'Calm, focused, execution-driven style.';

  const personaSummary = sampleCount > 0
    ? `${cadenceDesc}. ${toneNote} Typical mode: ${topMode}, effort: ${topEffort}.`
    : 'No local prompt history analyzed yet. Click Synthesize after a few conversations, or write your own directives below.';

  const voiceSamples = extractVoiceSamples(prompts);

  return {
    sampleCount,
    avgPromptChars: avgLength,
    preferredEffort: topEffort,
    preferredMode: topMode,
    favoriteCommands,
    personaSummary,
    voiceSamples,
    styleDirectives: detectedDirectives.slice(0, 6),
    avoidPatterns: [
      'Do not pad replies with unnecessary preamble or repetition.',
      'Do not ask permission for trivial next steps when intent is clear.',
    ],
  };
}

function defaultTwinState() {
  return {
    enabled: false,
    mode: 'off', // 'off' | 'shadow' | 'autopilot'
    maxAutopilotTurns: 3,
    allowWrites: false,
    turnsUsedToday: 0,
    turnsUsedDate: new Date().toISOString().slice(0, 10),
    lastSynthesizedAt: null,
    profile: {
      sampleCount: 0,
      avgPromptChars: 0,
      preferredEffort: 'medium',
      preferredMode: 'godmode',
      favoriteCommands: [],
      personaSummary: 'Opt-in digital twin prototype. Synthesize your local prompting style to get in-voice next-prompt suggestions or bounded autopilot turns.',
      styleDirectives: [
        'Keep momentum high with tight, concrete next steps.',
        'Verify results empirically before declaring victory.',
      ],
      avoidPatterns: [
        'Avoid bloat, filler, and speculative abstractions.',
      ],
    },
    recentActions: [],
  };
}

export class OverseerTwinManager {
  constructor({ dataDir, runtime } = {}) {
    this.dataDir = dataDir;
    this.runtime = runtime;
    this.filePath = path.join(dataDir, 'overseer-twin.json');
    this.state = defaultTwinState();
    this._saveQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.state = {
          ...this.state,
          ...parsed,
          profile: {
            ...this.state.profile,
            ...(parsed.profile || {}),
          },
          recentActions: Array.isArray(parsed.recentActions) ? parsed.recentActions.slice(-20) : [],
        };
      }
    } catch {
      // Fresh state
    }
  }

  _persist() {
    const payload = JSON.stringify(this.state, null, 2);
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    this._saveQueue = this._saveQueue.then(async () => {
      await fs.mkdir(this.dataDir, { recursive: true });
      await fs.writeFile(tmpPath, payload, 'utf8');
      await fs.rename(tmpPath, this.filePath);
    }).catch(() => {});
    return this._saveQueue;
  }

  getState() {
    this._rolloverDailyCounter();
    return structuredClone(this.state);
  }

  async reset() {
    this.state = defaultTwinState();
    // Chain deletion onto _saveQueue so an in-flight _persist() can never recreate the wiped file.
    this._saveQueue = this._saveQueue.then(async () => {
      await fs.rm(this.filePath, { force: true }).catch(() => {});
    }).catch(() => {});
    await this._saveQueue;
    return this.getState();
  }

  async updateSettings(patch = {}) {
    if (typeof patch.enabled === 'boolean') {
      this.state.enabled = patch.enabled;
      if (!patch.enabled) this.state.mode = 'off';
      else if (this.state.mode === 'off') this.state.mode = 'shadow';
    }
    if (typeof patch.mode === 'string') {
      if (!VALID_MODES.has(patch.mode)) throw twinError('Invalid twin mode. Use off, shadow, or autopilot.');
      this.state.mode = patch.mode;
      this.state.enabled = patch.mode !== 'off';
    }
    if (patch.maxAutopilotTurns !== undefined) {
      this.state.maxAutopilotTurns = Math.max(1, Math.min(10, Number(patch.maxAutopilotTurns) || 3));
    }
    if (typeof patch.allowWrites === 'boolean') {
      this.state.allowWrites = patch.allowWrites;
    }
    if (patch.resetCounter) {
      this.state.turnsUsedToday = 0;
    }
    if (patch.profile && typeof patch.profile === 'object') {
      let profileChanged = false;
      if (typeof patch.profile.personaSummary === 'string') {
        this.state.profile.personaSummary = patch.profile.personaSummary.trim().slice(0, 1200);
        profileChanged = true;
      }
      if (Array.isArray(patch.profile.styleDirectives)) {
        this.state.profile.styleDirectives = patch.profile.styleDirectives
          .map(s => String(s || '').trim().slice(0, 240))
          .filter(Boolean)
          .slice(0, 12);
        profileChanged = true;
      }
      if (Array.isArray(patch.profile.avoidPatterns)) {
        this.state.profile.avoidPatterns = patch.profile.avoidPatterns
          .map(s => String(s || '').trim().slice(0, 240))
          .filter(Boolean)
          .slice(0, 10);
        profileChanged = true;
      }
      if (profileChanged && !this.state.lastSynthesizedAt) {
        this.state.lastSynthesizedAt = new Date().toISOString();
      }
    }
    await this._persist();
    return this.getState();
  }

  _rolloverDailyCounter() {
    const today = new Date().toISOString().slice(0, 10);
    if (this.state.turnsUsedDate !== today) {
      this.state.turnsUsedDate = today;
      this.state.turnsUsedToday = 0;
    }
  }

  async synthesize() {
    if (this.runtime?.getPrivacy?.()?.settings?.ephemeralSession) {
      throw twinError('Twin synthesis is paused during an Ephemeral Session.', 'EPHEMERAL_SESSION', 403);
    }
    const tasks = this.runtime?.store?.listTaskSummaries?.() || this.runtime?.store?.listTasks?.() || [];
    const getEvents = id => this.runtime?.store?.getEvents?.(id) || [];
    const analyzed = analyzeUserHistory(tasks, getEvents);
    this.state.profile = {
      ...this.state.profile,
      ...analyzed,
    };
    this.state.lastSynthesizedAt = new Date().toISOString();
    await this._persist();
    return this.getState();
  }

  async suggestNextPrompts(taskId = '') {
    const tasks = this.runtime?.store?.listTaskSummaries?.() || this.runtime?.store?.listTasks?.() || [];
    const targetTask = taskId
      ? tasks.find(t => t.id === taskId)
      : tasks.find(t => !String(t.title || '').startsWith('☾ '));

    const latestResp = targetTask ? this.runtime?.store?.latestModelResponse?.(targetTask.id) : null;
    const latestReply = String(latestResp?.text || latestResp?.content || latestResp?.summary || '').trim();
    const directives = allowsMemoryContext(targetTask, this.runtime?.getPrivacy?.()?.settings)
      ? this.state.profile?.styleDirectives || [] : [];
    const topDirective = directives[0] || 'Keep it concise and verify end-to-end.';

    // Deterministic fast baseline suggestions grounded in the user's style profile + thread context
    const suggestions = [];
    if (targetTask) {
      const hasQuestion = /\?\s*$/m.test(latestReply);
      if (hasQuestion) {
        suggestions.push({
          label: 'Direct Go-Ahead',
          prompt: `Yes — go with the cleanest option and implement it now. ${topDirective}`,
          confidence: 0.86,
        });
      } else {
        suggestions.push({
          label: 'Verify & Tighten',
          autoEligible: true,
          prompt: `Verify the previous result and check for edge cases within the existing scope. Keep review-only work read-only.`,
          confidence: 0.84,
        });
      }
      suggestions.push({
        label: 'Stress-Test Edge Cases',
        prompt: `What are the top 2 failure modes or subtle bugs in this approach? Fix them cleanly before we move on.`,
        confidence: 0.79,
      });
      suggestions.push({
        label: 'Ship Next Increment',
        prompt: `Summarize the diff in 3 bullets and move straight to the next highest-leverage step.`,
        confidence: 0.75,
      });
    } else {
      suggestions.push(
        {
          label: 'Start Focused Audit',
          prompt: `Inspect the current workspace for the highest-impact reliability or UX win and fix it cleanly.`,
          confidence: 0.8,
        },
        {
          label: 'Spin Up Overnight Loop',
          prompt: `Set up a focused overnight Dream loop on our current project with clear verification criteria.`,
          confidence: 0.76,
        }
      );
    }

    return {
      taskId: targetTask?.id || null,
      taskTitle: targetTask?.title || 'Workspace',
      mode: this.state.mode,
      suggestions,
    };
  }

  async runAutopilotStep(taskId, { customPrompt = '' } = {}) {
    this._rolloverDailyCounter();
    if (!this.state.enabled || this.state.mode !== 'autopilot') {
      throw twinError('Enable Autopilot mode in Loops → Autopilot before running a twin turn.', 'TWIN_NOT_AUTOPILOT', 400);
    }
    if (this.state.turnsUsedToday >= this.state.maxAutopilotTurns) {
      throw twinError(`Autopilot turn cap reached (${this.state.maxAutopilotTurns} turns). Increase or reset the cap to continue.`, 'TWIN_CAP_REACHED', 429);
    }
    if (!taskId) throw twinError('Provide a taskId for the autopilot step.');
    const task = this.runtime.getTask(taskId);
    if (!allowsMemoryContext(task, this.runtime.getPrivacy?.()?.settings)) {
      throw twinError('Twin turns are disabled for Clean Slate and Ephemeral sessions. Use ordinary Autopilot to continue without the persona.', 'TWIN_CONTEXT_DISABLED', 403);
    }

    if (task.pendingQuestion || task.pendingApproval) throw twinError('Answer the pending request before running a Twin turn.', 'TWIN_NEEDS_OWNER', 409);
    let prompt = String(customPrompt || '').trim();
    if (!prompt) {
      const { suggestions } = await this.suggestNextPrompts(task.id);
      if (suggestions[0]?.autoEligible !== true) throw twinError('Choose a response before running a Twin turn.', 'TWIN_NEEDS_OWNER', 409);
      prompt = suggestions[0].prompt;
    }

    const twinTaggedPrompt = `[Overseer Twin · Bounded Autopilot Turn ${this.state.turnsUsedToday + 1}/${this.state.maxAutopilotTurns}]\n${prompt}`;
    await this.runtime.addMessage(task.id, twinTaggedPrompt, undefined, undefined, { fromAutopilot: true });
    this.state.turnsUsedToday += 1;
    this.state.recentActions = [
      ...(this.state.recentActions || []).slice(-19),
      {
        taskId: task.id,
        taskTitle: task.title || task.id,
        prompt: prompt.slice(0, 220),
        at: new Date().toISOString(),
      },
    ];
    await this._persist();

    // Kick off execution in background just like a normal user message
    this.runtime.run(task.id).catch(() => {});
    return {
      sent: true,
      taskId: task.id,
      prompt,
      turnsUsedToday: this.state.turnsUsedToday,
      maxAutopilotTurns: this.state.maxAutopilotTurns,
    };
  }
}
