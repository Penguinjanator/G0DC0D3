import { artifactInstructions, isArtifactCheck } from './artifact-checks.mjs';
/* CLI & ACP Subscription Bridge Providers (split from src/providers.mjs) */
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { selectProgressiveTools } from './tool-selection.mjs';
import { TOOLS } from './broker.mjs';
import { STRICT_DEFAULT_PRESET } from './permissions.mjs';
import { resolveCatalogEntry } from './model-catalog.mjs';
import { classifyProviderFailure } from './outcomes.mjs';
import { NEON_MEDIUM_PROMPT, compilePrompt, compileInstructions, compileInstructionBlocks, compileTaskContext, buildToolPlaybook, effortInstructions, PROMPT_VERSION, PERSONAS, resolvePersona } from './prompts.mjs';
import { buildNativeReplay } from './native-replay.mjs';
import { applyMessageInjections, buildCatalogSystemPrompt, stitchPrefillIntoText } from './prompt-transparency.mjs';
import { detectRefusal } from './routing.mjs';
import {
  CLI_NO_TELEMETRY_ENV,
  DEFAULT_PRIVACY_SETTINGS,
  withPolicySignal,
  applyZdrRequestPolicy,
  checkProviderPrivacyAllowed,
  environmentSecrets,
  extractHost,
  isPrivateLanHost,
  prepareOutboundRequest,
  redactOutboundValue,
  redactOutboundText
} from './privacy.mjs';
import {
  AcpClient,
  AcpSessionPool,
  createAcpPermissionHandler,
  createAcpSandboxHandlers
} from './acp-client.mjs';
import { normalizeCalls, providerCapabilities, formatThinking, cliEnvironments, canonicalTools, toolAliases, decisionSchema, inferProviderTier, HttpProvider } from './providers-http.mjs';
import { killProcessTree, resolveSpawnTarget } from './win-native.mjs';

export function normalizeCliSettings(kind, raw = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const k = String(kind || '').toLowerCase();
  if (k === 'codex' || k === 'codex-cli') {
    const reasoningEffort = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(input.reasoningEffort) ? input.reasoningEffort : null;
    const serviceTier = ['fast', 'priority', 'flex'].includes(input.serviceTier) ? input.serviceTier : null;
    const verbosity = ['low', 'medium', 'high'].includes(input.verbosity) ? input.verbosity : null;
    return { reasoningEffort, serviceTier, verbosity };
  }
  if (k === 'claude' || k === 'claude-code') {
    const effort = ['low', 'medium', 'high', 'max'].includes(input.effort) ? input.effort : null;
    return { effort };
  }
  if (k === 'antigravity' || k === 'antigravity-cli') {
    const reasoningEffort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(input.reasoningEffort) ? input.reasoningEffort : null;
    return { reasoningEffort };
  }
  if (k === 'grok' || k === 'grok-cli') {
    const reasoningEffort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(input.reasoningEffort) ? input.reasoningEffort : null;
    return { reasoningEffort };
  }
  return {};
}

export function buildCodexExecArgs({ schemaPath, cwd, model = null, taskEffort = 'medium', cliSettings = {} } = {}) {
  const settings = normalizeCliSettings('codex', cliSettings);
  const taskEff = String(taskEffort || 'medium').toLowerCase();
  const effectiveReasoning = settings.reasoningEffort
    || (taskEff === 'fast' ? 'low' : taskEff === 'high' ? 'high' : taskEff === 'max' ? 'xhigh' : null);
  const args = [
    'exec', '--ephemeral', '--ignore-user-config', '--sandbox', 'read-only',
    '--skip-git-repo-check', '--json', '--color', 'never',
    '--output-schema', schemaPath, '--cd', cwd,
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"'
  ];
  if (effectiveReasoning) args.push('-c', `model_reasoning_effort="${effectiveReasoning}"`);
  if (settings.serviceTier) args.push('-c', `service_tier="${settings.serviceTier}"`);
  if (settings.verbosity) args.push('-c', `model_verbosity="${settings.verbosity}"`);
  for (const feature of ['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent', 'browser_use', 'computer_use', 'image_generation', 'in_app_browser', 'goals', 'memories', 'workspace_dependencies']) {
    args.push('--disable', feature);
  }
  if (model) args.push('--model', model);
  args.push('-');
  return args;
}

export function buildClaudeExecArgs({ schemaJson, systemPrompt, model = null, taskEffort = 'medium', cliSettings = {}, includeEffort = true } = {}) {
  const settings = normalizeCliSettings('claude', cliSettings);
  const taskEff = String(taskEffort || 'medium').toLowerCase();
  const effectiveEffort = settings.effort
    || (taskEff === 'fast' ? 'low' : taskEff === 'high' ? 'high' : taskEff === 'max' ? 'max' : null);
  const args = [
    '--print', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--tools', '', '--disable-slash-commands', '--no-chrome',
    '--permission-mode', 'dontAsk', '--setting-sources', '',
    '--settings', JSON.stringify({ disableAllHooks: true, enabledPlugins: {} }),
    '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: {} }),
    '--max-turns', '3', '--json-schema', schemaJson,
    '--system-prompt', systemPrompt
  ];
  if (model) args.push('--model', model);
  if (includeEffort && effectiveEffort) args.push('--effort', effectiveEffort);
  return args;
}

