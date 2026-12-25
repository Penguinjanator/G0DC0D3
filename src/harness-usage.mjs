// Plan limits belong to the signed-in app. Never estimate them from chat token counts.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cliEnvironments } from './providers-http.mjs';
import { antigravitySubscriptionEnvironment, cliEnvironment } from './providers-cli.mjs';
import { runNativeProcess } from './native-session-cli.mjs';

const fraction = n => Number.isFinite(n) && n >= 0 && n <= 1;
function balance(period, remaining, reset, group = '') {
  if (!period || !fraction(remaining)) return null;
  const resetsAt = typeof reset === 'string' ? Date.parse(reset) : Number.isFinite(reset) ? reset * 1000 : 0;
  // Some unused buckets report the Unix epoch. Never advertise a past reset.
  if (resetsAt > 0 && resetsAt <= Date.now()) return null;
  return { period, group, remaining: remaining * 100,
    resetsAt: resetsAt > 0 && resetsAt < 8640000000000000 ? resetsAt : null };
}

export function codexLimits(result) {
  const limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (!limits || (limits.limitId && limits.limitId !== 'codex')) return [];
  return [limits.primary, limits.secondary].flatMap(w => {
    if (!Number.isFinite(w?.usedPercent)) return [];
    const period = w.windowDurationMins === 10080 ? 'Weekly' : w.windowDurationMins === 300 ? '5h' : null;
    return balance(period, (100 - w.usedPercent) / 100, w.resetsAt) || [];
  });
}

export function antigravityLimits(result) {
  if (result?.command?.name !== 'usage' || result.status !== 'SUCCESS' || result.num_turns > 0) return [];
  const groups = result.command.data?.groups;
  if (!Array.isArray(groups)) return [];
  return groups.slice(0, 10).flatMap((g, i) => {
    const group = /^Gemini Models$/i.test(g?.name) ? 'Gemini'
      : /^Claude and GPT models$/i.test(g?.name) ? 'Claude & GPT' : 'Group ' + (i + 1);
    if (!Array.isArray(g?.buckets)) return [];
    return g.buckets.slice(0, 10).flatMap(b => {
      const period = b?.window === 'weekly' ? 'Weekly' : b?.window === '5h' ? '5h' : null;
      return balance(period, b?.remaining_fraction, b?.reset_time, group) || [];
    });
  });
}

export function claudeLimit(info) {
  const type = info?.rateLimitType ?? info?.rate_limit_type;
  if (!fraction(info?.utilization)) return null;
  const group = type === 'seven_day_sonnet' ? 'Sonnet' : type === 'seven_day_opus' ? 'Opus' : '';
  const period = type === 'seven_day' || group ? 'Weekly' : type === 'five_hour' ? '5h' : null;
  return balance(period, 1 - info.utilization, info.resetsAt ?? info.resets_at, group);
}

async function codexUsage(lines, stdin) {
  const send = msg => stdin.write(JSON.stringify(msg) + '\n');
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'godmode', title: 'Godmode', version: '1.0.0' } } });
  for await (const line of lines) {
    const msg = JSON.parse(line);
    if (msg.error) return [];
    if (msg.method) continue;
    if (msg.id === 1) {
      send({ method: 'initialized' });
      send({ id: 2, method: 'account/rateLimits/read', params: {} });
    } else if (msg.id === 2) return codexLimits(msg.result);
  }
  return [];
}

async function antigravityUsage(context, env) {
  const read = args => runNativeProcess(context, { args, env }, async (lines, stdin) => {
    stdin.end();
    let output = '';
    for await (const line of lines) output += line + '\n';
    return output.trim();
  });
  // Only use the built-in slash command on versions known to support it.
  const version = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(await read(['--version']));
  if (!version) return [];
  const [major, minor, patch] = version.slice(1).map(Number);
  const legacy = major === 1 && minor === 5 && patch < 22;
  if (major < 1 || (major === 1 && minor < 5) || (legacy && patch < 18)) return [];
  const args = legacy ? ['-p', '/usage', '--sandbox', '--output-format', 'json', '--print-timeout', '12s'] : ['usage', '--json'];
  return antigravityLimits(JSON.parse(await read(args)));
}

export async function readPlanUsage(provider, signal) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'godmode-usage-'));
  try {
    const context = { provider, cwd, signal };
    const env = cliEnvironments.get(provider);
    if (provider.kind === 'codex') return await runNativeProcess(context, {
      env: cliEnvironment(env), args: ['app-server', '--listen', 'stdio://', '-c', 'analytics.enabled=false', '-c', 'mcp_servers={}'],
    }, codexUsage);
    if (provider.kind === 'antigravity-cli') return await antigravityUsage(context, antigravitySubscriptionEnvironment(env));
    return [];
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}
