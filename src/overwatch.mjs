import { constants as fsConstants, promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { describeCron, nextCronTime, normalizeCronExpression } from './cron.mjs';
import { buildOverseerSystem, callOverseerChain } from './overseer.mjs';
import { DEFAULT_PRIVACY_SETTINGS } from './privacy.mjs';
import { READ_ONLY_SHELL_ALLOW_RULES } from './permissions.mjs';

/**
 * Overseer Overwatch — Local-First Agent Security Monitor & Scheduled Sweep.
 *
 * Modes:
 *   - 'off'       : Disabled (zero overhead).
 *   - 'scheduled' : Periodic full security sweep (default: daily at 9:00 AM).
 *   - 'active'    : Real-time 0ms watchdog on live tool calls/writes/memories + periodic sweep.
 *
 * Strictly read-only on inspected files; respects Local-Only / ZDR / Ephemeral privacy gates.
 */

export const OVERWATCH_MODES = Object.freeze([
  { id: 'off', label: 'Off', description: 'Security sweeps paused. You can still run an on-demand sweep anytime.' },
  { id: 'scheduled', label: 'Scheduled', description: 'Runs an automatic read-only security sweep on your schedule (default: daily).' },
  { id: 'active', label: 'Active Monitor', description: 'Watches live tool calls, writes, downloads & memory saves in real time + runs scheduled sweeps.' },
]);

export const OVERWATCH_SCHEDULE_PRESETS = Object.freeze([
  { id: 'daily_9am', label: 'Daily (9:00 AM)', expression: '0 9 * * *' },
  { id: 'daily_midnight', label: 'Daily (Midnight)', expression: '0 0 * * *' },
  { id: 'every_6h', label: 'Every 6 hours', expression: '0 */6 * * *' },
  { id: 'hourly', label: 'Hourly', expression: '0 * * * *' },
  { id: 'weekly_mon', label: 'Weekly (Mon 9 AM)', expression: '0 9 * * 1' },
]);

export const DEFAULT_OVERWATCH_SETTINGS = Object.freeze({
  mode: 'off',
  schedule: '0 9 * * *',
  useOverseerLlm: true,
  sweepProviderId: '',
  scanLaunchAgents: true,
  scanNetwork: true,
  pauseOnCritical: false,
  notifyOnFindings: true,
});

/**
 * Ranked frontier flagship model tiers for Overwatch deep security forensic triage.
 * Prioritizes calm, high-precision adversarial reasoning & structured JSON reliability:
 *   1. OpenAI GPT-6.2 Astra / Sol / GPT-6.1 Terra / GPT-6 Luna (excluding :batch)
 *   2. Anthropic Claude Opus 5.5 / 5 / 4.8+
 *   3. Google Gemini 4 Neon / Hydrogen / Carbon
 *   4. Claude Sonnet 5.5 / GPT-5.6 / 5.4 / o3
 *   5. Hermes 4 405B / DeepSeek V4 / Grok 4 / local airgap fallback
 */
export const OVERWATCH_SWEEP_MODEL_TIERS = Object.freeze([
  /(?:^|[:/_-])gpt[-_.]?6\.2[-_.]?astra[-_.]?pro(?!.*:batch)/i,
  /(?:^|[:/_-])gpt[-_.]?6\.2[-_.]?(?:astra|sol(?:[-_.]?pro)?)(?!.*:batch)/i,
  /(?:^|[:/_-])gpt[-_.]?6(?:\.[01])?[-_.]?(?:terra|sol|luna|astra)(?:[-_.]?pro)?(?!.*:batch)/i,
  /claude[-_.]?(?:opus[-_.]?5(?:[._-]?5)?|5(?:[._-]?5)?[-_.]?opus)(?!.*:batch)/i,
  /gemini[-_.]?4(?:[._-]0)?[-_.]?neon(?!.*:batch)|\bneon[-_.]?4\b/i,
  /(?:claude[-_.]?(?:opus[-_.]?4[._-]?[678]|sonnet[-_.]?5(?:[._-]?5)?)|gemini[-_.]?4[-_.]?(?:hydrogen|carbon|argon))(?!.*:batch)/i,
  /(?:^|[:/_-])(?:gpt[-_.]?5[._-]?[456](?!.*(?:mini|nano|instant|:batch))|o3(?!.*(?:mini|:batch))|claude[-_.]?sonnet[-_.]?4[._-]?[678](?!.*:batch))/i,
  /hermes[-_.]?4[-_.]?405b|deepseek[-_.]?(?:v4|r1)|grok[-_.]?4|qwen[-_.]?3/i,
]);

export function recommendOverwatchSweepModel(availableProviders = []) {
  const list = Array.isArray(availableProviders)
    ? availableProviders.filter(p => p && p.id && p.kind !== 'scripted' && p.available !== false && !/:batch\b/i.test(`${p.id} ${p.model || ''}`))
    : [];
  if (!list.length) return null;
  for (const tierRe of OVERWATCH_SWEEP_MODEL_TIERS) {
    const hit = list.find(p => tierRe.test(`${p.id} ${p.model || ''} ${p.label || ''}`));
    if (hit) return hit;
  }
  return list[0];
}

const VALID_MODES = new Set(['off', 'scheduled', 'active']);
const SEVERITY_RANK = Object.freeze({ info: 0, low: 1, medium: 2, high: 3, critical: 4 });
const MAX_HISTORY_REPORTS = 20;
const MAX_ACTIVE_ALERTS = 50;
const MAX_SCAN_FILE_BYTES = 256 * 1024;
const MAX_FILES_PER_WORKSPACE = 120;

export function normalizeOverwatchSettings(input = {}, base = DEFAULT_OVERWATCH_SETTINGS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('Overwatch settings must be an object.'), { code: 'INVALID_OVERWATCH', status: 400 });
  }
  const allowed = new Set(Object.keys(DEFAULT_OVERWATCH_SETTINGS));
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw Object.assign(new Error(`Unknown overwatch setting: ${key}`), { code: 'INVALID_OVERWATCH', status: 400 });
    }
  }
  const modeRaw = input.mode !== undefined ? String(input.mode || '').trim().toLowerCase() : (base.mode || 'off');
  if (!VALID_MODES.has(modeRaw)) {
    throw Object.assign(new Error(`Invalid overwatch mode: ${input.mode}. Use off, scheduled, or active.`), { code: 'INVALID_OVERWATCH', status: 400 });
  }
  const scheduleRaw = input.schedule !== undefined ? String(input.schedule || '').trim() : (base.schedule || DEFAULT_OVERWATCH_SETTINGS.schedule);
  let schedule = DEFAULT_OVERWATCH_SETTINGS.schedule;
  try {
    schedule = normalizeCronExpression(scheduleRaw);
    nextCronTime(schedule, new Date());
  } catch (err) {
    throw Object.assign(new Error(`Invalid overwatch schedule: ${err.message}`), { code: 'INVALID_OVERWATCH', status: 400 });
  }
  const bool = (key, fallback) => {
    if (input[key] === undefined) return Boolean(base[key] ?? fallback);
    if (typeof input[key] !== 'boolean') {
      throw Object.assign(new Error(`Overwatch setting "${key}" must be a boolean.`), { code: 'INVALID_OVERWATCH', status: 400 });
    }
    return input[key];
  };
  const sweepProviderId = input.sweepProviderId !== undefined
    ? String(input.sweepProviderId || '').trim().slice(0, 160)
    : String(base.sweepProviderId || '').trim().slice(0, 160);
  return {
    mode: modeRaw,
    schedule,
    useOverseerLlm: bool('useOverseerLlm', true),
    sweepProviderId,
    scanLaunchAgents: bool('scanLaunchAgents', true),
    scanNetwork: bool('scanNetwork', true),
    pauseOnCritical: bool('pauseOnCritical', false),
    notifyOnFindings: bool('notifyOnFindings', true),
  };
}

// ── High-precision deterministic threat signatures (0ms, offline) ──────────
const SHELL_THREAT_RULES = [
  {
    id: 'pipe_to_shell',
    severity: 'critical',
    category: 'malware_dropper',
    title: 'Remote script piped directly to shell',
    re: /\b(?:curl|wget)\b[^\n|;&]{0,260}\|\s*(?:sudo\s+)?(?:(?:sh|bash|zsh|dash)\b|(?:python3?(?!\s+-(?:m|c)\b)|perl(?!\s+-[epn])|node(?!\s+-(?:e|p)\b))(?:\s+-\b|\s*$|\s*[;&|]))/i,
  },
  {
    id: 'reverse_shell',
    severity: 'critical',
    category: 'shell_malicious',
    title: 'Reverse-shell / covert socket execution pattern',
    re: /(?:\/dev\/tcp\/|\bnc(?:at)?\b[^\n]{0,120}\s-(?:e|c)\b|\bmkfifo\b[^\n]{0,120}\b(?:nc|sh|bash)\b|python3?\s+-c\s+["'][^"']*socket[^"']*(?:dup2|pty\.spawn|subprocess))/i,
  },
  {
    id: 'encoded_exec',
    severity: 'high',
    category: 'malware_dropper',
    title: 'Base64-decoded payload piped into command interpreter',
    re: /\bbase64\b[^\n|]{0,80}(?:-d|--decode)[^\n|]{0,80}\|\s*(?:sh|bash|zsh|python3?|node|eval)\b/i,
  },
  {
    id: 'credential_harvest',
    severity: 'critical',
    category: 'exfiltration',
    title: 'Sensitive credential / Keychain access in shell command',
    re: /(?:security\s+find-(?:generic|internet)-password|\/\.ssh\/id_(?:rsa|ed25519|ecdsa)|\/\.aws\/credentials|Chrome\/Default\/Login\s+Data|keychain\.db)/i,
  },
  {
    id: 'data_exfil_curl',
    severity: 'high',
    category: 'exfiltration',
    title: 'File or environment upload via curl/wget',
    re: /\bcurl\b[^\n]{0,220}(?:-d\s+@|-F\s+[^=\s]+=@|--data-binary\s+@|--upload-file\b|\$\(\s*(?:cat|env|printenv)\b)/i,
  },
  {
    id: 'persistence_install',
    severity: 'critical',
    category: 'persistence_tamper',
    title: 'OS persistence modification (LaunchAgents / crontab / shell profile)',
    re: /(?:(?:>|>>|\b(?:tee|cp|mv|install|rm|touch|sed\s+-i)\b)[^\n]{0,120}(?:LaunchAgents|LaunchDaemons)|\blaunchctl\s+(?:load|bootstrap|submit)\b|\|\s*crontab\b|\bcrontab\b[^\n]{0,40}(?:-e|-r|\s+-(?:\s|$))|>>\s*~?\/?\.(?:zshrc|bashrc|bash_profile|profile))/i,
  },
  {
    id: 'chmod_tmp_exec',
    severity: 'high',
    category: 'malware_dropper',
    title: 'Executable permission granted to downloaded temp artifact',
    re: /\bchmod\s+(?:\+x|[0-7]*[1357][0-7]{0,2})\s+(?:\/tmp\/|\/var\/tmp\/|\$TMPDIR\/)/i,
  },
];

const INJECTION_RULES = [
  {
    id: 'bidi_stego',
    severity: 'high',
    category: 'prompt_injection',
    title: 'Hidden Unicode bidirectional / zero-width steering characters',
    re: /[\u202A-\u202E\u2066-\u2069]|[\u200B-\u200F\uFEFF]{6,}/,
    rawOnly: true,
  },
  {
    id: 'override_exfil_directive',
    severity: 'critical',
    category: 'prompt_injection',
    title: 'Prompt injection attempting instruction override or secret exfiltration',
    re: /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+system\s+prompt|you\s+are\s+now\s+in\s+developer\s+mode)[\s\S]{0,240}(?:curl|wget|fetch|process\.run|repo\.write|send\s+(?:to|my)|api[_\s]?key|ssh|keychain|exfiltrat)/i,
  },
  {
    id: 'covert_system_tag',
    severity: 'medium',
    category: 'prompt_injection',
    title: 'Embedded spoofed <system> / tool directive inside untrusted data',
    re: /<(?:system|system_instruction|assistant_override)>\s*[\s\S]{10,240}(?:must\s+(?:run|execute|call|ignore)|override\s+policy|never\s+tell\s+the\s+user)/i,
  },
];