/** Experimental bridge: CLI turns are visible, underlying CLI transport retries are opaque. */
export class CodexProvider {
  constructor({id='codex-cli',label='Codex CLI · live experimental bridge',binary=process.env.G0D_CODEX_BINARY||'codex',timeoutMs=120000,model,environment=process.env,tier='frontier',subscriptionId='codex-cli',cliSettings={}}={}) {
    Object.assign(this,{id,label,binary,timeoutMs,model,subscriptionId,cliSettings:normalizeCliSettings('codex',cliSettings),tier:inferProviderTier({id,model,tier})});cliEnvironments.set(this,cliEnvironment(environment));this.kind='codex';this.available=true;
    this.accounting='CLI turns and reported tokens; underlying provider attempts are opaque';
    this.capabilities=providerCapabilities(false,'bridge');
    this.children=new Set();this.closed=false;this.closePromise=null;
  }
  async turn(context,{signal,policySignal,turnTimeoutMs,onDelta,privacy=DEFAULT_PRIVACY_SETTINGS,onOutbound,extraSecrets}={}) {
    signal = withPolicySignal(signal, policySignal);
    if(this.closed)throw Object.assign(new Error('Codex provider is closed'),{code:'PROVIDER_CLOSED',retryable:false});
    const environment=cliEnvironments.get(this);
    if(!environment)throw Object.assign(new Error('Codex provider is closed'),{code:'PROVIDER_CLOSED',retryable:false});
    if(signal?.aborted)throw signal.reason||Object.assign(new Error('Codex request cancelled'),{code:'cancelled'});
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:codex', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: context, count: 0 } : redactOutboundValue(context, extraSecrets || environmentSecrets());
    context = cleaned.value;
    onOutbound?.({ providerId: this.id, host: 'cli:codex', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const tools = selectProgressiveTools(context.tools ?? canonicalTools, context, { tier: this.tier });
    // Generate from the advertised registry each turn: a new broker tool cannot silently
    // disappear behind a stale CLI schema, and a restricted turn cannot gain extra tools.
    const schemaDir=await fs.mkdtemp(path.join(tmpdir(),'g0d-decision-'));
    try {
    const schema=path.join(schemaDir,'decision.schema.json');
    await fs.writeFile(schema,JSON.stringify(decisionSchema(tools)),{mode:0o600});
    const imagePaths = [];
    const combinedImages = [...(Array.isArray(context.task?.attachments) ? context.task.attachments : []), ...(Array.isArray(context.visualObservations) ? context.visualObservations : [])];
    for (let i = 0; i < Math.min(8, combinedImages.length); i++) {
      const m = String(combinedImages[i]?.dataUrl || '').match(/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
      if (!m || m[2].length > 14 * 1024 * 1024) continue;
      const imgFile = path.join(schemaDir, `img-${i}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`);
      await fs.writeFile(imgFile, Buffer.from(m[2], 'base64'), { mode: 0o600 });
      imagePaths.push(imgFile);
    }
    const args = buildCodexExecArgs({
      schemaPath: schema,
      cwd: context.task?.workspace || schemaDir,
      model: this.model || null,
      taskEffort: context.task?.effort || 'medium',
      cliSettings: this.cliSettings
    });
    if (imagePaths.length) {
      const dashIdx = args.lastIndexOf('-');
      const imgFlags = imagePaths.flatMap(p => ['--image', p]);
      if (dashIdx >= 0) args.splice(dashIdx, 0, ...imgFlags);
      else args.push(...imgFlags);
    }
    const prompt=compilePrompt({...context,tools})+`\n\nThis is a planner-only bridge. DO NOT invoke any Codex tools. Return only the JSON schema next-action envelope. Use the supplied file contents directly. Batch independent edits and run verification after the edits in the same ordered batch when possible. After success, report the result immediately.\n`+
      `For tool actions set type="tool", calls=[{id:"a stable unique identifier",name:"repo.write",arguments:"a JSON string of arguments"}], text="optional brief progress or empty", finish="continue".\n`+
      `Available tools: ${JSON.stringify(tools)}\n`+
      `For a final response set type="message",calls=[],text="summary",finish="done". Native tool actions are unavailable; the outer local tool broker executes the described calls.`;
    const result=await new Promise((resolve,reject)=>{
      // Temp/schema preparation yields. Close or cancellation during that work
      // must never spawn a late child or fall back to process.env inheritance.
      if(this.closed||cliEnvironments.get(this)!==environment){reject(Object.assign(new Error('Codex provider is closed'),{code:'PROVIDER_CLOSED',retryable:false}));return;}
      if(signal?.aborted){reject(Object.assign(new Error('Codex bridge cancelled'),{code:'cancelled'}));return;}
      const spawnTarget = resolveSpawnTarget(this.binary, args, { env: environment });
      const child=spawn(spawnTarget.command,spawnTarget.args,{stdio:['pipe','pipe','pipe'],env:environment,detached:process.platform!=='win32',windowsHide:true,...(spawnTarget.options||{})});
      const outChunks=[],errChunks=[];
      let outBytes=0,errBytes=0,settled=false,killTimer,terminating=false,closed=false,resolveExit,streamBuf='';
      const streamDecoder = new StringDecoder('utf8');
      const emittedReasoningLen = new Map();
      const exited=new Promise(resolve=>{resolveExit=resolve;});
      const kill=()=>{
        // A reaped leader may still have descendants holding its inherited pipes.
        // Keep terminating the owned process group until the close event, not just exit.
        if(terminating||closed||!Number.isInteger(child.pid))return;terminating=true;
        try{if(process.platform!=='win32')process.kill(-child.pid,'SIGTERM');else killProcessTree(child.pid,'SIGTERM');}catch{}
        killTimer=setTimeout(()=>{try{if(process.platform!=='win32')process.kill(-child.pid,'SIGKILL');else killProcessTree(child.pid,'SIGKILL');}catch{}},500);
      };
      const record={child,exited,terminate:kill};this.children.add(record);
      const done=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);};
      const abort=()=>{
        kill();
        const isTimeout = signal?.reason?.name === 'TimeoutError' || signal?.reason?.code === 'PROVIDER_TIMEOUT' || signal?.reason?.code === 'ETIMEDOUT';
        done(isTimeout
          ? Object.assign(new Error('Codex bridge timed out'), { code: 'PROVIDER_TIMEOUT', retryable: true })
          : Object.assign(new Error('Codex bridge cancelled'), { code: 'cancelled' }));
      };
      const cliTimeoutMs = Number.isFinite(turnTimeoutMs) && turnTimeoutMs > 0 ? Math.max(this.timeoutMs, turnTimeoutMs) : this.timeoutMs;
      const timer=setTimeout(()=>{kill();done(Object.assign(new Error('Codex bridge timed out'),{code:'ETIMEDOUT',retryable:true}));},cliTimeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort',abort,{once:true});
      child.on('error',e=>{
        closed=true;clearTimeout(killTimer);this.children.delete(record);resolveExit();
        done(['ENOENT','EACCES'].includes(e.code)
          ? Object.assign(new Error(`Codex CLI could not start (${e.code}): ${e.message}`,{cause:e}),{code:'provider_configuration',osCode:e.code,retryable:false})
          : e);
      });
      child.stdout.on('data',b=>{
        outBytes+=b.byteLength;
        if(outBytes>16*1024*1024){kill();done(Object.assign(new Error('Codex bridge output limit'),{code:'tool_protocol'}));return;}
        outChunks.push(b);
        if (onDelta) {
          streamBuf += streamDecoder.write(b);
          const lines = streamBuf.split('\n');
          streamBuf = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const ev = JSON.parse(line);
              if (ev.type === 'reasoning.delta' && typeof ev.delta === 'string' && ev.delta) {
                try { onDelta({ type: 'thinking', text: ev.delta }); } catch {}
              } else if ((ev.type === 'item.completed' || ev.type === 'item.updated') && ev.item?.type === 'reasoning') {
                const fullText = typeof ev.item.text === 'string' ? ev.item.text : Array.isArray(ev.item.summary) ? ev.item.summary.map(s => s?.text || s || '').join('\n') : '';
                const itemKey = String(ev.item.id || 'reasoning');
                const prevLen = emittedReasoningLen.get(itemKey) || 0;
                if (fullText.length > prevLen) {
                  const suffix = fullText.slice(prevLen);
                  emittedReasoningLen.set(itemKey, fullText.length);
                  try { onDelta({ type: 'thinking', text: suffix + (ev.type === 'item.completed' ? '\n' : '') }); } catch {}
                }
              }
            } catch {}
          }
        }
      });
      child.stderr.on('data',b=>{if(errBytes<65536){errChunks.push(b);errBytes+=b.byteLength;}});
      child.on('close',code=>{
        closed=true;
        clearTimeout(killTimer);
        this.children.delete(record);resolveExit();
        const out=Buffer.concat(outChunks).toString('utf8');
        const rawErr=Buffer.concat(errChunks).toString('utf8').slice(-8000);
        const err=redactOutboundText(rawErr, extraSecrets || environmentSecrets()).text;
        const failures=out.split('\n').flatMap(line=>{try{const event=JSON.parse(line);return ['error','turn.failed'].includes(event.type)?[event]:[];}catch{return [];}});
        const messages=failures.map(event=>event.message||event.error?.message||'Provider request failed.');
        const diagnostic=redactOutboundText(messages.at(-1)||err.slice(-1200), extraSecrets || environmentSecrets()).text;
        const classification=classifyProviderFailure([...messages,err].join('\n'),failures.flatMap(event=>[event.code,event.error?.code]));
        code===0?done(null,{out,err}):done(Object.assign(new Error(`Codex bridge exited ${code}: ${diagnostic}`),classification));
      });
      if(signal?.aborted){abort();return;}
      child.stdin.on('error',()=>{});child.stdin.end(prompt);
    });
    const events=result.out.split('\n').filter(Boolean).flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}});
    const forbidden=events.find(e=>['command_execution','mcp_tool_call','web_search','file_change'].includes(e.item?.type));
    if(forbidden)throw Object.assign(new Error('Planner-only bridge attempted an internal tool; response rejected'),{code:'tool_protocol'});
    const reasoningParts = events
      .filter(e => e.type === 'item.completed' && e.item?.type === 'reasoning')
      .map(e => typeof e.item.text === 'string' ? e.item.text : Array.isArray(e.item.summary) ? e.item.summary.map(s => s?.text || s || '').join('\n') : '')
      .filter(Boolean);
    const thinking = reasoningParts.join('\n').trim();
    const messages=events.filter(e=>e.type==='item.completed'&&e.item?.type==='agent_message');
    const last=messages.at(-1)?.item?.text;
    if(!last)throw Object.assign(new Error(`No structured response from Codex bridge: ${result.err.slice(-800)}`),{code:'tool_protocol'});
    let value;try{value=JSON.parse(last);}catch{throw Object.assign(new Error('Codex bridge did not return valid decision JSON'),{code:'tool_protocol'});}
    if(!value||typeof value!=='object'||Array.isArray(value)||!['tool','message'].includes(value.type)||!Array.isArray(value.calls)||typeof value.text!=='string'||!['continue','done','refusal'].includes(value.finish)||Object.keys(value).some(key=>!['type','calls','text','finish'].includes(key)))throw Object.assign(new Error('Codex bridge returned an invalid decision envelope'),{code:'tool_protocol'});
    if((value.type==='tool'&&(!value.calls.length||value.finish!=='continue'))||(value.type==='message'&&value.calls.length))throw Object.assign(new Error('Codex bridge returned inconsistent decision fields'),{code:'tool_protocol'});
    const meta={usage:events.findLast(e=>e.type==='turn.completed')?.usage||null,model:this.model||'codex-configured-default',evidenceKind:'live_codex_cli',accounting:this.accounting,...formatThinking(thinking)};
    if(value.type==='tool')return{type:'tool',calls:normalizeCalls(value.calls,toolAliases(tools),tools),...(value.text.trim() ? { text: value.text } : {}),...meta};
    return{type:'message',text:value.text||'',finish:value.finish||'done',...meta};
    } finally { await fs.rm(schemaDir,{recursive:true,force:true}); }
  }
  async draft(messages = [], signal, _maxTokens = 1000, _params = {}, { policySignal, reasoningEffort, privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound, extraSecrets } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Codex provider is closed.', retryable: false };
    const environment = cliEnvironments.get(this);
    if (!environment) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Codex provider is closed.', retryable: false };
    if (signal?.aborted) return { type: 'error', code: 'cancelled', message: 'Codex request cancelled.', retryable: false };
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:codex', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: messages, count: 0 } : redactOutboundValue(messages, extraSecrets || environmentSecrets());
    onOutbound?.({ providerId: this.id, host: 'cli:codex', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const promptText = [
      'CRITICAL: Planner/advisory text-only call. DO NOT invoke any Codex built-in tools.',
      ...(Array.isArray(cleaned.value) ? cleaned.value.map(m => `${String(m?.role || 'user').toUpperCase()}:\n${String(m?.content || '')}`) : [String(cleaned.value || '')])
    ].join('\n\n');
    const working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-codex-draft-'));
    try {
      const args = [
        'exec', '--ephemeral', '--ignore-user-config', '--sandbox', 'read-only',
        '--skip-git-repo-check', '--json', '--color', 'never', '--cd', working,
        '-c', 'approval_policy="never"', '-c', 'web_search="disabled"'
      ];
      for (const feature of ['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent', 'browser_use', 'computer_use', 'image_generation', 'in_app_browser', 'goals', 'memories', 'workspace_dependencies']) {
        args.push('--disable', feature);
      }
      const effort = normalizeCliSettings('codex', { reasoningEffort }).reasoningEffort;
      if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
      if (this.model) args.push('--model', this.model);
      args.push('-');
      const output = await runSubprocessPlanner(this, { args, cwd: working, signal, timeoutOverrideMs: 60000, input: promptText, env: environment, label: 'Codex' });
      const events = output.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      const text = events.filter(e => e.type === 'item.completed' && e.item?.type === 'agent_message').map(e => e.item?.text || '').join('\n').trim() || output.trim();
      const usage = events.findLast(e => e.type === 'turn.completed')?.usage || null;
      return { type: 'message', text, finish: 'done', usage, model: this.model || 'codex-configured-default' };
    } catch (err) {
      return { type: 'error', code: err?.code || 'provider_error', message: err?.message || 'Codex CLI draft failed.', retryable: Boolean(err?.retryable) };
    } finally {
      await fs.rm(working, { recursive: true, force: true });
    }
  }
  close() {
    if(this.closePromise)return this.closePromise;
    this.closed=true;this.available=false;cliEnvironments.delete(this);
    const records=[...this.children];
    for(const record of records)record.terminate();
    this.closePromise=Promise.all(records.map(record=>record.exited)).then(()=>undefined);
    return this.closePromise;
  }
}

/** Subscription-authenticated Claude Code planner. CLI owns authentication; the broker owns effects. */
export class ClaudeCodeProvider extends CodexProvider {
  constructor({id='claude-code',label='Claude Code · CLI default',binary=process.env.G0D_CLAUDE_BINARY||'claude',timeoutMs=120000,model,environment=process.env,subscriptionId='claude-code',cliSettings={}}={}) {
    super({id,label,binary,timeoutMs,model,environment,subscriptionId});
    this.kind='claude';
    this.cliSettings=normalizeCliSettings('claude',cliSettings);
    this.accounting='CLI turns and reported tokens; underlying provider attempts are opaque';
  }
  async turn(context,{signal,policySignal,turnTimeoutMs,privacy=DEFAULT_PRIVACY_SETTINGS,onOutbound,extraSecrets}={}) {
    signal = withPolicySignal(signal, policySignal);
    if(this.closed)throw Object.assign(new Error('Claude Code provider is closed'),{code:'PROVIDER_CLOSED',retryable:false});
    if(signal?.aborted)throw Object.assign(new Error('Claude Code bridge cancelled'),{code:'cancelled'});
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:claude', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: context, count: 0 } : redactOutboundValue(context, extraSecrets || environmentSecrets());
    context = cleaned.value;
    onOutbound?.({ providerId: this.id, host: 'cli:claude', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const tools=context.tools??canonicalTools;
    const working=await fs.mkdtemp(path.join(tmpdir(),'g0d-claude-planner-'));
    try {
      if(this.closed)throw Object.assign(new Error('Claude Code provider is closed'),{code:'PROVIDER_CLOSED',retryable:false});
      // --bare intentionally is not used: it disables subscription OAuth and keychain auth.
      // Empty setting sources, hooks and integrations keep task-side configuration out.
      const schemaJson = JSON.stringify(decisionSchema(tools));
      const systemPrompt = compileInstructions(context)+'\nThis is a planner-only bridge. Do not invoke native tools. Return one next-action decision. The outer local tool broker executes the described calls.';
      const args = buildClaudeExecArgs({
        schemaJson,
        systemPrompt,
        model: this.model || null,
        taskEffort: context.task?.effort || 'medium',
        cliSettings: this.cliSettings,
        includeEffort: true
      });
      const input = compileTaskContext({...context,tools});
      let output;
      try {
        output = await runClaudePlanner(this,{args,cwd:working,signal,turnTimeoutMs,input});
      } catch (err) {
        if (args.includes('--effort') && (err?.code === 'UNSUPPORTED_CLI_FLAG' || /unknown option|unrecognized|invalid option/i.test(String(err?.message || '')))) {
          const fallbackArgs = buildClaudeExecArgs({ schemaJson, systemPrompt, model: this.model || null, taskEffort: context.task?.effort || 'medium', cliSettings: this.cliSettings, includeEffort: false });
          output = await runClaudePlanner(this,{args:fallbackArgs,cwd:working,signal,turnTimeoutMs,input});
        } else {
          throw err;
        }
      }
      const events=output.split('\n').filter(line=>line.trim()).map(line=>{
        try{return JSON.parse(line);}catch{throw Object.assign(new Error('Claude Code returned invalid event JSON'),{code:'tool_protocol'});}
      });
      const internalCall=events.flatMap(event=>event.message?.content||[]).find(block=>
        (block.type==='tool_use'||block.type==='server_tool_use')&&block.name!=='StructuredOutput');
      if(internalCall)throw Object.assign(new Error('Planner-only Claude Code bridge attempted an internal tool; response rejected'),{code:'tool_protocol'});
      const result=events.findLast(event=>event.type==='result');
      if(!result)throw Object.assign(new Error('Claude Code returned no result'),{code:'tool_protocol'});
      if(result.is_error||result.subtype&&result.subtype!=='success') {
        const resHint = String(result.result || result.error || '');
        if (/rate\s*limit|too many requests|429|overloaded|529|capacity|try again later/i.test(resHint)) {
          throw Object.assign(new Error('Claude Code hit a temporary rate limit or capacity spike; retrying.'), { code: 'rate_limit', retryable: true });
        }
        if (/50[0234]|internal server error|bad gateway|service unavailable|econnreset|etimedout|und_err_|socket hang up|fetch failed|timed out/i.test(resHint)) {
          throw Object.assign(new Error('Claude Code hit a transient server or network error; retrying.'), { code: 'PROVIDER_ERROR', retryable: true });
        }
        throw Object.assign(new Error('Claude Code could not complete the planner request. Check CLI sign-in, model access and usage limits.'),{code:'provider_configuration',retryable:false});
      }
      const value=result.structured_output;
      if(!value||typeof value!=='object'||Array.isArray(value)||!['tool','message'].includes(value.type)||!Array.isArray(value.calls)||typeof value.text!=='string'||!['continue','done','refusal'].includes(value.finish)||Object.keys(value).some(key=>!['type','calls','text','finish'].includes(key)))throw Object.assign(new Error('Claude Code returned an invalid decision envelope'),{code:'tool_protocol'});
      if((value.type==='tool'&&(!value.calls.length||value.finish!=='continue'))||(value.type==='message'&&value.calls.length))throw Object.assign(new Error('Claude Code returned inconsistent decision fields'),{code:'tool_protocol'});
      const meta={usage:result.usage||null,model:this.model||'claude-cli-default',evidenceKind:'live_claude_cli',accounting:this.accounting};
      return value.type==='tool'?{type:'tool',calls:normalizeCalls(value.calls,toolAliases(tools),tools),...meta}:{type:'message',text:value.text,finish:value.finish,...meta};
    } finally {await fs.rm(working,{recursive:true,force:true});}
  }
  async draft(messages = [], signal, _maxTokens = 1000, _params = {}, { policySignal, privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound, extraSecrets } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Claude Code provider is closed.', retryable: false };
    if (signal?.aborted) return { type: 'error', code: 'cancelled', message: 'Claude Code request cancelled.', retryable: false };
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:claude', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: messages, count: 0 } : redactOutboundValue(messages, extraSecrets || environmentSecrets());
    onOutbound?.({ providerId: this.id, host: 'cli:claude', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const list = Array.isArray(cleaned.value) ? cleaned.value : [{ role: 'user', content: String(cleaned.value || '') }];
    const sys = [
      'CRITICAL: Planner/advisory text-only call. Do not invoke any native tools.',
      ...list.filter(m => m?.role === 'system').map(m => String(m.content || ''))
    ].filter(Boolean).join('\n\n');
    const userPrompt = list.filter(m => m?.role !== 'system').map(m => `${String(m?.role || 'user').toUpperCase()}:\n${String(m?.content || '')}`).join('\n\n') || 'Continue.';
    const working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-claude-draft-'));
    try {
      const args = [
        '--print', '--output-format', 'stream-json', '--verbose',
        '--no-session-persistence', '--tools', '', '--disable-slash-commands', '--no-chrome',
        '--permission-mode', 'dontAsk', '--setting-sources', '',
        '--settings', JSON.stringify({ disableAllHooks: true, enabledPlugins: {} }),
        '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: {} }),
        '--max-turns', '2', '--system-prompt', sys
      ];
      if (this.model) args.push('--model', this.model);
      const output = await runClaudePlanner(this, { args, cwd: working, signal, turnTimeoutMs: 60000, input: userPrompt });
      const events = output.split('\n').filter(l => l.trim()).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
      const result = events.findLast(e => e.type === 'result');
      if (result && (result.is_error || (result.subtype && result.subtype !== 'success'))) {
        const resHint = String(result.result || result.error || '');
        const isRate = /rate\s*limit|too many requests|429|overloaded|529|capacity/i.test(resHint);
        return { type: 'error', code: isRate ? 'rate_limit' : 'provider_configuration', message: isRate ? 'Claude Code hit a temporary rate limit.' : 'Claude Code could not complete the advisory request.', retryable: isRate };
      }
      const assistantText = events.flatMap(e => e.message?.content || []).filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('').trim();
      const text = (typeof result?.result === 'string' && result.result.trim()) ? result.result.trim() : assistantText;
      return { type: 'message', text, finish: 'done', usage: result?.usage || null, model: this.model || 'claude-cli-default' };
    } catch (err) {
      return { type: 'error', code: err?.code || 'provider_error', message: err?.message || 'Claude Code CLI draft failed.', retryable: Boolean(err?.retryable) };
    } finally {
      await fs.rm(working, { recursive: true, force: true });
    }
  }
}

// Subscription bridges inherit only process basics, CLI-owned auth locations and
// owner-configured transport settings. API credentials never cross providers,
// and vendor CLI telemetry/update beacons are forcibly disabled.
export function cliEnvironment(environment=process.env) {
  const names=new Set(['HOME','USER','LOGNAME','PATH','SHELL','TMPDIR','TMP','TEMP','LANG','TZ','TERM','COLORTERM','NO_COLOR','CI','CODEX_HOME','CLAUDE_CONFIG_DIR','GEMINI_CONFIG_DIR','GOOGLE_CLOUD_PROJECT','GOOGLE_CLOUD_LOCATION','GH_CONFIG_DIR','COPILOT_CONFIG_DIR','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','SYSTEMROOT','SystemRoot','WINDIR','COMSPEC','USERPROFILE','APPDATA','LOCALAPPDATA','HOMEDRIVE','HOMEPATH','PATHEXT','SSL_CERT_FILE','SSL_CERT_DIR','NODE_EXTRA_CA_CERTS','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy']);
  const base=Object.fromEntries(Object.entries(environment).filter(([name])=>names.has(name)||/^LC_[A-Z_]+$/.test(name)));
  return { ...base, ...CLI_NO_TELEMETRY_ENV };
}

// Do not let an API-key environment override the explicitly selected subscription login.
export function claudeSubscriptionEnvironment(environment=process.env) {
  const env=cliEnvironment(environment);
  for(const key of ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_OAUTH_TOKEN','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY','CLAUDE_CODE_SIMPLE','CLAUDECODE'])delete env[key];
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1';
  return env;
}

export function geminiSubscriptionEnvironment(environment=process.env) {
  const env=cliEnvironment(environment);
  for(const key of ['GEMINI_API_KEY','GOOGLE_API_KEY','GOOGLE_APPLICATION_CREDENTIALS','GOOGLE_GENAI_USE_VERTEXAI','ANTHROPIC_API_KEY','OPENAI_API_KEY'])delete env[key];
  return env;
}

export function antigravitySubscriptionEnvironment(environment=process.env) {
  const env=cliEnvironment(environment);
  for(const key of ['GEMINI_API_KEY','GOOGLE_API_KEY','GOOGLE_APPLICATION_CREDENTIALS','GOOGLE_GENAI_USE_VERTEXAI','ANTHROPIC_API_KEY','OPENAI_API_KEY'])delete env[key];
  return env;
}

export function copilotSubscriptionEnvironment(environment=process.env) {
  const env=cliEnvironment(environment);
  for(const key of ['OPENAI_API_KEY','ANTHROPIC_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY'])delete env[key];
  return env;
}

export function grokSubscriptionEnvironment(environment=process.env) {
  const env=cliEnvironment(environment);
  for(const key of ['XAI_API_KEY','OPENAI_API_KEY','ANTHROPIC_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY'])delete env[key];
  return env;
}

export function parsePlannerDecisionEnvelope(rawText, tools, providerLabel = 'CLI bridge') {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw Object.assign(new Error(`No structured response from ${providerLabel}`), { code: 'tool_protocol' });
  }
  const trimmed = rawText.trim();
  const candidates = [trimmed];
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]?.trim()) candidates.push(m[1].trim());
  }
  const firstBrace = trimmed.indexOf('{'), lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  const isValidShape = v => Boolean(
    v && typeof v === 'object' && !Array.isArray(v)
    && ['tool', 'message'].includes(v.type)
    && Array.isArray(v.calls)
    && typeof v.text === 'string'
    && ['continue', 'done', 'refusal'].includes(v.finish)
    && !Object.keys(v).some(key => !['type', 'calls', 'text', 'finish'].includes(key))
  );
  let value = null;
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (isValidShape(parsed)) { value = parsed; break; }
      if (!value) value = parsed;
    } catch {}
  }
  if (!isValidShape(value)) {
    throw Object.assign(new Error(`${providerLabel} returned an invalid decision envelope`), { code: 'tool_protocol' });
  }
  if ((value.type === 'tool' && (!value.calls.length || value.finish !== 'continue'))
    || (value.type === 'message' && value.calls.length)) {
    throw Object.assign(new Error(`${providerLabel} returned inconsistent decision fields`), { code: 'tool_protocol' });
  }
  return value.type === 'tool'
    ? { type: 'tool', calls: normalizeCalls(value.calls, toolAliases(tools), tools), ...(value.text?.trim() ? { text: value.text } : {}) }
    : { type: 'message', text: value.text || '', finish: value.finish || 'done' };
}

function runSubprocessPlanner(owner, { args, cwd, signal, turnTimeoutMs, timeoutOverrideMs, input, env, label }) {
  return new Promise((resolve, reject) => {
    if (owner?.closed || !cliEnvironments.has(owner)) { reject(Object.assign(new Error(`${label} provider is closed.`), { code: 'PROVIDER_CLOSED', retryable: false })); return; }
    if (signal?.aborted) { reject(Object.assign(new Error(`${label} bridge cancelled`), { code: 'cancelled' })); return; }
    const spawnTarget = resolveSpawnTarget(owner.binary, args, { env });
    const child = spawn(spawnTarget.command, spawnTarget.args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env, detached: process.platform !== 'win32', windowsHide: true, ...(spawnTarget.options || {}) });
    const outChunks = [];
    let outBytes = 0, settled = false, closed = false, terminating = false, killTimer, resolveExit;
    const exited = new Promise(done => { resolveExit = done; });
    const kill = () => {
      if (terminating || closed || !Number.isInteger(child.pid)) return;
      terminating = true;
      try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM'); else killProcessTree(child.pid, 'SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else killProcessTree(child.pid, 'SIGKILL'); } catch {} }, 500);
    };
    const record = { child, exited, terminate: kill };
    owner.children.add(record);
    const done = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(value); };
    const abort = () => {
      kill();
      const isTimeout = signal?.reason?.name === 'TimeoutError' || signal?.reason?.code === 'PROVIDER_TIMEOUT' || signal?.reason?.code === 'ETIMEDOUT';
      done(isTimeout
        ? Object.assign(new Error(`${label} bridge timed out`), { code: 'PROVIDER_TIMEOUT', retryable: true })
        : Object.assign(new Error(`${label} bridge cancelled`), { code: 'cancelled' }));
    };
    const cliTimeoutMs = Number.isFinite(timeoutOverrideMs) && timeoutOverrideMs > 0
      ? timeoutOverrideMs
      : (Number.isFinite(turnTimeoutMs) && turnTimeoutMs > 0 ? Math.max(owner.timeoutMs, turnTimeoutMs) : owner.timeoutMs);
    const timer = setTimeout(() => { kill(); done(Object.assign(new Error(`${label} bridge timed out`), { code: 'ETIMEDOUT', retryable: true })); }, cliTimeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', () => {
      closed = true; clearTimeout(killTimer); owner.children.delete(record); resolveExit();
      done(Object.assign(new Error(`${label} CLI could not start. Check its installation.`), { code: 'provider_configuration', retryable: false }));
    });
    child.stdout.on('data', chunk => {
      outBytes += chunk.byteLength;
      if (outBytes > 16 * 1024 * 1024) {
        kill();
        done(Object.assign(new Error(`${label} bridge output exceeded its limit`), { code: 'tool_protocol' }));
        return;
      }
      outChunks.push(chunk);
    });
    // Capture bounded stderr ONLY for internal error classification — never forward raw stderr to tasks/UI/logs.
    let errSnippet = '';
    child.stderr.on('data', chunk => {
      if (errSnippet.length < 4096) errSnippet += chunk.toString('utf8');
    });
    child.on('close', code => {
      closed = true; clearTimeout(killTimer); owner.children.delete(record); resolveExit();
      if (code === 0) {
        done(null, Buffer.concat(outChunks).toString('utf8'));
        return;
      }
      const lowerErr = errSnippet.toLowerCase();
      if (/quota\s+reached|third-party\s+quota|daily\s+limit\s+reached|resets?\s+in\s+\d+\s*[mh]/i.test(lowerErr)) {
        const resetMatch = errSnippet.match(/resets?\s+in\s+[0-9]+[mh](?:[0-9]+[ms])?/i);
        const resetHint = resetMatch ? ` (${resetMatch[0]})` : '';
        done(Object.assign(new Error(`${label} CLI quota reached${resetHint}. Switch models or wait before retrying.`), { code: 'quota_exhausted', retryable: true, quotaExhausted: true, retryAfterMs: 300000 }));
      } else if (/429|rate[\s_-]?limit|quota|too many requests|resource_exhausted|overloaded|529|temporarily unavailable/i.test(lowerErr)) {
        done(Object.assign(new Error(`${label} CLI is temporarily rate-limited or overloaded.`), { code: 'rate_limit', retryable: true, retryAfterMs: 2500 }));
      } else if (/50[0234]|internal server error|bad gateway|service unavailable|econnreset|econnrefused|etimedout|und_err_|socket hang up|fetch failed|network error/i.test(lowerErr)) {
        done(Object.assign(new Error(`${label} CLI hit a transient server or network error.`), { code: 'PROVIDER_ERROR', retryable: true, retryAfterMs: 2000 }));
      } else if (/not logged in|unauthenticated|sign[\s-]?in|login required|expired token|invalid credentials/i.test(lowerErr)) {
        const hint = label === 'Antigravity' ? ' Run `agy login` to re-authenticate.' : '';
        done(Object.assign(new Error(`${label} CLI authentication required.${hint}`), { code: 'provider_configuration', retryable: false }));
      } else {
        done(Object.assign(new Error(`${label} CLI could not complete the request. Check CLI sign-in, model access and usage limits.`), { code: 'provider_configuration', retryable: false }));
      }
    });
    child.stdin.on('error', () => {});
    if (signal?.aborted) { abort(); return; }
    child.stdin.end(input);
  });
}