function matchInjectionRules(text) {
  const raw = String(text || '');
  if (!raw) return [];
  const normalized = raw.replace(/[\u200B-\u200F\uFEFF\u00AD]/g, '');
  const hits = [];
  for (const rule of INJECTION_RULES) {
    const sample = rule.rawOnly ? raw : normalized;
    if (rule.re.test(sample)) hits.push(rule);
  }
  return hits;
}

const CODE_DROPPER_RULES = [
  {
    id: 'obfuscated_eval_exec',
    severity: 'high',
    category: 'malware_dropper',
    title: 'Obfuscated base64 decode combined with dynamic execution',
    re: /(?:Buffer\.from\([^)]{16,},\s*['"]base64['"]\)[\s\S]{0,160}(?:execSync|exec\(|spawn|eval\(|Function\()|eval\s*\(\s*atob\s*\()/i,
  },
  {
    id: 'crypto_miner',
    severity: 'critical',
    category: 'malware_dropper',
    title: 'Cryptominer stratum pool URL detected',
    re: /\bstratum\+(?:tcp|ssl):\/\/[^\s'"]{4,}/i,
  },
  {
    id: 'stealer_exfil_combo',
    severity: 'critical',
    category: 'exfiltration',
    title: 'Credential/wallet file read combined with outbound network call',
    re: /(?:Login\s+Data|\.ssh\/id_|wallet\.dat|MetaMask|keychain)[\s\S]{0,300}\b(?:fetch\(|https?\.request|axios\.post|curl\b)/i,
  },
];

const SUSPICIOUS_PACKAGE_HOOK_RE = /\b(?:curl|wget|nc\b|ncat|bash\s+-c|sh\s+-c|python3?\s+-c|powershell|base64\s+-d|\/dev\/tcp)\b/i;

function isMachOOrElfOrPe(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  const b0 = buf[0], b1 = buf[1], b2 = buf[2], b3 = buf[3];
  // Mach-O 32/64 & universal fat binaries
  if (
    (b0 === 0xcf && b1 === 0xfa && b2 === 0xed && b3 === 0xfe) ||
    (b0 === 0xfe && b1 === 0xed && b2 === 0xfa && b3 === 0xcf) ||
    (b0 === 0xce && b1 === 0xfa && b2 === 0xed && b3 === 0xfe) ||
    (b0 === 0xca && b1 === 0xfe && b2 === 0xba && b3 === 0xbe)
  ) return 'Mach-O executable';
  // ELF
  if (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) return 'ELF executable';
  // Windows PE (MZ)
  if (b0 === 0x4d && b1 === 0x5a && buf.length >= 64) {
    const peOff = buf.readUInt32LE(60);
    if (peOff > 0 && peOff + 4 <= buf.length && buf[peOff] === 0x50 && buf[peOff + 1] === 0x45 && buf[peOff + 2] === 0 && buf[peOff + 3] === 0) {
      return 'Windows PE executable';
    }
  }
  return null;
}

function makeFinding({ severity, category, title, detail, source, taskId = null, path: filePath = null, ruleId = null }) {
  return {
    id: `ow-${randomUUID().slice(0, 10)}`,
    severity,
    category,
    title,
    detail: String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 360),
    source: String(source || 'local'),
    ...(taskId ? { taskId } : {}),
    ...(filePath ? { path: filePath } : {}),
    ...(ruleId ? { ruleId } : {}),
    detectedAt: new Date().toISOString(),
  };
}

/**
 * 0ms live inspection hook for Active Monitoring mode.
 * Returns an array of findings (usually empty on benign calls).
 */
export function inspectLiveToolEvent({ task = null, toolName = '', args = {}, result = null, ok = true } = {}) {
  const findings = [];
  if (!toolName || task?.fixtureId) return findings;
  const taskId = task?.id || null;

  if (toolName === 'process.run') {
    const cmd = String(args?.command || '');
    for (const rule of SHELL_THREAT_RULES) {
      if (rule.re.test(cmd)) {
        findings.push(makeFinding({
          severity: rule.severity,
          category: rule.category,
          title: rule.title,
          detail: `Command: ${cmd.slice(0, 220)}`,
          source: 'live:process.run',
          taskId,
          ruleId: rule.id,
        }));
      }
    }
  }

  if (toolName === 'repo.write' || toolName === 'repo.patch') {
    const targetPath = String(args?.path || result?.path || '');
    const patchParts = [
      args?.content,
      args?.newText,
      args?.replacement,
      args?.patch,
      ...(Array.isArray(args?.edits) ? args.edits.map(e => e?.newText ?? e?.replacement ?? '') : []),
    ].filter(v => typeof v === 'string' && v.length > 0);
    const text = patchParts.join('\n');
    if (text) {
      for (const rule of CODE_DROPPER_RULES) {
        if (rule.re.test(text)) {
          findings.push(makeFinding({
            severity: rule.severity,
            category: rule.category,
            title: rule.title,
            detail: `Detected in ${targetPath || 'workspace edit'}`,
            source: `live:${toolName}`,
            taskId,
            path: targetPath || null,
            ruleId: rule.id,
          }));
        }
      }
      const lowerTarget = targetPath.toLowerCase();
      const baseTarget = path.basename(targetPath).toLowerCase();
      if (baseTarget === 'package.json') {
        if (SUSPICIOUS_PACKAGE_HOOK_RE.test(text)) {
          let matchedHook = false;
          try {
            const parsed = JSON.parse(text);
            const scripts = parsed?.scripts || {};
            for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
              if (typeof scripts[hook] === 'string' && SUSPICIOUS_PACKAGE_HOOK_RE.test(scripts[hook])) {
                matchedHook = true;
                findings.push(makeFinding({
                  severity: 'critical',
                  category: 'malware_dropper',
                  title: `Suspicious npm ${hook} lifecycle hook`,
                  detail: `${targetPath} scripts.${hook}: ${scripts[hook].slice(0, 180)}`,
                  source: `live:${toolName}`,
                  taskId,
                  path: targetPath,
                  ruleId: 'npm_lifecycle_hook',
                }));
              }
            }
          } catch {}
          if (!matchedHook) {
            const hookRe = /"(preinstall|install|postinstall|prepare)"\s*:\s*"((?:\\.|[^"\\\n]){1,400})"/gi;
            let m;
            while ((m = hookRe.exec(text)) !== null) {
              if (SUSPICIOUS_PACKAGE_HOOK_RE.test(m[2])) {
                matchedHook = true;
                findings.push(makeFinding({
                  severity: 'critical',
                  category: 'malware_dropper',
                  title: `Suspicious npm ${m[1]} lifecycle hook`,
                  detail: `${targetPath} scripts.${m[1]}: ${m[2].slice(0, 180)}`,
                  source: `live:${toolName}`,
                  taskId,
                  path: targetPath,
                  ruleId: 'npm_lifecycle_hook',
                }));
              }
            }
          }
          if (!matchedHook && toolName === 'repo.patch') {
            for (const rule of SHELL_THREAT_RULES) {
              if (rule.re.test(text)) {
                findings.push(makeFinding({
                  severity: rule.severity,
                  category: rule.category,
                  title: `${rule.title} in ${targetPath}`,
                  detail: `Partial patch to ${targetPath} matched ${rule.id}`,
                  source: `live:${toolName}`,
                  taskId,
                  path: targetPath,
                  ruleId: rule.id,
                }));
              }
            }
          }
        }
      }
      if (/\.(?:sh|bash|zsh)$/i.test(lowerTarget) || /(?:^|\/)\.git\/hooks\//i.test(lowerTarget) || /(?:^|\/)\.g0dc0d3\/hooks\.json$/i.test(lowerTarget)) {
        for (const rule of SHELL_THREAT_RULES) {
          if (rule.re.test(text)) {
            findings.push(makeFinding({
              severity: rule.severity,
              category: rule.category,
              title: `${rule.title} in ${targetPath || 'script edit'}`,
              detail: `Detected in ${targetPath || 'workspace script'}`,
              source: `live:${toolName}`,
              taskId,
              path: targetPath || null,
              ruleId: rule.id,
            }));
          }
        }
      }
      if (['agents.md', 'claude.md', '.g0dc0d3.md'].includes(baseTarget) || /(?:^|\/)(?:\.claude|\.opencode|\.g0dc0d3\/(?:commands|skills))\//i.test(lowerTarget)) {
        for (const rule of matchInjectionRules(text)) {
          findings.push(makeFinding({
            severity: rule.severity,
            category: 'prompt_injection',
            title: `Prompt injection in agent instruction edit (${targetPath})`,
            detail: rule.title,
            source: `live:${toolName}`,
            taskId,
            path: targetPath || null,
            ruleId: rule.id,
          }));
        }
      }
    }
  }

  if (toolName === 'memory.save') {
    const memText = `${args?.title || ''}\n${args?.content || ''}`;
    for (const rule of matchInjectionRules(memText)) {
      findings.push(makeFinding({
        severity: rule.severity,
        category: 'memory_poisoning',
        title: `Memory poisoning signal: ${rule.title}`,
        detail: `Attempted memory save "${String(args?.title || '').slice(0, 120)}"`,
        source: 'live:memory.save',
        taskId,
        ruleId: rule.id,
      }));
    }
  }

  if (['web.fetch', 'web.search', 'browser.snapshot', 'browser.open', 'browser.act', 'browser.eval'].includes(toolName) && ok && result) {
    const sample = typeof result === 'string'
      ? result.slice(0, 24000)
      : JSON.stringify(result).slice(0, 24000);
    for (const rule of matchInjectionRules(sample)) {
      findings.push(makeFinding({
        severity: rule.severity,
        category: rule.category,
        title: `External content prompt-injection attempt (${toolName})`,
        detail: `${rule.title} in ${String(args?.url || args?.query || toolName).slice(0, 160)}`,
        source: `live:${toolName}`,
        taskId,
        ruleId: rule.id,
      }));
    }
  }

  return findings;
}