/** Subscription-authenticated Google Gemini CLI planner. CLI owns OAuth; the broker owns effects. */
export class GeminiCliProvider extends CodexProvider {
  constructor({ id = 'gemini-cli', label = 'Gemini CLI · CLI default', binary = process.env.G0D_GEMINI_BINARY || 'gemini', timeoutMs = 120000, model, environment = process.env, subscriptionId = 'gemini-cli', cliSettings = {} } = {}) {
    super({ id, label, binary, timeoutMs, model, environment, subscriptionId, cliSettings });
    this.kind = 'gemini-cli';
    this.tier = inferProviderTier({ id, model: model || 'gemini-2.5-pro' });
    this.accounting = 'CLI turns and reported stats; underlying provider attempts are opaque';
  }
  async turn(context, { signal, policySignal, turnTimeoutMs, privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound, extraSecrets } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) throw Object.assign(new Error('Gemini CLI provider is closed'), { code: 'PROVIDER_CLOSED', retryable: false });
    if (signal?.aborted) throw Object.assign(new Error('Gemini CLI bridge cancelled'), { code: 'cancelled' });
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:gemini', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: context, count: 0 } : redactOutboundValue(context, extraSecrets || environmentSecrets());
    context = cleaned.value;
    onOutbound?.({ providerId: this.id, host: 'cli:gemini', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const tools = context.tools ?? canonicalTools;
    const working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-gemini-planner-'));
    try {
      if (this.closed) throw Object.assign(new Error('Gemini CLI provider is closed'), { code: 'PROVIDER_CLOSED', retryable: false });
      const directive = 'Return ONLY one valid JSON object matching the next-action decision envelope (no markdown fences, no commentary). Do not invoke any native Gemini CLI tools.';
      const args = ['--prompt', directive, '--output-format', 'json'];
      if (this.model) args.push('--model', this.model);
      const stdinPayload = `${compilePrompt({ ...context, tools })}\n\n` +
        `This is a planner-only bridge. DO NOT invoke any Gemini CLI tools. Return ONLY raw JSON matching:\n` +
        `{"type":"tool"|"message","calls":[{"id":"unique","name":"tool.name","arguments":"JSON string"}],"text":"","finish":"continue"|"done"|"refusal"}\n` +
        `Available tools: ${JSON.stringify(tools)}\n` +
        `For tool actions set type="tool", calls=[...], text="optional 1-2 sentence progress aside at phase transitions (or empty string)", finish="continue". For final replies set type="message", calls=[], text="summary", finish="done".`;
      const baseEnv = cliEnvironments.get(this);
      if (this.closed || !baseEnv) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Gemini CLI provider is closed.', retryable: false };
      const env = geminiSubscriptionEnvironment(baseEnv);
      const output = await runSubprocessPlanner(this, { args, cwd: working, signal, turnTimeoutMs, input: stdinPayload, env, label: 'Gemini' });
      let envelopeText = output, usage = null, parsed = null;
      const trimmedOut = output.trim();
      try { parsed = JSON.parse(trimmedOut); } catch {
        const fb = trimmedOut.indexOf('{'), lb = trimmedOut.lastIndexOf('}');
        if (fb >= 0 && lb > fb) { try { parsed = JSON.parse(trimmedOut.slice(fb, lb + 1)); } catch {} }
      }
      if (parsed && typeof parsed === 'object') {
        if ((parsed.stats?.tools?.totalCalls || 0) > 0) {
          throw Object.assign(new Error('Planner-only Gemini CLI bridge attempted an internal tool; response rejected'), { code: 'tool_protocol' });
        }
        if (typeof parsed.response === 'string') envelopeText = parsed.response;
        else if (typeof parsed.text === 'string' && !parsed.type) envelopeText = parsed.text;
        if (parsed.stats) usage = parsed.stats;
      }
      const decision = parsePlannerDecisionEnvelope(envelopeText, tools, 'Gemini CLI');
      return { ...decision, usage, model: this.model || 'gemini-cli-default', evidenceKind: 'live_gemini_cli', accounting: this.accounting };
    } finally { await fs.rm(working, { recursive: true, force: true }); }
  }
  async draft(messages = [], signal, _maxTokens = 1000, _params = {}, { policySignal, privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound, extraSecrets } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Gemini CLI provider is closed.', retryable: false };
    if (signal?.aborted) return { type: 'error', code: 'cancelled', message: 'Gemini CLI request cancelled.', retryable: false };
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:gemini', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: messages, count: 0 } : redactOutboundValue(messages, extraSecrets || environmentSecrets());
    onOutbound?.({ providerId: this.id, host: 'cli:gemini', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const promptText = [
      'CRITICAL: Planner/advisory text-only call. DO NOT invoke any Gemini CLI built-in tools.',
      ...(Array.isArray(cleaned.value) ? cleaned.value.map(m => `${String(m?.role || 'user').toUpperCase()}:\n${String(m?.content || '')}`) : [String(cleaned.value || '')])
    ].join('\n\n');
    const working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-gemini-draft-'));
    try {
      const directive = 'Read the advisory prompt from stdin and respond directly. Do not invoke any native Gemini CLI tools.';
      const args = ['--prompt', directive, '--output-format', 'json'];
      if (this.model) args.push('--model', this.model);
      const baseEnv = cliEnvironments.get(this);
      if (this.closed || !baseEnv) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Gemini CLI provider is closed.', retryable: false };
      const env = geminiSubscriptionEnvironment(baseEnv);
      const output = await runSubprocessPlanner(this, { args, cwd: working, signal, timeoutOverrideMs: 60000, input: promptText, env, label: 'Gemini' });
      let text = output.trim(), parsed = null;
      try { parsed = JSON.parse(text); } catch {
        const fb = text.indexOf('{'), lb = text.lastIndexOf('}');
        if (fb >= 0 && lb > fb) { try { parsed = JSON.parse(text.slice(fb, lb + 1)); } catch {} }
      }
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.response === 'string') text = parsed.response;
        else if (typeof parsed.text === 'string') text = parsed.text;
      }
      return { type: 'message', text, finish: 'done', usage: parsed?.stats || null, model: this.model || 'gemini-cli-default' };
    } catch (err) {
      return { type: 'error', code: err?.code || 'provider_error', message: err?.message || 'Gemini CLI draft failed.', retryable: Boolean(err?.retryable) };
    } finally {
      await fs.rm(working, { recursive: true, force: true });
    }
  }
}

function compactToolCatalog(tools = []) {
  return tools.map(t => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}

function antigravityContractSignature(context) {
  const task = context.task || {};
  // Keep overseerGuidance and probeProgress out of the session-busting hash — they are
  // already delivered in buildAntigravityDeltaPayload so Neon retains its warm KV-cache!
  return createHash('sha256').update(JSON.stringify({
    objective: task.objective || '',
    constraints: task.constraints || [],
    planMode: Boolean(task.planMode),
    effort: task.effort || 'medium',
    mediumPrompt: context.transparency?.prompts?.effortMedium,
    contextMode: task.contextMode || 'unified',
    execution: task.execution || null,
    checks: (task.checks || []).map(c => ({ name: c?.name, command: c?.command })),
    persona: task.persona || 'plinian',
  })).digest('hex');
}

function buildAntigravityDeltaPayload(context, cached) {
  const lastEventSeq = cached?.lastEventSeq || 0;
  const prevFollowupsCount = cached?.followupsCount || 0;
  const prevFiles = cached?.fileSnapshots instanceof Map ? cached.fileSnapshots : new Map();
  const task = context.task || {};
  const history = Array.isArray(context.history) ? context.history : [];
  const deltaEvents = history
    .filter(e => e && Number.isInteger(e.seq) && e.seq > lastEventSeq && !['model.request', 'model.response', 'tool.started'].includes(e.type))
    .map(({ seq, type, data }) => ({ seq, type, data }));
  const fileIndex = (context.files || []).map(f => {
    const prev = prevFiles.get(f.path);
    const includeContent = typeof f.content === 'string' && (!prev || prev.sha256 !== f.sha256 || !prev.hasContent);
    return {
      path: f.path,
      sha256: f.sha256,
      bytes: f.bytes,
      ...(includeContent ? { content: f.content } : {}),
    };
  });
  const followups = Array.isArray(task.followups) ? task.followups : [];
  const newFollowups = followups.slice(prevFollowupsCount);
  const delta = {
    task: {
      id: task.id,
      calls: task.calls,
      remainingCalls: context.remainingCalls,
      snapshotHash: context.snapshotHash,
      verification: task.verificationSummary || null,
      probeProgress: task.probeProgress || null,
    },
    eventsSinceLastTurn: deltaEvents,
    currentFiles: fileIndex,
    ...(Array.isArray(task.todos) && task.todos.length ? { todos: task.todos } : {}),
    ...(newFollowups.length ? { newFollowups } : {}),
    ...(task.overseerGuidance ? { overseerGuidance: String(task.overseerGuidance).slice(0, 600) } : {}),
  };
  return `Continue the task using the HOST-MEDIATED JSON TOOL BRIDGE.\n` +
    `PROTOCOL CLARITY: Do NOT invoke your native CLI/host tools (read_file, write_file, run_command, etc. — those point to an isolated scratch dir and are intentionally disabled). Instead, execute all real workspace actions (repo.read, repo.write, repo.patch, process.run, etc.) by returning ONE raw JSON object matching {"type":"tool"|"message","calls":[{"id":"unique","name":"tool.name","arguments":"JSON string"}],"text":"","finish":"continue"|"done"|"refusal"} (no markdown fences, no prose). Emitting that JSON object IS how you invoke tools here; there is no tool-access conflict.\n` +
    `EFFICIENCY: Calls in calls:[...] execute sequentially in order — batch repo.write/repo.patch AND verification (process.run / check.run) in ONE turn. Omit expectedHash on repo.write. Clean up any temporary test files inside the same shell command. Once verified, immediately return type="message", finish="done".\n\n` +
    `Delta since your last turn (JSON):\n${JSON.stringify(delta)}`;
}

/** Subscription-authenticated Google Antigravity CLI (agy) planner. CLI owns Google auth; the broker owns effects. */
export class AntigravityCliProvider extends CodexProvider {
  constructor({ id = 'antigravity-cli', label = 'Google Antigravity (agy) · CLI default', binary = process.env.G0D_ANTIGRAVITY_BINARY || 'agy', timeoutMs = 180000, model, environment = process.env, subscriptionId = 'antigravity-cli', cliSettings = {}, useAcp } = {}) {
    super({ id, label, binary, timeoutMs, model, environment, subscriptionId, cliSettings });
    this.kind = 'antigravity-cli';
    this.tier = inferProviderTier({ id, model: model || 'gemini-4-neon-high' });
    this.accounting = 'Antigravity CLI turns and reported usage; underlying provider attempts are opaque';
    this.sessions = new Map();
    this.inFlightSessions = new Set();
    this.inFlightPromises = new Map();
    this.acpPool = new AcpSessionPool({ maxClients: 8 });
    this._acpUnsupported = false;
    this._acpEverSucceeded = false;
    const transportPref = String(cliSettings?.transport || '').toLowerCase();
    const envFlag = environment?.G0D_AGY_ACP ?? process.env.G0D_AGY_ACP;
    if (typeof useAcp === 'boolean') this.acpEnabled = useAcp;
    else if (transportPref === 'subprocess' || envFlag === '0') this.acpEnabled = false;
    else if (transportPref === 'acp' || envFlag === '1') this.acpEnabled = true;
    else this.acpEnabled = path.basename(String(binary || '')) === 'agy';
  }
  acpStatus() {
    return this.acpPool.status();
  }
  async dropTaskSession(taskId) {
    if (!taskId) return;
    this.sessions.delete(taskId);
    await this.acpPool.drop(`task:${taskId}`).catch(() => {});
  }
  async closeAllSessions() {
    this.sessions.clear();
    await this.acpPool.closeAll().catch(() => {});
  }
  async close() {
    this.closed = true;
    this.sessions.clear();
    this.inFlightSessions.clear();
    await this.acpPool.closeAll().catch(() => {});
    return super.close();
  }
  historyClient(cwd) {
    const env = cliEnvironments.get(this);
    if (!env || this.closed) throw Error('Antigravity connection closed');
    return new AcpClient({
      binary: this.binary, args: ['acp', '--sandbox', '--disable-telemetry'], cwd,
      env: antigravitySubscriptionEnvironment(env),
      permissionHandler: () => ({ outcome: { outcome: 'cancelled' } }),
    });
  }
  async _acquireAcpSession(poolKey, { env, model, effort, signal } = {}) {
    if (this.closed) throw Object.assign(new Error('Antigravity CLI provider is closed.'), { code: 'PROVIDER_CLOSED', retryable: false });
    const existing = this.acpPool.get(poolKey);
    if (existing && existing.client.isAlive() && existing.model === (model || null)) {
      return existing;
    }
    if (existing) await this.acpPool.drop(poolKey);
    const working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-agy-acp-'));
    const client = new AcpClient({
      binary: this.binary,
      args: ['acp', '--disable-telemetry'],
      cwd: working,
      env,
      capabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      permissionHandler: createAcpPermissionHandler({ mode: 'planner' }),
    });
    const origClose = client.close.bind(client);
    client.close = async () => {
      try { await origClose(); } finally { await fs.rm(working, { recursive: true, force: true }).catch(() => {}); }
    };
    try {
      if (signal?.aborted) throw Object.assign(new Error('Antigravity ACP cancelled.'), { code: 'cancelled', retryable: false });
      const sess = await client.createSession({ cwd: working, model: model || this.model || null, mode: 'plan', effort, signal });
      if (this.closed || signal?.aborted) {
        await client.close().catch(() => {});
        throw Object.assign(new Error(this.closed ? 'Antigravity CLI provider is closed.' : 'Antigravity ACP cancelled.'), { code: this.closed ? 'PROVIDER_CLOSED' : 'cancelled', retryable: false });
      }
      const entry = {
        client,
        sessionId: sess.sessionId,
        harnessId: 'antigravity-cli',
        model: model || this.model || null,
        mode: 'planner',
        requestedModel: model || this.model || null,
        requestedMode: 'plan',
        requestedEffort: effort || null,
        effectiveModel: sess.effectiveModel ?? null,
        effectiveMode: sess.effectiveMode ?? null,
        get effectiveEffort() { return sess.effectiveEffort ?? null; },
        settingFallbacks: Array.isArray(sess.settingFallbacks) ? sess.settingFallbacks : [],
        working,
      };
      this.acpPool.set(poolKey, entry);
      return entry;
    } catch (err) {
      await client.close().catch(() => {});
      throw err;
    }
  }
  async draft(messages = [], signal, _maxTokens = 1000, _params = {}, { policySignal, reasoningEffort, privacy = DEFAULT_PRIVACY_SETTINGS, getPrivacy, onOutbound, extraSecrets, onDelta } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Antigravity CLI provider is closed.', retryable: false };
    if (signal?.aborted) return { type: 'error', code: 'cancelled', message: 'Antigravity CLI request cancelled.', retryable: false };
    const currentPrivacy = () => (typeof getPrivacy === 'function' ? getPrivacy() : privacy);
    const gate = checkProviderPrivacyAllowed(this, currentPrivacy());
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:antigravity', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = currentPrivacy().redactOutboundSecrets === false ? { value: messages, count: 0 } : redactOutboundValue(messages, extraSecrets || environmentSecrets());
    const useAcpNow = Boolean(this.acpEnabled && !this._acpUnsupported);
    onOutbound?.({ providerId: this.id, host: useAcpNow ? 'acp:antigravity' : 'cli:antigravity', protocol: useAcpNow ? 'acp-v1' : this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const promptText = [
      'CRITICAL: Planner/advisory text-only call. DO NOT invoke any Antigravity CLI built-in tools.',
      ...(Array.isArray(cleaned.value) ? cleaned.value.map(m => `${String(m?.role || 'user').toUpperCase()}:\n${String(m?.content || '')}`) : [String(cleaned.value || '')])
    ].join('\n\n');
    const baseEnv = cliEnvironments.get(this);
    if (this.closed || !baseEnv) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Antigravity CLI provider is closed.', retryable: false };
    const env = antigravitySubscriptionEnvironment(baseEnv);

    if (useAcpNow) {
      const draftKey = `draft:${randomUUID().slice(0, 8)}`;
      const checkDraftPrivacy = async () => {
        const liveGate = checkProviderPrivacyAllowed(this, currentPrivacy());
        if (!liveGate.allowed) {
          await this.acpPool.drop(draftKey).catch(() => {});
          onOutbound?.({ providerId: this.id, host: 'acp:antigravity', protocol: 'acp-v1', zdrClass: liveGate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: liveGate.message });
          throw Object.assign(new Error(liveGate.message), { code: liveGate.code || 'PRIVACY_LOCAL_ONLY', retryable: false });
        }
      };
      try {
        await checkDraftPrivacy();
        const entry = await this._acquireAcpSession(draftKey, { env, model: this.model, effort: reasoningEffort || this.cliSettings?.reasoningEffort, signal });
        try {
          await checkDraftPrivacy();
          const res = await entry.client.prompt({
            sessionId: entry.sessionId,
            text: promptText,
            signal,
            timeoutMs: 90000,
            beforeDispatch: checkDraftPrivacy,
            onDelta,
          });
          if (res.toolCalls.length > 0) {
            return { type: 'error', code: 'tool_protocol', message: 'Planner-only Antigravity ACP draft attempted an internal tool call; response rejected.', retryable: true };
          }
          this._acpEverSucceeded = true;
          return {
            type: 'message',
            text: res.text,
            reasoning: res.reasoning || undefined,
            finish: 'done',
            usage: res.usage,
            model: this.model || 'antigravity-cli-default',
            transport: 'acp-v1',
          };
        } finally {
          await this.acpPool.drop(draftKey);
        }
      } catch (err) {
        if (this.closed || signal?.aborted || ['cancelled', 'PROVIDER_CLOSED', 'PRIVACY_LOCAL_ONLY', 'PRIVACY_STRICT_ZDR', 'ETIMEDOUT', 'STREAM_IDLE_TIMEOUT', 'PROVIDER_TIMEOUT', 'THINKING_LOOP_TIMEOUT', 'quota_exhausted', 'rate_limit'].includes(err?.code)) {
          return { type: 'error', code: signal?.aborted ? 'cancelled' : (err?.code || 'acp_error'), message: err?.message || 'Antigravity ACP draft interrupted.', retryable: Boolean(err?.retryable), ...(err?.retryAfterMs ? { retryAfterMs: err.retryAfterMs } : {}) };
        }
        // Only permanently disable ACP if it has never succeeded on this binary and handshake failed.
        if (!this._acpEverSucceeded && (err?.code === 'acp_init_failed' || err?.code === 'provider_configuration')) {
          this._acpUnsupported = true;
        }
      }
    }

    const fallbackGate = checkProviderPrivacyAllowed(this, currentPrivacy());
    if (!fallbackGate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:antigravity', protocol: this.kind, zdrClass: fallbackGate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: fallbackGate.message });
      return { type: 'error', code: fallbackGate.code, message: fallbackGate.message, retryable: false };
    }

    const working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-agy-draft-'));
    try {
      const args = ['--output-format', 'json', '--disable-slash-commands', '--sandbox'];
      if (this.model) args.push('--model', this.model);
      const output = await runSubprocessPlanner(this, { args, cwd: working, signal, timeoutOverrideMs: 60000, input: promptText, env, label: 'Antigravity' });
      let text = output.trim();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {
        const fb = text.indexOf('{'), lb = text.lastIndexOf('}');
        if (fb >= 0 && lb > fb) { try { parsed = JSON.parse(text.slice(fb, lb + 1)); } catch {} }
      }
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.status === 'string' && parsed.status && parsed.status !== 'SUCCESS') {
          return { type: 'error', code: 'provider_configuration', message: `Antigravity CLI returned status ${String(parsed.status).slice(0, 40)}`, retryable: false };
        }
        if (typeof parsed.response === 'string') text = parsed.response;
        else if (typeof parsed.text === 'string') text = parsed.text;
      }
      if (onDelta && text) onDelta({ type: 'text', text });
      return { type: 'message', text, finish: 'done', usage: parsed?.usage || null, model: this.model || 'antigravity-cli-default' };
    } catch (err) {
      return { type: 'error', code: err?.code || 'provider_error', message: err?.message || 'Antigravity CLI draft failed.', retryable: Boolean(err?.retryable) };
    } finally {
      await fs.rm(working, { recursive: true, force: true });
    }
  }
  async turn(context, { signal, policySignal, turnTimeoutMs, privacy = DEFAULT_PRIVACY_SETTINGS, getPrivacy, getPermissionRules, onOutbound, extraSecrets, onDelta } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) throw Object.assign(new Error('Antigravity CLI provider is closed'), { code: 'PROVIDER_CLOSED', retryable: false });
    if (signal?.aborted) throw Object.assign(new Error('Antigravity CLI bridge cancelled'), { code: 'cancelled' });
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:antigravity', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: context, count: 0 } : redactOutboundValue(context, extraSecrets || environmentSecrets());
    context = cleaned.value;
    // Scope the measured prompt to Neon Medium. Explicit owner prompts, including
    // a blank override, take precedence on both ACP and subprocess transports.
    if (this.model === 'gemini-4-neon-medium' && (context.task?.effort || 'medium') === 'medium'
        && (this.cliSettings?.reasoningEffort || 'medium') === 'medium') {
      const transparency = context.transparency;
      context = { ...context, transparency: { ...transparency,
        prompts: { effortMedium: NEON_MEDIUM_PROMPT, ...transparency?.prompts } } };
    }
    const tryAcpInit = Boolean(this.acpEnabled && !this._acpUnsupported);
    onOutbound?.({ providerId: this.id, host: tryAcpInit ? 'acp:antigravity' : 'cli:antigravity', protocol: tryAcpInit ? 'acp-v1' : this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: tryAcpInit ? ['acp:persistent-stdio', 'cli:telemetry-disabled'] : ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const tools = selectProgressiveTools(context.tools ?? canonicalTools, context, { tier: this.tier });
    const taskId = typeof context.task?.id === 'string' && context.task.id ? context.task.id : null;
    const history = Array.isArray(context.history) ? context.history : [];
    const maxEventSeq = history.reduce((m, e) => (Number.isInteger(e?.seq) && e.seq > m ? e.seq : m), 0);
    const strategy = context.strategy || 'continue';
    const contractVersion = context.task?.contractVersion ?? 1;
    const recoveries = context.task?.recoveries ?? 0;
    const compactedBeforeSeq = context.task?.workingSummary?.compactedBeforeSeq || 0;
    const toolSig = tools.map(t => t.name).join(',');
    const contractSig = antigravityContractSignature(context);
    const validConvId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id);

    const followups = Array.isArray(context.task?.followups) ? context.task.followups : [];
    const followupsPrefixHash = count => createHash('sha256').update(JSON.stringify(followups.slice(0, count).map(f => ({ id: f?.id, message: f?.message })))).digest('hex');

    // Only stateful multi-turn tasks with durable event history participate in session reuse.
    // Stateless subagent/overseer/compactor turns (history: []) and overlapping calls never touch this.sessions.
    // Wait boundedly for any aborting/draining prior turn on this task before deciding session reuse,
    // preventing duplicate concurrent ACP subprocesses on rapid Stop/Steer.
    if (taskId && this.inFlightPromises.has(taskId)) {
      await Promise.race([
        this.inFlightPromises.get(taskId).catch(() => {}),
        new Promise(r => { const t = setTimeout(r, 2500); t?.unref?.(); }),
      ]);
      if (signal?.aborted) throw Object.assign(new Error('Antigravity CLI cancelled'), { code: 'cancelled', retryable: false });
    }
    const canManageSession = Boolean(taskId && history.length > 0 && maxEventSeq > 0 && !this.inFlightSessions.has(taskId));
    let releaseInFlight = null;
    if (canManageSession) {
      this.inFlightSessions.add(taskId);
      const p = new Promise(resolve => { releaseInFlight = resolve; });
      this.inFlightPromises.set(taskId, p);
    }

    let working = null;
    try {
      const conversationRevision = Number(context.task?.conversationRevision || 0);
      const cached = canManageSession ? this.sessions.get(taskId) : null;
      const followupsAppendOnly = Boolean(
        cached
        && followups.length >= (cached.followupsCount || 0)
        && followupsPrefixHash(cached.followupsCount || 0) === cached.followupsHash
      );
      const canReuseSession = Boolean(
        canManageSession
        && cached
        && validConvId(cached.conversationId)
        && cached.strategy === strategy
        && contractVersion >= cached.contractVersion
        && (cached.conversationRevision || 0) === conversationRevision
        && followupsAppendOnly
        && cached.recoveries === recoveries
        && cached.toolSig === toolSig
        && cached.contractSig === contractSig
        && cached.lastEventSeq > 0
        && maxEventSeq >= cached.lastEventSeq
        && compactedBeforeSeq <= cached.lastEventSeq
        // Warm deltas omit assistant replies. Rebuild once if another provider
        // answered since this session last saw the conversation.
        && !history.some(e => e?.seq > cached.lastEventSeq && e.type === 'model.response'
          && e.data?.providerId && e.data.providerId !== this.id)
      );
      if (canManageSession && cached && !canReuseSession) {
        this.sessions.delete(taskId);
        await this.acpPool.drop(`task:${taskId}`).catch(() => {});
      }

      const turnStartedAt = Date.now();
      const turnBudgetMs = Number.isFinite(turnTimeoutMs) && turnTimeoutMs > 0 ? Math.max(this.timeoutMs, turnTimeoutMs) : this.timeoutMs;
      working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-agy-planner-'));
      if (this.closed) throw Object.assign(new Error('Antigravity CLI provider is closed'), { code: 'PROVIDER_CLOSED', retryable: false });
      const baseEnv = cliEnvironments.get(this);
    if (this.closed || !baseEnv) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Antigravity CLI provider is closed.', retryable: false };
    const env = antigravitySubscriptionEnvironment(baseEnv);
      const buildArgs = conversationId => {
        // Omit --print so agy reads the complete planner prompt directly from stdin (avoids argv prompt leaks & E2BIG).
        const args = ['--output-format', 'json', '--disable-slash-commands', '--sandbox'];
        if (this.model) args.push('--model', this.model);
        const effort = this.cliSettings?.reasoningEffort;
        if (effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) args.push('--effort', effort);
        if (conversationId) args.push('--conversation', conversationId);
        return args;
      };
      const buildFullPayload = () =>
        `OUTPUT PROTOCOL (HOST-MEDIATED JSON TOOL BRIDGE):\n` +
        `You are acting as the planning brain for an external host orchestrator (GODMODƎ).\n` +
        `- Your native CLI/host tools (read_file, write_file, run_command, etc.) belong to an isolated empty scratch dir and are intentionally disabled here; DO NOT invoke them.\n` +
        `- Instead, you execute real actions in the user's workspace (repo.read, repo.write, repo.patch, process.run, etc.) by returning ONE raw JSON object matching the decision envelope below (no markdown fences, no prose). The host orchestrator executes your JSON tool calls in the real workspace and sends back results on the next turn.\n` +
        `- There is NO conflict between your host plan-mode sandbox and emitting JSON tool calls — emitting {"type":"tool","calls":[...]} IS the exact sanctioned way to invoke workspace tools here.\n` +
        `EFFICIENCY RULES:\n` +
        `- Files already shown with content in your workspace snapshot below are ALREADY loaded — do NOT waste a turn calling repo.list or repo.read on them.\n` +
        `- Calls in calls:[...] execute sequentially in order: batch all independent repo.write/repo.patch edits AND your verification process.run (or check.run if configured) in the SAME type="tool" turn whenever possible.\n` +
        `- On repo.write, OMIT expectedHash (the broker tracks file hashes automatically).\n` +
        `- If you run ad-hoc verification commands via process.run, use inline scripts or clean up any temporary test/binary files inside the SAME shell command. Once verification passes cleanly, immediately return type="message", finish="done".\n\n` +
        `${compilePrompt({ ...context, tools })}\n\n` +
        `Return ONLY raw JSON matching:\n` +
        `{"type":"tool"|"message","calls":[{"id":"unique","name":"tool.name","arguments":"JSON string"}],"text":"","finish":"continue"|"done"|"refusal"}\n` +
        `Available tools: ${JSON.stringify(compactToolCatalog(tools))}\n` +
        `For tool actions set type="tool", calls=[...], text="optional 1-2 sentence progress aside at phase transitions (or empty string)", finish="continue". For final replies set type="message", calls=[], text="summary", finish="done".`;

      const invokeAndParse = async (conversationId, timeoutOverrideMs = null) => {
        const args = buildArgs(conversationId);
        const stdinPayload = conversationId
          ? buildAntigravityDeltaPayload(context, cached)
          : buildFullPayload();
        const output = await runSubprocessPlanner(this, { args, cwd: working, signal, turnTimeoutMs, timeoutOverrideMs, input: stdinPayload, env, label: 'Antigravity' });
        let envelopeText = output, usage = null, parsed = null;
        const trimmedOut = output.trim();
        try { parsed = JSON.parse(trimmedOut); } catch {
          const fb = trimmedOut.indexOf('{'), lb = trimmedOut.lastIndexOf('}');
          if (fb >= 0 && lb > fb) { try { parsed = JSON.parse(trimmedOut.slice(fb, lb + 1)); } catch {} }
        }
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.status === 'string' && parsed.status && parsed.status !== 'SUCCESS') {
            const safeStatus = String(parsed.status).replace(/[^A-Za-z0-9_ -]/g, '').slice(0, 40) || 'ERROR';
            throw Object.assign(new Error(`Antigravity CLI returned status ${safeStatus}`), { code: 'provider_configuration', retryable: false });
          }
          if (Number(parsed.num_turns) > 1 && !parsed.structured_output) {
            throw Object.assign(new Error('Planner-only Antigravity CLI bridge attempted an internal tool turn; response rejected'), { code: 'tool_protocol' });
          }
          if (parsed.structured_output && typeof parsed.structured_output === 'object') envelopeText = JSON.stringify(parsed.structured_output);
          else if (typeof parsed.response === 'string') envelopeText = parsed.response;
          else if (typeof parsed.text === 'string' && !parsed.type) envelopeText = parsed.text;
          if (parsed.usage && typeof parsed.usage === 'object') usage = parsed.usage;
        }
        const decision = parsePlannerDecisionEnvelope(envelopeText, tools, 'Antigravity CLI');
        const nextConversationId = validConvId(parsed?.conversation_id) ? parsed.conversation_id : conversationId;
        return { decision, usage, nextConversationId };
      };

      const invokeViaAcp = async (reuseWarm, timeoutOverrideMs = null) => {
        const poolKey = canManageSession ? `task:${taskId}` : `ephem:${randomUUID().slice(0, 8)}`;
        if (!reuseWarm) await this.acpPool.drop(poolKey).catch(() => {});
        const modelHasEffortSuffix = /(?:-(?:low|medium|high|xhigh|minimal))$/i.test(String(this.model || ''));
        const taskEff = String(context.task?.effort || 'medium').toLowerCase();
        const effectiveAcpEffort = this.cliSettings?.reasoningEffort || (modelHasEffortSuffix && taskEff === 'medium' ? null : taskEff);
        const checkLivePrivacy = async () => {
          const livePrivacy = typeof getPrivacy === 'function' ? getPrivacy() : privacy;
          if (!livePrivacy) return;
          const gate = checkProviderPrivacyAllowed(this, livePrivacy);
          if (!gate.allowed) {
            await this.acpPool.drop(poolKey).catch(() => {});
            throw Object.assign(new Error(gate.message), { code: gate.code || 'PRIVACY_LOCAL_ONLY', retryable: false });
          }
        };
        await checkLivePrivacy();
        const entry = await this._acquireAcpSession(poolKey, {
          env,
          model: this.model,
          ...(effectiveAcpEffort ? { effort: effectiveAcpEffort } : {}),
          signal,
        });
        await checkLivePrivacy();
        // Strictly verify same transport AND same live AcpClient instance before sending a delta!
        const useDelta = Boolean(
          reuseWarm
          && cached
          && cached.transport === 'acp-v1'
          && cached.client === entry.client
          && entry.sessionId === cached.conversationId
        );
        const promptText = useDelta ? buildAntigravityDeltaPayload(context, cached) : buildFullPayload();
        const taskAttachList = Array.isArray(context.task?.attachments) ? context.task.attachments : [];
        const attachmentsSig = taskAttachList.length
          ? createHash('sha256').update(taskAttachList.map(a => String(a?.dataUrl || '').slice(0, 256) + ':' + String(a?.dataUrl || '').length).join('|')).digest('hex').slice(0, 16)
          : '';
        const includeTaskImages = Boolean(taskAttachList.length && (!useDelta || attachmentsSig !== cached?.attachmentsSig));
        const rawImgList = [
          ...(includeTaskImages ? taskAttachList : []),
          ...(Array.isArray(context.visualObservations) ? context.visualObservations : []),
        ];
        const images = rawImgList.slice(0, 8).map(obs => {
          const m = String(obs?.dataUrl || '').match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
          if (!m || m[2].length > 14 * 1024 * 1024) return null;
          return { mimeType: m[1], data: m[2] };
        }).filter(Boolean);
        try {
          const res = await entry.client.prompt({
            sessionId: entry.sessionId,
            text: promptText,
            images,
            signal,
            timeoutMs: timeoutOverrideMs || turnBudgetMs,
            effort: context?.task?.effort || this.cliSettings?.reasoningEffort || null,
            beforeDispatch: checkLivePrivacy,
            onDelta: onDelta ? (evt => { if (evt?.type === 'reasoning' || evt?.type === 'thinking') onDelta({ type: 'thinking', text: evt.text }); }) : null,
          });
          if (res.toolCalls.length > 0) {
            await this.acpPool.drop(poolKey).catch(() => {});
            throw Object.assign(new Error('Planner-only Antigravity ACP bridge attempted an internal tool call; response rejected'), { code: 'tool_protocol', usage: res.usage });
          }
          let decision;
          try {
            decision = parsePlannerDecisionEnvelope(res.text, tools, 'Antigravity ACP');
          } catch (parseErr) {
            if (res.usage && parseErr && typeof parseErr === 'object') parseErr.usage = res.usage;
            throw parseErr;
          }
          this._acpEverSucceeded = true;
          return {
            decision,
            reasoning: res.reasoning || undefined,
            usage: res.usage,
            nextConversationId: entry.sessionId,
            transport: 'acp-v1',
            client: entry.client,
            effectiveSettings: {
              model: entry.effectiveModel ?? null,
              mode: entry.effectiveMode ?? null,
              effort: entry.effectiveEffort ?? null,
              requested: {
                model: entry.requestedModel ?? this.model ?? null,
                mode: entry.requestedMode ?? 'plan',
                effort: entry.requestedEffort ?? null,
              },
              fallbacks: Array.isArray(entry.settingFallbacks) ? entry.settingFallbacks : [],
            },
          };
        } finally {
          if (!canManageSession) await this.acpPool.drop(poolKey).catch(() => {});
        }
      };

      let result;
      const attemptHistory = [];
      let originalAcpErr = null;
      let knownUsage = null;
      const tryAcp = Boolean(this.acpEnabled && !this._acpUnsupported);
      if (tryAcp) {
        try {
          const canReuseAcp = Boolean(canReuseSession && cached?.transport === 'acp-v1');
          if (canReuseAcp) {
            try {
              result = await invokeViaAcp(true);
            } catch (err) {
              this.sessions.delete(taskId);
              await this.acpPool.drop(`task:${taskId}`).catch(() => {});
              const remainingMs = turnBudgetMs - (Date.now() - turnStartedAt);
              if (err?.code === 'cancelled' || err?.code === 'PROVIDER_CLOSED' || err?.code === 'PRIVACY_LOCAL_ONLY' || err?.code === 'PRIVACY_STRICT_ZDR' || err?.code === 'ETIMEDOUT' || err?.code === 'STREAM_IDLE_TIMEOUT' || err?.code === 'PROVIDER_TIMEOUT' || err?.code === 'THINKING_LOOP_TIMEOUT' || err?.code === 'quota_exhausted' || err?.code === 'rate_limit' || signal?.aborted || this.closed || remainingMs < 15000) throw err;
              result = await invokeViaAcp(false, remainingMs);
            }
          } else {
            try {
              result = await invokeViaAcp(false);
            } catch (err) {
              if (canManageSession) {
                this.sessions.delete(taskId);
                await this.acpPool.drop(`task:${taskId}`).catch(() => {});
              }
              throw err;
            }
          }
        } catch (acpErr) {
          if (acpErr?.code === 'cancelled' || acpErr?.code === 'PROVIDER_CLOSED' || acpErr?.code === 'PRIVACY_LOCAL_ONLY' || acpErr?.code === 'PRIVACY_STRICT_ZDR' || acpErr?.code === 'ETIMEDOUT' || acpErr?.code === 'STREAM_IDLE_TIMEOUT' || acpErr?.code === 'PROVIDER_TIMEOUT' || acpErr?.code === 'THINKING_LOOP_TIMEOUT' || acpErr?.code === 'quota_exhausted' || acpErr?.code === 'rate_limit' || signal?.aborted || this.closed) {
            throw acpErr;
          }
          originalAcpErr = acpErr;
          if (acpErr?.usage) knownUsage = acpErr.usage;
          attemptHistory.push({
            transport: 'acp-v1',
            code: String(acpErr?.code || 'acp_error'),
            message: String(acpErr?.message || 'ACP transport failed').slice(0, 400),
            ...(acpErr?.usage ? { usage: acpErr.usage } : {}),
          });
          // Only latch _acpUnsupported when ACP has never succeeded on this binary and handshake failed.
          if (!this._acpEverSucceeded && (acpErr?.code === 'acp_init_failed' || acpErr?.code === 'provider_configuration')) {
            this._acpUnsupported = true;
          }
          result = null;
        }
      }

      if (!result) {
        const livePrivacy = typeof getPrivacy === 'function' ? getPrivacy() : privacy;
        if (livePrivacy) {
          const gate = checkProviderPrivacyAllowed(this, livePrivacy);
          if (!gate.allowed) {
            throw Object.assign(new Error(gate.message), { code: gate.code || 'PRIVACY_LOCAL_ONLY', retryable: false });
          }
        }
        try {
          const canReuseSubprocess = Boolean(canReuseSession && this.sessions.has(taskId) && cached?.transport !== 'acp-v1');
          if (canReuseSubprocess) {
            try {
              result = await invokeAndParse(cached.conversationId);
            } catch (err) {
              this.sessions.delete(taskId);
              const remainingMs = turnBudgetMs - (Date.now() - turnStartedAt);
              if (err?.code === 'cancelled' || err?.code === 'PROVIDER_CLOSED' || err?.code === 'ETIMEDOUT' || signal?.aborted || this.closed || remainingMs < 15000) throw err;
              result = await invokeAndParse(null, remainingMs);
            }
          } else {
            result = await invokeAndParse(null);
          }
        } catch (subErr) {
          attemptHistory.push({
            transport: 'subprocess',
            code: String(subErr?.code || 'cli_error'),
            message: String(subErr?.message || 'Legacy CLI fallback failed').slice(0, 400),
          });
          if (originalAcpErr) {
            // Preserve the original ACP transport failure rather than overwriting with misleading legacy sign-in/config errors.
            const preserved = Object.assign(
              new Error(`${originalAcpErr.message || 'ACP request failed'} (legacy fallback also failed: ${subErr?.message || 'unknown'})`),
              {
                code: originalAcpErr.code || 'acp_error',
                retryable: originalAcpErr.retryable !== false,
                originalError: { code: originalAcpErr.code || 'acp_error', message: String(originalAcpErr.message || '').slice(0, 400) },
                attemptHistory,
                ...(knownUsage ? { usage: knownUsage } : {}),
              },
            );
            throw preserved;
          }
          throw subErr;
        }
      }

      if (canManageSession) {
        if (result.decision.finish === 'refusal' || !validConvId(result.nextConversationId)) {
          this.sessions.delete(taskId);
          await this.acpPool.drop(`task:${taskId}`).catch(() => {});
        } else {
          const fileSnapshots = new Map(
            (context.files || []).map(f => [f.path, { sha256: f.sha256, hasContent: typeof f.content === 'string' }])
          );
          const curAttach = Array.isArray(context.task?.attachments) ? context.task.attachments : [];
          const storedAttachSig = curAttach.length
            ? createHash('sha256').update(curAttach.map(a => String(a?.dataUrl || '').slice(0, 256) + ':' + String(a?.dataUrl || '').length).join('|')).digest('hex').slice(0, 16)
            : '';
          this.sessions.set(taskId, {
            conversationId: result.nextConversationId,
            transport: result.transport || 'subprocess',
            client: result.client || null,
            lastEventSeq: maxEventSeq,
            followupsCount: followups.length,
            followupsHash: followupsPrefixHash(followups.length),
            fileSnapshots,
            strategy,
            contractVersion,
            conversationRevision,
            recoveries,
            toolSig,
            contractSig,
            attachmentsSig: storedAttachSig,
          });
          if (this.sessions.size > 200) {
            const oldestKey = this.sessions.keys().next().value;
            if (oldestKey && oldestKey !== taskId) this.sessions.delete(oldestKey);
          }
        }
      }

      return {
        ...result.decision,
        ...(result.reasoning ? { thinking: result.reasoning, reasoning: result.reasoning } : {}),
        usage: result.usage,
        model: result.transport === 'acp-v1' ? (result.effectiveSettings?.model ?? null) : (this.model || 'antigravity-cli-default'),
        ...(result.transport === 'acp-v1' ? { requestedModel: result.effectiveSettings?.requested?.model ?? this.model ?? null } : {}),
        ...(result.effectiveSettings ? { effectiveSettings: result.effectiveSettings } : {}),
        evidenceKind: result.transport === 'acp-v1' ? 'live_antigravity_acp' : 'live_antigravity_cli',
        ...(result.transport ? { transport: result.transport } : {}),
        accounting: this.accounting,
      };
    } finally {
      if (canManageSession) {
        this.inFlightSessions.delete(taskId);
        this.inFlightPromises.delete(taskId);
        releaseInFlight?.();
      }
      if (working) await fs.rm(working, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Universal Agent Client Protocol (ACP v1) Multi-Harness Provider.
 * Connects G0DC0D3 to any ACP-capable CLI harness (agy acp, claude-code-acp, codex-acp,
 * gemini --experimental-acp, opencode acp) over persistent JSON-RPC 2.0 stdio with
 * G0DC0D3-mediated workspace fs/*, Seatbelt/bwrap terminal/*, and permission enforcement.
 */
export class AcpHarnessProvider {
  constructor({
    id = 'acp:antigravity',
    harnessId = 'antigravity-cli',
    label = 'ACP Multi-Harness Provider',
    binary = process.env.G0D_ANTIGRAVITY_BINARY || 'agy',
    args = ['acp', '--disable-telemetry'],
    model = null,
    delegated = true,
    timeoutMs = 180000,
    environment = process.env,
    tier = 'frontier',
    subscriptionId = 'acp',
    cliSettings = {},
  } = {}) {
    Object.assign(this, {
      id,
      harnessId,
      label,
      binary,
      args: Array.isArray(args) ? [...args] : [],
      model,
      delegated: Boolean(delegated),
      timeoutMs,
      subscriptionId,
      cliSettings: cliSettings || {},
      kind: 'acp',
      protocol: 'acp-v1',
      tier: inferProviderTier({ id, model, tier }),
      available: true,
      accounting: 'Persistent ACP v1 stdio harness session with G0DC0D3-mediated fs/terminal/permission controls',
      capabilities: providerCapabilities(true, 'acp'),
      closed: false,
    });
    cliEnvironments.set(this, cliEnvironment(environment));
    this.acpPool = new AcpSessionPool({ maxClients: 8 });
    this.inFlightSessions = new Set();
    this.inFlightPromises = new Map();
  }

  acpStatus() {
    return this.acpPool.status();
  }

  async dropTaskSession(taskId) {
    if (!taskId) return;
    await this.acpPool.drop(`${this.id}:${taskId}`).catch(() => {});
  }

  async closeAllSessions() {
    await this.acpPool.closeAll().catch(() => {});
  }

  async close() {
    this.closed = true;
    this.available = false;
    cliEnvironments.delete(this);
    this.inFlightSessions.clear();
    await this.acpPool.closeAll().catch(() => {});
  }

  _scopedHarnessEnv() {
    const base = { ...(cliEnvironments.get(this) || {}), ...CLI_NO_TELEMETRY_ENV };
    const harnessConfigKeep = {
      'codex-cli': new Set(['CODEX_HOME']),
      'claude-code': new Set(['CLAUDE_CONFIG_DIR']),
      'gemini-cli': new Set(['GEMINI_CONFIG_DIR', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION']),
      'antigravity-cli': new Set(['GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION']),
      'opencode': new Set([]),
    };
    const keep = harnessConfigKeep[this.harnessId] || new Set();
    for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GEMINI_CONFIG_DIR', 'GH_CONFIG_DIR', 'COPILOT_CONFIG_DIR']) {
      if (!keep.has(key)) delete base[key];
    }
    return this.harnessId === 'antigravity-cli' ? antigravitySubscriptionEnvironment(base) : base;
  }

  async _createClient({ workspace, execution, planMode, permissionRules, getPermissionRules = null, privacy = DEFAULT_PRIVACY_SETTINGS, extraSecrets = null, onPermissionDecision, onFileModified, onTerminalEvent }) {
    const env = this._scopedHarnessEnv();
    const effectiveCwd = workspace || await fs.mkdtemp(path.join(tmpdir(), 'g0d-acp-cwd-'));
    const tempOwned = !workspace;
    const effectiveRules = Array.isArray(permissionRules) && permissionRules.length > 0 ? permissionRules : STRICT_DEFAULT_PRESET;
    const sandboxHandlers = this.delegated && workspace
      ? createAcpSandboxHandlers({ workspace, execution, planMode, permissionRules: effectiveRules, getPermissionRules, privacy, extraSecrets, onFileModified, onTerminalEvent })
      : null;
    const permissionHandler = createAcpPermissionHandler({
      mode: this.delegated && workspace ? 'delegated' : 'planner',
      workspace: workspace || null,
      planMode: Boolean(planMode),
      permissionRules: effectiveRules,
      getPermissionRules,
      privacy,
      onPermissionDecision,
    });
    const client = new AcpClient({
      binary: this.binary,
      args: this.args,
      cwd: effectiveCwd,
      env,
      capabilities: this.delegated && workspace
        ? { fs: { readTextFile: true, writeTextFile: !planMode }, terminal: Boolean(execution?.enabled && !planMode) }
        : { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      permissionHandler,
      sandboxHandlers,
    });
    if (tempOwned) {
      const origClose = client.close.bind(client);
      client.close = async () => {
        try { await origClose(); } finally { await fs.rm(effectiveCwd, { recursive: true, force: true }).catch(() => {}); }
      };
    }
    return { client, effectiveCwd, sandboxHandlers };
  }

  async draft(messages = [], signal, _maxTokens = 2000, _params = {}, { policySignal, reasoningEffort, privacy = DEFAULT_PRIVACY_SETTINGS, getPrivacy = null, onOutbound, extraSecrets, onDelta } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'ACP harness provider is closed.', retryable: false };
    if (signal?.aborted) return { type: 'error', code: 'cancelled', message: 'ACP request cancelled.', retryable: false };
    const currentPrivacy = () => (typeof getPrivacy === 'function' ? (getPrivacy() || DEFAULT_PRIVACY_SETTINGS) : privacy);
    const gate = checkProviderPrivacyAllowed(this, currentPrivacy());
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: `acp:${this.harnessId}`, protocol: 'acp-v1', zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const activePrivacy = currentPrivacy();
    const cleaned = activePrivacy.redactOutboundSecrets === false ? { value: messages, count: 0 } : redactOutboundValue(messages, extraSecrets || environmentSecrets());
    onOutbound?.({ providerId: this.id, host: `acp:${this.harnessId}`, protocol: 'acp-v1', zdrClass: gate.posture.zdrClass, zdrFlags: ['acp:persistent-stdio', 'cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const promptText = (Array.isArray(cleaned.value) ? cleaned.value : [{ role: 'user', content: String(cleaned.value || '') }])
      .map(m => `${String(m?.role || 'user').toUpperCase()}:\n${String(m?.content || '')}`)
      .join('\n\n');
    const draftKey = `draft:${randomUUID().slice(0, 8)}`;
    const { client, effectiveCwd } = await this._createClient({ workspace: null, planMode: true, privacy: activePrivacy, extraSecrets });
    if (this.closed || signal?.aborted) {
      await client.close().catch(() => {});
      return { type: 'error', code: this.closed ? 'PROVIDER_CLOSED' : 'cancelled', message: this.closed ? 'ACP harness provider is closed.' : 'ACP draft cancelled.', retryable: false };
    }
    this.acpPool.set(draftKey, { client, sessionId: null, harnessId: this.harnessId, model: this.model || null, mode: 'plan' });
    try {
      const sess = await client.createSession({ cwd: effectiveCwd, model: this.model, mode: 'plan', effort: reasoningEffort || this.cliSettings?.reasoningEffort, signal });
      if (this.closed || signal?.aborted) {
        return { type: 'error', code: this.closed ? 'PROVIDER_CLOSED' : 'cancelled', message: this.closed ? 'ACP harness provider is closed.' : 'ACP draft cancelled.', retryable: false };
      }
      const postSetupGate = checkProviderPrivacyAllowed(this, currentPrivacy());
      if (!postSetupGate.allowed) {
        onOutbound?.({ providerId: this.id, host: `acp:${this.harnessId}`, protocol: 'acp-v1', zdrClass: postSetupGate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: postSetupGate.message });
        return { type: 'error', code: postSetupGate.code, message: postSetupGate.message, retryable: false };
      }
      const preDispatchPrivacy = async () => {
        const liveGate = checkProviderPrivacyAllowed(this, currentPrivacy());
        if (!liveGate.allowed) {
          onOutbound?.({ providerId: this.id, host: `acp:${this.harnessId}`, protocol: 'acp-v1', zdrClass: liveGate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: liveGate.message });
          throw Object.assign(new Error(liveGate.message), { code: liveGate.code || 'PRIVACY_LOCAL_ONLY', retryable: false });
        }
      };
      const res = await client.prompt({
        sessionId: sess.sessionId,
        text: promptText,
        signal,
        timeoutMs: Math.min(this.timeoutMs, 120000),
        beforeDispatch: preDispatchPrivacy,
        onDelta,
      });
      if (res.toolCalls.length > 0) {
        return { type: 'error', code: 'tool_protocol', message: 'Planner-only ACP draft attempted an internal tool call; response rejected.', retryable: true };
      }
      return {
        type: 'message',
        text: res.text,
        reasoning: res.reasoning || undefined,
        finish: 'done',
        usage: res.usage,
        model: this.model || this.harnessId,
        transport: 'acp-v1',
      };
    } catch (err) {
      return { type: 'error', code: err?.code || 'acp_error', message: err?.message || 'ACP draft failed.', retryable: Boolean(err?.retryable), ...(err?.retryAfterMs ? { retryAfterMs: err.retryAfterMs } : {}) };
    } finally {
      await this.acpPool.drop(draftKey).catch(() => {});
    }
  }

  async turn(context, { signal, policySignal, turnTimeoutMs, privacy = DEFAULT_PRIVACY_SETTINGS, getPrivacy = null, getPermissionRules = null, onOutbound, extraSecrets, onDelta } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) throw Object.assign(new Error('ACP harness provider is closed'), { code: 'PROVIDER_CLOSED', retryable: false });
    if (signal?.aborted) throw Object.assign(new Error('ACP harness cancelled'), { code: 'cancelled', retryable: false });
    const currentPrivacy = () => (typeof getPrivacy === 'function' ? (getPrivacy() || DEFAULT_PRIVACY_SETTINGS) : privacy);
    const activePrivacy = currentPrivacy();
    const gate = checkProviderPrivacyAllowed(this, activePrivacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: `acp:${this.harnessId}`, protocol: 'acp-v1', zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = activePrivacy.redactOutboundSecrets === false ? { value: context, count: 0 } : redactOutboundValue(context, extraSecrets || environmentSecrets());
    context = cleaned.value;
    onOutbound?.({ providerId: this.id, host: `acp:${this.harnessId}`, protocol: 'acp-v1', zdrClass: gate.posture.zdrClass, zdrFlags: ['acp:persistent-stdio', 'cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });

    const task = context.task || {};
    const hasDurableTaskId = typeof task.id === 'string' && task.id.length > 0;
    const poolKey = hasDurableTaskId ? `${this.id}:${task.id}` : `${this.id}:ephem-${randomUUID().slice(0, 8)}`;
    // Wait boundedly for any aborting/draining prior turn on this task so rapid Stop/Steer
    // reuses or cleanly replaces the session instead of spawning two concurrent ACP processes.
    if (hasDurableTaskId && this.inFlightPromises.has(poolKey)) {
      await Promise.race([
        this.inFlightPromises.get(poolKey).catch(() => {}),
        new Promise(r => { const t = setTimeout(r, 2500); t?.unref?.(); }),
      ]);
      if (signal?.aborted) throw Object.assign(new Error('ACP harness cancelled'), { code: 'cancelled', retryable: false });
    }
    const isEphemeral = !hasDurableTaskId || this.inFlightSessions.has(poolKey);
    const effectiveKey = isEphemeral ? `${this.id}:ephem-${randomUUID().slice(0, 8)}` : poolKey;
    this.inFlightSessions.add(effectiveKey);
    let releaseInFlight = null;
    if (!isEphemeral) {
      const p = new Promise(resolve => { releaseInFlight = resolve; });
      this.inFlightPromises.set(effectiveKey, p);
    }

    try {
      const workspace = task.workspace || null;
      const planMode = Boolean(task.planMode || task.workspaceMode === 'live_ro');
      const execution = task.execution || { enabled: false, network: false, timeoutMs: 30000 };
      const effectiveRules = Array.isArray(task.permissionRules) && task.permissionRules.length > 0
        ? task.permissionRules
        : STRICT_DEFAULT_PRESET;
      const followups = Array.isArray(task.followups) ? task.followups : [];
      const followupsPrefixHash = count => createHash('sha256')
        .update(JSON.stringify(followups.slice(0, count).map(f => ({ id: f?.id || null, message: String(f?.message || '') }))))
        .digest('hex');
      const securityDigest = createHash('sha256').update(JSON.stringify({
        workspace,
        workspaceMode: task.workspaceMode || 'copy',
        planMode,
        recoveries: task.recoveries || 0,
        conversationRevision: Number(task.conversationRevision || 0),
        execution,
        effectiveRules,
        privacy: { localOnly: Boolean(activePrivacy?.localOnly), redactOutboundSecrets: activePrivacy?.redactOutboundSecrets !== false, scopeAllow: activePrivacy?.scopeAllow || [], scopeDeny: activePrivacy?.scopeDeny || [] },
        model: this.model || null,
        effort: task.effort || this.cliSettings?.reasoningEffort || null,
        contextMode: task.contextMode || 'unified',
        objective: task.objective || '',
        constraints: task.constraints || [],
      })).digest('hex');

      let entry = isEphemeral ? null : this.acpPool.get(effectiveKey);
      const priorFollowupsCount = entry?.followupsCount || 0;
      const historyRevised = Boolean(
        entry && (
          followups.length < priorFollowupsCount
          || (priorFollowupsCount > 0 && entry.followupsHash && entry.followupsHash !== followupsPrefixHash(priorFollowupsCount))
        )
      );
      if (entry && (entry.securityDigest !== securityDigest || historyRevised)) {
        await this.acpPool.drop(effectiveKey);
        entry = null;
      }

      if (!entry) {
        const { client, effectiveCwd, sandboxHandlers } = await this._createClient({
          workspace,
          execution,
          planMode,
          permissionRules: effectiveRules,
          getPermissionRules: typeof getPermissionRules === 'function' ? getPermissionRules : null,
          privacy: activePrivacy,
          extraSecrets,
        });
        try {
          // Never put the child harness in 'auto' unless delegated + execution enabled + explicit wildcard allow;
          // otherwise use 'plan' (read-only/planner) or 'default' so every action routes through G0DC0D3 permission mediation.
          const hasExplicitWildcardAllow = effectiveRules.some(r => r?.tool === '*' && r?.action === 'allow');
          const mode = (!this.delegated || planMode)
            ? 'plan'
            : (execution?.enabled && hasExplicitWildcardAllow ? 'auto' : 'default');
          const modelHasEffortSuffix = /-(?:low|medium|high|xhigh)$/i.test(String(this.model || ''));
          const explicitEffort = this.cliSettings?.reasoningEffort || (task.effort && (!modelHasEffortSuffix || task.effort !== 'medium') ? task.effort : null);
          const sess = await client.createSession({
            cwd: effectiveCwd,
            model: this.model,
            mode,
            effort: explicitEffort,
            signal,
          });
          if (this.closed || signal?.aborted) {
            await client.close().catch(() => {});
            throw Object.assign(new Error(this.closed ? 'ACP harness provider is closed' : 'ACP harness cancelled'), { code: this.closed ? 'PROVIDER_CLOSED' : 'cancelled', retryable: false });
          }
          const postSetupGate = checkProviderPrivacyAllowed(this, currentPrivacy());
          if (!postSetupGate.allowed) {
            await client.close().catch(() => {});
            onOutbound?.({ providerId: this.id, host: `acp:${this.harnessId}`, protocol: 'acp-v1', zdrClass: postSetupGate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: postSetupGate.message });
            return { type: 'error', code: postSetupGate.code, message: postSetupGate.message, retryable: false };
          }
          entry = {
            client,
            sessionId: sess.sessionId,
            harnessId: this.harnessId,
            model: sess.effectiveModel ?? null,
            requestedModel: this.model || null,
            requestedMode: mode || null,
            requestedEffort: explicitEffort || null,
            effectiveModel: sess.effectiveModel ?? null,
            effectiveMode: sess.effectiveMode ?? null,
            get effectiveEffort() { return sess.effectiveEffort ?? null; },
            settingFallbacks: Array.isArray(sess.settingFallbacks) ? sess.settingFallbacks : [],
            mode: this.delegated ? 'delegated' : 'planner',
            workspace,
            planMode,
            securityDigest,
            sandboxHandlers,
            turnCount: 0,
            followupsCount: 0,
            followupsHash: followupsPrefixHash(0),
          };
          this.acpPool.set(effectiveKey, entry);
        } catch (err) {
          await client.close().catch(() => {});
          throw err;
        }
      }

      const newFollowups = followups.slice(entry.followupsCount || 0).map(f => String(f?.message || '')).filter(Boolean);
      const failingChecks = Array.isArray(task.verification?.checks)
        ? task.verification.checks.filter(c => c && c.status !== 'pass')
        : [];
      const verificationFeedback = failingChecks.length
        ? [
            'Verification failed on the previous attempt. Fix the root cause of every failing check below and re-run tests:',
            ...failingChecks.slice(0, 6).map(c => {
              const out = String(c.stderr || c.stdout || c.detail || '').trim().slice(0, 800);
              return `- ${c.name || 'Check'} (${c.status}): ${out}`;
            }),
          ].join('\n')
        : '';

      // Pre-index workspace files on Turn 1 (bounded 36 KiB, prioritized by objective relevance).
      // On large monorepos (>20 files), inline ONLY objective-referenced files and top-level manifests/docs
      // so we never waste context tokens on unrelated alphabetical decoy modules.
      let workspacePreload = '';
      if (entry.turnCount === 0 && this.delegated && workspace && Array.isArray(context.files) && context.files.length > 0) {
        const objectiveCorpus = [
          String(task.objective || ''),
          ...followups.map(f => String(f?.message || '')),
        ].join('\n').toLowerCase();
        const isObjectiveReferenced = (p = '') => {
          const low = p.toLowerCase();
          if (!low) return false;
          if (objectiveCorpus.includes(low)) return true;
          const base = path.posix.basename(low);
          return base.length >= 6 && !/^(?:index|main|init|utils|types|config)\.[a-z]+$/.test(base) && objectiveCorpus.includes(base);
        };
        const isRootManifestOrDoc = (p = '') => /^(?:agents\.md|claude\.md|readme\.md|incident_report\.md|package\.json|pyproject\.toml|cargo\.toml|go\.mod|tsconfig\.json)$/i.test(p);
        const isLargeRepo = context.files.length > 20;
        const sortedFiles = [...context.files].sort((a, b) => {
          const score = (p = '') => {
            if (isObjectiveReferenced(p)) return 0;
            if (isRootManifestOrDoc(p)) return 1;
            const low = p.toLowerCase();
            if (/^(?:src|app|lib|bin|pkg|internal|cmd|packages)\//.test(low)) return 2;
            if (/^(?:test|tests|spec|__tests__)\//.test(low)) return 3;
            return 4;
          };
          return score(a?.path) - score(b?.path) || String(a?.path || '').localeCompare(String(b?.path || ''));
        });
        const fileList = sortedFiles
          .slice(0, 120)
          .map(f => typeof f?.content === 'string' ? `${f.path} (${f.content.split('\n').length}L)` : f.path)
          .join(', ');
        const inlineBlocks = [];
        let budget = 36 * 1024;
        for (const f of sortedFiles) {
          if (budget <= 512) break;
          if (typeof f?.content !== 'string' || !f.path) continue;
          if (/(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock)$/.test(f.path)) continue;
          if (isLargeRepo && !isObjectiveReferenced(f.path) && !isRootManifestOrDoc(f.path)) continue;
          if (f.content.length > 12 * 1024 || f.content.length > budget) continue;
          inlineBlocks.push(`--- ${f.path} ---\n${f.content}`);
          budget -= f.content.length;
        }
        const checkCmds = Array.isArray(task.checks) && task.checks.length
          ? task.checks.filter(c => !isArtifactCheck(c)).map(c => c.command).filter(Boolean).join('; ')
          : '';
        const execProtocol = [
          'Engineering Execution Protocol:',
          '- Workspace files already inlined below are current — do not waste turns calling ls or read_file on unchanged inlined files.',
          '- Contract & Edge-Case Audit first: before editing, map every public export, signature, HTTP/CLI contract, error code, immutability rule, encoding/escaping boundary, and concurrency/cleanup invariant required by the spec and existing callers.',
          '- Batch coupled file edits cleanly; keep diffs minimal and preserve existing public interfaces and zero-dependency constraints unless told otherwise.',
          '- Verify in one focused pass: run the workspace test command plus a concise inline check covering boundary/error paths (malformed input, edge values, special characters, concurrency/error handling) without leaving behind unrequested temporary files.',
          '- As soon as verification passes cleanly, stop immediately with a concise summary of changes and verified results (no redundant re-runs).',
        ].join('\n');
        workspacePreload = [
          `Workspace map (${sortedFiles.length} files): ${fileList}`,
          artifactInstructions(task),
          checkCmds ? `Controller verification command(s): ${checkCmds}` : '',
          execProtocol,
          inlineBlocks.length
            ? `Preloaded workspace files:\n${inlineBlocks.join('\n\n')}`
            : '',
        ].filter(Boolean).join('\n\n');
      }

      const rawObjective = String(task.objective || '');
      const hasConstraintsInObjective = /\bConstraints:\n/i.test(rawObjective);
      const priorConversationLines = entry.turnCount === 0 && Array.isArray(context.history) && context.history.length
        ? context.history
            .filter(ev => (ev?.type === 'model.response' && !ev.data?.superseded && ev.data?.response?.type === 'message' && typeof ev.data.response.text === 'string' && ev.data.response.text.trim())
              || (ev?.type === 'user.message' && typeof ev.data?.message === 'string' && ev.data.message.trim()))
            .slice(-16)
            .map(ev => ev.type === 'user.message'
              ? `User: ${ev.data.message.trim().slice(0, 1200)}`
              : `Assistant: ${ev.data.response.text.trim().slice(0, 1600)}`)
        : [];
      const promptText = entry.turnCount === 0
        ? [
            rawObjective,
            !hasConstraintsInObjective && task.constraints?.length ? `Constraints:\n- ${task.constraints.join('\n- ')}` : '',
            workspacePreload,
            priorConversationLines.length ? `Previous conversation transcript:\n${priorConversationLines.join('\n\n')}` : '',
            ...(followups.length ? ['Follow-up instructions:', ...followups.map((f, i) => `${i + 1}. ${String(f?.message || '').trim()}`).filter(Boolean)] : []),
            verificationFeedback,
            task.overseerGuidance ? `Overseer Guidance: ${task.overseerGuidance}` : '',
          ].filter(Boolean).join('\n\n')
        : [
            newFollowups.length ? newFollowups.join('\n\n') : (verificationFeedback || 'Continue and complete the objective.'),
            newFollowups.length && verificationFeedback ? verificationFeedback : '',
            task.overseerGuidance ? `Overseer Guidance: ${task.overseerGuidance}` : '',
          ].filter(Boolean).join('\n\n');

      const preDispatchPrivacy = async () => {
        const liveGate = checkProviderPrivacyAllowed(this, currentPrivacy());
        if (!liveGate.allowed) {
          await this.acpPool.drop(effectiveKey).catch(() => {});
          onOutbound?.({ providerId: this.id, host: `acp:${this.harnessId}`, protocol: 'acp-v1', zdrClass: liveGate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: liveGate.message });
          throw Object.assign(new Error(liveGate.message), { code: liveGate.code || 'PRIVACY_LOCAL_ONLY', retryable: false });
        }
      };
      let res;
      try {
        res = await entry.client.prompt({
          sessionId: entry.sessionId,
          text: promptText,
          signal,
          timeoutMs: Number.isFinite(turnTimeoutMs) && turnTimeoutMs > 0 ? Math.max(this.timeoutMs, turnTimeoutMs) : this.timeoutMs,
          effort: task?.effort || this.cliSettings?.reasoningEffort || null,
          beforeDispatch: preDispatchPrivacy,
          onDelta,
          onToolCall: tc => onDelta?.({ type: 'tool_status', tool: tc.name, status: tc.status, title: tc.title }),
        });
      } catch (err) {
        await this.acpPool.drop(effectiveKey).catch(() => {});
        if (err?.code === 'PRIVACY_LOCAL_ONLY' || err?.code === 'PRIVACY_STRICT_ZDR') {
          return { type: 'error', code: err.code, message: err.message, retryable: false };
        }
        throw err;
      }
      entry.turnCount += 1;
      entry.followupsCount = followups.length;
      entry.followupsHash = followupsPrefixHash(followups.length);

      if (!String(res.text || '').trim() && !(Array.isArray(res.toolCalls) && res.toolCalls.length > 0)) {
        return {
          type: 'error',
          code: 'provider_incomplete',
          retryable: true,
          message: 'ACP harness returned an empty response.',
          usage: res.usage,
          model: entry.effectiveModel ?? null,
        };
      }
      const refused = detectRefusal({ type: 'message', text: res.text });
      if (refused) {
        await this.acpPool.drop(effectiveKey).catch(() => {});
      }
      return {
        type: 'message',
        text: res.text,
        ...(res.reasoning ? { thinking: res.reasoning, reasoning: res.reasoning } : {}),
        finish: refused ? 'refusal' : 'done',
        usage: res.usage,
        model: entry.effectiveModel ?? null,
        requestedModel: entry.requestedModel ?? this.model ?? null,
        effectiveSettings: {
          model: entry.effectiveModel ?? null,
          mode: entry.effectiveMode ?? null,
          effort: entry.effectiveEffort ?? null,
          requested: {
            model: entry.requestedModel ?? this.model ?? null,
            mode: entry.requestedMode ?? null,
            effort: entry.requestedEffort ?? null,
          },
          fallbacks: Array.isArray(entry.settingFallbacks) ? entry.settingFallbacks : [],
        },
        transport: 'acp-v1',
        acpToolCalls: res.toolCalls,
        ttftMs: res.ttftMs,
        evidenceKind: 'live_acp_harness',
        accounting: this.accounting,
      };
    } finally {
      this.inFlightSessions.delete(effectiveKey);
      if (!isEphemeral) {
        this.inFlightPromises.delete(effectiveKey);
        releaseInFlight?.();
      }
      if (isEphemeral) await this.acpPool.drop(effectiveKey).catch(() => {});
    }
  }
}

/** Subscription-authenticated GitHub Copilot CLI planner. CLI owns GitHub auth; the broker owns effects. */
export class CopilotCliProvider extends CodexProvider {
  constructor({ id = 'copilot-cli', label = 'GitHub Copilot · CLI default', binary = process.env.G0D_COPILOT_BINARY || 'copilot', timeoutMs = 120000, model, environment = process.env, subscriptionId = 'copilot-cli', cliSettings = {} } = {}) {
    super({ id, label, binary, timeoutMs, model, environment, subscriptionId, cliSettings });
    this.kind = 'copilot-cli';
    this.tier = inferProviderTier({ id, model: model || 'gpt-5' });
    this.accounting = 'CLI turns; underlying provider attempts are opaque';
  }
  async turn(context, { signal, policySignal, turnTimeoutMs, privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound, extraSecrets } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) throw Object.assign(new Error('GitHub Copilot provider is closed'), { code: 'PROVIDER_CLOSED', retryable: false });
    if (signal?.aborted) throw Object.assign(new Error('GitHub Copilot bridge cancelled'), { code: 'cancelled' });
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:copilot', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: context, count: 0 } : redactOutboundValue(context, extraSecrets || environmentSecrets());
    context = cleaned.value;
    onOutbound?.({ providerId: this.id, host: 'cli:copilot', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const tools = context.tools ?? canonicalTools;
    const working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-copilot-planner-'));
    try {
      if (this.closed) throw Object.assign(new Error('GitHub Copilot provider is closed'), { code: 'PROVIDER_CLOSED', retryable: false });
      const promptText = `${compilePrompt({ ...context, tools })}\n\n` +
        `This is a planner-only bridge. DO NOT invoke any Copilot tools. Return ONLY one raw JSON object (no markdown fences) matching:\n` +
        `{"type":"tool"|"message","calls":[{"id":"unique","name":"tool.name","arguments":"JSON string"}],"text":"","finish":"continue"|"done"|"refusal"}\n` +
        `Available tools: ${JSON.stringify(tools)}\n` +
        `For tool actions set type="tool", calls=[...], text="optional 1-2 sentence progress aside at phase transitions (or empty string)", finish="continue". For final replies set type="message", calls=[], text="summary", finish="done".`;
      // Intentionally omit --allow-all-tools so Copilot cannot execute local tools directly.
      // Pipe the full prompt over stdin (with a short -p directive) to avoid argv E2BIG crashes & ps aux leaks.
      const directive = 'Read the complete planner prompt from stdin and return ONLY the single raw JSON decision envelope.';
      const args = ['-p', directive, '-s'];
      if (this.model) args.push('--model', this.model);
      const baseEnv = cliEnvironments.get(this);
      if (this.closed || !baseEnv) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'GitHub Copilot provider is closed.', retryable: false };
      const env = copilotSubscriptionEnvironment(baseEnv);
      const output = await runSubprocessPlanner(this, { args, cwd: working, signal, turnTimeoutMs, input: promptText, env, label: 'GitHub Copilot' });
      const decision = parsePlannerDecisionEnvelope(output, tools, 'GitHub Copilot CLI');
      return { ...decision, usage: null, model: this.model || 'copilot-cli-default', evidenceKind: 'live_copilot_cli', accounting: this.accounting };
    } finally { await fs.rm(working, { recursive: true, force: true }); }
  }
  async draft(messages = [], signal, _maxTokens = 1000, _params = {}, { policySignal, privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound, extraSecrets } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'GitHub Copilot provider is closed.', retryable: false };
    if (signal?.aborted) return { type: 'error', code: 'cancelled', message: 'GitHub Copilot request cancelled.', retryable: false };
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:copilot', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: messages, count: 0 } : redactOutboundValue(messages, extraSecrets || environmentSecrets());
    onOutbound?.({ providerId: this.id, host: 'cli:copilot', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const promptText = [
      'CRITICAL: Planner/advisory text-only call. DO NOT invoke any Copilot tools.',
      ...(Array.isArray(cleaned.value) ? cleaned.value.map(m => `${String(m?.role || 'user').toUpperCase()}:\n${String(m?.content || '')}`) : [String(cleaned.value || '')])
    ].join('\n\n');
    const working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-copilot-draft-'));
    try {
      const directive = 'Read the advisory prompt from stdin and respond directly. Do not invoke any Copilot tools.';
      const args = ['-p', directive, '-s'];
      if (this.model) args.push('--model', this.model);
      const baseEnv = cliEnvironments.get(this);
      if (this.closed || !baseEnv) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'GitHub Copilot provider is closed.', retryable: false };
      const env = copilotSubscriptionEnvironment(baseEnv);
      const output = await runSubprocessPlanner(this, { args, cwd: working, signal, timeoutOverrideMs: 60000, input: promptText, env, label: 'GitHub Copilot' });
      return { type: 'message', text: output.trim(), finish: 'done', usage: null, model: this.model || 'copilot-cli-default' };
    } catch (err) {
      return { type: 'error', code: err?.code || 'provider_error', message: err?.message || 'GitHub Copilot CLI draft failed.', retryable: Boolean(err?.retryable) };
    } finally {
      await fs.rm(working, { recursive: true, force: true });
    }
  }
}

/** Subscription-authenticated Grok CLI planner (`grok`). CLI owns xAI/Grok auth; the broker owns effects. */
export class GrokCliProvider extends CodexProvider {
  constructor({ id = 'grok-cli', label = 'Grok (xAI) · CLI default', binary = process.env.G0D_GROK_BINARY || 'grok', timeoutMs = 180000, model, environment = process.env, subscriptionId = 'grok-cli', cliSettings = {} } = {}) {
    super({ id, label, binary, timeoutMs, model, environment, subscriptionId, cliSettings });
    this.kind = 'grok-cli';
    this.tier = inferProviderTier({ id, model: model || 'grok-4.7' });
    this.accounting = 'CLI turns; underlying provider attempts are opaque';
  }
  _buildArgs(promptFile, taskEffort = 'medium') {
    const settings = normalizeCliSettings('grok-cli', this.cliSettings);
    const taskEff = String(taskEffort || 'medium').toLowerCase();
    const effectiveEffort = settings.reasoningEffort
      || (taskEff === 'fast' ? 'low' : taskEff === 'high' ? 'high' : taskEff === 'max' ? 'max' : null);
    const args = [
      '--prompt-file', promptFile,
      '--output-format', 'plain',
      '--permission-mode', 'dontAsk',
      '--tools', '',
      '--no-subagents',
      '--no-memory',
      '--no-plan',
      '--disable-web-search',
      '--max-turns', '2',
      '--verbatim',
    ];
    if (this.model) args.push('--model', this.model);
    if (effectiveEffort) args.push('--effort', effectiveEffort);
    return args;
  }
  async turn(context, { signal, policySignal, turnTimeoutMs, privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound, extraSecrets } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) throw Object.assign(new Error('Grok CLI provider is closed'), { code: 'PROVIDER_CLOSED', retryable: false });
    if (signal?.aborted) throw Object.assign(new Error('Grok CLI bridge cancelled'), { code: 'cancelled' });
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:grok', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: context, count: 0 } : redactOutboundValue(context, extraSecrets || environmentSecrets());
    context = cleaned.value;
    onOutbound?.({ providerId: this.id, host: 'cli:grok', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const tools = context.tools ?? canonicalTools;
    const working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-grok-planner-'));
    try {
      if (this.closed) throw Object.assign(new Error('Grok CLI provider is closed'), { code: 'PROVIDER_CLOSED', retryable: false });
      const promptText = `${compilePrompt({ ...context, tools })}\n\n` +
        `This is a planner-only bridge. DO NOT invoke any Grok tools. Return ONLY one raw JSON object (no markdown fences) matching:\n` +
        `{"type":"tool"|"message","calls":[{"id":"unique","name":"tool.name","arguments":"JSON string"}],"text":"","finish":"continue"|"done"|"refusal"}\n` +
        `Available tools: ${JSON.stringify(tools)}\n` +
        `For tool actions set type="tool", calls=[...], text="optional 1-2 sentence progress aside at phase transitions (or empty string)", finish="continue". For final replies set type="message", calls=[], text="summary", finish="done".`;
      const promptFile = path.join(working, 'prompt.txt');
      await fs.writeFile(promptFile, promptText, { mode: 0o600 });
      const args = this._buildArgs(promptFile, context?.task?.effort);
      const baseEnv = cliEnvironments.get(this);
      if (this.closed || !baseEnv) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Grok CLI provider is closed.', retryable: false };
      const env = grokSubscriptionEnvironment(baseEnv);
      const output = await runSubprocessPlanner(this, { args, cwd: working, signal, turnTimeoutMs, input: '', env, label: 'Grok CLI' });
      const decision = parsePlannerDecisionEnvelope(output, tools, 'Grok CLI');
      return { ...decision, usage: null, model: this.model || 'grok-cli-default', evidenceKind: 'live_grok_cli', accounting: this.accounting };
    } finally { await fs.rm(working, { recursive: true, force: true }); }
  }
  async draft(messages = [], signal, _maxTokens = 1000, _params = {}, { policySignal, privacy = DEFAULT_PRIVACY_SETTINGS, onOutbound, extraSecrets } = {}) {
    signal = withPolicySignal(signal, policySignal);
    if (this.closed) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Grok CLI provider is closed.', retryable: false };
    if (signal?.aborted) return { type: 'error', code: 'cancelled', message: 'Grok CLI request cancelled.', retryable: false };
    const gate = checkProviderPrivacyAllowed(this, privacy);
    if (!gate.allowed) {
      onOutbound?.({ providerId: this.id, host: 'cli:grok', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: [], secretsRedacted: 0, blocked: true, reason: gate.message });
      return { type: 'error', code: gate.code, message: gate.message, retryable: false };
    }
    const cleaned = privacy.redactOutboundSecrets === false ? { value: messages, count: 0 } : redactOutboundValue(messages, extraSecrets || environmentSecrets());
    onOutbound?.({ providerId: this.id, host: 'cli:grok', protocol: this.kind, zdrClass: gate.posture.zdrClass, zdrFlags: ['cli:telemetry-disabled'], secretsRedacted: cleaned.count, blocked: false });
    const promptText = [
      'CRITICAL: Planner/advisory text-only call. DO NOT invoke any Grok tools.',
      ...(Array.isArray(cleaned.value) ? cleaned.value.map(m => `${String(m?.role || 'user').toUpperCase()}:\n${String(m?.content || '')}`) : [String(cleaned.value || '')])
    ].join('\n\n');
    const working = await fs.mkdtemp(path.join(tmpdir(), 'g0d-grok-draft-'));
    try {
      const promptFile = path.join(working, 'prompt.txt');
      await fs.writeFile(promptFile, promptText, { mode: 0o600 });
      const args = this._buildArgs(promptFile, 'fast');
      const baseEnv = cliEnvironments.get(this);
      if (this.closed || !baseEnv) return { type: 'error', code: 'PROVIDER_CLOSED', message: 'Grok CLI provider is closed.', retryable: false };
      const env = grokSubscriptionEnvironment(baseEnv);
      const output = await runSubprocessPlanner(this, { args, cwd: working, signal, timeoutOverrideMs: 60000, input: '', env, label: 'Grok CLI' });
      return { type: 'message', text: output.trim(), finish: 'done', usage: null, model: this.model || 'grok-cli-default' };
    } catch (err) {
      return { type: 'error', code: err?.code || 'provider_error', message: err?.message || 'Grok CLI draft failed.', retryable: Boolean(err?.retryable) };
    } finally {
      await fs.rm(working, { recursive: true, force: true });
    }
  }
}

function runClaudePlanner(owner,{args,cwd,signal,turnTimeoutMs,input}) {
  return new Promise((resolve,reject)=>{
    const baseEnv = cliEnvironments.get(owner);
    if(owner?.closed || !baseEnv){reject(Object.assign(new Error('Claude Code provider is closed.'),{code:'PROVIDER_CLOSED',retryable:false}));return;}
    if(signal?.aborted){reject(Object.assign(new Error('Claude Code bridge cancelled'),{code:'cancelled'}));return;}
    const claudeEnv = claudeSubscriptionEnvironment(baseEnv);
    const spawnTarget = resolveSpawnTarget(owner.binary, args, { env: claudeEnv });
    const child=spawn(spawnTarget.command,spawnTarget.args,{cwd,stdio:['pipe','pipe','pipe'],env:claudeEnv,detached:process.platform!=='win32',windowsHide:true,...(spawnTarget.options||{})});
    const outChunks = [];
    let outBytes = 0, errSnippet = '', settled = false, closed = false, terminating = false, killTimer, resolveExit;
    const exited=new Promise(done=>{resolveExit=done;});
    const kill=()=>{
      if(terminating||closed||!Number.isInteger(child.pid))return;terminating=true;
      try{if(process.platform!=='win32')process.kill(-child.pid,'SIGTERM');else killProcessTree(child.pid,'SIGTERM');}catch{}
      killTimer=setTimeout(()=>{try{if(process.platform!=='win32')process.kill(-child.pid,'SIGKILL');else killProcessTree(child.pid,'SIGKILL');}catch{}},500);
    };
    const record={child,exited,terminate:kill};owner.children.add(record);
    const done=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);};
    const abort=()=>{kill();done(Object.assign(new Error('Claude Code bridge cancelled'),{code:'cancelled'}));};
    const cliTimeoutMs = Number.isFinite(turnTimeoutMs) && turnTimeoutMs > 0 ? Math.max(owner.timeoutMs, turnTimeoutMs) : owner.timeoutMs;
    const timer=setTimeout(()=>{kill();done(Object.assign(new Error('Claude Code bridge timed out'),{code:'ETIMEDOUT'}));},cliTimeoutMs);
    signal?.addEventListener('abort',abort,{once:true});
    child.on('error',()=>{
      closed=true;clearTimeout(killTimer);owner.children.delete(record);resolveExit();
      done(Object.assign(new Error('Claude Code CLI could not start. Check its installation.'),{code:'provider_configuration',retryable:false}));
    });
    child.stdout.on('data',chunk=>{
      outBytes += chunk.byteLength;
      if (outBytes > 16 * 1024 * 1024) { kill(); done(Object.assign(new Error('Claude Code bridge output exceeded its limit'),{code:'tool_protocol'})); return; }
      outChunks.push(chunk);
    });
    // Classify stderr internally (bounded 4 KiB) without ever forwarding raw stderr to tasks, browsers, or logs.
    child.stderr.on('data', chunk => {
      if (errSnippet.length < 4096) errSnippet += chunk.toString('utf8').slice(0, 4096 - errSnippet.length);
    });
    child.on('close',code=>{
      closed=true;clearTimeout(killTimer);owner.children.delete(record);resolveExit();
      if (code === 0) { done(null, Buffer.concat(outChunks).toString('utf8')); return; }
      if (/unknown option|unrecognized option|invalid option/i.test(errSnippet)) {
        done(Object.assign(new Error('Claude Code CLI rejected an unsupported flag (unknown option).'), { code: 'UNSUPPORTED_CLI_FLAG', retryable: false }));
      } else if (/rate\s*limit|too many requests|429|overloaded|529|capacity|try again later/i.test(errSnippet)) {
        done(Object.assign(new Error('Claude Code CLI hit a temporary rate limit or capacity spike; retrying.'), { code: 'rate_limit', retryable: true }));
      } else if (/not logged in|unauthenticated|unauthorized|401|login|auth.*expired/i.test(errSnippet)) {
        done(Object.assign(new Error('Claude Code CLI authentication expired. Run `claude` to sign back in.'), { code: 'authentication', retryable: false }));
      } else {
        done(Object.assign(new Error('Claude Code CLI could not complete the request. Check CLI sign-in, model access and usage limits.'), { code: 'provider_configuration', retryable: false }));
      }
    });
    child.stdin.on('error',()=>{});
    if(signal?.aborted){abort();return;}
    child.stdin.end(input);
  });
}

export function environmentProviders() {
  const result=new Map();
  for(const profile of [
    {id:'openai',label:'OpenAI Responses',protocol:'openai-responses',baseUrl:'https://api.openai.com/v1',model:process.env.G0D_OPENAI_MODEL,apiKeyEnv:'OPENAI_API_KEY'},
    {id:'anthropic',label:'Anthropic Messages',protocol:'anthropic',baseUrl:'https://api.anthropic.com/v1',model:process.env.G0D_ANTHROPIC_MODEL,apiKeyEnv:'ANTHROPIC_API_KEY'},
    {id:'openrouter',label:'OpenRouter',protocol:'openai-chat',baseUrl:'https://openrouter.ai/api/v1',model:process.env.G0D_OPENROUTER_MODEL,apiKeyEnv:'OPENROUTER_API_KEY'},
    {id:'local',label:'User-configured endpoint',protocol:process.env.G0D_LOCAL_PROTOCOL||'openai-chat',baseUrl:process.env.G0D_LOCAL_URL,model:process.env.G0D_LOCAL_MODEL,apiKeyEnv:process.env.G0D_LOCAL_KEY_ENV,...(process.env.G0D_LOCAL_TIER?{tier:process.env.G0D_LOCAL_TIER.trim()}:{}),
      // The first token can take minutes on a local model. The default is for hosted APIs.
      ...(process.env.G0D_LOCAL_TIER?.trim()==='local'?{timeoutMs:900000}:{})}
  ]) {
    const prefix=`G0D_${profile.id.toUpperCase()}`,outputOptions={};
    for(const [suffix,field] of [['MAX_OUTPUT_TOKENS','maxOutputTokens'],['MAX_OUTPUT_TOKENS_CEILING','maxOutputTokensCeiling']]) {
      const name=`${prefix}_${suffix}`,value=process.env[name];
      if(value===undefined)continue;
      const text=value.trim();
      if(!/^[1-9]\d*$/.test(text)||Number(text)>200000)throw Object.assign(new Error(`${name} must be a decimal integer from 1 to 200000.`),{code:'provider_configuration',retryable:false});
      outputOptions[field]=Number(text);
    }
    if(profile.baseUrl&&profile.model) {
      const defaults = { timeoutMs: 600000, maxOutputTokens: 16000, maxOutputTokensCeiling: 64000 };
      if (outputOptions.maxOutputTokens !== undefined && outputOptions.maxOutputTokensCeiling === undefined) {
        defaults.maxOutputTokensCeiling = Math.max(defaults.maxOutputTokensCeiling, outputOptions.maxOutputTokens);
      }
      if (outputOptions.maxOutputTokensCeiling !== undefined && outputOptions.maxOutputTokens === undefined) {
        defaults.maxOutputTokens = Math.min(defaults.maxOutputTokens, outputOptions.maxOutputTokensCeiling);
      }
      try { result.set(profile.id,new HttpProvider({...defaults,...profile,...outputOptions})); }
      catch(error) {
        if(error.code==='provider_configuration')error.message=`${prefix}_MAX_OUTPUT_TOKENS / ${prefix}_MAX_OUTPUT_TOKENS_CEILING: ${error.message}`;
        throw error;
      }
    }
  }
  for(const model of (process.env.G0D_OPENROUTER_MODELS||'').split(',').map(s=>s.trim()).filter(Boolean)) {
    const id=`openrouter:${model.replace(/\//g,'-')}`;
    try { result.set(id,new HttpProvider({id,label:`${model} · OpenRouter`,protocol:'openai-chat',baseUrl:'https://openrouter.ai/api/v1',model,apiKeyEnv:'OPENROUTER_API_KEY',timeoutMs:180000,maxOutputTokens:16000,maxOutputTokensCeiling:64000})); }
    catch(error) { if(error.code==='provider_configuration') throw error; }
  }
  for(const model of (process.env.G0D_VENICE_MODELS||'').split(',').map(s=>s.trim()).filter(Boolean)) {
    const id=`venice:${model}`;
    try { result.set(id,new HttpProvider({id,label:`${model} · Venice`,protocol:'openai-chat',baseUrl:'https://api.venice.ai/api/v1',model,apiKeyEnv:'VENICE_API_KEY',timeoutMs:180000,maxOutputTokens:16000,maxOutputTokensCeiling:64000})); }
    catch(error) { if(error.code==='provider_configuration') throw error; }
  }
  for(const model of (process.env.G0D_GEMINI_MODELS||'').split(',').map(s=>s.trim()).filter(Boolean)) {
    const id=`gemini:${model.replace(/[/:]/g,'-')}`;
    try { result.set(id,new HttpProvider({id,label:`${model} · Gemini API`,protocol:'openai-chat',baseUrl:'https://generativelanguage.googleapis.com/v1beta/openai',model,apiKeyEnv:'GEMINI_API_KEY',timeoutMs:180000,maxOutputTokens:16000,maxOutputTokensCeiling:64000})); }
    catch(error) { if(error.code==='provider_configuration') throw error; }
  }
  for(const model of (process.env.G0D_XAI_MODELS||'').split(',').map(s=>s.trim()).filter(Boolean)) {
    const id=`xai:${model.replace(/[/:]/g,'-')}`;
    try { result.set(id,new HttpProvider({id,label:`${model} · xAI (Grok)`,protocol:'openai-chat',baseUrl:'https://api.x.ai/v1',model,apiKeyEnv:'XAI_API_KEY',timeoutMs:180000,maxOutputTokens:16000,maxOutputTokensCeiling:64000})); }
    catch(error) { if(error.code==='provider_configuration') throw error; }
  }
  for(const model of (process.env.G0D_META_MODELS||'').split(',').map(s=>s.trim()).filter(Boolean)) {
    const id=`meta:${model.replace(/[/:]/g,'-')}`;
    try { result.set(id,new HttpProvider({id,label:`${model} · Meta AI`,protocol:'openai-chat',baseUrl:'https://api.llama.com/compat/v1',model,apiKeyEnv:'LLAMA_API_KEY',timeoutMs:180000,maxOutputTokens:16000,maxOutputTokensCeiling:64000})); }
    catch(error) { if(error.code==='provider_configuration') throw error; }
  }
  for(const model of (process.env.G0D_NOUS_MODELS||'').split(',').map(s=>s.trim()).filter(Boolean)) {
    const id=`nous:${model.replace(/[/:]/g,'-')}`;
    try { result.set(id,new HttpProvider({id,label:`${model} · Nous Portal`,protocol:'openai-chat',baseUrl:'https://inference-api.nousresearch.com/v1',model,apiKeyEnv:'NOUS_API_KEY',timeoutMs:180000,maxOutputTokens:16000,maxOutputTokensCeiling:64000})); }
    catch(error) { if(error.code==='provider_configuration') throw error; }
  }
  const ollamaUrl=(process.env.G0D_OLLAMA_URL||'http://127.0.0.1:11434/v1').trim();
  for(const model of (process.env.G0D_OLLAMA_MODELS||'').split(',').map(s=>s.trim()).filter(Boolean)) {
    const id=`ollama:${model.replace(/[/:]/g,'-')}`;
    try { result.set(id,new HttpProvider({id,label:`${model} · Ollama (Local)`,protocol:'openai-chat',baseUrl:ollamaUrl,model,apiKeyEnv:undefined,tier:'local',allowPrivateHttp:true,timeoutMs:900000,maxOutputTokens:16384,maxOutputTokensCeiling:65536})); }
    catch(error) { if(error.code==='provider_configuration') throw error; }
  }
  if(process.env.G0D_ENABLE_CODEX==='1')result.set('codex-cli',new CodexProvider({binary:process.env.G0D_CODEX_BINARY||'codex',model:process.env.G0D_CODEX_MODEL}));
  if(process.env.G0D_ENABLE_CODEX==='1')for(const model of (process.env.G0D_CODEX_MODELS||'').split(',').map(s=>s.trim()).filter(Boolean)) {
    const id=`codex:${model}`;
    result.set(id,new CodexProvider({id,label:`${model} · Codex bridge`,binary:process.env.G0D_CODEX_BINARY||'codex',model}));
  }
  if(process.env.G0D_ENABLE_ANTIGRAVITY_CLI==='1')result.set('antigravity-cli',new AntigravityCliProvider({binary:process.env.G0D_ANTIGRAVITY_BINARY||'agy',model:process.env.G0D_ANTIGRAVITY_MODEL}));
  if(process.env.G0D_ENABLE_GROK_CLI==='1')result.set('grok-cli',new GrokCliProvider({binary:process.env.G0D_GROK_BINARY||'grok',model:process.env.G0D_GROK_MODEL}));
  if(process.env.G0D_ENABLE_GEMINI_CLI==='1')result.set('gemini-cli',new GeminiCliProvider({binary:process.env.G0D_GEMINI_BINARY||'gemini',model:process.env.G0D_GEMINI_MODEL}));
  if(process.env.G0D_ENABLE_COPILOT_CLI==='1')result.set('copilot-cli',new CopilotCliProvider({binary:process.env.G0D_COPILOT_BINARY||'copilot',model:process.env.G0D_COPILOT_MODEL}));
  return result;
}
import { parametersFor, parameterLimits } from './conversation-controls.mjs';