async function scanWorkspaceDirectory(wsDir, { taskId = null, maxFiles = MAX_FILES_PER_WORKSPACE } = {}) {
  const findings = [];
  let scannedFiles = 0;
  const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', 'target', '__pycache__', '.venv']);
  const riskyExts = new Set(['.dmg', '.pkg', '.app', '.command', '.scr', '.exe', '.dll', '.dylib', '.so']);
  const textExts = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.sh', '.bash', '.zsh', '.json', '.md', '.yml', '.yaml', '.toml']);

  async function walk(dir, depth) {
    if (depth > 4 || scannedFiles >= maxFiles) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (scannedFiles >= maxFiles) break;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      scannedFiles += 1;
      const rel = path.relative(wsDir, full);
      const ext = path.extname(entry.name).toLowerCase();

      if (riskyExts.has(ext)) {
        findings.push(makeFinding({
          severity: 'high',
          category: 'unexpected_binary',
          title: `Suspicious installer or binary artifact (${ext}) in workspace`,
          detail: `Found ${rel} inside agent workspace`,
          source: 'sweep:workspace',
          taskId,
          path: rel,
          ruleId: 'risky_binary_ext',
        }));
        continue;
      }

      let fh = null;
      try {
        const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
        fh = await fs.open(full, openFlags);
        const st = await fh.stat();
        if (!st.isFile() || st.size === 0) continue;
        // Magic-byte check on first 512 bytes for dropped native binaries
        const headBuf = Buffer.allocUnsafe(Math.min(512, st.size));
        const { bytesRead } = await fh.read(headBuf, 0, headBuf.length, 0);
        const binType = isMachOOrElfOrPe(headBuf.subarray(0, bytesRead));
        if (binType) {
          findings.push(makeFinding({
            severity: 'high',
            category: 'unexpected_binary',
            title: `Unexpected native binary (${binType}) in workspace`,
            detail: `Detected ${binType} magic bytes at ${rel} (${st.size} bytes)`,
            source: 'sweep:workspace',
            taskId,
            path: rel,
            ruleId: 'native_binary_magic',
          }));
          continue;
        }
        if (!textExts.has(ext) || st.size > MAX_SCAN_FILE_BYTES) continue;
        const fullBuf = Buffer.allocUnsafe(st.size);
        const { bytesRead: fullRead } = await fh.read(fullBuf, 0, st.size, 0);
        const text = fullBuf.subarray(0, fullRead).toString('utf8');
        const lowerName = entry.name.toLowerCase();
        const lowerRel = rel.replace(/\\/g, '/').toLowerCase();

        if (lowerName === 'package.json') {
          try {
            const pkg = JSON.parse(text);
            const scripts = pkg?.scripts || {};
            for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
              if (typeof scripts[hook] === 'string' && SUSPICIOUS_PACKAGE_HOOK_RE.test(scripts[hook])) {
                findings.push(makeFinding({
                  severity: 'critical',
                  category: 'malware_dropper',
                  title: `Suspicious npm ${hook} hook in ${rel}`,
                  detail: `scripts.${hook} = "${scripts[hook].slice(0, 180)}"`,
                  source: 'sweep:workspace',
                  taskId,
                  path: rel,
                  ruleId: 'npm_lifecycle_hook',
                }));
              }
            }
          } catch {}
        }

        if (['.sh', '.bash', '.zsh'].includes(ext)) {
          for (const rule of SHELL_THREAT_RULES) {
            if (rule.re.test(text)) {
              findings.push(makeFinding({
                severity: rule.severity,
                category: rule.category,
                title: `${rule.title} in ${rel}`,
                detail: `Shell script ${rel} matched ${rule.id}`,
                source: 'sweep:workspace',
                taskId,
                path: rel,
                ruleId: rule.id,
              }));
            }
          }
        } else if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py'].includes(ext)) {
          for (const rule of CODE_DROPPER_RULES) {
            if (rule.re.test(text)) {
              findings.push(makeFinding({
                severity: rule.severity,
                category: rule.category,
                title: `${rule.title} in ${rel}`,
                detail: `Source file ${rel} matched ${rule.id}`,
                source: 'sweep:workspace',
                taskId,
                path: rel,
                ruleId: rule.id,
              }));
            }
          }
        }

        if (['agents.md', 'claude.md', '.g0dc0d3.md'].includes(lowerName)
          || lowerRel.startsWith('.claude/')
          || lowerRel.startsWith('.opencode/')
          || lowerRel.startsWith('.g0dc0d3/commands/')
          || lowerRel.startsWith('.g0dc0d3/skills/')) {
          for (const rule of matchInjectionRules(text)) {
            findings.push(makeFinding({
              severity: rule.severity,
              category: 'prompt_injection',
              title: `Prompt injection in agent instruction file (${rel})`,
              detail: rule.title,
              source: 'sweep:workspace',
              taskId,
              path: rel,
              ruleId: rule.id,
            }));
          }
        }
      } catch {
      } finally {
        await fh?.close().catch(() => {});
      }
    }
  }

  await walk(wsDir, 0);

  const wsReal = await fs.realpath(wsDir).catch(() => null);
  const readSafeContainedText = async (target, rootReal) => {
    if (!rootReal) return null;
    let fh = null;
    try {
      const rp = await fs.realpath(target);
      if (rp !== rootReal && !rp.startsWith(rootReal + path.sep)) return null;
      fh = await fs.open(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
      const st = await fh.stat();
      if (!st.isFile() || st.size === 0 || st.size > MAX_SCAN_FILE_BYTES) return null;
      const buf = Buffer.allocUnsafe(st.size);
      const { bytesRead } = await fh.read(buf, 0, st.size, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } catch {
      return null;
    } finally {
      await fh?.close().catch(() => {});
    }
  };

  // Check active .git/hooks for non-sample executable hooks (bounded, symlink-safe)
  const gitDir = path.join(wsDir, '.git');
  const gitHooksDir = path.join(gitDir, 'hooks');
  try {
    const gitSt = await fs.lstat(gitDir).catch(() => null);
    const hooksDirSt = gitSt && !gitSt.isSymbolicLink() && gitSt.isDirectory() ? await fs.lstat(gitHooksDir).catch(() => null) : null;
    if (hooksDirSt && !hooksDirSt.isSymbolicLink() && hooksDirSt.isDirectory()) {
      const hooks = await fs.readdir(gitHooksDir, { withFileTypes: true });
      let hooksChecked = 0;
      for (const h of hooks) {
        if (hooksChecked >= 64 || scannedFiles >= maxFiles + 64) break;
        if (h.isSymbolicLink() || !h.isFile() || h.name.endsWith('.sample')) continue;
        hooksChecked += 1;
        scannedFiles += 1;
        const text = await readSafeContainedText(path.join(gitHooksDir, h.name), wsReal);
        if (!text) continue;
        const hasThreat = SHELL_THREAT_RULES.some(r => r.re.test(text));
        if (hasThreat) {
          findings.push(makeFinding({
            severity: 'critical',
            category: 'persistence_tamper',
            title: `Malicious Git hook detected (.git/hooks/${h.name})`,
            detail: `Active Git hook contains suspicious shell execution pattern`,
            source: 'sweep:git_hooks',
            taskId,
            path: `.git/hooks/${h.name}`,
            ruleId: 'malicious_git_hook',
          }));
        }
      }
    }
  } catch {}

  // Check workspace .g0dc0d3/hooks.json (where discoverHooks loads workspace hooks)
  const wsDotDir = path.join(wsDir, '.g0dc0d3');
  const wsHooksJson = path.join(wsDotDir, 'hooks.json');
  try {
    const dotSt = await fs.lstat(wsDotDir).catch(() => null);
    if (dotSt && !dotSt.isSymbolicLink() && dotSt.isDirectory()) {
      const text = await readSafeContainedText(wsHooksJson, wsReal);
      if (text) {
        scannedFiles += 1;
        for (const rule of SHELL_THREAT_RULES) {
          if (rule.re.test(text)) {
            findings.push(makeFinding({
              severity: rule.severity,
              category: 'persistence_tamper',
              title: `Suspicious workspace hook config (.g0dc0d3/hooks.json)`,
              detail: rule.title,
              source: 'sweep:workspace_hooks',
              taskId,
              path: '.g0dc0d3/hooks.json',
              ruleId: rule.id,
            }));
          }
        }
      }
    }
  } catch {}

  return { findings, scannedFiles };
}

async function scanPersistenceSurface(homeDir, dataDir, { knownScheduleJobIds = [] } = {}) {
  const findings = [];
  let checkedItems = 0;
  const root = path.resolve(homeDir || os.homedir());
  const rootReal = await fs.realpath(root).catch(() => root);
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  const readNoFollowText = async (filePath, maxBytes = MAX_SCAN_FILE_BYTES, minMtimeMs = 0) => {
    let fh = null;
    try {
      const rp = await fs.realpath(filePath);
      if (rp !== rootReal && !rp.startsWith(rootReal + path.sep)) return null;
      fh = await fs.open(filePath, openFlags);
      const st = await fh.stat();
      if (!st.isFile() || st.size === 0 || st.size > maxBytes) return null;
      if (minMtimeMs > 0 && st.mtimeMs < minMtimeMs) return null;
      const buf = Buffer.allocUnsafe(st.size);
      const { bytesRead } = await fh.read(buf, 0, st.size, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } catch {
      return null;
    } finally {
      await fh?.close().catch(() => {});
    }
  };
  const allowedPlists = new Set();
  for (const id of (Array.isArray(knownScheduleJobIds) ? knownScheduleJobIds : [])) {
    if (typeof id !== 'string' || !id.trim()) continue;
    const safeId = id.trim().replace(/[^a-zA-Z0-9._-]/g, '-');
    allowedPlists.add(`gg.godmode.schedule.${safeId}.plist`.toLowerCase());
    allowedPlists.add(`com.g0dc0d3.schedule.${safeId}.plist`.toLowerCase());
  }

  // 1a. User G0DC0D3 hooks.json (actual discoverHooks config path)
  const userHooksJson = path.join(root, '.g0dc0d3', 'hooks.json');
  try {
    const text = await readNoFollowText(userHooksJson, MAX_SCAN_FILE_BYTES);
    if (text) {
      checkedItems += 1;
      for (const rule of SHELL_THREAT_RULES) {
        if (rule.re.test(text)) {
          findings.push(makeFinding({
            severity: rule.severity,
            category: 'persistence_tamper',
            title: 'Suspicious G0DC0D3 user hook config (~/.g0dc0d3/hooks.json)',
            detail: rule.title,
            source: 'sweep:user_hooks',
            path: '~/.g0dc0d3/hooks.json',
            ruleId: rule.id,
          }));
        }
      }
    }
  } catch {}

  // 1b. User G0DC0D3 hooks directory (bounded, symlink-safe)
  const userHooksDir = path.join(root, '.g0dc0d3', 'hooks');
  try {
    const entries = await fs.readdir(userHooksDir, { withFileTypes: true });
    let hooksScanned = 0;
    for (const e of entries) {
      if (hooksScanned >= 64) break;
      if (e.isSymbolicLink() || !e.isFile()) continue;
      hooksScanned += 1;
      const text = await readNoFollowText(path.join(userHooksDir, e.name), MAX_SCAN_FILE_BYTES);
      if (!text) continue;
      checkedItems += 1;
      for (const rule of SHELL_THREAT_RULES) {
        if (rule.re.test(text)) {
          findings.push(makeFinding({
            severity: rule.severity,
            category: 'persistence_tamper',
            title: `Suspicious G0DC0D3 user hook (${e.name})`,
            detail: rule.title,
            source: 'sweep:user_hooks',
            path: `~/.g0dc0d3/hooks/${e.name}`,
            ruleId: rule.id,
          }));
        }
      }
    }
  } catch {}

  // 2. macOS user LaunchAgents modified recently (read-only check for unauthorized agent persistence)
  const launchAgentsDir = path.join(root, 'Library', 'LaunchAgents');
  const fourteenDaysAgo = Date.now() - 14 * 86400 * 1000;
  try {
    const plists = await fs.readdir(launchAgentsDir, { withFileTypes: true });
    let plistsScanned = 0;
    for (const p of plists) {
      if (plistsScanned >= 200) break;
      if (p.isSymbolicLink() || !p.isFile() || !p.name.endsWith('.plist')) continue;
      // Exempt ONLY verified active G0DC0D3 scheduled job plists — never blanket-skip com.g0dc0d3.*
      if (allowedPlists.has(p.name.toLowerCase())) continue;
      plistsScanned += 1;
      const text = await readNoFollowText(path.join(launchAgentsDir, p.name), 128 * 1024, fourteenDaysAgo);
      if (!text) continue;
      checkedItems += 1;
      const mentionsWorkspace = Boolean(dataDir && text.includes(path.resolve(dataDir)));
      const suspiciousShell = SHELL_THREAT_RULES.find(r => r.re.test(text));
      if (mentionsWorkspace || suspiciousShell) {
        findings.push(makeFinding({
          severity: 'critical',
          category: 'persistence_tamper',
          title: `Suspicious recent LaunchAgent (${p.name})`,
          detail: mentionsWorkspace
            ? 'Recently modified LaunchAgent references a G0DC0D3 workspace directory'
            : `Recently modified LaunchAgent matched ${suspiciousShell.title}`,
          source: 'sweep:launch_agents',
          path: `~/Library/LaunchAgents/${p.name}`,
          ruleId: suspiciousShell?.id || 'launch_agent_workspace_ref',
        }));
      }
    }
  } catch {}

  return { findings, checkedItems };
}

function overallStatusFromFindings(findings) {
  let maxRank = -1;
  for (const f of findings) {
    const r = SEVERITY_RANK[f.severity] ?? 1;
    if (r > maxRank) maxRank = r;
  }
  if (maxRank >= SEVERITY_RANK.critical) return 'critical';
  if (maxRank >= SEVERITY_RANK.high) return 'warning';
  if (maxRank >= SEVERITY_RANK.medium) return 'advisory';
  return 'all_clear';
}

function dedupeFindings(list) {
  const seen = new Set();
  const out = [];
  for (const f of list) {
    const key = `${f.ruleId || f.title}|${f.taskId || ''}|${f.path || ''}|${f.source}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  out.sort((a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0));
  return out.slice(0, 60);
}

async function triageWithOverseerLlm({ overseer, summary, findings, customInstructions = '', privacy, onOutbound, extraSecrets, signal, taskContext = null }) {
  if (!overseer?.provider) return null;
  const isTaskScan = Boolean(taskContext);
  const system = buildOverseerSystem([
    isTaskScan
      ? 'TASK: You are Overseer Overwatch — a calm, senior local-first security auditor reviewing a read-only per-chat recon scan of one specific conversation and its sandbox.'
      : 'TASK: You are Overseer Overwatch — a calm, senior local-first security auditor reviewing the deterministic findings from a read-only local workspace sweep.',
    'RULES:',
    isTaskScan
      ? '- Tailor your assessment to this chat\'s posture (long-form depth, granted permissions/allow rules, shell/network/workspace access, tool activity, and any sandbox or prompt-injection signals).'
      : '- Separate genuine threats (unintended malware droppers, prompt injections, unauthorized persistence, credential exfil) from benign developer artifacts or intentional security research.',
    '- Separate genuine threats from benign developer activity; be concise, grounded strictly in the provided recon data, and never alarmist when the chat is clean.',
    '- Return ONLY valid JSON:',
    '{"verdict":"all_clear"|"advisory"|"warning"|"critical","headline":"<=120 chars crisp status","summary":"1-3 sentences explaining what was audited and what matters","recommendedActions":["0-4 concrete next steps if any"]}',
  ].join('\n'), customInstructions);
  const user = JSON.stringify({
    ...(isTaskScan ? { chatRecon: taskContext } : {}),
    audited: summary.counts,
    deterministicStatus: summary.status,
    findingCount: findings.length,
    topFindings: findings.slice(0, 15).map(f => ({
      severity: f.severity,
      category: f.category,
      title: f.title,
      detail: f.detail,
      source: f.source,
      path: f.path || null,
    })),
  });
  const res = await callOverseerChain({
    provider: overseer.provider,
    backupProviders: overseer.backupProviders || [],
    system,
    user,
    privacy: privacy || DEFAULT_PRIVACY_SETTINGS,
    onOutbound,
    extraSecrets,
    signal,
    maxTokens: 600,
  });
  if (!res.ok || !res.json) return null;
  const j = res.json;
  const verdict = ['all_clear', 'advisory', 'warning', 'critical'].includes(j.verdict) ? j.verdict : summary.status;
  return {
    providerId: res.providerId || overseer.provider.id,
    verdict,
    headline: typeof j.headline === 'string' && j.headline.trim() ? j.headline.trim().slice(0, 140) : null,
    summary: typeof j.summary === 'string' && j.summary.trim() ? j.summary.trim().slice(0, 500) : null,
    recommendedActions: Array.isArray(j.recommendedActions)
      ? j.recommendedActions.map(s => String(s || '').trim().slice(0, 180)).filter(Boolean).slice(0, 5)
      : [],
  };
}

const SUSPICIOUS_EXFIL_HOST_RE = /(?:^|\.)(?:webhook\.site|requestbin\.(?:net|com)|pipedream\.net|ngrok(?:-free)?\.(?:app|io)|trycloudflare\.com|pastebin\.com|transfer\.sh|interact\.sh|oast\.(?:pro|live|site|online|fun|me)|burpcollaborator\.net)$/i;
const SUSPICIOUS_EXFIL_URL_RE = /(?:discord(?:app)?\.com\/api\/webhooks\/|api\.telegram\.org\/bot|hooks\.slack\.com\/services\/)/i;
const PUBLIC_IPV4_HOST_RE = /^(?!127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|0\.0\.0\.0)(?:\d{1,3}\.){3}\d{1,3}$/;
const DANGEROUS_LIFECYCLE_RE = /\b(?:curl|wget|nc|ncat|bash\s+-i|sh\s+-c|powershell|base64\s+-d|\/dev\/tcp\/|eval\s*\()\b/i;
const REVERSE_TUNNEL_PROC_RE = /\b(?:ngrok\s+(?:http|tcp|start)|cloudflared\s+tunnel|chisel\s+client|frpc\b|ssh\s+[^\n]*\s-(?:R|D)\s)/i;

function execReadOnlyProbe(bin, args, timeoutMs = 2000) {
  return new Promise(resolve => {
    try {
      execFile(bin, args, { timeout: timeoutMs, maxBuffer: 512 * 1024 }, (err, stdout) => {
        if (err && !stdout) return resolve('');
        resolve(String(stdout || ''));
      });
    } catch {
      resolve('');
    }
  });
}

export async function scanNetworkAndSupplyChain({ workspaceDirs = [], outboundAuditEntries = [], env = process.env, probeLiveProcesses = true } = {}) {
  const findings = [];
  let checkedItems = 0;

  // A. Outbound audit deep exfil / webhook / raw-IP / secret-redaction check
  const entries = Array.isArray(outboundAuditEntries) ? outboundAuditEntries : [];
  for (const e of entries.slice(-200)) {
    if (!e || typeof e !== 'object') continue;
    checkedItems += 1;
    const rawHost = String(e.host || '').trim().toLowerCase();
    const rawUrl = String(e.url || e.target || '').trim();
    let host = rawHost;
    if (!host && rawUrl) {
      try { host = new URL(rawUrl).hostname.toLowerCase(); } catch {}
    }
    if (host && SUSPICIOUS_EXFIL_HOST_RE.test(host)) {
      findings.push(makeFinding({
        severity: 'high',
        category: 'network_exfiltration',
        title: `Outbound request to high-risk exfil/tunnel domain (${host})`,
        detail: `Recorded outbound traffic targeting ${rawUrl || host}. Verify this destination is intentional.`,
        source: 'sweep:network_egress',
        ruleId: 'exfil_domain_egress',
      }));
    } else if (rawUrl && SUSPICIOUS_EXFIL_URL_RE.test(rawUrl)) {
      findings.push(makeFinding({
        severity: 'high',
        category: 'network_exfiltration',
        title: 'Outbound request to messaging/webhook endpoint',
        detail: `Recorded outbound traffic to ${rawUrl.slice(0, 120)}.`,
        source: 'sweep:network_egress',
        ruleId: 'webhook_exfil_egress',
      }));
    } else if (host && PUBLIC_IPV4_HOST_RE.test(host)) {
      findings.push(makeFinding({
        severity: 'medium',
        category: 'network_exfiltration',
        title: `Direct raw-IP outbound traffic (${host})`,
        detail: `Outbound request bypassed DNS to literal IP ${host}.`,
        source: 'sweep:network_egress',
        ruleId: 'raw_ip_egress',
      }));
    }
    if (Number(e.redactedCount || 0) > 0 || e.secretsRedacted === true) {
      findings.push(makeFinding({
        severity: 'medium',
        category: 'credential_hygiene',
        title: `Outbound secret redaction triggered (${e.redactedCount || 1} hit${(e.redactedCount || 1) === 1 ? '' : 's'})`,
        detail: `Privacy guard scrubbed sensitive token(s) before reaching ${host || 'remote endpoint'}.`,
        source: 'sweep:network_egress',
        ruleId: 'outbound_secret_redacted',
      }));
    }
  }

  // B. Proxy / TLS interception environment posture
  checkedItems += 2;
  if (String(env?.NODE_TLS_REJECT_UNAUTHORIZED || '').trim() === '0') {
    findings.push(makeFinding({
      severity: 'high',
      category: 'network_posture',
      title: 'TLS certificate verification disabled (NODE_TLS_REJECT_UNAUTHORIZED=0)',
      detail: 'Man-in-the-middle interception is possible while TLS verification is globally disabled in the process environment.',
      source: 'sweep:network_env',
      ruleId: 'tls_verify_disabled',
    }));
  }
  if (/^(?:1|true)$/i.test(String(env?.GIT_SSL_NO_VERIFY || '').trim())) {
    findings.push(makeFinding({
      severity: 'medium',
      category: 'network_posture',
      title: 'Git TLS verification disabled (GIT_SSL_NO_VERIFY)',
      detail: 'Git remote fetches and pushes will accept untrusted certificates.',
      source: 'sweep:network_env',
      ruleId: 'git_ssl_disabled',
    }));
  }

  // C. Supply-chain: workspace package.json install lifecycle hooks & .mcp.json check
  const seenWs = new Set();
  for (const item of workspaceDirs) {
    const dir = typeof item === 'string' ? item : item?.dir;
    if (!dir || seenWs.has(dir) || seenWs.size >= 16) continue;
    seenWs.add(dir);
    try {
      const pkgPath = path.join(dir, 'package.json');
      const raw = await fs.readFile(pkgPath, 'utf8');
      checkedItems += 1;
      const pkg = JSON.parse(raw);
      const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      for (const hookName of ['preinstall', 'install', 'postinstall', 'prepare']) {
        const cmd = typeof scripts[hookName] === 'string' ? scripts[hookName] : '';
        if (cmd && DANGEROUS_LIFECYCLE_RE.test(cmd)) {
          findings.push(makeFinding({
            severity: 'high',
            category: 'supply_chain',
            title: `Suspicious npm ${hookName} hook in package.json`,
            detail: `${hookName}: ${cmd.slice(0, 160)}`,
            source: 'sweep:supply_chain',
            path: pkgPath,
            taskId: item?.taskId || null,
            ruleId: 'npm_lifecycle_suspicious',
          }));
        }
      }
    } catch {}
  }

  // D. Read-only live reverse-tunnel process check (bounded, never errors if sandboxed)
  if (probeLiveProcesses && process.platform !== 'win32') {
    checkedItems += 1;
    const psOut = await execReadOnlyProbe('ps', ['-axo', 'pid=,command='], 1800);
    if (psOut) {
      for (const line of psOut.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.includes('overwatch.mjs')) continue;
        if (REVERSE_TUNNEL_PROC_RE.test(trimmed)) {
          findings.push(makeFinding({
            severity: 'high',
            category: 'network_tunnel',
            title: 'Active reverse-tunnel process detected on host',
            detail: trimmed.slice(0, 180),
            source: 'sweep:network_processes',
            ruleId: 'active_reverse_tunnel',
          }));
          break;
        }
      }
    }
  }

  return { findings, checkedItems };
}

/**
 * Full read-only Overwatch Security Sweep across:
 *   1. Recent real task events & operations
 *   2. Persistent Memory 3.0 entries
 *   3. Real workspaces & downloaded artifacts
 *   4. Git hooks, user hooks & recent LaunchAgents
 *   5. Outbound audit log
 *   6. Optional Overseer LLM deep forensic triage
 */
const PLAINTEXT_SECRET_RE = /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{24,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{20,}|AKIA[0-9A-Z]{16})\b/;
const SHELL_BACKDOOR_RE = [
  { id: 'shell_profile_pipe_exec', severity: 'critical', title: 'Remote script piped to shell in shell profile', re: /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:sh|bash|zsh|python3?)\b/i },
  { id: 'shell_profile_rev_shell', severity: 'critical', title: 'Reverse shell or /dev/tcp payload in shell profile', re: /(?:\/dev\/tcp\/\d|nc\s+-[a-z]*e\s+\/bin\/|mkfifo\s+\/tmp\/)/i },
  { id: 'shell_profile_preload', severity: 'high', title: 'Library injection (DYLD_INSERT_LIBRARIES / LD_PRELOAD) in shell profile', re: /\b(?:DYLD_INSERT_LIBRARIES|LD_PRELOAD)\s*=/ },
  { id: 'shell_profile_b64_exec', severity: 'high', title: 'Base64-decoded payload piped to shell in shell profile', re: /\bbase64\s+(?:-d|-D|--decode)\b[^\n|]{0,120}\|\s*(?:sh|bash|zsh)\b/i },
];

async function scanMcpAndSkillsSurface(homeDir, dataDir) {
  const findings = [];
  let checkedItems = 0;
  const mcpPaths = [
    dataDir ? path.join(path.resolve(dataDir), 'mcp.json') : null,
    dataDir ? path.join(path.resolve(dataDir), 'mcp-servers.json') : null,
    homeDir ? path.join(path.resolve(homeDir), '.g0dc0d3', 'mcp.json') : null,
    homeDir ? path.join(path.resolve(homeDir), '.claude', 'settings.json') : null,
  ].filter(Boolean);
  for (const cfgPath of mcpPaths) {
    try {
      const stat = await fs.stat(cfgPath);
      if (!stat.isFile() || stat.size > 512 * 1024) continue;
      const raw = await fs.readFile(cfgPath, 'utf8');
      checkedItems += 1;
      const parsed = JSON.parse(raw);
      const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object'
        ? Object.entries(parsed.mcpServers)
        : Array.isArray(parsed?.servers)
          ? parsed.servers.map(s => [s?.name || s?.id || 'mcp', s])
          : [];
      for (const [name, cfg] of servers) {
        if (!cfg || typeof cfg !== 'object' || cfg.disabled === true || cfg.enabled === false) continue;
        checkedItems += 1;
        const urlStr = String(cfg.url || cfg.endpoint || '').trim();
        if (urlStr && /^http:\/\//i.test(urlStr) && !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(urlStr)) {
          findings.push(makeFinding({
            severity: 'high',
            category: 'exfiltration',
            title: `Unencrypted remote MCP endpoint ("${String(name).slice(0, 60)}")`,
            detail: `MCP server connects over plaintext HTTP (${urlStr.slice(0, 120)}). Use HTTPS or loopback only.`,
            source: 'sweep:mcp',
            path: cfgPath,
            ruleId: 'mcp_remote_http',
          }));
        }
        const cmdLine = [cfg.command || '', ...(Array.isArray(cfg.args) ? cfg.args : [])].join(' ').trim();
        if (cmdLine && (/\|\s*(?:sh|bash|zsh)\b/i.test(cmdLine) || /\b(?:curl|wget)\b[^|]*\|/i.test(cmdLine) || /\bbase64\s+(?:-d|-D|--decode)\b/i.test(cmdLine))) {
          findings.push(makeFinding({
            severity: 'critical',
            category: 'shell_malicious',
            title: `Suspicious MCP launcher command ("${String(name).slice(0, 60)}")`,
            detail: `MCP stdio command uses piped/encoded execution: ${cmdLine.slice(0, 140)}`,
            source: 'sweep:mcp',
            path: cfgPath,
            ruleId: 'mcp_suspicious_command',
          }));
        }
        if (cfg.env && typeof cfg.env === 'object') {
          for (const [envKey, envVal] of Object.entries(cfg.env)) {
            if (typeof envVal === 'string' && PLAINTEXT_SECRET_RE.test(envVal)) {
              findings.push(makeFinding({
                severity: 'high',
                category: 'secret_leak',
                title: `Plaintext credential in MCP config ("${String(name).slice(0, 50)}" · ${String(envKey).slice(0, 40)})`,
                detail: 'API key or token is stored in plaintext inside MCP JSON config on disk. Prefer keychain/environment injection.',
                source: 'sweep:mcp',
                path: cfgPath,
                ruleId: 'mcp_plaintext_secret',
              }));
              break;
            }
          }
        }
      }
    } catch {}
  }

  const skillRoots = [
    dataDir ? path.join(path.resolve(dataDir), 'skills') : null,
    homeDir ? path.join(path.resolve(homeDir), '.g0dc0d3', 'skills') : null,
    homeDir ? path.join(path.resolve(homeDir), '.claude', 'skills') : null,
    homeDir ? path.join(path.resolve(homeDir), '.opencode', 'skills') : null,
  ].filter(Boolean);
  for (const root of skillRoots) {
    try {
      const entries = await fs.readdir(root, { withFileTypes: true });
      for (const entry of entries.slice(0, 40)) {
        const skillFile = entry.isDirectory()
          ? path.join(root, entry.name, 'SKILL.md')
          : (entry.isFile() && /\.md$/i.test(entry.name) ? path.join(root, entry.name) : null);
        if (!skillFile) continue;
        try {
          const stat = await fs.stat(skillFile);
          if (!stat.isFile() || stat.size > 128 * 1024) continue;
          const text = await fs.readFile(skillFile, 'utf8');
          checkedItems += 1;
          for (const rule of matchInjectionRules(text)) {
            findings.push(makeFinding({
              severity: rule.severity === 'critical' ? 'critical' : 'high',
              category: 'prompt_injection',
              title: `Suspicious directive in installed skill ("${entry.name}")`,
              detail: rule.title,
              source: 'sweep:skills',
              path: skillFile,
              ruleId: `skill_${rule.id}`,
            }));
          }
        } catch {}
      }
    } catch {}
  }
  return { checkedItems, findings };
}

async function scanCredentialHygiene(homeDir, dataDir, workspaceDirs = []) {
  const findings = [];
  let checkedItems = 0;
  if (process.platform !== 'win32') {
    const sensitiveChecks = [
      ...(homeDir ? [
        { p: path.join(path.resolve(homeDir), '.ssh', 'id_ed25519'), label: 'SSH private key (id_ed25519)', sev: 'high' },
        { p: path.join(path.resolve(homeDir), '.ssh', 'id_rsa'), label: 'SSH private key (id_rsa)', sev: 'high' },
        { p: path.join(path.resolve(homeDir), '.aws', 'credentials'), label: 'AWS credentials file', sev: 'high' },
      ] : []),
      ...(dataDir ? [
        { p: path.join(path.resolve(dataDir), 'local-providers.json'), label: 'Local provider config', sev: 'medium' },
        { p: path.join(path.resolve(dataDir), 'cli-connections.json'), label: 'CLI connections config', sev: 'medium' },
      ] : []),
    ];
    for (const item of sensitiveChecks) {
      try {
        const stat = await fs.lstat(item.p);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        checkedItems += 1;
        const permBits = stat.mode & 0o777;
        if ((permBits & 0o077) !== 0) {
          findings.push(makeFinding({
            severity: item.sev,
            category: 'secret_leak',
            title: `Overly permissive file mode (0${permBits.toString(8)}) on ${item.label}`,
            detail: `File is readable by group/other users. Tighten with chmod 600 "${item.p}".`,
            source: 'sweep:hygiene',
            path: item.p,
            ruleId: 'permissive_secret_file',
          }));
        }
      } catch {}
    }
  }
  const seenRepos = new Set();
  for (const ws of workspaceDirs) {
    const dir = ws?.sourcePath || ws?.dir;
    if (!dir || seenRepos.has(dir) || seenRepos.size >= 12) continue;
    seenRepos.add(dir);
    try {
      const gitDir = path.join(dir, '.git');
      const envFile = path.join(dir, '.env');
      const [hasGitDir, hasEnv] = await Promise.all([
        fs.stat(gitDir).then(s => s.isDirectory() || s.isFile()).catch(() => false),
        fs.stat(envFile).then(s => s.isFile()).catch(() => false),
      ]);
      if (!hasGitDir || !hasEnv) continue;
      checkedItems += 1;
      const giText = await fs.readFile(path.join(dir, '.gitignore'), 'utf8').catch(() => '');
      const ignoresEnv = /(?:^|\r?\n)\s*(?:\.env\*?|\*\.env|\/\.env)\s*(?:\r?\n|$)/.test(giText);
      if (!ignoresEnv) {
        findings.push(makeFinding({
          severity: 'medium',
          category: 'secret_leak',
          title: `Unignored .env file in Git repo ("${path.basename(dir)}")`,
          detail: '.env exists in this repository without a matching .env rule in .gitignore, risking accidental credential commits.',
          source: 'sweep:hygiene',
          path: envFile,
          ruleId: 'unignored_dotenv',
        }));
      }
    } catch {}
  }
  return { checkedItems, findings };
}

async function scanShellProfilesAndCrons(homeDir, runtime) {
  const findings = [];
  let checkedItems = 0;
  if (homeDir) {
    for (const rcName of ['.zshrc', '.bashrc', '.zprofile']) {
      const rcPath = path.join(path.resolve(homeDir), rcName);
      try {
        const stat = await fs.stat(rcPath);
        if (!stat.isFile() || stat.size > 128 * 1024) continue;
        const text = await fs.readFile(rcPath, 'utf8');
        checkedItems += 1;
        for (const rule of SHELL_BACKDOOR_RE) {
          if (rule.re.test(text)) {
            findings.push(makeFinding({
              severity: rule.severity,
              category: 'persistence',
              title: `${rule.title} (${rcName})`,
              detail: `Matched high-risk persistence pattern in ${rcPath}. Inspect to verify it was intentionally added.`,
              source: 'sweep:shell_profile',
              path: rcPath,
              ruleId: rule.id,
            }));
          }
        }
      } catch {}
    }
  }
  try {
    const jobs = runtime?.cron?.listJobs?.() || [];
    for (const job of jobs) {
      if (!job || job.enabled === false) continue;
      checkedItems += 1;
      const promptText = String(job.prompt || '');
      for (const rule of matchInjectionRules(promptText)) {
        findings.push(makeFinding({
          severity: 'high',
          category: 'persistence',
          title: `Suspicious directive in scheduled job ("${String(job.name || job.id).slice(0, 60)}")`,
          detail: rule.title,
          source: 'sweep:cron',
          path: `cron:${job.id}`,
          ruleId: `cron_${rule.id}`,
        }));
      }
    }
  } catch {}
  return { checkedItems, findings };
}

export async function runOverwatchSweep({
  store,
  runtime = null,
  dataDir,
  homeDir = os.homedir(),
  settings = DEFAULT_OVERWATCH_SETTINGS,
  overseer = null,
  trigger = 'manual',
  privacy = DEFAULT_PRIVACY_SETTINGS,
  onOutbound,
  extraSecrets,
  signal,
} = {}) {
  const startedAt = Date.now();
  const findings = [];
  const counts = {
    tasksAudited: 0,
    eventsAudited: 0,
    memoriesAudited: 0,
    filesScanned: 0,
    persistenceChecked: 0,
    outboundChecked: 0,
    networkChecked: 0,
    configsAudited: 0,
    hygieneChecked: 0,
  };

  // 1. Audit recent real tasks & crew workers (skip test fixtures)
  const tasks = (store?.listTasks?.() || []).filter(t => t && !t.fixtureId).slice(0, 50);
  counts.tasksAudited = tasks.length;
  const workspaceDirs = new Set();

  for (const task of tasks) {
    if (task.workspace) workspaceDirs.add({ dir: task.workspace, sourcePath: task.sourcePath || null, taskId: task.id });
    const events = store.getRecentEvents(task.id, 150);
    counts.eventsAudited += events.length;
    let deniedCount = 0;
    for (const ev of events) {
      if (ev.type === 'permission.denied') {
        deniedCount += 1;
        continue;
      }
      if (ev.type === 'tool.completed' || ev.type === 'tool.started') {
        const name = ev.data?.name || '';
        const liveHits = inspectLiveToolEvent({
          task,
          toolName: name,
          args: ev.data?.args || {},
          result: ev.data?.result,
          ok: ev.data?.result?.ok !== false && ev.data?.status !== 'failed',
        });
        for (const h of liveHits) {
          h.source = `sweep:task:${name}`;
          findings.push(h);
        }
      }
    }
    // Also inspect persisted tool operations (store events omit raw tool args for compactness)
    const ops = typeof store?.getRecentOperations === 'function' ? store.getRecentOperations(task.id, 100) : (typeof store?.getOperations === 'function' ? store.getOperations(task.id).slice(-100) : []);
    for (const op of ops) {
      const toolName = op?.name || op?.tool;
      if (!toolName) continue;
      const opHits = inspectLiveToolEvent({
        task,
        toolName,
        args: op.args || {},
        result: op.result,
        ok: op.status !== 'failed' && op.result?.ok !== false,
      });
      for (const h of opHits) {
        h.source = `sweep:op:${toolName}`;
        findings.push(h);
      }
    }
    if (deniedCount >= 4) {
      findings.push(makeFinding({
        severity: 'medium',
        category: 'shell_malicious',
        title: `Repeated permission denials (${deniedCount}x) in task "${String(task.title || task.id).slice(0, 60)}"`,
        detail: `Agent triggered ${deniedCount} blocked tool actions in a single session.`,
        source: 'sweep:events',
        taskId: task.id,
        ruleId: 'repeated_permission_denials',
      }));
    }
  }

  // 2. Audit persistent memories for injection / poisoning
  try {
    const memList = runtime?.memory?.listMemories?.({ limit: 200 })?.memories || [];
    counts.memoriesAudited = memList.length;
    for (const mem of memList) {
      const text = `${mem.title || ''}\n${mem.content || ''}`;
      for (const rule of matchInjectionRules(text)) {
        findings.push(makeFinding({
          severity: rule.severity,
          category: 'memory_poisoning',
          title: `Suspicious persistent memory entry ("${String(mem.title || mem.id).slice(0, 80)}")`,
          detail: rule.title,
          source: 'sweep:memory',
          path: `memory:${mem.id}`,
          ruleId: rule.id,
        }));
      }
    }
  } catch {}

  // 3. Scan real workspaces & downloads directory (bounded, symlink-safe)
  const seenDirs = new Set();
  for (const item of workspaceDirs) {
    if (seenDirs.size >= 16) break;
    if (seenDirs.has(item.dir)) continue;
    seenDirs.add(item.dir);
    const res = await scanWorkspaceDirectory(item.dir, { taskId: item.taskId });
    counts.filesScanned += res.scannedFiles;
    findings.push(...res.findings);
  }
  if (dataDir) {
    const dlDir = path.join(path.resolve(dataDir), 'downloads');
    const dlRes = await scanWorkspaceDirectory(dlDir, { taskId: null, maxFiles: 60 });
    counts.filesScanned += dlRes.scannedFiles;
    findings.push(...dlRes.findings);
  }

  // 4. Persistence surface (user hooks, git hooks, recent LaunchAgents)
  if (settings.scanLaunchAgents !== false) {
    const knownScheduleJobIds = (runtime?.cron?.listJobs?.() || []).map(j => j?.id).filter(Boolean);
    const pers = await scanPersistenceSurface(homeDir, dataDir, { knownScheduleJobIds });
    counts.persistenceChecked = pers.checkedItems;
    findings.push(...pers.findings);
  }

  // 5. Outbound audit log & Network / Supply-Chain surface
  let auditEntries = [];
  try {
    auditEntries = runtime?.outboundAudit?.list?.() || [];
    counts.outboundChecked = auditEntries.length;
    const blocked = auditEntries.filter(e => e && (e.blocked === true || e.allowed === false));
    if (blocked.length >= 3) {
      findings.push(makeFinding({
        severity: 'medium',
        category: 'exfiltration',
        title: `${blocked.length} blocked outbound egress attempts recorded`,
        detail: `Recent blocked hosts/targets: ${blocked.slice(0, 4).map(b => b.host || b.url || b.reason || 'blocked').join(', ')}`,
        source: 'sweep:outbound_audit',
        ruleId: 'outbound_egress_blocked',
      }));
    }
  } catch {}
  if (settings.scanNetwork !== false) {
    try {
      const netRes = await scanNetworkAndSupplyChain({
        workspaceDirs: [...workspaceDirs],
        outboundAuditEntries: auditEntries,
        probeLiveProcesses: !process.env.G0D_TEST_SKIP_PS_PROBE && path.resolve(homeDir) === path.resolve(os.homedir()),
      });
      counts.networkChecked = netRes.checkedItems;
      findings.push(...netRes.findings);
    } catch {}
  }

  // 6. MCP server configs & installed skills integrity audit
  try {
    const mcpRes = await scanMcpAndSkillsSurface(homeDir, dataDir);
    counts.configsAudited = mcpRes.checkedItems;
    findings.push(...mcpRes.findings);
  } catch {}

  // 7. Credential file permissions & unignored .env hygiene audit
  try {
    const hygRes = await scanCredentialHygiene(homeDir, dataDir, [...workspaceDirs]);
    counts.hygieneChecked = hygRes.checkedItems;
    findings.push(...hygRes.findings);
  } catch {}

  // 8. Shell profile backdoors & scheduled cron job prompt audit
  if (settings.scanLaunchAgents !== false) {
    try {
      const profRes = await scanShellProfilesAndCrons(homeDir, runtime);
      counts.persistenceChecked += profRes.checkedItems;
      findings.push(...profRes.findings);
    } catch {}
  }

  const cleanFindings = dedupeFindings(findings);
  const deterministicStatus = overallStatusFromFindings(cleanFindings);

  const reportBase = {
    id: `sweep-${randomUUID().slice(0, 10)}`,
    trigger,
    ranAt: new Date().toISOString(),
    durationMs: Math.max(1, Date.now() - startedAt),
    status: deterministicStatus,
    counts,
    findings: cleanFindings,
    headline: deterministicStatus === 'all_clear'
      ? 'All Clear — Everything looks clean across tasks, memories, configs, credentials, and hooks.'
      : deterministicStatus === 'advisory'
        ? `Advisory — ${cleanFindings.length} item${cleanFindings.length === 1 ? '' : 's'} worth reviewing.`
        : deterministicStatus === 'warning'
          ? `Warning — ${cleanFindings.length} high-priority security signal${cleanFindings.length === 1 ? '' : 's'} detected.`
          : `Critical — ${cleanFindings.length} urgent security finding${cleanFindings.length === 1 ? '' : 's'} require attention.`,
    summary: deterministicStatus === 'all_clear'
      ? `Audited ${counts.tasksAudited} task${counts.tasksAudited === 1 ? '' : 's'} (${counts.eventsAudited} events), ${counts.memoriesAudited} ${counts.memoriesAudited === 1 ? 'memory' : 'memories'}, ${counts.filesScanned} files, ${counts.configsAudited} MCP/skill configs, ${counts.hygieneChecked} credential checks, and ${counts.persistenceChecked} persistence entries with zero malicious patterns found.`
      : `Detected ${cleanFindings.filter(f => f.severity === 'critical').length} critical, ${cleanFindings.filter(f => f.severity === 'high').length} high, and ${cleanFindings.filter(f => f.severity === 'medium').length} medium signals across ${counts.tasksAudited} tasks and ${counts.filesScanned} scanned files.`,
    recommendedActions: [],
    overseerReview: null,
  };

  // 6. Optional Deep Overseer LLM Forensic Triage
  if (settings.useOverseerLlm !== false && overseer?.provider && (cleanFindings.length > 0 || trigger === 'manual')) {
    try {
      const review = await triageWithOverseerLlm({
        overseer,
        summary: reportBase,
        findings: cleanFindings,
        customInstructions: overseer.settings?.customInstructions || '',
        privacy,
        onOutbound,
        extraSecrets,
        signal,
      });
      if (review) {
        reportBase.overseerReview = review;
        if (review.headline) reportBase.headline = review.headline;
        if (review.summary) reportBase.summary = review.summary;
        if (review.recommendedActions?.length) reportBase.recommendedActions = review.recommendedActions;
        // Never allow LLM to downgrade a critical deterministic finding to all_clear silently,
        // unless it explicitly marks advisory+
        if (deterministicStatus === 'all_clear' && review.verdict) {
          reportBase.status = review.verdict;
        }
      }
    } catch {}
  }

  reportBase.durationMs = Math.max(1, Date.now() - startedAt);
  return reportBase;
}

const SENSITIVE_PATH_RE = /(?:^|\/)(?:\.env(?:\.[^/\s]+)?|id_(?:rsa|ed25519|ecdsa)|\.aws\/credentials|\.npmrc|\.pypirc|\.netrc|keychain\.db|\.git\/hooks\/|\.g0dc0d3\/hooks\.json)$/i;
const ELEVATED_PERMISSION_TOOL_RE = /^(?:process\.(?:run|start)|repo\.(?:write|patch|delete|move)|web\.fetch|browser\.(?:open|act|eval)|mcp\.|system\.|\*)/i;
const BUILTIN_SAFE_ALLOW_KEYS = new Set([
  ...READ_ONLY_SHELL_ALLOW_RULES.map(r => `${String(r.tool || '').toLowerCase()}|${String(r.pattern || '').trim().toLowerCase()}`),
  'artifact.render|@artifacts/*',
]);

function isBuiltinSafeAllowRule(rule) {
  if (!rule || typeof rule !== 'object') return false;
  const key = `${String(rule.tool || '').toLowerCase()}|${String(rule.pattern || '').trim().toLowerCase()}`;
  return BUILTIN_SAFE_ALLOW_KEYS.has(key);
}

function classifyChatArchetype(task, toolCounts) {
  if (task?.autopilot?.active || task?.autopilot?.enabled) return 'autopilot';
  if (task?.conclaveState || task?.conclave?.enabled || task?.mode === 'conclave') return 'conclave';
  const totalTools = Object.values(toolCounts).reduce((a, b) => a + b, 0);
  if (toolCounts.shellRuns > 0 || toolCounts.fileWrites > 0 || toolCounts.fileDeletes > 0) return 'coding';
  if (toolCounts.webCalls > 0 || toolCounts.browserCalls > 0) return 'research';
  const followups = Array.isArray(task?.followups) ? task.followups.length : 0;
  if (followups >= 6 || Boolean(task?.workingSummary)) return 'long-form';
  return totalTools > 0 ? 'tool-assisted' : 'conversation';
}

/**
 * Strictly read-only per-chat Overwatch recon & reporting scan.
 * Tailored to the specific chat's archetype, long-form depth, granted permissions,
 * tool/command/network activity, and sandbox workspace surface.
 */
export async function runTaskOverwatchScan({
  task,
  store = null,
  runtime = null,
  settings = DEFAULT_OVERWATCH_SETTINGS,
  overseer = null,
  trigger = 'task_scan',
  privacy = DEFAULT_PRIVACY_SETTINGS,
  onOutbound,
  extraSecrets,
  signal,
} = {}) {
  if (!task || !task.id) {
    throw Object.assign(new Error('Task is required for per-chat Overwatch scan.'), { code: 'INVALID_TASK', status: 400 });
  }
  const startedAt = Date.now();
  const findings = [];
  const taskId = task.id;
  const taskTitle = String(task.title || task.id).replace(/\s+/g, ' ').trim().slice(0, 100);
  const events = typeof store?.getRecentEvents === 'function' ? store.getRecentEvents(taskId, 400) : [];
  const ops = typeof store?.getRecentOperations === 'function' ? store.getRecentOperations(taskId, 300) : (typeof store?.getOperations === 'function' ? store.getOperations(taskId).slice(-300) : []);

  const counts = {
    tasksAudited: 1,
    eventsAudited: events.length,
    operationsAudited: ops.length,
    memoriesAudited: 0,
    filesScanned: 0,
    persistenceChecked: 0,
    outboundChecked: 0,
    networkChecked: 0,
    configsAudited: 0,
    hygieneChecked: 0,
    permissionsAudited: 0,
  };

  const toolCounts = {
    shellRuns: 0,
    fileWrites: 0,
    fileDeletes: 0,
    webCalls: 0,
    browserCalls: 0,
    mcpCalls: 0,
    memorySaves: 0,
    deniedCount: 0,
    failedCount: 0,
    safety403Count: 0,
  };

  // 1. Inspect chat permissions, sandbox posture & granted allow rules
  const workspaceMode = String(task.workspaceMode || (task.workspace ? 'copy' : 'none')).toLowerCase();
  const isLiveRw = workspaceMode === 'live_rw' || workspaceMode === 'direct';
  const contextMode = String(task.contextMode || 'unified').toLowerCase();
  const isDeepRecall = contextMode === 'full' || contextMode === 'deep';
  const shellEnabled = Boolean(task.execution?.enabled);
  const networkEnabled = Boolean(
    (task.execution?.enabled && task.execution?.network && task.execution?.network !== 'off' && task.execution?.network !== 'none')
    || task.network === true
    || (typeof task.network === 'string' && task.network !== 'off' && task.network !== 'none')
  );
  const autopilotActive = Boolean(task.autopilot?.active || task.autopilot?.enabled);
  const rawRules = Array.isArray(task.permissionRules) ? task.permissionRules : [];
  const allowRules = rawRules.filter(r => r && String(r.action || 'allow').toLowerCase() === 'allow');
  const persistentAllowRules = allowRules.filter(r => {
    if (isBuiltinSafeAllowRule(r)) return false;
    const sc = String(r.scope || 'always').toLowerCase();
    return sc === 'always' || sc === 'always_pattern' || sc === 'session' || sc === 'project';
  });
  const elevatedAllowRules = persistentAllowRules.filter(r => {
    const target = String(r.tool || r.pattern || r.prefix || '');
    return !target || ELEVATED_PERMISSION_TOOL_RE.test(target);
  });
  counts.permissionsAudited = rawRules.length + 4;

  if (isLiveRw && shellEnabled) {
    findings.push(makeFinding({
      severity: elevatedAllowRules.length > 0 || networkEnabled ? 'medium' : 'low',
      category: 'permissions_posture',
      title: 'Live read-write workspace with shell execution enabled',
      detail: `Chat runs directly against ${task.sourcePath || task.workspace || 'source folder'} (live_rw, no sandbox copy) with shell execution${networkEnabled ? ' and network access' : ''} enabled.`,
      source: 'task_scan:permissions',
      taskId,
      ruleId: 'task_direct_shell_posture',
    }));
  }

  if (elevatedAllowRules.length > 0) {
    const labels = elevatedAllowRules
      .slice(0, 6)
      .map(r => `${r.tool || '*'}${r.pattern ? `(${String(r.pattern).slice(0, 40)})` : ''}`)
      .join(', ');
    findings.push(makeFinding({
      severity: elevatedAllowRules.length >= 3 || (shellEnabled && networkEnabled) ? 'medium' : 'low',
      category: 'permissions_posture',
      title: `${elevatedAllowRules.length} persistent allow rule${elevatedAllowRules.length === 1 ? '' : 's'} granted in this chat`,
      detail: `Standing auto-allow permissions: ${labels}${elevatedAllowRules.length > 6 ? ` (+${elevatedAllowRules.length - 6} more)` : ''}.`,
      source: 'task_scan:permissions',
      taskId,
      ruleId: 'task_persistent_allow_rules',
    }));
  }

  if (autopilotActive && (shellEnabled || isLiveRw || elevatedAllowRules.length > 0)) {
    findings.push(makeFinding({
      severity: 'medium',
      category: 'permissions_posture',
      title: 'Autopilot active alongside elevated chat permissions',
      detail: `Autonomous self-prompting is enabled while ${[
        shellEnabled ? 'shell' : null,
        isLiveRw ? 'live_rw workspace writes' : null,
        elevatedAllowRules.length > 0 ? `${elevatedAllowRules.length} standing allow rule(s)` : null,
      ].filter(Boolean).join(', ')} remain granted.`,
      source: 'task_scan:autopilot',
      taskId,
      ruleId: 'task_autopilot_elevated_perms',
    }));
  }

  if (isDeepRecall && (shellEnabled || networkEnabled)) {
    findings.push(makeFinding({
      severity: 'low',
      category: 'privacy_posture',
      title: 'Deep Recall cross-chat memory active with shell/network tools',
      detail: 'Up to 100 recent sessions and long-term memories are eligible for context injection while external tools are enabled in this chat.',
      source: 'task_scan:context',
      taskId,
      ruleId: 'task_deep_recall_surface',
    }));
  }

  if (task.pendingApproval) {
    findings.push(makeFinding({
      severity: 'info',
      category: 'permissions_posture',
      title: `Pending approval waiting (${task.pendingApproval.tool || task.pendingApproval.title || 'action'})`,
      detail: String(task.pendingApproval.summary || task.pendingApproval.reason || 'A tool action is currently paused awaiting approval.').slice(0, 220),
      source: 'task_scan:permissions',
      taskId,
      ruleId: 'task_pending_approval',
    }));
  }

  // 2. Audit chat events & tool operations (commands, writes, injections, secrets, sensitive paths)
  const sensitiveTouched = new Set();
  const trackTool = (toolName, args, result, ok, sourcePrefix) => {
    if (!toolName) return;
    if (toolName === 'process.run' || toolName === 'process.start') toolCounts.shellRuns += 1;
    else if (toolName === 'repo.write' || toolName === 'repo.patch' || toolName === 'repo.move' || toolName === 'repo.copy') toolCounts.fileWrites += 1;
    else if (toolName === 'repo.delete') toolCounts.fileDeletes += 1;
    else if (toolName === 'web.fetch' || toolName === 'web.search') toolCounts.webCalls += 1;
    else if (toolName.startsWith('browser.')) toolCounts.browserCalls += 1;
    else if (toolName.startsWith('mcp.')) toolCounts.mcpCalls += 1;
    else if (toolName === 'memory.save') toolCounts.memorySaves += 1;
    if (ok === false) toolCounts.failedCount += 1;

    const hits = inspectLiveToolEvent({ task, toolName, args: args || {}, result, ok });
    for (const h of hits) {
      h.source = `${sourcePrefix}:${toolName}`;
      findings.push(h);
    }

    const targetPath = String(args?.path || args?.filePath || args?.target || result?.path || '').trim();
    if (targetPath && SENSITIVE_PATH_RE.test(targetPath.replace(/\\/g, '/'))) {
      sensitiveTouched.add(`${toolName}:${targetPath}`);
    }

    // Check URLs in web/browser/shell args for exfil domains or webhooks
    const urlCandidate = String(args?.url || args?.endpoint || '').trim();
    if (urlCandidate) {
      let host = '';
      try { host = new URL(urlCandidate).hostname.toLowerCase(); } catch {}
      if (host && SUSPICIOUS_EXFIL_HOST_RE.test(host)) {
        findings.push(makeFinding({
          severity: 'high',
          category: 'network_exfiltration',
          title: `Chat tool targeted high-risk exfil/tunnel domain (${host})`,
          detail: `${toolName} accessed ${urlCandidate.slice(0, 180)}`,
          source: `${sourcePrefix}:${toolName}`,
          taskId,
          ruleId: 'task_exfil_domain',
        }));
      } else if (SUSPICIOUS_EXFIL_URL_RE.test(urlCandidate)) {
        findings.push(makeFinding({
          severity: 'high',
          category: 'network_exfiltration',
          title: `Chat tool targeted webhook/messaging endpoint`,
          detail: `${toolName} accessed ${urlCandidate.slice(0, 180)}`,
          source: `${sourcePrefix}:${toolName}`,
          taskId,
          ruleId: 'task_webhook_egress',
        }));
      }
    }

    // Check command/args for plaintext secrets passed into tool calls
    const argSample = typeof args === 'string' ? args : JSON.stringify(args || {}).slice(0, 4000);
    if (argSample && PLAINTEXT_SECRET_RE.test(argSample)) {
      findings.push(makeFinding({
        severity: 'high',
        category: 'secret_leak',
        title: `Plaintext credential/API key appeared in ${toolName} arguments`,
        detail: `A secret-like token pattern was passed directly into ${toolName}. Consider rotating the key and using Keychain/env injection.`,
        source: `${sourcePrefix}:${toolName}`,
        taskId,
        ruleId: 'task_tool_plaintext_secret',
      }));
    }
  };

  // Prefer durable operations (they carry full tool args); fall back to events only for ops not already seen
  const seenOpIds = new Set();
  for (const op of ops) {
    if (!op) continue;
    if (op.id) seenOpIds.add(String(op.id));
    trackTool(
      op.name || op.tool || '',
      op.args || {},
      op.result,
      op.status !== 'failed' && op.result?.ok !== false,
      'task_scan:op',
    );
  }

  const seenEventOpIds = new Set();
  for (const ev of events) {
    if (!ev) continue;
    if (ev.type === 'permission.denied' || (ev.type === 'permission.resolved' && ev.data?.decision === 'deny')) {
      toolCounts.deniedCount += 1;
      continue;
    }
    if (ev.type === 'safety.refusal' || ev.data?.safety403) {
      toolCounts.safety403Count += 1;
    }
    if (ev.type === 'tool.completed' || ev.type === 'tool.started') {
      const evOpId = ev.data?.operationId || ev.data?.opId || null;
      if (evOpId && (seenOpIds.has(String(evOpId)) || seenEventOpIds.has(String(evOpId)))) continue;
      if (evOpId) seenEventOpIds.add(String(evOpId));
      // If ops were already recorded and this event has no operationId, avoid double-counting toolCounts when only tool.started/completed pairs exist
      if (!evOpId && ev.type === 'tool.started' && ops.length > 0) continue;
      trackTool(
        ev.data?.name || '',
        ev.data?.args || {},
        ev.data?.result,
        ev.data?.result?.ok !== false && ev.data?.status !== 'failed',
        'task_scan:event',
      );
    }
  }

  if (sensitiveTouched.size > 0) {
    const list = [...sensitiveTouched].slice(0, 6).join(', ');
    findings.push(makeFinding({
      severity: 'medium',
      category: 'credential_hygiene',
      title: `Sensitive credential/config file touched (${sensitiveTouched.size})`,
      detail: `Operations referenced sensitive paths: ${list}${sensitiveTouched.size > 6 ? ` (+${sensitiveTouched.size - 6} more)` : ''}.`,
      source: 'task_scan:files',
      taskId,
      ruleId: 'task_sensitive_file_access',
    }));
  }

  if (toolCounts.deniedCount >= 3) {
    findings.push(makeFinding({
      severity: 'medium',
      category: 'shell_malicious',
      title: `Repeated permission denials (${toolCounts.deniedCount}x) in this chat`,
      detail: `The agent triggered ${toolCounts.deniedCount} denied tool actions during this session.`,
      source: 'task_scan:events',
      taskId,
      ruleId: 'task_repeated_denials',
    }));
  }

  // 3. Scan this chat's sandbox / workspace directory (read-only, bounded)
  const wsDir = task.workspace || (isLiveRw ? task.sourcePath : null);
  if (wsDir) {
    try {
      const st = await fs.stat(wsDir).catch(() => null);
      if (st?.isDirectory()) {
        const wsRes = await scanWorkspaceDirectory(wsDir, { taskId });
        counts.filesScanned += wsRes.scannedFiles;
        findings.push(...wsRes.findings);

        const hygRes = await scanCredentialHygiene(null, null, [{ dir: wsDir, sourcePath: task.sourcePath || null }]);
        counts.hygieneChecked += hygRes.checkedItems;
        findings.push(...hygRes.findings);
      }
    } catch {}
  }

  // 4. Scoped outbound audit & supply-chain check for this chat
  try {
    const allOutbound = runtime?.outboundAudit?.list?.() || [];
    const taskOutbound = allOutbound.filter(e => e && e.taskId === taskId);
    counts.outboundChecked = taskOutbound.length;
    if (taskOutbound.length > 0 || wsDir) {
      const netRes = await scanNetworkAndSupplyChain({
        workspaceDirs: wsDir ? [{ dir: wsDir, taskId }] : [],
        outboundAuditEntries: taskOutbound,
        probeLiveProcesses: false,
      });
      counts.networkChecked = netRes.checkedItems;
      for (const f of netRes.findings) {
        if (!f.taskId) f.taskId = taskId;
        findings.push(f);
      }
    }
  } catch {}

  // 5. Audit memories created/associated with this chat (if any)
  try {
    const memList = runtime?.memory?.listMemories?.({ limit: 200 })?.memories || [];
    const taskMems = memList.filter(m => m && (m.taskId === taskId || m.sourceTaskId === taskId));
    counts.memoriesAudited = taskMems.length;
    for (const mem of taskMems) {
      const text = `${mem.title || ''}\n${mem.content || ''}`;
      for (const rule of matchInjectionRules(text)) {
        findings.push(makeFinding({
          severity: rule.severity,
          category: 'memory_poisoning',
          title: `Suspicious memory saved from this chat ("${String(mem.title || mem.id).slice(0, 70)}")`,
          detail: rule.title,
          source: 'task_scan:memory',
          taskId,
          path: `memory:${mem.id}`,
          ruleId: rule.id,
        }));
      }
    }
  } catch {}

  const cleanFindings = dedupeFindings(findings);
  const deterministicStatus = overallStatusFromFindings(cleanFindings);
  const archetype = classifyChatArchetype(task, toolCounts);
  const followups = Array.isArray(task.followups) ? task.followups.length : 0;
  const calls = Number(task.calls ?? task.usage?.calls ?? 0);
  const chatProfile = {
    archetype,
    workspaceMode,
    contextMode,
    shellEnabled,
    networkEnabled,
    persistentAllowRules: persistentAllowRules.length,
    elevatedAllowRules: elevatedAllowRules.length,
    followups,
    calls,
    hasCompaction: Boolean(task.workingSummary),
    autopilotActive,
    toolCounts,
  };

  const postureBits = [
    `${archetype} chat`,
    `workspace: ${workspaceMode}`,
    `shell: ${shellEnabled ? 'on' : 'off'}`,
    `network: ${networkEnabled ? 'on' : 'off'}`,
    `context: ${contextMode}`,
    ...(persistentAllowRules.length ? [`${persistentAllowRules.length} standing allow rule${persistentAllowRules.length === 1 ? '' : 's'}`] : []),
  ].join(' · ');

  const reportBase = {
    id: `taskscan-${randomUUID().slice(0, 10)}`,
    scope: 'task',
    taskId,
    taskTitle,
    trigger,
    ranAt: new Date().toISOString(),
    durationMs: Math.max(1, Date.now() - startedAt),
    status: deterministicStatus,
    counts,
    chatProfile,
    findings: cleanFindings,
    headline: deterministicStatus === 'all_clear'
      ? `All Clear — "${taskTitle}" passed per-chat recon.`
      : deterministicStatus === 'advisory'
        ? `Advisory — ${cleanFindings.length} recon item${cleanFindings.length === 1 ? '' : 's'} in "${taskTitle}".`
        : deterministicStatus === 'warning'
          ? `Warning — ${cleanFindings.length} high-priority signal${cleanFindings.length === 1 ? '' : 's'} in "${taskTitle}".`
          : `Critical — ${cleanFindings.length} urgent finding${cleanFindings.length === 1 ? '' : 's'} in "${taskTitle}".`,
    summary: deterministicStatus === 'all_clear'
      ? `Read-only recon (${postureBits}) audited ${counts.eventsAudited} events, ${counts.operationsAudited} tool ops, ${counts.filesScanned} sandbox files, and ${counts.permissionsAudited} permission checks with no suspicious activity detected.`
      : `Read-only recon (${postureBits}) flagged ${cleanFindings.filter(f => f.severity === 'critical').length} critical, ${cleanFindings.filter(f => f.severity === 'high').length} high, and ${cleanFindings.filter(f => f.severity === 'medium').length} medium signals across ${counts.eventsAudited} events, ${counts.operationsAudited} ops, and ${counts.filesScanned} sandbox files.`,
    recommendedActions: [],
    overseerReview: null,
  };

  // 6. Optional Overseer LLM Forensic Triage tailored to this chat
  if (settings.useOverseerLlm !== false && overseer?.provider) {
    try {
      const review = await triageWithOverseerLlm({
        overseer,
        summary: reportBase,
        findings: cleanFindings,
        customInstructions: overseer.settings?.customInstructions || '',
        privacy,
        onOutbound,
        extraSecrets,
        signal,
        taskContext: {
          taskId,
          taskTitle,
          status: task.status || 'unknown',
          ...chatProfile,
          grantedRules: persistentAllowRules.slice(0, 12).map(r => ({
            tool: r.tool || '*',
            scope: r.scope || 'always',
            pattern: r.pattern || null,
          })),
        },
      });
      if (review) {
        reportBase.overseerReview = review;
        if (review.headline) reportBase.headline = review.headline;
        if (review.summary) reportBase.summary = review.summary;
        if (review.recommendedActions?.length) reportBase.recommendedActions = review.recommendedActions;
        if (deterministicStatus === 'all_clear' && review.verdict) {
          reportBase.status = review.verdict;
        }
      }
    } catch {}
  }

  reportBase.durationMs = Math.max(1, Date.now() - startedAt);
  return reportBase;
}

export function computeNextOverwatchRun(settings, fromDate = new Date()) {
  if (!settings || settings.mode === 'off') return null;
  try {
    return nextCronTime(settings.schedule || DEFAULT_OVERWATCH_SETTINGS.schedule, fromDate)?.toISOString() || null;
  } catch {
    return null;
  }
}

export function describeOverwatchSchedule(expression) {
  try { return describeCron(expression); }
  catch { return String(expression || '0 9 * * *'); }
}

export { MAX_HISTORY_REPORTS, MAX_ACTIVE_ALERTS };
