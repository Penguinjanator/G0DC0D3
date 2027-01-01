import { createVeniceCatalog, isCatalogModel, veniceEndpoint } from './venice-catalog.mjs';
import { APP_VERSION, APP_COMMIT } from './version.mjs';
import { VISUALIZER_CSP } from './visualizer.mjs';
import http from 'node:http';
import { createPromptCommands, revisePromptCommand, generateHomeWidget, fetchWidgetData, PROMPT_COMMAND_CATALOG, PROMPT_COMMAND_CATEGORIES } from './prompt-commands.mjs';
import { discoverEcosystem, importEcosystem } from './import-ecosystem.mjs';
import { MCP_CATALOG, assertMcpAllowed, probeMcpServer, redactMcpServerForApi } from './mcp-registry.mjs';
import { createMcpSignIn, withFreshToken } from './mcp-oauth.mjs';
import { createMcpRegistry } from './mcp-credentials.mjs';
import { WorktreeProjects } from './worktree-projects.mjs';
import { workerThread } from './conclave-threads.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, constants as fsConstants, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { requireInitialFiles } from './source-changes.mjs';
import { Runtime } from './runtime.mjs';
import { NorthStarManager } from './northstar.mjs';
import { evaluateTask } from './evaluator.mjs';
import { environmentProviders } from './providers.mjs';
import { createProviderSettings, linuxSecretToolKeychain, nativeKeychain, windowsDpapiKeychain } from './provider-settings.mjs';
import { createLocalProviderManager } from './local-providers.mjs';
import { createLocalWhisperService } from './local-whisper.mjs';
import { getCliInstallStatus, installCliToPath, uninstallCliFromPath } from './cli-daemon.mjs';
import { isSandboxSupportedPlatform, sweepRunFoldersOnce } from './runner.mjs';
import { pathsEqual } from './win-native.mjs';
import { createCliConnections } from './provider-connections.mjs';
import { createSetup } from './setup.mjs';
import { loadProviderReferences } from './provider-references.mjs';
import { inspectPrompt, PERSONAS } from './prompts.mjs';
import { createGitPatch, repositoryPrefix, withExecutable } from './patch-export.mjs';
import { MAX_EDITABLE_FILE_BYTES, MAX_TEXT_FILE_BYTES, TOOLS, readBoundedFile, scopedPath } from './broker.mjs';
import { decodeAnyText } from './text-encoding.mjs';
import { resolvePdfOptions } from './artifact-render.mjs';
import { createSession } from './session.mjs';
import { createShipReview } from './ship-review.mjs';
import { redactDiagnostics, environmentSecrets, classifyProviderZdr, checkProviderPrivacyAllowed, networkLocked } from './privacy.mjs';
import { classifyModel, MODEL_SORT_MODES } from './model-groups.mjs';
import { createModelCatalog, MODEL_BRANDS } from './model-catalog.mjs';
import { createServiceStatus } from './services.mjs';
import { displayReplyOutcome, taskOutcome, displayOutcomes } from './outcomes.mjs';
import { deriveTaskStatusView } from './completion-ledger.mjs';
import { rankInitialProviders, isLiberatedModel } from './routing.mjs';
import { createScriptedProviders, scriptedScenarios } from '../bench/scripted.mjs';
import { fixtures } from '../fixtures/index.mjs';
import { gitTurnDiff } from './git.mjs';
import { createConversationTask, createFixtureTask, createImportedTask, previewWorkspace, detectProjectChecks, fileDiff } from './workspaces.mjs';
import { classifyBoundaryError, resolveTaskTargetRoot } from './workspace-grants.mjs';
import { resolveWorkflow, listWorkflows, WORKFLOW_NAMES } from './workflows.mjs';
import { PERMISSION_PRESETS } from './permissions.mjs';
import { createPreviewRegistry, MAX_PREVIEW_REQUEST_BYTES } from './preview.mjs';
import { Worker } from 'node:worker_threads';
import { prepareVideo } from './video-attachments.mjs';
import { attachmentLimits, hasClips, messageBytes } from './attachment-limits.mjs';
import { promptNeedsLiveTools } from './ultra-router.mjs';
import { loadDotEnv } from './env-loader.mjs';
import { handleNorthStarRoutes } from './routes/northstar.mjs';
import { handleConclaveRoutes } from './routes/conclave.mjs';
import { handleScheduleRoutes } from './routes/schedules.mjs';
import { handleLoopsRoutes } from './routes/loops.mjs';
import { DreamManager } from './dream.mjs';
import { OverseerTwinManager } from './overseer-twin.mjs';
import { ConversationAutopilotManager, summarizeAutopilot } from './autopilot.mjs';
import { handlePrivacyOpsRoutes } from './routes/privacy-ops.mjs';
import { handleProviderRoutes } from './routes/providers.mjs';
import { handleImportRoutes } from './routes/import.mjs';
import { createUpdateManager } from './updates.mjs';
import { createLocalEngineManager } from './local-engine.mjs';
import { getLocalInferenceSettings } from './local-inference-policy.mjs';

const projectDir = fileURLToPath(new URL('../',import.meta.url));
const publicDir = path.join(projectDir,'public');
const STATIC_FILES = Object.freeze({
  '/': ['index.html', 'text/html'],
  '/index.html': ['index.html', 'text/html'],
  '/moon.js': ['moon.js', 'text/javascript'],
  '/app.js': ['app.js', 'text/javascript'],
  '/app-tasks.js': ['app-tasks.js', 'text/javascript'],
  '/notifications-inbox.js': ['notifications-inbox.js', 'text/javascript'],
  '/services-hub.js': ['services-hub.js', 'text/javascript'],
  '/ship-review.js': ['ship-review.js', 'text/javascript'],
  '/timeline.js': ['timeline.js', 'text/javascript'],
  '/preview-tabs.js': ['preview-tabs.js', 'text/javascript'],
  '/workspace-docks.js': ['workspace-docks.js', 'text/javascript'],
  '/workspace-events.js': ['workspace-events.js', 'text/javascript'],
  '/workspace-actions.js': ['workspace-actions.js', 'text/javascript'],
  '/model-picker.js': ['model-picker.js', 'text/javascript'],
  '/visualizer.js': ['visualizer.js', 'text/javascript'],
  '/coding.js': ['coding.js', 'text/javascript'],
  '/coding.css': ['coding.css', 'text/css'],
  '/verification.js': ['verification.js', 'text/javascript'],
  '/settings.js': ['settings.js', 'text/javascript'],
  '/workspace-import.js': ['workspace-import.js', 'text/javascript'],
  '/workspace-import.css': ['workspace-import.css', 'text/css'],
  '/settings-studio.js': ['settings-studio.js', 'text/javascript'],
  '/styles.css': ['styles.css', 'text/css'],
  '/workspace.css': ['workspace.css', 'text/css'],
  '/panels-settings.css': ['panels-settings.css', 'text/css'],
  '/conclave-docks.css': ['conclave-docks.css', 'text/css'],
  '/browser-docks.css': ['browser-docks.css', 'text/css'],
  '/polish-spine.css': ['polish-spine.css', 'text/css'],
  '/responsive-polish.css': ['responsive-polish.css', 'text/css'],
  '/features.css': ['features.css', 'text/css'],
  '/desktop.css': ['desktop.css', 'text/css'],
  '/desktop.js': ['desktop.js', 'text/javascript'],
  '/autopilot-ui.js': ['autopilot-ui.js', 'text/javascript'],
  '/themes.js': ['themes.js', 'text/javascript'],
  '/themes.css': ['themes.css', 'text/css'],
  '/conversation-controls.js': ['conversation-controls.js', 'text/javascript'],
  '/message-format.js': ['message-format.js', 'text/javascript'],
  '/recovery.js': ['recovery.js', 'text/javascript'],
  '/file-preview.js': ['file-preview.js', 'text/javascript'],
  '/model-icons.js': ['model-icons.js', 'text/javascript'],
  '/dictation.js': ['dictation.js', 'text/javascript'],
  '/prompt-commands.js': ['prompt-commands.js', 'text/javascript'],
  '/setup.js': ['setup.js', 'text/javascript'],
  '/mermaid-lite.js': ['mermaid-lite.js', 'text/javascript'],
  '/conclave-stage.js': ['conclave-stage.js', 'text/javascript'],
  '/conclave-apps.js': ['conclave-apps.js', 'text/javascript'],
  '/conclave.js': ['conclave.js', 'text/javascript'],
  '/conclave-threads.js': ['conclave-threads.js', 'text/javascript'],
  '/conclave-workflows.js': ['conclave-workflows.js', 'text/javascript'],
  '/conclave-workflows.css': ['conclave-workflows.css', 'text/css'],
  '/split-view.js': ['split-view.js', 'text/javascript'],
  '/northstar.js': ['northstar.js', 'text/javascript'],
  '/gguf-library.js': ['gguf-library.js', 'text/javascript'],
  '/loops.js': ['loops.js', 'text/javascript'],
  '/browser-live.js': ['browser-live.js', 'text/javascript'],
  '/alerts.js': ['alerts.js', 'text/javascript'],
  '/lysios-mark-canonical-ink.svg': ['lysios-mark-canonical-ink.svg', 'image/svg+xml'],
  '/lysios-mark-reverse-white.svg': ['lysios-mark-reverse-white.svg', 'image/svg+xml'],
  '/wordmark-godmode.svg': ['wordmark-godmode.svg', 'image/svg+xml'],
  '/wordmark-godcode.svg': ['wordmark-godcode.svg', 'image/svg+xml'],
  '/brand-wordmark.ttf': ['brand-wordmark.ttf', 'font/ttf'],
});
const STATIC_ASSET_CACHE = new Map();
async function serveStaticAsset(req, res, filePath, mime, cacheControl) {
  let st;
  try { st = await fs.stat(filePath); } catch { return false; }
  if (!st.isFile()) return false;
  let entry = STATIC_ASSET_CACHE.get(filePath);
  if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
    const raw = await fs.readFile(filePath);
    const compressible = !mime.startsWith('font/') && raw.length >= 1024;
    const gzip = compressible ? gzipSync(raw, { level: 6 }) : null;
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    entry = { mtimeMs: st.mtimeMs, size: st.size, etag, raw, gzip };
    STATIC_ASSET_CACHE.set(filePath, entry);
  }
  const contentType = mime.startsWith('font/') ? mime : `${mime}; charset=utf-8`;
  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, { etag: entry.etag, 'cache-control': cacheControl });
    res.end();
    return true;
  }
  const acceptsGzip = entry.gzip && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
  const headers = {
    'content-type': contentType,
    'cache-control': cacheControl,
    etag: entry.etag,
    ...(acceptsGzip ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}),
  };
  res.writeHead(200, headers);
  res.end(acceptsGzip ? entry.gzip : entry.raw);
  return true;
}
export const capabilities = [
  'Durable SQLite tasks, Git checkpoint rewind, and adaptive model recovery',
  'Brokered file, search, patch, browser, memory, and sandboxed command tools',
  'ACP v1 persistent multi-harness coordination with live token & thinking streaming',
  'Conclave 2.0 multi-round councils, Brain 2.0 auto-memory/skills, and Live Browser 2.0 takeover + Auto-QA',
  'Live Sidecar Visualizer (◈ Visualize) in a strict CSP-sandboxed dock with real-time SSE telemetry',
  'HyperTuner passive Empirical-Bayes hyperparameter optimization per model × domain × effort',
  'Scoped macOS Seatbelt, Linux bubblewrap (bwrap), and Windows AppContainer sandboxing + Hardened/Lockdown zero-telemetry privacy'
];
export const limitations = [
  'Pre-notarization community macOS builds may prompt Gatekeeper on first open; verify SHA256SUMS.txt & SLSA provenance.',
  'Command execution requires macOS Seatbelt, Linux bubblewrap (bwrap), or Windows AppContainer and an explicit owner grant.',
  'Scripted tests validate controller behavior, not universal model performance.',
  'Owner-configured checks establish only their recorded coverage; test success does not prove every requirement.',
  'Provider capabilities and sampling parameter locks vary by model; HyperTuner automatically skips locked parameters.',
  'Local raw task history may contain source or secrets; diagnostic export redaction is best-effort.'
];

function outcomeFor(task,runtime) {
  if (runtime && task.status === 'completed' && task.completionKind === 'answered' && !task.replyOutcome) {
    return taskOutcome({...task, replyOutcome:displayReplyOutcome(runtime.store.latestModelResponse(task.id))});
  }
  return taskOutcome(task);
}
// The UI shows clip names. Do not echo full recordings on every task refresh.
function displayMedia(items) {
  return items.map(a => /^(audio|video)\//.test(a.mediaType) ? {name:a.name, mediaType:a.mediaType} : a);
}
function publicTask(task,runtime) {
  const {initialSnapshot,approvedOnceCall,recentToolCalls,...rest} = task;
  rest.projectConnections = runtime?.broker?.projectConnections?.list(task, runtime.store.getLocalState('privacySettings', {}), { includeOffline: true }) || [];
  if (hasClips(rest.attachments)) rest.attachments = displayMedia(rest.attachments);
  for (const field of ['pendingMessages','deferredMessages']) {
    if (rest[field]?.length) rest[field] = rest[field].map(m => hasClips(m.attachments) ? {...m,attachments:displayMedia(m.attachments)} : m);
  }
  const draining = !['running','recovering','verifying'].includes(task.status)&&Boolean(runtime?.runs.has(task.id)||runtime?.broker.locks.has(task.id));
  const liveRun = Boolean(runtime?.runs.has(task.id));
  const statusView = deriveTaskStatusView(task, {
    events: runtime ? runtime.getRecentEvents(task.id, 60) : [],
    operations: runtime ? runtime.getOperations(task.id) : [],
    liveRun,
    draining,
  });
  const boundary = runtime ? runtime.getTaskBoundary(task.id) : null;
  return {...rest,contextMode:rest.contextMode||'unified',workspaceMode:rest.workspaceMode||'copy',extraDirectories:Array.isArray(rest.extraDirectories)?rest.extraDirectories:[],boundary,pendingApproval:rest.pendingApproval||null,pendingQuestion:rest.pendingQuestion||null,timers:Array.isArray(rest.timers)?rest.timers:[],permissionRules:rest.permissionRules??null,todos:Array.isArray(rest.todos)?rest.todos:[],outcome:outcomeFor(task,runtime),statusView,completionLedger:statusView.completionLedger,crewBusy:Boolean(runtime?.crew.busy(task.id)),sourceBusy:Boolean(runtime?.sourceChanges.busy(task.id)),draining};
}
function taskSummary(task,runtime) {
  const {id,title,objective,status,providerId,providers,pendingProviders,calls,recoveries,createdAt,updatedAt,lastMessageAt,completionKind,fixtureId,sourcePath,workspaceKind,workspaceMode,extraDirectories,planMode,contextMode,parentTaskId,version,eventSeq,importedFrom,codeWorkspace}=task;
  const cw = codeWorkspace ? { id: codeWorkspace.id || null, repository: codeWorkspace.repository || null, branch: codeWorkspace.branch || null } : null;
  const draining = !['running','recovering','verifying'].includes(status) && Boolean(runtime?.runs.has(id) || runtime?.broker.locks.has(id));
  return {id,title,objective,status,providerId,providers,pendingProviders:Array.isArray(pendingProviders)&&pendingProviders.length?pendingProviders:null,calls,recoveries,createdAt,updatedAt,lastMessageAt:lastMessageAt||updatedAt||createdAt,completionKind,fixtureId,sourcePath,workspaceKind,workspaceMode:workspaceMode||'copy',extraDirectoryCount:Array.isArray(extraDirectories)?extraDirectories.length:0,codeWorkspace:cw,draining,planMode:Boolean(planMode),contextMode:contextMode||'unified',parentTaskId:parentTaskId||null,version:Number(version)||0,eventSeq:Number(eventSeq)||0,pendingQuestion:Boolean(task.pendingQuestion),interrupted:task.blocker?.code==='OUTCOME_UNKNOWN',
    waitingSince:task.pendingApproval?.requestedAt || task.pendingQuestion?.createdAt || null,
    pendingApproval:Boolean(task.pendingApproval),pendingApprovalTool:task.pendingApproval?.tool||null,pendingApprovalId:task.pendingApproval?.id||null,todoCount:Array.isArray(task.todos)?task.todos.length:0,importedFrom:importedFrom||null,autopilot:summarizeAutopilot(task.autopilot),outcome:outcomeFor(task,runtime)};
}
const DISPLAY_TEXT_KEYS = new Set(['text', 'message', 'thinking']);
function displayValue(value, depth = 0, key = '') {
  if (typeof value === 'string') {
    const limit = DISPLAY_TEXT_KEYS.has(key) ? 520000 : 32000;
    return value.length > limit ? value.slice(0, limit) + '\n[Display truncated; export the task for full evidence.]' : value;
  }
  if (depth > 12) return '[Display depth limit]';
  if (Array.isArray(value)) return value.slice(0, 100).map(item => displayValue(item, depth + 1, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, displayValue(item, depth + 1, k)]));
  return value;
}
function send(res,status,value) {
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
  res.end(JSON.stringify(value));
}
async function readBytes(req, maxBytes) {
  const declared = Number(req.headers['content-length']);
  const tooLarge = () => Object.assign(new Error('Request body too large'), { status: 413 });
  if (declared > maxBytes) throw tooLarge();
  const data = req.headers['content-type']?.startsWith('application/pdf') && Number.isSafeInteger(declared) && declared >= 0 ? Buffer.alloc(declared) : null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (size + buf.length > (data?.length ?? maxBytes)) throw tooLarge();
    if (data) buf.copy(data, size);
    else chunks.push(buf);
    size += buf.length;
  }
  if (data && size !== data.length) throw Object.assign(new Error('Incomplete request body'), { status: 400 });
  return data || Buffer.concat(chunks, size);
}

async function extractAttachment(req) {
  const maxBytes = attachmentLimits.mediaMB * 1024 * 1024;
  let raw, name = 'document.pdf';
  if (req.headers['content-type']?.split(';')[0].trim() === 'application/pdf') {
    raw = await readBytes(req, maxBytes);
  } else {
    // Older WebViews send JSON. Keep their bounded transport for compatibility.
    const body = await readBody(req, 28 * 1024 * 1024);
    if (typeof body.dataBase64 !== 'string' || !body.dataBase64.trim()) throw Object.assign(new Error('Provide base64 file data.'), { status: 400 });
    raw = Buffer.from(body.dataBase64, 'base64');
    name = String(body.name || name).slice(0, 120);
    if (raw.length > 20 * 1024 * 1024) throw Object.assign(new Error('Send larger PDFs as application/pdf.'), { status: 413, code: 'ATTACHMENT_TOO_LARGE' });
  }
  // Transfer ownership so the chat server stays responsive during extraction.
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./pdf-attachment-worker.mjs', import.meta.url), {
      workerData: raw, transferList: raw.buffer.byteLength === raw.length ? [raw.buffer] : [],
      execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 384 },
    });
    const timer = setTimeout(() => {
      reject(Object.assign(new Error('PDF extraction timed out. Try a smaller page range.'), { status: 408 }));
      void worker.terminate();
    }, 30000);
    let received = false;
    worker.once('message', result => {
      received = true;
      if (result.error) reject(Object.assign(new Error(result.error), { status: 400, code: result.code }));
      else resolve({ ...result, name });
    });
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timer);
      if (!received) reject(new Error('PDF extraction stopped unexpectedly.'));
    });
  });
}

async function readBody(req, maxBytes = 65536) {
  if(!req.headers['content-type']?.startsWith('application/json')) throw Object.assign(new Error('Use application/json'),{status:415});
  const text = (await readBytes(req, maxBytes)).toString('utf8');
  try {const value=JSON.parse(text||'{}');if(!value||typeof value!=='object'||Array.isArray(value))throw new Error();return value;}
  catch {throw Object.assign(new Error('Expected a JSON object'),{status:400});}
}
async function readOptionalBody(req, maxBytes = 65536) {
  const ct = req.headers['content-type'];
  const cl = req.headers['content-length'];
  if (!ct && (cl === undefined || cl === '0') && !req.headers['transfer-encoding']) return {};
  if (cl === '0' && (!ct || ct.startsWith('application/json'))) return {};
  return readBody(req, maxBytes);
}

export async function createApp({dataDir=process.env.G0D_DATA_DIR || path.join(projectDir,'.g0dc0d3'),providers,evaluator=evaluateTask,auth=true,shipAdapters,keychain,fetchCatalog,fetchOpenRouterCatalog,fetchProviderCatalog,fetchLocal,fetchLiveExercises,cliDiscovery={},importHomeDir,overwatchHomeDir,startScheduler=true,schedulerTickMs=15000}={}) {
  let extractingPdf = false, compressingVideo = false;
  sweepRunFoldersOnce();
  dataDir=path.resolve(dataDir);
  const configuredProviders = !providers;
  providers ||= new Map([...createScriptedProviders(),...environmentProviders()]);
  const referenceSecrets = new Set();
  if (configuredProviders) await loadProviderReferences({dataDir,providers,secrets:referenceSecrets});
  const providerSettings = await createProviderSettings(providers, keychain, { dataDir, ...(fetchProviderCatalog ? { fetchImpl: fetchProviderCatalog } : {}) });
  const localProviders = await createLocalProviderManager({ dataDir, providers, keychain, ...(fetchLocal ? { fetchImpl: fetchLocal } : {}) });
  const localWhisper = createLocalWhisperService({
    dataDir,
    getLocalOnly: () => Boolean(runtime.getPrivacy().settings?.localOnly),
  });
  const mcpRegistry = createMcpRegistry(dataDir, keychain);
  await mcpRegistry.load();
  const allSecrets = () => [...environmentSecrets(), ...referenceSecrets, ...providerSettings.secrets, ...localProviders.secrets(), ...mcpRegistry.secrets()];
  const redact = value => redactDiagnostics(value, allSecrets());
  // Test fixtures may opt into explicit fake CLI executables. Never probe the
  // developer's installed/authenticated CLIs through an ambient test PATH.
  const modelCatalog = await createModelCatalog({dataDir, ...(fetchOpenRouterCatalog ? { fetchImpl: fetchOpenRouterCatalog } : {})});
  const catalog = createVeniceCatalog(providers, fetchCatalog, () => runtime.getPrivacy().settings);
  const runtime = new Runtime({dataDir,providers,evaluator,catalog,startScheduler,schedulerTickMs,overwatchHomeDir,
    autoTitle: Boolean(startScheduler && configuredProviders),
    outboundSecrets: allSecrets});
  runtime.broker.projectConnections = providerSettings.projectConnections;
  const cliConnections = await createCliConnections({...(process.env.NODE_ENV === 'test' ? { environment: { PATH: '' } } : {}),...cliDiscovery,dataDir,providers, getPrivacy: () => runtime.getPrivacy().settings, policySignal: () => runtime._privacyController.signal });
  const serviceStatus = createServiceStatus({providers,cliConnections,getPrivacy:()=>runtime.getPrivacy().settings});
  const promptCommands = createPromptCommands(runtime.store);
  const setup = createSetup(runtime.store);
  const worktrees = new WorktreeProjects(runtime.store, { get: id => providers.get(id) ?? catalog.get(id) },
    { outboundOptions: () => runtime.outboundOptions() });
  runtime.worktrees = worktrees;
  const northStar = new NorthStarManager({ dataDir, runtime });
  await northStar.init();
  runtime.northStar = northStar;
  const dreams = new DreamManager({ dataDir, runtime, localProviders, providers });
  await dreams.init();
  runtime.dreams = dreams;
  const twin = new OverseerTwinManager({ dataDir, runtime });
  await twin.init();
  runtime.twin = twin;
  const stateResponseCache = new Map();
  const autopilot = new ConversationAutopilotManager({ runtime, twin, providers, startTimer: startScheduler });
  autopilot.init();
  runtime.autopilot = autopilot;
  runtime.broker.autopilot = autopilot;
  const updateManager = createUpdateManager({
    dataDir,
    currentVersion: APP_VERSION,
    getPrivacy: () => runtime.getPrivacy().settings,
    getPolicySignal: () => runtime._privacyController.signal,
    initialDelayMs: startScheduler ? 12000 : 0,
  });
  await updateManager.start();
  const localEngine = createLocalEngineManager({
    dataDir,
    localProviders,
    getPrivacy: () => runtime.getPrivacy().settings,
    getEnabled: () => getLocalInferenceSettings(runtime.store).enabled,
  });
  const previews = createPreviewRegistry(runtime);
  async function loadSelected(ids) {
    if (Array.isArray(ids) && ids.some(id => isCatalogModel(id) || providers.get(id)?.baseUrl === veniceEndpoint)) await catalog.list();
  }
  const session = createSession(auth);
  const reviewShip = createShipReview(runtime, shipAdapters);
  const sessionFailTimestamps = [];
  let baseUrl;
  let benchmark = {status:'idle',report:null}, benchmarkPromise = null;
  const benchmarkFile=path.join(dataDir,'latest-benchmark.json');
  try {benchmark={status:'completed',report:JSON.parse(await fs.readFile(benchmarkFile,'utf8'))};}catch{}
  // One live run at a time. Reports sit beside the scripted ones, so Burn Bag removes both.
  const liveBench = { status: 'idle', report: null, error: '', dir: '', controller: null, promise: null };
  try {
    // Results cost money, so the last run is still there after a restart.
    const last = (await fs.readdir(path.join(dataDir, 'benchmarks'))).filter(name => name.startsWith('live-')).sort().at(-1);
    if (last) {
      const dir = path.join(dataDir, 'benchmarks', last), report = JSON.parse(await fs.readFile(path.join(dir, 'report.json'), 'utf8'));
      if (report.summary) Object.assign(liveBench, { dir, report, status: report.status === 'completed' ? 'completed' : 'stopped' });
    }
  } catch {}
  const liveBenchView = () => ({ status: liveBench.status, error: liveBench.error, report: liveBench.report, canContinue: Boolean(liveBench.dir && liveBench.status !== 'running' && liveBench.report?.status !== 'completed') });
  runtime._onBurnSession = async ({ includeTasks } = {}) => {
    if (includeTasks) benchmark = { status: 'idle', report: null };
    liveBench.controller?.abort();
    await liveBench.promise;
    if (includeTasks) {
      Object.assign(liveBench, { status: 'idle', report: null, error: '', dir: '' });
      await fs.rm(path.join(dataDir, 'benchmarks'), { recursive: true, force: true });
    }
    await localEngine.clearSession();
    await mcpRegistry.clearTransient();
  };
  runtime.broker.mcpRegistry = mcpRegistry;
  const mcpSignIn = createMcpSignIn({
    registry: mcpRegistry, onSignedIn: name => runtime.broker.mcpPool.closeServer(name),
    outbound: () => ({ ...runtime.outboundOptions(), assertAllowed: () => { if (networkLocked(runtime.getPrivacy().settings)) throw Object.assign(new Error('Local-Only mode is on, so sign-in pages are blocked.'), { code: 'LOCAL_ONLY_BLOCKED', status: 403 }); } }),
  });
  runtime.modelCatalog = modelCatalog;
  let closing=false, closePromise, sessionReady = !auth;
  const sseClients = new Set();
  const sseQueueLimit = Math.max(16 * 1024, Number(process.env.G0D_SSE_MAX_QUEUED_BYTES || 256 * 1024) || 256 * 1024);
  const activeRaceTimers = new Set();
  const run = id => { runtime.run(id).catch(error=>process.stderr.write(`Task ${id}: ${redact(String(error?.message || error))}\n`)); };
  const server=http.createServer(async(req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('X-Permitted-Cross-Domain-Policies','none');
    res.setHeader('Permissions-Policy','camera=(), geolocation=(), payment=(), usb=(), bluetooth=(), display-capture=(), microphone=(self)');
    // Cookies ignore ports, so frames may use only the loopback name this page is not on.
    const previewHost=/^localhost(?::|$)/i.test(req.headers.host||'')?'127.0.0.1':'localhost';
    res.setHeader('Content-Security-Policy',`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src blob:; frame-src 'self' blob: http://${previewHost}:*; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
    try {
      if(closing)return send(res,503,{error:'Application is stopping'});
      const address=server.address();
      if(!address)return send(res,503,{error:'Application is stopping'});
      const expectedHost=`127.0.0.1:${address.port}`;
      const hosts=new Set([expectedHost,`localhost:${address.port}`]);
      if(!hosts.has(req.headers.host))return send(res,403,{error:'Unexpected Host header'});
      const url=new URL(req.url,`http://${expectedHost}`);
      const isPreviewGet = req.method === 'GET' && url.pathname.startsWith('/preview/');
      const vizGetMatch = req.method === 'GET' ? url.pathname.match(/^\/api\/tasks\/([^/]+)\/visualizer$/) : null;
      const hasValidVizToken = Boolean(vizGetMatch && runtime.verifyVisualizerToken(decodeURIComponent(vizGetMatch[1]), url.searchParams.get('token')));
      const origin=req.headers.origin;
      if(origin && !((isPreviewGet || hasValidVizToken) && origin === 'null') && ![...hosts].some(host=>origin===`http://${host}`))return send(res,403,{error:'Cross-origin access denied'});
      const mutation=['POST','PATCH','PUT','DELETE'].includes(req.method);
      if(mutation && req.headers['x-g0d-request']!=='1')return send(res,403,{error:'Missing local application request header'});
      if (isPreviewGet) {
        const pm = url.pathname.match(/^\/preview\/([a-f0-9]{32})(?:\/(.*))?$/);
        if (!pm) return send(res, 404, { error: 'Unknown preview route.' });
        return await previews.serve(pm[1], pm[2] || '', res, req.headers.host, url.searchParams);
      }
      if (hasValidVizToken) {
        const vizId = decodeURIComponent(vizGetMatch[1]);
        const html = await runtime.getVisualizerHtml(vizId);
        if (!html) return send(res, 404, { error: { code: 'VISUALIZER_NOT_READY', message: 'No visualizer generated for this task yet.' } });
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': VISUALIZER_CSP,
          'x-frame-options': 'SAMEORIGIN',
          'x-content-type-options': 'nosniff',
        });
        res.end(html);
        return;
      }
      // Cookies ignore ports, so pages of other local servers send ours too. Such requests carry
      // no Origin when they are plain reads; the browser still reports who started them.
      const site = req.headers['sec-fetch-site'];
      if (url.pathname.startsWith('/api/') && site && site !== 'same-origin' && site !== 'none') return send(res, 403, { error: 'Cross-origin access denied' });
      if(req.method==='GET' && url.pathname==='/api/health') {
        if (!sessionReady) return send(res, 503, { error: 'Local session initializing' });
        return send(res,200,{app:'g0dc0d3',version:APP_VERSION,commit:APP_COMMIT,authRequired:auth,acp:true,desktopWorktrees:true,chatWorktrees:true,patchRequestPreview:true,veniceCatalog:true});
      }
      if(req.method==='POST' && url.pathname==='/api/session') {
        const now = Date.now();
        while (sessionFailTimestamps.length && now - sessionFailTimestamps[0] > 60000) sessionFailTimestamps.shift();
        if (sessionFailTimestamps.length >= 10) {
          res.setHeader('Retry-After', '60');
          return send(res, 429, { error: 'Too many invalid session attempts; wait 60 seconds and retry.' });
        }
        const body=await readBody(req);
        if (session.exchange(body.token,res)) {
          sessionFailTimestamps.length = 0;
          return send(res,200,{authenticated:true});
        }
        sessionFailTimestamps.push(now);
        return send(res,401,{error:'Invalid local session'});
      }
      if(url.pathname.startsWith('/api/') && !session.accepts(req))return send(res,401,{error:'Open the private launch link printed by this runtime, or use the native app.',code:'SESSION_REQUIRED'});
      const shipping = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(ship(?:-preview|-status|-log|-retry)?)$/);
      if (shipping && req.method === 'POST') {
        // Require the browser's HttpOnly session. A CLI bearer or auth-disabled server cannot publish.
        if (!session.enabled || !origin || req.headers.authorization || !session.accepts({ headers: { cookie: req.headers.cookie } }))
          return send(res, 403, { error: 'Use the signed-in Godmode window to publish.' });
        const body = await readBody(req, 131072);
        try { return send(res, 200, await reviewShip(decodeURIComponent(shipping[1]), shipping[2], body)); }
        catch (err) {
          if (err.code?.startsWith('SHIP_')) return send(res, err.status || 409, { error: err.message, code: err.code });
          return send(res, 409, { error: 'Could not verify the project or GitHub state. Check GitHub before retrying.' });
        }
      }
      const handoff = url.pathname.match(/^\/api\/conversations\/([^/]+)\/(repository|build-intent)$/);
      if (handoff && req.method === 'POST') {
        const [, id, action] = handoff, body = await readBody(req, action === 'repository' ? 4 * 1024 * 1024 : messageBytes);
        if (action === 'repository') return send(res, 200, await worktrees.attach(id, body.repository));
        const task = worktrees.buildIntent(id, body.message, body.messageId);
        return send(res, 200, { task: publicTask(task, runtime) });
      }
      const ownerWindow = () => session.enabled && origin && !req.headers.authorization &&
        session.accepts({ headers: { cookie: req.headers.cookie } });
      if (req.method === 'POST' && url.pathname === '/api/search-messages') {
        if (!ownerWindow()) return send(res,403,{error:'Open search in the Godmode window.'});
        const body = await readBody(req,4096);
        if (body.id && Number.isInteger(body.seq)) return send(res,200,{text:runtime.store.messageText(body.id,body.seq)});
        return send(res,200,{hits:runtime.store.searchMessages(body.query)});
      }
      if(url.pathname === '/api/worktrees') {
        if(req.method==='GET') {
          const discovered = await catalog.list();
          const connected = [...providers.values()].filter(p=>p.protocol==='openai-chat' && p.available!==false && p.proposePatch).map(p=>({id:p.id,label:p.label}));
          return send(res,200,{projects:worktrees.list(), models:[...connected,...discovered.models], catalogWarning:discovered.warning});
        }
        if(req.method==='POST') return send(res,201,await worktrees.create((await readBody(req)).repository));
      }
      const treeRoute=url.pathname.match(/^\/api\/worktrees\/([a-f0-9-]+)(?:\/(file|build-preview|build|progress|stop-waiting|apply|git|check|remove))?$/);
      if(treeRoute) {
        const [,id,action]=treeRoute;
        if(req.method==='GET' && !action) return send(res,200,await worktrees.inspect(id));
        if(req.method==='GET' && action==='file') return send(res,200,await worktrees.file(id,url.searchParams.get('path')));
        if(req.method==='GET' && action==='progress') return send(res,200,worktrees.progress(id,url.searchParams.get('after')));
        if(req.method==='POST' && (action==='build-preview' || action==='build')) {
          const body = await readBody(req, messageBytes);
          await loadSelected(body.providerIds);
          return send(res,200,await (action==='build' ? worktrees.build(id,body) : worktrees.preview(id,body)));
        }
        if(req.method==='POST' && action==='stop-waiting') return send(res,200,worktrees.stopWaiting(id,(await readBody(req)).buildId));
        if(req.method==='POST' && action==='apply') return send(res,200,await worktrees.apply(id,(await readBody(req)).candidateId));
        if(req.method==='POST' && action==='remove') {
          const body = await readOptionalBody(req);
          return send(res,200,await worktrees.remove(id, { force: Boolean(body?.force) }));
        }
        if(req.method==='POST' && action==='git') return send(res,200,await worktrees.gitStatus(id,await readBody(req)));
        if(req.method==='POST' && action==='check') return send(res,200,await worktrees.check(id,await readBody(req)));
      }
      if (url.pathname === '/api/prompt-commands') {
        if (req.method === 'GET') return send(res,200,{commands:promptCommands.list(),revision:promptCommands.revision,catalog:PROMPT_COMMAND_CATALOG,categories:PROMPT_COMMAND_CATEGORIES});
        if (req.method === 'PUT' || req.method === 'DELETE') {
          const commands = promptCommands.change(await readBody(req),req.method === 'DELETE');
          return send(res,200,{commands,revision:promptCommands.revision,catalog:PROMPT_COMMAND_CATALOG,categories:PROMPT_COMMAND_CATEGORIES});
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/prompt-commands/revise')
        return send(res,200,await revisePromptCommand(providers,await readBody(req),{ ...runtime.outboundOptions(), overseerProvider: runtime._resolveOverseer?.()?.provider || null }));
      if (req.method === 'POST' && url.pathname === '/api/widgets/generate')
        return send(res,200,await generateHomeWidget(providers,await readBody(req),{ ...runtime.outboundOptions(), overseerProvider: runtime._resolveOverseer?.()?.provider || null }));
      if (req.method === 'POST' && url.pathname === '/api/widgets/data')
        return send(res,200,await fetchWidgetData(await readBody(req), runtime.outboundOptions()));
      if (req.method === 'GET' && url.pathname === '/api/ecosystem/discover') {
        const resDisc = await discoverEcosystem({ homeDir: importHomeDir });
        return send(res, 200, { sources: resDisc.sources, skills: resDisc.skills, mcpServers: resDisc.mcpServers });
      }
      if (req.method === 'POST' && url.pathname === '/api/ecosystem/import') {
        const body = await readOptionalBody(req);
        return send(res, 200, await importEcosystem({ dataDir, homeDir: importHomeDir, skillNames: body.skillNames || null, includeMcp: body.includeMcp !== false, mcpRegistry }));
      }
      if (url.pathname === '/api/mcp/registry' && req.method === 'GET') {
        const [servers, disc] = await Promise.all([
          mcpRegistry.load(),
          discoverEcosystem({ homeDir: importHomeDir }).catch(() => ({ mcpServers: [], sources: [] })),
        ]);
        return send(res, 200, { catalog: MCP_CATALOG, servers: Object.values(servers).map(redactMcpServerForApi), discovered: (disc.mcpServers || []).map(redactMcpServerForApi) });
      }
      if (url.pathname === '/api/mcp/servers' && req.method === 'POST') {
        const body = await readBody(req);
        const server = await mcpRegistry.upsert(body);
        return send(res, 201, { server: redactMcpServerForApi(server), servers: Object.values(await mcpRegistry.load()).map(redactMcpServerForApi) });
      }
      if (url.pathname === '/api/mcp/discover' && req.method === 'POST') {
        const imported = await importEcosystem({ dataDir, homeDir: importHomeDir, skillNames: [], includeMcp: true, mcpRegistry });
        return send(res, 200, { ...imported, servers: Object.values(await mcpRegistry.load()).map(redactMcpServerForApi) });
      }
      if (url.pathname === '/api/mcp/sign-in' && req.method === 'GET') return send(res, 200, mcpSignIn.view());
      if (url.pathname === '/api/mcp/sign-in' && req.method === 'DELETE') { await readBody(req); return send(res, 200, mcpSignIn.cancel()); }
      const mcpMatch = url.pathname.match(/^\/api\/mcp\/servers\/([^/]+?)(?:\/(probe|sign-in))?$/);
      if (mcpMatch) {
        let mcpName;
        try { mcpName = decodeURIComponent(mcpMatch[1]); }
        catch { return send(res, 400, { error: 'Malformed MCP server name.' }); }
        const mcpAction = mcpMatch[2] || '';
        if (mcpAction === 'sign-in' && req.method === 'POST') {
          const body = await readBody(req);
          return send(res, 200, await mcpSignIn.start({ name: mcpName, clientId: typeof body.clientId === 'string' ? body.clientId.trim() : '' }));
        }
        if (mcpAction === 'probe' && req.method === 'POST') {
          const servers = await mcpRegistry.load();
          const target = servers[mcpName];
          if (!target) return send(res, 404, { error: `MCP server "${mcpName}" not found.` });
          const fresh = await withFreshToken(mcpRegistry, target, { assertAllowed: () => assertMcpAllowed(target, runtime.getPrivacy().settings) });
          return send(res, 200, { name: mcpName, ...(await probeMcpServer(fresh, undefined, runtime.outboundOptions())) });
        }
        if (!mcpAction && req.method === 'PATCH') {
          const body = await readBody(req, 4 * 1024 * 1024);
          const server = await mcpRegistry.update(mcpName, body);
          await runtime.broker.mcpPool.closeServer(mcpName);
          return send(res, 200, { server: redactMcpServerForApi(server), servers: Object.values(await mcpRegistry.load()).map(redactMcpServerForApi) });
        }
        if (!mcpAction && req.method === 'DELETE') {
          const del = await mcpRegistry.delete(mcpName);
          await runtime.broker.mcpPool.closeServer(mcpName);
          return send(res, 200, { ...del, servers: Object.values(await mcpRegistry.load()).map(redactMcpServerForApi) });
        }
      }
      if(req.method==='GET' && url.pathname==='/api/state') {
        const sortBy = url.searchParams.get('sort') || null;
        const setupState = setup.state();
        const suggestBalanced = setupState.status === 'pending' && runtime.store.getLocalState('permissionRules') === undefined;
        const connectedApiProviders = providerSettings.connectedProfiles();
        const localProviderList = localProviders.list();
        const dreamsSummary = dreams.summary();
        const northstarSummary = northStar.summary();
        const twinState = twin.getState();
        const autopilotSummary = autopilot.summary();
        const catalogMeta = modelCatalog.meta();
        const providerSig = [...providers.values()]
          .map(p => `${p.id}:${p.label || ''}:${p.model || ''}:${p.available === false ? 0 : 1}:${p.closed ? 1 : 0}:${p.tier || ''}:${p.baseUrl || ''}`)
          .join('|');
        const activeRunSig = `${[...(runtime.runs?.keys?.() || [])].sort().join(',')}|${[...(runtime.broker?.locks?.keys?.() || [])].sort().join(',')}`;
        const harnessActivity = runtime.nativeSessions.activity();
        const liveInMemorySig = [
          JSON.stringify(harnessActivity),
          catalog.privacyRevision(),
          runtime.outboundAudit?.revision || 0,
          Number(Boolean(runtime._overwatchSweepRunning)),
          Number(Boolean(runtime._advisorRunning)),
          runtime.cron?._running?.size || 0,
          benchmark?.status || '',
          benchmark?.startedAt || '',
          benchmark?.progress ? JSON.stringify(benchmark.progress) : '',
          benchmark?.report?.completedAt || benchmark?.report?.finishedAt || '',
          benchmark?.error || ''
        ].join('|');
        const cacheFingerprint = [
          sortBy || '',
          runtime.store.mutationVersion || 0,
          promptCommands.revision || 0,
          activeRunSig,
          liveInMemorySig,
          providerSig,
          JSON.stringify([setupState, connectedApiProviders, localProviderList, dreamsSummary, northstarSummary, twinState, autopilotSummary, catalogMeta])
        ].join('\x1f');
        const cacheSlot = sortBy || '__default__';
        let cached = stateResponseCache.get(cacheSlot);
        if (!cached || cached.fingerprint !== cacheFingerprint) {
          const learning = runtime.getLearning();
          const statePayload = {
            setup:{...setupState,suggestBalanced}, harnessActivity,
            promptCommandRevision:promptCommands.revision,
            veniceConnectionId:[...providers.values()].find(provider=>provider.baseUrl===veniceEndpoint && provider.available && !provider.closed)?.id || null,
            openrouterConnectionId:[...providers.values()].find(provider=>provider.baseUrl==='https://openrouter.ai/api/v1' && provider.available && !provider.closed)?.id || null,
            attachmentLimits, connectedApiProviders,
            localProviders:localProviderList,
            tasks:(runtime.store.listTaskSummaries?.() || runtime.listTasks()).filter(task=>!task.crewMember).map(task=>taskSummary(task,runtime)),providers:[...providers.values()].map(provider=>({id:provider.id,label:provider.label,model:provider.model||null,kind:provider.kind,available:provider.available??true,accounting:provider.accounting,tier:provider.tier||'standard',zdr:classifyProviderZdr(provider),meta:classifyModel(provider,{catalog:modelCatalog,learning})})),
            fixtures:fixtures.map(({id,title,description,objective})=>({id,title,description,objective})),scenarios:scriptedScenarios,benchmark,version:APP_VERSION,commit:APP_COMMIT,hostPlatform:process.platform,capabilities,limitations,personas:PERSONAS,tools:TOOLS.map(({name,description,parameters,result})=>({name,description,parameters,resultSchema:result})),executionAvailable:isSandboxSupportedPlatform(),sessionProtected:auth,workflows:listWorkflows(),permissions:runtime.getGlobalPermissions(),savedDirectories:runtime.getSavedDirectories(),privacy:runtime.getPrivacy(),overseer:runtime.getOverseer(),overwatch:runtime.getOverwatch(),advisor:runtime.getAdvisor(),router:runtime.getRouterSettings(),hypertuner:runtime.getHyperTuner(),schedulesSummary:runtime.getSchedulesSummary(),dreamsSummary,northstarSummary,twinState,autopilotSummary,autopilotSettings:autopilot.getSettings(),modelGroups:runtime.getModelGroups({sortBy,catalog:modelCatalog}),sortModes:MODEL_SORT_MODES,catalogMeta,modelBrands:MODEL_BRANDS
          };
          const rawJson = JSON.stringify(statePayload);
          const etag = `W/"${createHash('sha256').update(rawJson).digest('hex').slice(0, 20)}"`;
          cached = { fingerprint: cacheFingerprint, rawJson, etag };
          if (stateResponseCache.size > 8) stateResponseCache.clear();
          stateResponseCache.set(cacheSlot, cached);
        }
        if (req.headers['if-none-match'] === cached.etag) {
          res.writeHead(304, { etag: cached.etag, 'cache-control': 'no-cache' });
          return res.end();
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache', etag: cached.etag });
        return res.end(cached.rawJson);
      }
      const routeCtx = {
        req, res, url, readBody, readOptionalBody, send,
        runtime, northStar, dreams, twin, autopilot, updateManager, localEngine, providers, providerSettings, localProviders,
        cliConnections, modelCatalog, catalog, serviceStatus, setup, cliDiscovery,
        dataDir, importHomeDir, loadSelected, publicTask, previews, sseClients,
      };
      if (await handleConclaveRoutes(routeCtx)) return;
      if (await handleNorthStarRoutes(routeCtx)) return;
      if (await handleScheduleRoutes(routeCtx)) return;
      if (await handleLoopsRoutes(routeCtx)) return;
      if (await handlePrivacyOpsRoutes(routeCtx)) return;
      if (await handleProviderRoutes(routeCtx)) return;
      if (await handleImportRoutes(routeCtx)) return;
      if(req.method==='POST' && url.pathname==='/api/preview/session') {
        const body=await readBody(req, MAX_PREVIEW_REQUEST_BYTES);
        return send(res,201,await previews.createSession(body));
      }
      if(req.method==='POST' && url.pathname==='/api/preview/export') {
        const body=await readBody(req, 64 * 1024);
        const token = typeof body.token === 'string' && /^[a-f0-9]{32}$/i.test(body.token) ? body.token : '';
        const format = body.format === 'png' ? 'png' : 'pdf';
        if (!token) throw Object.assign(new Error('Valid preview session token required.'), { status: 400, code: 'INVALID_PREVIEW_TOKEN' });
        const meta = previews.getSessionMeta(token);
        if (!meta) throw Object.assign(new Error('Preview session expired or not found.'), { status: 404, code: 'PREVIEW_NOT_FOUND' });
        if (meta.mediaKind === 'pdf') {
          throw Object.assign(new Error('This preview is already a PDF — use Save to download it directly.'), { status: 400, code: 'ALREADY_PDF' });
        }
        if (meta.mediaKind === 'image' && format === 'png') {
          throw Object.assign(new Error('This preview is already an image — use Save to download it directly.'), { status: 400, code: 'ALREADY_IMAGE' });
        }
        const localUrl = meta.mediaKind === 'image' ? `http://${expectedHost}${meta.url}?raw=1` : `http://${expectedHost}${meta.url}`;
        const ac = new AbortController();
        const onReqClose = () => { if (!res.writableEnded) ac.abort(); };
        res.once('close', onReqClose);
        let rendered;
        try {
          rendered = await runtime.broker.browser.renderPreviewUrl(meta.taskId || 'preview', localUrl, {
            wantPng: format === 'png',
            wantPdf: format === 'pdf',
            fullPage: body.fullPage !== false,
            viewport: body.viewport || { width: 1280, height: 800 },
            waitMs: body.waitMs ?? 350,
            pdfOptions: format === 'pdf' ? resolvePdfOptions({
              paper: body.paper || 'letter',
              landscape: Boolean(body.landscape),
              margins: body.margins || 'default',
              scale: body.scale ?? 1,
            }) : null,
            outboundOpts: runtime.outboundOptions(),
            signal: ac.signal,
          });
        } finally {
          res.off('close', onReqClose);
        }
        const buf = format === 'pdf' ? rendered.pdfBuffer : rendered.pngBuffer;
        if (!buf || !buf.byteLength) {
          throw Object.assign(new Error(`Failed to render ${format.toUpperCase()} export.`), { status: 500, code: 'EXPORT_FAILED' });
        }
        const stem = path.basename(meta.entry || 'artifact', path.extname(meta.entry || '')).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'artifact';
        const outName = `${stem}.${format}`;
        res.writeHead(200, {
          'content-type': format === 'pdf' ? 'application/pdf' : 'image/png',
          'content-disposition': `attachment; filename="${outName}"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(buf);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/attachments/video') {
        if (compressingVideo) return send(res, 429, { error: 'Another video is being compressed. Try again when it finishes.' });
        compressingVideo = true;
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        try { return send(res, 200, await prepareVideo(req, controller.signal)); }
        finally { compressingVideo = false; }
      }
      if(req.method==='POST' && url.pathname==='/api/attachments/extract') {
        if (extractingPdf) return send(res, 429, { error: 'Another PDF is being read. Try again when it finishes.' });
        extractingPdf = true;
        try { return send(res, 200, await extractAttachment(req)); }
        finally { extractingPdf = false; }
      }
      if(req.method==='POST' && url.pathname==='/api/conversations') {
        const body=await readBody(req, messageBytes);
        const workflowName = body.workflow || null;
        if(body.workflow) {
          const preset=resolveWorkflow(body.workflow);
          if(!preset)throw Object.assign(new Error(`Unknown workflow: ${body.workflow}. Available: ${WORKFLOW_NAMES.join(', ')}`),{status:400});
          if(!body.policy)body.policy=preset.policy; else body.policy={...preset.policy,...body.policy};
          if(!body.persona)body.persona=preset.persona;
          delete body.workflow;
        }
        const routerSettings = runtime.getRouterSettings();
        const useAutoRouter = !hasClips(body.attachments) && !body.answerRace && (routerSettings.mode === 'auto_route' || routerSettings.mode === 'auto_arena');
        let routingReceipt = null;
        if (useAutoRouter && typeof body.objective === 'string' && body.objective.trim()) {
          await catalog.list().catch(() => {});
          const decision = await runtime.previewUltraRoute({ objective: body.objective, attachments: body.attachments, workspaceKind: 'conversation', contextMode: body.contextMode, policy: body.policy });
          if (decision.selectedId) {
            routingReceipt = decision;
            body.ultraplinian = true;
            const raceContenders = decision.arenaModels || decision.arenaPair;
            if (routerSettings.mode === 'auto_arena' && Array.isArray(raceContenders) && raceContenders.length >= 2 && decision.judgeId && !promptNeedsLiveTools(body.objective)) {
              body.answerRace = { models: raceContenders, judge: decision.judgeId };
              const leadIsCat = isCatalogModel(raceContenders[0]);
              const compat = decision.waterfallIds.filter(id => isCatalogModel(id) === leadIsCat || (!leadIsCat && isCatalogModel(id) && isLiberatedModel(id, catalog.get(id))));
              body.providerIds = leadIsCat ? compat.slice(0, 6) : compat.slice(0, 8);
              if (!body.providerIds.length) body.providerIds = [raceContenders[0]];
            } else {
              // Keep all-catalog routes homogeneous, while allowing liberated Venice catalog models
              // as GODMODƎ fallbacks behind non-catalog primaries.
              const primaryIsCat = isCatalogModel(decision.selectedId);
              const compatible = decision.waterfallIds.filter(id => isCatalogModel(id) === primaryIsCat || (!primaryIsCat && isCatalogModel(id) && isLiberatedModel(id, catalog.get(id))));
              if (compatible.length) body.providerIds = primaryIsCat ? compatible.slice(0, 6) : compatible.slice(0, 8);
            }
          }
        }
        if(!routingReceipt && body.providerIds && body.providerIds.length > 1) {
          const learning = runtime.getLearning();
          body.providerIds = rankInitialProviders(body.providerIds, providers, learning, catalog);
        }
        if (body.answerRace) await catalog.list();
        await loadSelected(body.providerIds);
        const task=await createConversationTask(runtime,dataDir,body);
        if (workflowName) runtime.store.updateTask(task.id, current => { current.workflow = workflowName; return current; }, 'workflow.applied', { workflow: workflowName });
        if (routingReceipt) {
          const metacognition = await runtime.resolveTaskMetacognition({
            objective: body.objective,
            decision: routingReceipt,
            providerId: routingReceipt.selectedId,
            effort: body.effort || 'medium',
            workspaceKind: 'conversation',
            attachments: body.attachments || []
          }).catch(() => null);
          runtime.store.updateTask(task.id, current => {
            current.routing ||= {};
            current.routing.domain = routingReceipt.domain;
            if (metacognition) current.routing.metacognition = metacognition;
            current.routing.ultraDecision = {
              mode: routingReceipt.mode,
              domain: routingReceipt.domain,
              domainLabel: routingReceipt.domainLabel,
              refusalRisk: routingReceipt.refusalRisk,
              selected: routingReceipt.selected,
              runnerUps: routingReceipt.ranked.slice(1, 4),
              summary: routingReceipt.summary,
              ...(metacognition ? { metacognition } : {})
            };
            return current;
          }, 'router.selected', {
            mode: routingReceipt.mode,
            domain: routingReceipt.domain,
            domainLabel: routingReceipt.domainLabel,
            refusalRisk: routingReceipt.refusalRisk,
            selectedId: routingReceipt.selectedId,
            selected: routingReceipt.selected,
            runnerUps: routingReceipt.ranked.slice(1, 4),
            summary: routingReceipt.summary,
            ...(metacognition ? { metacognition } : {})
          });
        }
        return send(res,201,{task:publicTask(runtime.getTask(task.id),runtime)});
      }
      if(req.method==='GET' && url.pathname==='/api/cli/status') {
        return send(res,200,await getCliInstallStatus());
      }
      if(req.method==='POST' && url.pathname==='/api/cli/install') {
        const body=await readBody(req, 16384);
        const result=await installCliToPath({ aliasGm: Boolean(body?.aliasGm) });
        return send(res,200,{ ...result, status: await getCliInstallStatus() });
      }
      if(req.method==='POST' && url.pathname==='/api/cli/uninstall') {
        const result=await uninstallCliFromPath();
        return send(res,200,{ ...result, status: await getCliInstallStatus() });
      }
      if(req.method==='POST' && url.pathname==='/api/tasks') {
        const body=await readBody(req, messageBytes);
        const workflowName=body.workflow||null;
        if(body.workflow) {
          const preset=resolveWorkflow(body.workflow);
          if(!preset)throw Object.assign(new Error(`Unknown workflow: ${body.workflow}. Available: ${WORKFLOW_NAMES.join(', ')}`),{status:400});
          if(!body.policy)body.policy=preset.policy; else body.policy={...preset.policy,...body.policy};
          if(!body.execution)body.execution=preset.execution; else body.execution={...preset.execution,...body.execution};
          if(!body.persona)body.persona=preset.persona;
          delete body.workflow;
        }
        // fixture objective restriction removed — owner override for ultra-plinian testing
        if(body.scenario && !scriptedScenarios.includes(body.scenario))throw Object.assign(new Error('Unknown scripted scenario'),{status:400});
        if(body.providerIds && body.providerIds.length > 1) {
          const learning = runtime.getLearning();
          body.providerIds = rankInitialProviders(body.providerIds, providers, learning);
        }
        if(body.ultraplinian) body.ultraplinian = true;
        let task;
        if (body.sourcePath) {
          task = await createImportedTask(runtime, dataDir, body);
        } else if (body.workspaceKind === 'conversation' && Array.isArray(body.providerIds) && body.providerIds.length) {
          const { workspaceKind: _wk, start: _st, autoRun: _ar, projectChat: _pc, ...convBody } = body;
          task = await createConversationTask(runtime, dataDir, convBody);
        } else {
          task = await createFixtureTask(runtime, dataDir, body);
        }
        if(workflowName)runtime.store.updateTask(task.id,current=>{current.workflow=workflowName;return current;},'workflow.applied',{workflow:workflowName});
        if(body.autoRun !== false) run(task.id);
        else if (body.projectChat === true) {
          task = runtime.store.updateTask(task.id, current => {
            current.status = 'waiting_input';
            return current;
          }, 'task.status', { status: 'waiting_input' });
        }
        return send(res,201,{task:publicTask(task,runtime)});
      }
      if(req.method==='POST' && url.pathname==='/api/tasks/race') {
        const body=await readBody(req);
        const parsedRacers = Number.isInteger(body.racers) ? body.racers : Number.parseInt(body.racers, 10);
        const racers = Math.max(2, Math.min(8, Number.isFinite(parsedRacers) && parsedRacers > 0 ? parsedRacers : 3));
        const allIds = body.providerIds !== undefined ? body.providerIds : [...providers.keys()].filter(id=>id.startsWith('openrouter:'));
        if(!Array.isArray(allIds) || allIds.length < 2) throw Object.assign(new Error('Race needs at least 2 providers'),{status:400});
        const learning = runtime.getLearning();
        const ranked = rankInitialProviders(allIds, providers, learning);
        const lanes = Math.min(racers, ranked.length);
        const raceGroup = `${body.fixtureId || 'task-board'}:${Date.now()}`;
        const tasks = [];
        try {
          for(let i = 0; i < lanes; i++) {
            const laneProviders = [ranked[i], ...ranked.filter((_,j)=>j!==i)];
            const task = await createFixtureTask(runtime, dataDir, { ...body, providerIds: laneProviders });
            const updated = runtime.store.updateTask(task.id, current => { current.raceGroup = raceGroup; return current; }, 'race.joined', { lane: i, primary: ranked[i] });
            tasks.push(updated);
          }
        } catch (err) {
          for (const created of tasks) { try { runtime.cancel(created.id); } catch {} }
          throw err;
        }
        for (const t of tasks) run(t.id);
        const terminalStatuses = new Set(['completed', 'failed', 'cancelled']);
        const watchDeadline = Date.now() + 2 * 60 * 60 * 1000;
        const watchRace = async () => {
          while(!closing && !runtime.closed && Date.now() < watchDeadline) {
            await new Promise(r => {
              const t = setTimeout(() => { activeRaceTimers.delete(t); r(); }, 5000);
              t.unref?.();
              activeRaceTimers.add(t);
            });
            if(closing || runtime.closed) return;
            const states = tasks.map(t => { try { return runtime.getTask(t.id); } catch { return { id: t.id, status: 'cancelled' }; } });
            const winner = states.find(t => t.status === 'completed');
            if(winner) {
              for(const t of states) { if(t.id !== winner.id && !['completed','cancelled'].includes(t.status)) try { runtime.cancel(t.id); } catch {} }
              return;
            }
            if(states.every(t => terminalStatuses.has(t.status))) return;
          }
        };
        watchRace().catch(() => {});
        return send(res, 201, { tasks: tasks.map(t => publicTask(t, runtime)), raceGroup, lanes });
      }
      if(req.method==='POST' && url.pathname==='/api/gauntlet') {
        const body=await readBody(req);
        const allIds = body.providerIds !== undefined ? body.providerIds : [...providers.keys()].filter(id=>id.startsWith('openrouter:'));
        const rawFixtureIds = body.fixtureIds !== undefined ? body.fixtureIds : fixtures.map(f=>f.id);
        if(!Array.isArray(allIds) || !allIds.length) throw Object.assign(new Error('Gauntlet needs at least 1 provider'), { status: 400 });
        if(!Array.isArray(rawFixtureIds) || !rawFixtureIds.length || rawFixtureIds.some(id => typeof id !== 'string' || !fixtures.some(f => f.id === id)))
          throw Object.assign(new Error('Gauntlet requires a non-empty array of valid fixture IDs.'), { status: 400 });
        const fixtureIds = [...new Set(rawFixtureIds)];
        const learning = runtime.getLearning();
        const ranked = rankInitialProviders(allIds, providers, learning);
        const tasks = [];
        for(const fixtureId of fixtureIds) {
          const task = await createFixtureTask(runtime, dataDir, { fixtureId, providerIds: ranked, policy: body.policy, persona: body.persona });
          tasks.push(task);
          run(task.id);
        }
        return send(res, 201, { tasks: tasks.map(t => publicTask(t, runtime)), fixtureCount: fixtureIds.length, providerCount: ranked.length });
      }
      if(req.method==='POST'&&(url.pathname==='/api/import/preview'||url.pathname==='/api/workspaces/preview')) {
        const body=await readBody(req);
        const allowEmpty = body.workspaceMode === 'live_ro' || body.workspaceMode === 'live_rw' || body.allowEmpty === true;
        return send(res,200,await previewWorkspace(body.sourcePath, { allowEmpty }));
      }
      if (url.pathname === '/api/workspace-directories') {
        if (req.method === 'GET') return send(res, 200, { directories: runtime.getSavedDirectories() });
        if (req.method === 'POST') {
          const body = await readBody(req, 4 * 1024 * 1024);
          return send(res, 201, await runtime.addSavedDirectory(body));
        }
      }
      const savedDirMatch = url.pathname.match(/^\/api\/workspace-directories\/([^/]+)$/);
      if (savedDirMatch) {
        const dirId = decodeURIComponent(savedDirMatch[1]);
        if (req.method === 'PATCH') return send(res, 200, runtime.updateSavedDirectory(dirId, await readBody(req)));
        if (req.method === 'DELETE') {
          await readOptionalBody(req);
          return send(res, 200, runtime.removeSavedDirectory(dirId));
        }
      }
      const taskGrantDeleteMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/workspace-grants\/([^/]+)$/);
      if (taskGrantDeleteMatch && req.method === 'DELETE') {
        const taskId = decodeURIComponent(taskGrantDeleteMatch[1]);
        const grantId = decodeURIComponent(taskGrantDeleteMatch[2]);
        await readOptionalBody(req);
        const result = runtime.revokeExtraDirectory(taskId, grantId);
        return send(res, 200, { task: publicTask(result.task, runtime), revoked: result.revoked, boundary: runtime.getTaskBoundary(taskId) });
      }
      const streamMatch=url.pathname.match(/^\/api\/tasks\/([^/]+)\/stream$/);
      if(streamMatch&&req.method==='GET') {
        const taskId=decodeURIComponent(streamMatch[1]);
        runtime.getTask(taskId);
        if (sseClients.size >= 64) {
          const oldest = sseClients.values().next().value;
          try { oldest?.close?.(); } catch {}
        }
        req.setTimeout(0);res.setTimeout(0);
        res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache','connection':'keep-alive','x-accel-buffering':'no'});
        res.write(':ok\n\n');
        let cleaned = false;
        let heartbeat = null;
        let forceClose = null;
        let unsub = () => {};
        const client = {
          taskId,
          close() {
            cleanup();
            if (!res.writableEnded && !res.destroyed) { try { res.end(); } catch {} }
          }
        };
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          if (heartbeat) clearInterval(heartbeat);
          if (forceClose) { clearTimeout(forceClose); forceClose = null; }
          try { unsub(); } catch {}
          sseClients.delete(client);
          let hasOther = false;
          for (const c of sseClients) {
            if (c.taskId === taskId) { hasOther = true; break; }
          }
          if (!hasOther) {
            runtime.broker.browser.setScreencastWatching(taskId, false).catch(() => {});
          }
        };
        const clearForceClose = () => {
          if (forceClose) { clearTimeout(forceClose); forceClose = null; }
        };
        const sendResync = () => {
          if (forceClose && !res.destroyed && !res.writableEnded && res.writableLength === 0) {
            clearForceClose();
            try { res.end('event: resync\ndata: {}\n\n'); } catch {}
          }
        };
        const safeWrite = chunk => {
          if (cleaned || res.writableEnded || res.destroyed) return;
          const queuedBytes = (res.writableLength || 0) + (res.socket?.writableLength || 0);
          if (queuedBytes > sseQueueLimit) {
            cleanup();
            forceClose = setTimeout(() => { forceClose = null; try { res.destroy(); } catch {} }, 250);
            forceClose.unref?.();
            res.once('close', clearForceClose);
            res.once('drain', sendResync);
            return;
          }
          try {
            const ready = res.write(chunk);
            const postQueued = (res.writableLength || 0) + (res.socket?.writableLength || 0);
            if (postQueued > sseQueueLimit) {
              cleanup();
              forceClose = setTimeout(() => { forceClose = null; try { res.destroy(); } catch {} }, 250);
              forceClose.unref?.();
              res.once('close', clearForceClose);
              if (!ready) res.once('drain', sendResync);
              else sendResync();
            }
          } catch { cleanup(); }
        };
        sseClients.add(client);
        req.on('close', cleanup);
        res.on('close', cleanup);
        res.on('error', cleanup);
        heartbeat = setInterval(() => safeWrite(':heartbeat\n\n'), 15000);
        heartbeat.unref?.();
        unsub = runtime.subscribeStream(taskId, event => safeWrite(`data: ${JSON.stringify(event)}\n\n`));
        if (cleaned || req.destroyed || res.destroyed || res.writableEnded) cleanup();
        return;
      }
      const conclaveMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/conclave(?:\/(steer|run|correct|thread|margin-note|decide|autonomy|endorse))?$/);
      if (conclaveMatch) {
        const id = decodeURIComponent(conclaveMatch[1]);
        const subAction = conclaveMatch[2] || '';
        if (req.method === 'GET' && !subAction) {
          return send(res, 200, runtime.getConclaveState(id));
        }
        if (req.method === 'GET' && subAction === 'thread') {
          const { runId, role, before } = Object.fromEntries(url.searchParams);
          if (runtime.getTask(id).crewMember || !runId || !role) throw Object.assign(new Error('Choose a team thread.'), { status: 400 });
          return send(res, 200, workerThread(runtime.store, id, runId, role, Number(before || 0)));
        }
        if (req.method === 'POST' && subAction === 'correct') {
          const body = await readBody(req, 8192);
          if (!body?.action) throw Object.assign(new Error('Choose a team action.'), { status: 400 });
          if (body.action === 'pause' || (body.action === 'resume' && runtime._conclaveRuns.has(id))) {
            return send(res, 202, runtime.controlTeamWorker(id, body));
          }
          const started = runtime.resumeConclaveRun(id, body);
          return send(res, 202, { ok: true, runId: started.runId });
        }
        if (req.method === 'POST' && subAction === 'steer') {
          if (runtime.getTask(id).crewMember) throw Object.assign(new Error('Control crew workers through their parent conversation.'), { code: 'CREW_MEMBER', status: 400 });
          const body = await readBody(req, 4 * 1024 * 1024);
          const result = await runtime.queueWorkerSteer(id, body.workerId || 'orchestrator', body.message || '');
          return send(res, 200, { ...result, conclave: runtime.getConclaveState(id) });
        }
        if (req.method === 'POST' && subAction === 'margin-note') {
          if (runtime.getTask(id).crewMember) throw Object.assign(new Error('Control crew workers through their parent conversation.'), { code: 'CREW_MEMBER', status: 400 });
          const body = await readBody(req, 256 * 1024);
          const result = await runtime.addConclaveMarginNote(id, body);
          return send(res, 200, { ...result, conclave: runtime.getConclaveState(id) });
        }
        if (req.method === 'POST' && subAction === 'decide') {
          if (runtime.getTask(id).crewMember) throw Object.assign(new Error('Control crew workers through their parent conversation.'), { code: 'CREW_MEMBER', status: 400 });
          const body = await readBody(req, 256 * 1024);
          const result = await runtime.resolveConclaveDecision(id, body);
          return send(res, 200, { ...result, conclave: runtime.getConclaveState(id) });
        }
        if (req.method === 'POST' && subAction === 'autonomy') {
          if (runtime.getTask(id).crewMember) throw Object.assign(new Error('Control crew workers through their parent conversation.'), { code: 'CREW_MEMBER', status: 400 });
          const body = await readBody(req, 64 * 1024);
          const result = runtime.setConclaveAutonomy(id, body.level);
          return send(res, 200, { ...result, conclave: runtime.getConclaveState(id) });
        }
        if (req.method === 'POST' && subAction === 'endorse') {
          if (runtime.getTask(id).crewMember) throw Object.assign(new Error('Control crew workers through their parent conversation.'), { code: 'CREW_MEMBER', status: 400 });
          const body = await readBody(req, 64 * 1024);
          const result = runtime.setConclaveEndorsement(id, body);
          return send(res, 200, { ...result, conclave: runtime.getConclaveState(id) });
        }
        if (req.method === 'POST' && subAction === 'run') {
          if (runtime.getTask(id).crewMember) throw Object.assign(new Error('Control crew workers through their parent conversation.'), { code: 'CREW_MEMBER', status: 400 });
          const body = await readBody(req, 4 * 1024 * 1024);
          const started = runtime.startConclaveRun(id, body, { recordUserMessage: true });
          return send(res, 202, { ok: true, task: publicTask(started.task, runtime), mode: started.mode, agents: started.agents, conclave: runtime.getConclaveState(id) });
        }
      }
      const crewMatch=url.pathname.match(/^\/api\/tasks\/([^/]+)\/crew(?:\/(pause|cancel|resume|inspect|candidate|apply|options))?$/);
      if(crewMatch) {
        const [,rawId,action]=crewMatch,id=decodeURIComponent(rawId),task=runtime.getTask(id);
        if(task.crewMember)throw Object.assign(new Error('Control crew workers through their parent conversation.'),{code:'CREW_MEMBER'});
        if(req.method==='GET'&&!action)return send(res,200,runtime.crew.summary(id));
        if(req.method==='GET'&&action==='options')return send(res,200,runtime.crew.options(id));
        if(req.method==='GET'&&action==='candidate')return send(res,200,await runtime.crew.candidate(id));
        if(req.method==='POST') {
          const body=await readBody(req);
          if(!action)return send(res,202,{crew:await runtime.crew.start(id,body),task:publicTask(runtime.getTask(id),runtime)});
          if(action==='apply')return send(res,200,{task:publicTask(await runtime.crew.apply(id,body),runtime),crew:runtime.crew.summary(id)});
          if (action === 'pause' || action === 'resume') {
            const fields = action === 'pause' ? ['crewId','workerId','epoch'] : ['crewId','workerId','epoch','providerId'];
            if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !fields.includes(k))) {
              throw Object.assign(new Error('Unexpected crew action fields'), { code: 'INVALID_CREW' });
            }
            const selection = Object.keys(body).length ? body : null;
            const crew = action === 'pause' ? runtime.crew.pause(id, selection) : await runtime.crew.resume(id, selection);
            return send(res, action === 'pause' ? 200 : 202, { crew, task: publicTask(runtime.getTask(id), runtime) });
          }
          if(Object.keys(body).length)throw Object.assign(new Error('Unexpected crew action fields'),{code:'INVALID_CREW'});
          if(action==='inspect')return send(res,200,{crew:await runtime.crew.inspect(id),task:publicTask(runtime.getTask(id),runtime)});
          if(action==='cancel')return send(res,200,{crew:runtime.crew.cancel(id),task:publicTask(runtime.getTask(id),runtime)});
        }
      }
      const browserShotMatch = req.method === 'GET' && url.pathname.match(/^\/api\/tasks\/([^/]+)\/browser\/screenshot$/);
      if (browserShotMatch) {
        const taskId = decodeURIComponent(browserShotMatch[1]);
        runtime.getTask(taskId);
        const shot = runtime.broker.browser.getLatestScreenshot(taskId);
        if (!shot) return send(res, 404, { error: 'No browser screenshot available for this task.' });
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(shot.buffer);
        return;
      }
      const browserFrameMatch = req.method === 'GET' && url.pathname.match(/^\/api\/tasks\/([^/]+)\/browser\/frame$/);
      if (browserFrameMatch) {
        const taskId = decodeURIComponent(browserFrameMatch[1]);
        runtime.getTask(taskId);
        const frame = runtime.broker.browser.getLatestFrame(taskId);
        if (!frame) return send(res, 404, { error: 'No live browser frame available for this task.' });
        res.writeHead(200, { 'content-type': frame.mime || 'image/jpeg', 'cache-control': 'no-store' });
        res.end(frame.buffer);
        return;
      }
      const browserCtrlMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/browser\/(status|mode|screencast|close|takeover|interact|grounding|qa-preview)$/);
      if (browserCtrlMatch) {
        const taskId = decodeURIComponent(browserCtrlMatch[1]);
        const sub = browserCtrlMatch[2];
        const bTask = runtime.getTask(taskId);
        if (mutation && bTask.crewMember) throw Object.assign(new Error('Control crew workers through their parent conversation.'), { code: 'CREW_MEMBER', status: 400 });
        if (req.method === 'GET' && sub === 'status') {
          return send(res, 200, runtime.broker.browser.getStatus(taskId));
        }
        if (req.method === 'GET' && sub === 'grounding') {
          return send(res, 200, await runtime.broker.browser.getGrounding(taskId));
        }
        if (req.method === 'POST' && sub === 'takeover') {
          const body = await readBody(req, 4 * 1024 * 1024);
          if (typeof body.active !== 'boolean') return send(res, 400, { error: 'Choose whether to take over the browser.' });
          if (body.active && !runtime.broker.browser.getStatus(taskId).active)
            return send(res, 409, { error: 'The browser session ended. Open a page before taking control.' });
          const status = runtime.broker.browser.setTakeover(taskId, body.active);
          return send(res, 200, status);
        }
        if (req.method === 'POST' && sub === 'interact') {
          const body = await readBody(req, 4 * 1024 * 1024);
          const result = await runtime.broker.browser.interact(taskId, body, runtime.outboundOptions());
          return send(res, 200, result);
        }
        if (req.method === 'POST' && sub === 'qa-preview') {
          const body = await readBody(req, 4 * 1024 * 1024);
          const rawUrl = String(body.url || '').trim();
          let parsed;
          try { parsed = new URL(rawUrl, `http://${expectedHost}`); }
          catch { throw Object.assign(new Error('Auto-QA only accepts local /preview/<token>/ URLs on this server.'), { status: 400, code: 'INVALID_QA_URL' }); }
          if (parsed.protocol !== 'http:' || !hosts.has(parsed.host) || !parsed.pathname.startsWith('/preview/')) {
            throw Object.assign(new Error('Auto-QA only accepts local /preview/<token>/ URLs on this server.'), { status: 400, code: 'INVALID_QA_URL' });
          }
          const report = await runtime.broker.browser.runPreviewQa(taskId, parsed.toString(), runtime.outboundOptions());
          return send(res, 200, report);
        }
        if (req.method === 'POST' && sub === 'mode') {
          const body = await readBody(req, 4 * 1024 * 1024);
          if (typeof body.visibleWindow !== 'boolean') {
            throw Object.assign(new Error('visibleWindow must be a boolean.'), { status: 400, code: 'INVALID_BROWSER_MODE' });
          }
          if (body.persist === true) runtime.updateBrowserSettings({ visibleWindow: body.visibleWindow });
          const status = await runtime.broker.browser.setSessionMode(taskId, { visibleWindow: body.visibleWindow }, runtime.outboundOptions());
          return send(res, 200, status);
        }
        if (req.method === 'POST' && sub === 'screencast') {
          const body = await readBody(req, 4 * 1024 * 1024);
          const status = await runtime.broker.browser.setScreencastWatching(taskId, Boolean(body.active));
          return send(res, 200, status);
        }
        if (req.method === 'POST' && sub === 'close') {
          await readOptionalBody(req);
          await runtime.broker.browser.closeSession(taskId);
          return send(res, 200, runtime.broker.browser.getStatus(taskId));
        }
      }
      const match=url.pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(run|pause|resume|cancel|accept|terminal|run-checks|report-refusal|overseer-consult|save-skill|visualize|visualizer|visualizer-telemetry|policy|providers|answer-race|race-crown|message|export|patch|execution|checks|persona|effort|prompt|outbound-request|apply-preview|apply-source|inspect-apply|undo-apply|source-backup|hunk|generation|rewind|plan-mode|context-mode|compact|checkpoints|permissions|approval|question|timers|timers-cancel|reconcile|todos-clear|fork|transcript|commit|title|retitle|file|autopilot|boundary|workspace-grants|project-access))?$/);
      if(match) {
        const id=decodeURIComponent(match[1]);
        const action=match[2];
        if(mutation&&runtime.getTask(id).crewMember)throw Object.assign(new Error('Control crew workers through their parent conversation.'),{code:'CREW_MEMBER'});
        if(action==='project-access' && req.method==='DELETE') {
          runtime.getTask(id);
          runtime.broker.projectConnections.revoke(id);
          runtime.store.appendEvent(id, 'project_access.revoked', {});
          return send(res, 200, { task: publicTask(runtime.getTask(id), runtime) });
        }
        if(action==='boundary' && req.method==='GET') {
          return send(res, 200, { boundary: runtime.getTaskBoundary(id) });
        }
        if(action==='workspace-grants' && req.method==='POST') {
          const body = await readBody(req, 4 * 1024 * 1024);
          const result = await runtime.grantExtraDirectory(id, body);
          return send(res, 201, { task: publicTask(result.task, runtime), grant: result.grant, boundary: runtime.getTaskBoundary(id) });
        }
        if(action==='autopilot') {
          if(req.method==='GET') return send(res,200,{autopilot:runtime.getTask(id).autopilot||null});
          if(req.method==='POST') {
            const body=await readBody(req);
            const task=autopilot.configure(id,body,{source:'user'});
            return send(res,200,{task:publicTask(task,runtime),autopilot:task.autopilot});
          }
          if(req.method==='DELETE') {
            const body=await readOptionalBody(req);
            autopilot.pause(id, body?.reason || 'Stopped by user');
            const task=autopilot.stop(id,{status:'stopped_user',reason:body?.reason||'Stopped by user'});
            return send(res,200,{task:publicTask(task,runtime),autopilot:task.autopilot});
          }
        }
        if(req.method==='POST'&&['apply-preview','apply-source','inspect-apply','undo-apply'].includes(action)) {
          const body=await readBody(req),key=action==='apply-source'?'previewId':action==='apply-preview'?null:'applicationId';
          if(Object.keys(body).some(name=>name!==key&&!(action==='apply-source'&&name==='paths'))||key&&typeof body[key]!=='string')throw Object.assign(new Error('Unexpected source-application request fields'),{status:400});
          if(action==='apply-preview')return send(res,200,{preview:await runtime.sourceChanges.preview(id)});
          const application=action==='apply-source'?await runtime.sourceChanges.apply(id,body.previewId,body.paths):action==='inspect-apply'?await runtime.sourceChanges.inspect(id,body.applicationId):await runtime.sourceChanges.undo(id,body.applicationId);
          return send(res,200,{application,task:publicTask(runtime.getTask(id),runtime)});
        }
        if(req.method==='GET'&&action==='source-backup') {
          const application=runtime.sourceChanges.receipt(id,url.searchParams.get('id'));
          res.setHeader('Content-Disposition',`attachment; filename="g0dc0d3-backup-${application.id}.json"`);
          return send(res,200,{format:'g0dc0d3-source-backup/1',applicationId:application.id,sourcePath:application.sourcePath,sourceIdentity:application.sourceIdentity,createdAt:application.startedAt,files:application.files.map(({path,before,after,beforeHash,afterHash,originalMode,state})=>({path,before,after,beforeHash,afterHash,originalMode,state})),note:'Exact local source backup. Contains source text; inspect before sharing. A null before value means this application created the file.'});
        }
        if(req.method==='GET'&&action==='patch') {
          const task=runtime.getTask(id);
          const unsettled = () => runtime.runs.has(id) || runtime.broker.locks.has(id)
            || runtime.getOperations(id).some(operation => !['succeeded','failed'].includes(operation.status));
          if(['running','recovering','verifying'].includes(task.status)||unsettled())return send(res,409,{error:'Pause and settle or reconcile outstanding work before exporting a patch.'});
          const snapshot=await runtime.snapshotTask(id);
          const current=runtime.getTask(id);
          if(current.epoch!==task.epoch||unsettled())return send(res,409,{error:'Task changed during export. Try again after it settles.'});
          const patch=createGitPatch(await withExecutable(task.workspace,fileDiff(requireInitialFiles(task),snapshot.files)),{prefix:await repositoryPrefix(task.sourcePath)});
          if(!patch)return send(res,409,{error:'There are no changes to export.'});
          res.writeHead(200,{'content-type':'text/x-diff; charset=utf-8','cache-control':'no-store',
            'content-disposition':`attachment; filename="g0dc0d3-${task.id}.patch"`,'x-g0d-snapshot':snapshot.snapshotHash});
          res.end(patch);return;
        }
        if(req.method==='GET'&&action==='export') {
          const task=runtime.getTask(id);
          const crews=runtime.store.listCrewsForParent(id).map(crew=>({crew,workers:Object.values(crew.members).map(workerId=>({task:runtime.getTask(workerId),events:runtime.getEvents(workerId),operations:runtime.getOperations(workerId)}))}));
          res.setHeader('Content-Disposition',`attachment; filename="g0dc0d3-${task.id}.json"`);
          return send(res,200,redact({task,events:runtime.getEvents(id),operations:runtime.getOperations(id),crews,exportNote:'Recognized credentials redacted. Review source and logs before sharing; arbitrary secrets may remain.'}));
        }
        if(req.method==='GET'&&action==='prompt')return send(res,200,redact(inspectPrompt(await runtime.contextForTask(id))));
        if(req.method==='GET'&&action==='outbound-request') {
          runtime.getTask(id);
          return send(res,200,redact({version:APP_VERSION,commit:APP_COMMIT,taskId:id,request:runtime.getLastOutboundRequest(id)}));
        }
        if(req.method==='PATCH'&&action==='execution')return send(res,200,{task:publicTask(runtime.updateExecution(id,await readBody(req)),runtime)});
        if(req.method==='PATCH'&&action==='checks'){const body=await readBody(req);return send(res,200,{task:publicTask(runtime.updateChecks(id,body.checks),runtime)});}
        if(req.method==='PATCH'&&action==='persona'){const body=await readBody(req);return send(res,200,{task:publicTask(runtime.updatePersona(id,body.persona),runtime)});}
        if(req.method==='PATCH'&&action==='effort'){
          const body=await readBody(req);
          return send(res,200,{task:publicTask(runtime.setEffort(id,body.effort),runtime)});
        }
        if(req.method==='POST'&&action==='plan-mode'){
          const body=await readBody(req);
          if(typeof body.enabled!=='boolean')throw Object.assign(new Error('Provide enabled (boolean).'),{status:400});
          return send(res,200,{task:publicTask(runtime.setPlanMode(id,body.enabled),runtime)});
        }
        if(req.method==='POST'&&action==='context-mode'){
          const body=await readBody(req);
          if(!['clean','minimal','unified','full'].includes(body.mode))throw Object.assign(new Error('Provide mode ("clean", "minimal", "unified", or "full").'),{status:400});
          return send(res,200,{task:publicTask(runtime.setContextMode(id,body.mode),runtime)});
        }
        if(req.method==='POST'&&action==='compact'){
          await readBody(req);
          const task=await runtime.compactTask(id);
          return send(res,200,{task:publicTask(task,runtime),workingSummary:task.workingSummary});
        }
        if(req.method==='GET'&&action==='checkpoints'){
          if (url.searchParams.has('turn')) {
            const task = runtime.getTask(id);
            if (task.workspaceMode !== 'copy') return send(res,403,{error:'History is only available for isolated copies.'});
            return send(res,200,await gitTurnDiff(task.workspace,url.searchParams.get('turn')));
          }
          const rawLimit=url.searchParams.get('limit');
          const parsed=rawLimit!==null?Number(rawLimit):25;
          const limit=Number.isInteger(parsed)&&parsed>=1&&parsed<=100?parsed:25;
          return send(res,200,{checkpoints:await runtime.listCheckpoints(id,{limit})});
        }
        if(req.method==='PATCH'&&action==='permissions'){
          const body=await readBody(req);
          let rules=body.rules!==undefined?body.rules:body.permissionRules;
          if(body.preset!==undefined) {
            if(typeof body.preset!=='string'||!Object.hasOwn(PERMISSION_PRESETS,body.preset))throw Object.assign(new Error('Unknown permission preset.'),{status:400,code:'INVALID_PERMISSION_RULE'});
            rules=[...PERMISSION_PRESETS[body.preset]];
          }
          let task=runtime.updatePermissions(id,rules),accessPending=false;
          if(body.fullAccess===true) {
            // The new rules apply at once. Wider access waits for a pause, like every other owner setting.
            try { task=runtime.updateExecution(id,{enabled:true,network:!networkLocked(runtime.getPrivacy().settings),fullAccess:true,timeoutMs:Math.max(task.execution?.timeoutMs||0,120000)}); }
            catch(error) { if(!['TASK_ACTIVE','RUN_DRAINING','SOURCE_BUSY'].includes(error.code))throw error; accessPending=true; }
          }
          return send(res,200,{task:publicTask(task,runtime),accessPending});
        }
        if(req.method==='POST'&&action==='approval'){
          const body=await readBody(req);
          if(body.action==='explain'){
            const reqAbort = new AbortController();
            const onClose = () => { if (!res.writableEnded) reqAbort.abort(); };
            res.on('close', onClose);
            try {
              const explained=await runtime.explainPendingApproval(id,{approvalId:body.approvalId,signal:reqAbort.signal});
              return send(res,200,explained);
            } finally {
              res.off('close', onClose);
            }
          }
          const result=runtime.resolveApproval(id,{decision:body.decision,approvalId:body.approvalId,argsHash:body.argsHash,resume:body.resume!==false});
          return send(res,200,{task:publicTask(result.task,runtime),resumed:result.resumed,duplicate:Boolean(result.duplicate)});
        }
        if(req.method==='POST'&&action==='question'){
          const body=await readBody(req);
          const result=await runtime.answerQuestion(id,{questionId:body.questionId,answers:body.answers,skipped:Boolean(body.skipped),resume:body.resume!==false});
          if(result.resumed) run(id);
          return send(res,200,{task:publicTask(result.task,runtime),answers:result.answers,resumed:result.resumed});
        }
        if(req.method==='GET'&&action==='timers'){
          runtime.getTask(id);
          return send(res,200,{timers:runtime.timers.list(id)});
        }
        if(req.method==='POST'&&action==='timers-cancel'){
          const body=await readOptionalBody(req);
          runtime.getTask(id);
          const result=runtime.timers.cancel(id,body.timerId||'all',body.reason||'Cancelled by owner');
          return send(res,200,{...result,task:publicTask(runtime.getTask(id),runtime)});
        }
        if(req.method==='POST'&&action==='reconcile'){
          const body=await readOptionalBody(req);
          const operationId = typeof body.operationId === 'string' && body.operationId.trim() ? body.operationId.trim() : undefined;
          if(body.overseer===true){
            const reqAbort = new AbortController();
            const onClose = () => { if (!res.writableEnded) reqAbort.abort(); };
            res.on('close', onClose);
            try {
              const result=await runtime.reconcileOperationWithOverseer(id,{operationId,resume:body.resume!==false,signal:reqAbort.signal});
              return send(res,200,{ok:result.ok,task:publicTask(result.task,runtime),resolvedCount:result.resolvedCount,resumed:result.resumed,resolution:result.resolution,reason:result.reason,providerId:result.providerId});
            } finally {
              res.off('close', onClose);
            }
          }
          if (!operationId && !Array.isArray(body.operationIds)) return send(res,400,{error:'Select the interrupted steps to review.'});
          const result=runtime.resolveUnknownOperations(id,{operationId,operationIds:body.operationIds,resolution:body.resolution||'failed',note:body.note,resume:body.resume===true});
          let extraSettled = 0;
          if (result.task.status === 'blocked' && result.task.blocker?.code === 'OUTCOME_UNKNOWN') {
            extraSettled = await runtime._reconcileIdleOperations(id);
          }
          return send(res,200,{task:publicTask(runtime.getTask(id),runtime),resolvedCount:result.resolvedCount + extraSettled,resumed:result.resumed});
        }
        if(req.method==='POST'&&action==='todos-clear'){
          await readOptionalBody(req);
          return send(res,200,{task:publicTask(runtime.clearTodos(id),runtime)});
        }
        if(req.method==='PATCH'&&action==='title'){
          const body=await readBody(req);
          if(Object.keys(body).some(k=>k!=='title'))throw Object.assign(new Error('Only title is accepted.'),{status:400});
          return send(res,200,{task:publicTask(runtime.renameTask(id,body.title),runtime)});
        }
        if(req.method==='POST'&&action==='retitle'){
          const body=await readOptionalBody(req);
          const reqAbort = new AbortController();
          const onClose = () => { if (!res.writableEnded) reqAbort.abort(); };
          res.on('close', onClose);
          try {
            const result=await runtime.autoTitleTask(id,{force:body.force!==false,signal:reqAbort.signal});
            return send(res,200,{ok:Boolean(result.ok),skipped:Boolean(result.skipped),busy:Boolean(result.busy),reason:result.reason||null,title:result.title||null,source:result.source||null,providerId:result.providerId||null,task:publicTask(result.task||runtime.getTask(id),runtime)});
          } finally {
            res.off('close', onClose);
          }
        }
        if(req.method==='POST'&&action==='fork'){
          const body=await readBody(req);
          const srcTask = runtime.getTask(id);
          await loadSelected([...(srcTask.providers || []), ...(srcTask.answerRace?.models || []), ...(srcTask.answerRace?.judge ? [srcTask.answerRace.judge] : [])]);
          const forked=await runtime.forkTask(id,{title:body.title,fromHash:body.fromHash,upToSeq:body.upToSeq});
          return send(res,201,{task:publicTask(forked,runtime)});
        }
        if(req.method==='GET'&&action==='transcript'){
          const transcript=redact(await runtime.exportTranscript(id));
          if(url.searchParams.get('format')==='json')return send(res,200,{ok:true,taskId:id,format:'markdown',transcript});
          res.writeHead(200,{'content-type':'text/markdown; charset=utf-8','cache-control':'no-store','content-disposition':`inline; filename="g0dc0d3-${id}.md"`});
          res.end(transcript);return;
        }
        if(req.method==='POST' && action==='terminal'){
          const body = await readBody(req);
          if ((body.op !== undefined || body.sessionId != null) && !ownerWindow())
            return send(res,403,{error:'Open the shell in the Godmode window.'});
          if (body.op === 'commands' || body.op === 'save') {
            const task = runtime.getTask(id);
            if (!task.sourcePath || task.workspaceMode !== 'copy') return send(res,409,{error:'Open a project copy.'});
            const key = createHash('sha256').update(task.sourcePath).digest('hex');
            const projects = runtime.store.getLocalState('projectRunCommands',{});
            const commands = projects[key] || {};
            if (body.op === 'save') {
              if (!['Test','Start','Build'].includes(body.name) || typeof body.command !== 'string' ||
                  /[\x00-\x1f]/.test(body.command) || body.command.length > 2000)
                return send(res,400,{error:'Choose one short command.'});
              if (body.command.trim()) commands[body.name] = body.command.trim();
              else delete commands[body.name];
              runtime.store.setLocalState('projectRunCommands',{...projects,[key]:commands});
            }
            return send(res,200,{commands});
          }
          if (body.op) return send(res,200,runtime.ownerTerminalInput(id,body));
          const client = new AbortController();
          res.once('close', () => client.abort());
          // The owner request is the shell's lifetime. Keep quiet connections
          // alive through idle timeouts without weakening disconnect cleanup.
          const heartbeat = body.sessionId ? setInterval(() => {
            if (res.destroyed || res.writableNeedDrain) return;
            if (!res.headersSent) res.writeHead(200, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
            res.write('\n'); // valid whitespace before the final JSON object
          }, 15000) : null;
          try {
            const result = await runtime.runOwnerCommand(id,body,client.signal);
            if (res.headersSent) return res.end(JSON.stringify(result));
            return send(res,200,result);
          } catch (error) {
            if (!res.headersSent) throw error;
            return res.end(JSON.stringify({error:redact(String(error?.message || 'Shell closed.'))}));
          } finally {
            if (heartbeat) clearInterval(heartbeat);
          }
        }
        if(req.method==='POST'&&action==='commit'){
          const body=await readBody(req);
          const result=await runtime.commitWorkspace(id,{message:body.message});
          return send(res,200,result);
        }
        if(req.method==='POST'&&action==='hunk') {
          const body=await readBody(req, 6 * 1024 * 1024 + 4096);
          const editing = body.edit === true;
          if (editing && !ownerWindow()) return send(res,403,{error:'Edit from the Godmode window.'});
          const filePath=body.path, content=body.content;
          if(typeof filePath!=='string'||typeof content!=='string')
            throw Object.assign(new Error('Provide path (string) and content (string).'),{status:400});
          if(content.includes('\0')) throw Object.assign(new Error('Hunk content cannot contain NUL bytes.'),{status:400});
          if(Buffer.byteLength(content)>1024*1024)throw Object.assign(new Error('Content exceeds 1 MiB.'),{status:400});
          const task=runtime.getTask(id);
          if(task.workspaceMode==='live_ro')throw Object.assign(new Error('Workspace is opened in read-only live mode; hunk edits are disabled.'),{status:403,code:'WORKSPACE_READ_ONLY',boundaryCategory:'workspace_scope'});
          runtime.crew.assertIdle(id);
          if(runtime.sourceChanges.busy(id))throw Object.assign(new Error('Source changes are still settling.'),{status:409});
          if(['running','recovering','verifying'].includes(task.status)||runtime.runs.has(id)||runtime.broker.locks.has(id))
            throw Object.assign(new Error('Pause and settle the task before editing hunks.'),{status:409});
          if(task.status==='cancelled')throw Object.assign(new Error('Cancelled task files cannot be edited.'),{status:409});
          const newDiff = await runtime.broker.serialize(id, async () => {
            const snapshot=await runtime.snapshotTask(id);
            const liveTask=runtime.getTask(id);
            if(liveTask.epoch!==task.epoch||['running','recovering','verifying','cancelled'].includes(liveTask.status)||runtime.runs.has(id))
              throw Object.assign(new Error('Task changed while preparing hunk edit.'),{status:409});
            const diff=fileDiff(requireInitialFiles(liveTask),snapshot.files);
            if (editing) {
              const file = snapshot.files.find(f => f.path === filePath);
              if (liveTask.workspaceMode !== 'copy' || liveTask.crewMember || liveTask.planMode || liveTask.pendingApproval ||
                  liveTask.epoch !== body.epoch || !file || typeof file.content !== 'string' || file.encoding ||
                  file.sha256 !== body.expectedHash || file.bytes > 1024 * 1024)
                throw Object.assign(new Error('Open an unchanged text file in an idle project copy.'),{status:409});
            } else if(!diff.find(d=>d.path===filePath))throw Object.assign(new Error('File not in diff.'),{status:404});
            // In the owner's own folder there is no undo, so the request must name the version it was made from.
            else if ((body.expectedHash !== undefined || (liveTask.workspaceMode === 'live_rw' && snapshot.files.some(f => f.path === filePath))) && snapshot.files.find(f => f.path === filePath)?.sha256 !== body.expectedHash)
              throw Object.assign(new Error('This file changed after the review was loaded. Nothing was overwritten. Look at the new version and try again.'),{status:409,code:'FILE_CHANGED'});
            await resolveTaskTargetRoot(liveTask, filePath, { writing: true });
            const wsFile=await scopedPath(liveTask.workspace,filePath,{writing:true});
            let fileMode = 0o600;
            try {
              const st = await fs.lstat(wsFile);
              if (st.isFile()) fileMode = st.mode & 0o777;
            } catch {}
            await fs.mkdir(path.dirname(wsFile),{recursive:true});
            const tmpFile = path.join(path.dirname(wsFile), `.g0d-write-${randomUUID()}`);
            let renamed = false;
            try {
              const handle = await fs.open(tmpFile, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), fileMode);
              try {
                await handle.writeFile(content, 'utf8');
                await handle.chmod(fileMode);
                await handle.sync();
              } finally { await handle.close(); }
              await resolveTaskTargetRoot(liveTask, filePath, { writing: true });
              const verifiedWsFile = await scopedPath(liveTask.workspace, filePath, { writing: true });
              if (editing) {
                const bytes = await readBoundedFile(verifiedWsFile, MAX_TEXT_FILE_BYTES, 'READ_LIMIT');
                if (bytes.includes(0) || createHash('sha256').update(bytes).digest('hex') !== body.expectedHash ||
                    runtime.getTask(id).epoch !== body.epoch || runtime.runs.has(id))
                  throw Object.assign(new Error('File changed. Reopen it before saving.'),{status:409});
              } else if (body.expectedHash !== undefined) {
                const bytes = await readBoundedFile(verifiedWsFile, MAX_TEXT_FILE_BYTES, 'READ_LIMIT');
                if (createHash('sha256').update(bytes).digest('hex') !== body.expectedHash) throw Object.assign(new Error('This file changed while the edit was prepared. Nothing was overwritten.'),{status:409,code:'FILE_CHANGED'});
              }
              await fs.rename(tmpFile, verifiedWsFile);
              renamed = true;
            } finally {
              if (!renamed) await fs.unlink(tmpFile).catch(() => {});
            }
            runtime.store.updateTask(id,current=>{current.epoch+=1;current.verification=null;if(current.status==='completed'){current.status='paused';current.completionKind=null;delete current.completedAt;delete current.acceptedSnapshotHash;}return current;},'workspace.hunk_edited',{path:filePath,source:'owner'});
            const newSnapshot=await runtime.snapshotTask(id);
            return {diff:fileDiff(requireInitialFiles(liveTask),newSnapshot.files),sha256:newSnapshot.files.find(f=>f.path===filePath)?.sha256??null};
          });
          return send(res,200,newDiff);
        }
        if(req.method==='GET'&&action==='file') {
          const fullTask = runtime.getTask(id);
          if (!fullTask) return send(res, 404, { error: { code: 'TASK_NOT_FOUND', message: 'Task not found.' } });
          const relPath = url.searchParams.get('path') || '';
          if (!relPath || relPath.length > 512) {
            return send(res, 400, { error: { code: 'INVALID_PATH', message: 'Provide a valid file path.' } });
          }
          const targetScope = await resolveTaskTargetRoot(fullTask, relPath, { writing: false, dataDir: runtime.store?.dataDir });
          const inspected = await scopedPath(targetScope.root, targetScope.relPath, { withStat: true });
          const data = await readBoundedFile(inspected.target, MAX_EDITABLE_FILE_BYTES, 'READ_LIMIT', { expectedIdentity: inspected.stat });
          const content = decodeAnyText(data)?.text ?? null;
          return send(res, 200, { path: relPath, content, binary: content === null, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });
        }
        if(req.method==='GET'&&!action) {
          const slimTask = runtime.store._getTaskSlim?.(id) || runtime.getTask(id);
          const crewSummary = runtime.crew.summary(id);
          const crewBusyNow = runtime.crew.busy(id);
          const sourceApps = runtime.sourceChanges.summaries(id);
          const sinceV = url.searchParams.get('sinceVersion');
          const sinceSeq = url.searchParams.get('sinceEventSeq');
          const sinceEp = url.searchParams.get('sinceEpoch');
          const sinceCrew = url.searchParams.get('sinceCrew');
          const isDrainingNow = !['running','recovering','verifying'].includes(slimTask.status) && Boolean(runtime?.runs.has(id) || runtime?.broker.locks.has(id));
          const sourceBusyNow = Boolean(runtime?.sourceChanges.busy(id));
          const pendingLen = Array.isArray(slimTask.pendingMessages) ? slimTask.pendingMessages.length : 0;
          const deferredLen = Array.isArray(slimTask.deferredMessages) ? slimTask.deferredMessages.length : 0;
          const crewSig = `${crewBusyNow ? 1 : 0}:${crewSummary?.status || ''}:${sourceApps.length}:${isDrainingNow ? 1 : 0}:${pendingLen}:${deferredLen}:${sourceBusyNow ? 1 : 0}`;
          if (sinceV !== null && sinceSeq !== null && sinceEp !== null
              && Number(sinceV) === Number(slimTask.version ?? 0)
              && Number(sinceSeq) === Number(slimTask.eventSeq ?? 0)
              && Number(sinceEp) === Number(slimTask.epoch ?? 0)
              && (sinceCrew === null || sinceCrew === crewSig)) {
            res.writeHead(304, { 'cache-control': 'no-store' });
            return res.end();
          }
          const task = runtime.getTask(id);
          let snapshot, workspaceExpired=false, snapshotWarning=null, snapshotFailed=false;
          try {
            snapshot=await runtime.snapshotTask(id);
            if (snapshot?.snapshotWarning) snapshotWarning = snapshot.snapshotWarning;
          } catch(e) {
            if (e.code === 'ENOENT') { snapshot = { files: [], snapshotHash: '' }; workspaceExpired = true; }
            else if (e.code === 'SNAPSHOT_LIMIT' || e.code === 'SNAPSHOT_UNSUPPORTED') { snapshot = { files: [], snapshotHash: '' }; snapshotWarning = e.message; snapshotFailed = true; }
            else throw e;
          }
          // A missing baseline is different from a genuinely empty starting folder.
          const missingBaseline = !Array.isArray(task.initialSnapshot?.files);
          let diffList = (workspaceExpired || snapshotFailed || missingBaseline) ? [] : fileDiff(task.initialSnapshot.files, snapshot.files);
          if (snapshot.truncatedFileCount) {
            const there = await Promise.all(diffList.map(entry => entry.after === null && runtime.sourceChanges.stillThere(task, entry.path)));
            diffList = diffList.filter((_, index) => !there[index]);
          }
          const changedPaths = new Set(diffList.map(entry => entry.path));
          let inlineFileBytes = 0;
          const MAX_INLINE_TASK_FILE_BYTES = 4 * 1024 * 1024;
          const responseFiles = snapshot.files.map(file => {
            // Large and legacy-encoded files have no inline text. Decode only when opened.
            if (file.oversized || file.encoding) return { ...file, omitted: true };
            if (file.content === null || typeof file.content !== 'string') return file;
            const fileBytes = Buffer.byteLength(file.content);
            if (changedPaths.has(file.path) || inlineFileBytes + fileBytes <= MAX_INLINE_TASK_FILE_BYTES) {
              inlineFileBytes += fileBytes;
              return file;
            }
            return { path: file.path, sha256: file.sha256, bytes: file.bytes ?? fileBytes, content: null, omitted: true };
          });
          // Keep the normal history window small without hiding older decisions.
          const operations = ['OUTCOME_UNKNOWN', 'RESTART_RECONCILIATION'].includes(task.blocker?.code)
            ? runtime.getOperations(id).filter((op, index, all) => index >= all.length - 100 || !['succeeded','failed'].includes(op.status))
            : runtime.getRecentOperations(id, 100);
          return send(res,200,{task:publicTask(task,runtime),crew:crewSummary,crewBusy:crewBusyNow,sourceApplications:sourceApps,events:displayOutcomes(runtime.getTimelineEvents(id,200,120)).map(value=>displayValue(value)),eventCount:task.eventSeq,displayLimits:{events:200,stringCharacters:32000,messageCharacters:520000,exportUrl:`/api/tasks/${id}/export`},operations:operations.map(value=>displayValue(value)),files:responseFiles,snapshotHash:snapshot.snapshotHash,suggestedChecks:detectProjectChecks(snapshot.files),diff:diffList,workspaceExpired,...(missingBaseline?{missingBaseline:true}:{}),...(snapshotWarning?{snapshotWarning}:{})});
        }
        if(req.method==='DELETE'&&!action) {
          await readBody(req);
          if (worktrees.attachments.has(id) || worktrees.list().some(project => project.chatId === id))
            throw Object.assign(new Error('Remove this chat’s GodCode worktree before deleting the chat.'), { status: 409 });
          const result = await runtime.purgeTask(id);
          previews.revokeTask(id);
          for (const client of [...sseClients]) if (client.taskId === id) client.close();
          return send(res,200,result);
        }
        if(req.method==='PATCH'&&action==='policy')return send(res,200,{task:publicTask(runtime.updatePolicy(id,await readBody(req)),runtime)});
        if(req.method==='POST'&&action==='visualize') {
          const body = await readOptionalBody(req);
          const instruction = typeof body?.instruction === 'string' ? body.instruction.slice(0, 600) : '';
          return send(res, 200, await runtime.generateVisualizer(id, { instruction }));
        }
        if(req.method==='GET'&&action==='visualizer') {
          const html = await runtime.getVisualizerHtml(id);
          if (!html) return send(res, 404, { error: { code: 'VISUALIZER_NOT_READY', message: 'No visualizer generated for this task yet.' } });
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': VISUALIZER_CSP,
            'x-frame-options': 'SAMEORIGIN',
            'x-content-type-options': 'nosniff',
          });
          res.end(html);
          return;
        }
        if(req.method==='GET'&&action==='visualizer-telemetry') {
          return send(res, 200, await runtime.getVisualizerTelemetry(id));
        }
        if(req.method==='POST'&&action==='message') {
          const body=await readBody(req, messageBytes);
          if(Object.keys(body).some(key=>!['message','messageId','mode','attachments'].includes(key)))throw Object.assign(new Error('Only message, messageId, mode and attachments are accepted in a follow-up request'),{status:400});
          const result=await runtime.submitMessage(id,body.message,body.messageId,body.mode,body.attachments);
          if(result.start)run(id);
          return send(res,result.queued||result.parallel?202:200,{task:publicTask(runtime.getTask(id),runtime),queued:Boolean(result.queued),parallel:Boolean(result.parallel),preempted:Boolean(result.preempted),workerId:result.workerId||null,duplicate:Boolean(result.duplicate)});
        }
        if(req.method==='PATCH'&&action==='message') {
          const body=await readBody(req, 24 * 1024 * 1024);
          if(body.action === 'send_now') {
            if(Object.keys(body).some(key=>!['action','messageId','expectedMessage'].includes(key)))throw Object.assign(new Error('Only action, messageId and expectedMessage are accepted when sending a queued message.'),{status:400});
            await runtime._reconcileIdleOperations(id);
            const result=runtime.sendQueuedMessageNow(id,body);
            if(result.start)run(id);
            return send(res,200,{task:publicTask(runtime.getTask(id),runtime),queued:Boolean(result.queued),preempted:Boolean(result.preempted),duplicate:Boolean(result.duplicate)});
          }
          if(Object.keys(body).some(key=>!['messageId','message','expectedMessage','direction'].includes(key)))throw new Error('Unknown queued message field.');
          return send(res,200,{task:publicTask(runtime.updateQueuedMessage(id,body),runtime)});
        }
        if(req.method==='PATCH'&&action==='generation') {
          const task=runtime.getTask(id);
          await loadSelected([...task.providers,...(task.answerRace?.models || [])]);
          return send(res,200,{task:publicTask(runtime.updateGeneration(id,await readBody(req)),runtime)});
        }
        if(req.method==='POST'&&action==='rewind') {
          const body=await readBody(req, 24 * 1024 * 1024);
          if (!Object.hasOwn(body,'messageId') && !Object.hasOwn(body,'revision') && !Object.hasOwn(body,'regenerate') && !Object.hasOwn(body,'message')) {
            if (Object.keys(body).some(key=>!['hash','steps','confirmLive'].includes(key))) throw Object.assign(new Error('Unknown checkpoint rewind field.'),{status:400});
            const opts=body.hash!==undefined?{hash:body.hash,confirmLive:body.confirmLive===true}:{steps:body.steps===undefined?1:body.steps};
            const result=await runtime.rewindTask(id,opts);
            return send(res,200,{task:publicTask(result.task,runtime),rewind:result.rewind});
          }
          if(Object.keys(body).some(key=>!['messageId','message','revision','regenerate'].includes(key)))throw new Error('Unknown rewind field.');
          const chat=runtime.getTask(id);
          if(worktrees.attachments.has(id) || (chat.codeWorkspace && worktrees.jobs.has(chat.codeWorkspace.id)))throw new Error('Wait for the workspace build before rewinding.');
          runtime.rewindConversation(id,body);
          if(body.regenerate === true){runtime.resume(id);run(id);}
          return send(res,200,{task:publicTask(runtime.getTask(id),runtime)});
        }
        if(req.method==='DELETE'&&action==='message') {
          const body=await readBody(req);
          if(Object.keys(body).some(key=>key!=='messageId'))throw Object.assign(new Error('Only messageId is accepted'),{status:400});
          return send(res,200,{task:publicTask(runtime.removeQueuedMessage(id,body.messageId),runtime)});
        }
        if(req.method==='PATCH'&&action==='answer-race') {
          const body=await readBody(req);
          if (!Object.hasOwn(body,'answerRace')) throw new Error('Specify the comparison or null to turn it off.');
          if (body.answerRace) await catalog.list();
          return send(res,200,{task:publicTask(runtime.setAnswerRace(id,body.answerRace),runtime)});
        }
        if(req.method==='POST'&&action==='race-crown') {
          const body=await readBody(req);
          const result=runtime.crownRaceWinner(id,{winnerId:body.winnerId,raceId:body.raceId||null});
          return send(res,200,{...result,task:publicTask(runtime.getTask(id),runtime)});
        }
        if(req.method==='PATCH'&&action==='providers') {
          const body=await readBody(req),task=runtime.getTask(id);
          await loadSelected(body.providerIds);
          if(!task.fixtureId&&task.acceptance?.mode==='owner'&&body.providerIds?.some(provider=>providers.get(provider)?.kind==='scripted'))throw new Error('Custom project tasks require live providers');
          return send(res,200,{task:publicTask(runtime.setProviders(id,body.providerIds),runtime)});
        }
        if(req.method==='POST'&&action==='report-refusal') {
          const body=await readBody(req);
          runtime.crew.assertIdle(id);
          const curTask = runtime.getTask(id);
          await loadSelected([...(curTask.providers || []), ...(curTask.answerRace?.models || [])]);
          const task=await runtime.reportRefusal(id,body);
          if(task.status==='queued')run(id);
          return send(res,200,{task:publicTask(runtime.getTask(id),runtime)});
        }
        if(req.method==='POST'&&action==='overseer-consult') {
          const body=await readBody(req);
          const result=await runtime.consultOverseer(id,{question:body.question||''});
          return send(res,200,{ok:true,advice:result.advice,task:publicTask(result.task,runtime)});
        }
        if(req.method==='POST'&&action==='save-skill') {
          const body=await readBody(req);
          const result=await runtime.saveTaskAsSkill(id,{name:body.name||'',description:body.description||'',mode:body.mode||null,instructions:body.instructions||''});
          return send(res,201,result);
        }
        if(req.method==='POST'&&['run','pause','resume','cancel','accept','run-checks'].includes(action)) {
          const body=await readBody(req);
          if(['run','resume','accept'].includes(action))runtime.crew.assertIdle(id);
          if(['run','resume','accept'].includes(action)&&runtime.sourceChanges.busy(id))return send(res,409,{error:'Source changes are still settling.',code:'SOURCE_BUSY'});
          if(action==='run')run(id);
          else if(action==='resume'){
            const curBeforeResume = runtime.getTask(id);
            const cs = curBeforeResume?.conclaveState;
            const canResumeConclave = Boolean(
              cs && cs.nextPhase !== 'done'
              && ['waiting_input', 'paused', 'paused_budget', 'running'].includes(curBeforeResume.status)
              && ['waiting_human', 'paused', 'paused_budget', 'running'].includes(cs.status)
            );
            if (canResumeConclave) {
              if (body?.increaseBudget === true || Number.isInteger(body?.maxCalls) || curBeforeResume.status === 'paused_budget') {
                await runtime.resume(id, { increaseBudget: body?.increaseBudget === true, ...(Number.isInteger(body?.maxCalls) ? { maxCalls: body.maxCalls } : {}) });
              }
              runtime.resumeConclaveRun(id);
            } else {
              await runtime.resume(id,{increaseBudget:body?.increaseBudget===true,...(Number.isInteger(body?.maxCalls)?{maxCalls:body.maxCalls}:{})});
              run(id);
            }
          }
          else if (action === 'run-checks') await runtime.runSavedChecks(id, body);
          else if (action === 'accept') await runtime.accept(id, body?.expectedSnapshotHash);
          else await runtime[action](id);
          return send(res,200,{task:publicTask(runtime.getTask(id),runtime)});
        }
      }
      if(req.method==='GET'&&url.pathname==='/api/voice/status') {
        return send(res,200,localWhisper.status());
      }
      if(req.method==='POST'&&url.pathname==='/api/voice/setup') {
        await readBody(req).catch(() => ({}));
        const out = await localWhisper.setup({
          localOnly: Boolean(runtime.getPrivacy().settings?.localOnly),
        });
        return send(res, 200, out);
      }
      if(req.method==='POST'&&url.pathname==='/api/voice/transcribe') {
        const body=await readBody(req, 36 * 1024 * 1024);
        const rawB64 = typeof body?.wavBase64 === 'string' ? body.wavBase64.trim() : '';
        if (!rawB64) return send(res, 400, { error: 'wavBase64 is required.' });
        const wavBuf = Buffer.from(rawB64, 'base64');
        const out = await localWhisper.transcribeWav(wavBuf, { language: typeof body?.language === 'string' ? body.language : null });
        return send(res, 200, out);
      }
      if(req.method==='GET'&&url.pathname==='/api/diagnostics/outbound-request') {
        const taskId = url.searchParams.get('taskId') || null;
        return send(res,200,redact({version:APP_VERSION,commit:APP_COMMIT,...(taskId?{taskId}:{}),request:runtime.getLastOutboundRequest(taskId)}));
      }
      if (url.pathname === '/api/bench/live' && req.method === 'GET') {
        const { polyglotMarkdown } = await import('./polyglot-benchmark.mjs');
        return send(res, 200, redact({ ...liveBenchView(), ...(url.searchParams.get('format') === 'markdown' && liveBench.report?.summary ? { markdown: polyglotMarkdown(liveBench.report) } : {}) }));
      }
      if (url.pathname === '/api/bench/live' && req.method === 'DELETE') {
        await readBody(req);
        liveBench.controller?.abort();
        return send(res, 202, { stopping: liveBench.status === 'running' });
      }
      if (url.pathname === '/api/bench/live' && req.method === 'POST') {
        const input = await readBody(req);
        const privacy = runtime.getPrivacy().settings;
        if (privacy.ephemeralSession === true) return send(res, 403, { error: 'Burn Bag mode is on, so results could not be kept.', code: 'EPHEMERAL_SESSION' });
        if (liveBench.status === 'running') return send(res, 409, { error: 'A benchmark is already running.' });
        const limit = Number(input.limit), maxCostUsd = Number(input.maxCostUsd);
        if (typeof input.providerId !== 'string' || !Number.isInteger(limit) || limit < 1 || limit > 34) return send(res, 400, { error: 'Choose a model and 1 to 34 exercises.' });
        if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0.01 || maxCostUsd > 1000) return send(res, 400, { error: 'Choose a spending limit from $0.01 to $1,000.' });
        const { runPolyglot, fetchPolyglot, loadExercises } = await import('./polyglot-benchmark.mjs');
        await loadSelected([input.providerId]); // Venice's current prices.
        const provider = providers.get(input.providerId);
        const gate = provider && checkProviderPrivacyAllowed(provider, privacy);
        if (!gate?.allowed) return send(res, 400, { error: gate?.reason || 'This model is not connected.' });
        if (networkLocked(privacy)) return send(res, 403, { error: 'The exercises come from GitHub, and your privacy settings block that.' });
        if (liveBench.status === 'running') return send(res, 409, { error: 'A benchmark is already running.' });
        const root = path.join(dataDir, 'benchmarks');
        const dir = input.resume === true && liveBench.dir ? liveBench.dir : path.join(root, 'live-' + new Date().toISOString().replaceAll(':', '-'));
        const controller = new AbortController();
        // Any privacy change ends the run, as it does for every other outbound request.
        const signal = AbortSignal.any([controller.signal, runtime._privacyController.signal]);
        Object.assign(liveBench, { status: 'running', error: '', dir, controller, ...(input.resume === true ? {} : { report: null }) });
        liveBench.promise = (async () => {
          const { onOutbound } = runtime.outboundOptions();
          onOutbound?.({ providerId: 'benchmark-download', host: 'github.com', protocol: 'git', zdrClass: 'public', zdrFlags: [], secretsRedacted: 0, blocked: false });
          const exercises = fetchLiveExercises ? await fetchLiveExercises() : await loadExercises(await fetchPolyglot(path.join(root, 'polyglot-set'), signal));
          const report = await runPolyglot({ dir, provider, exercises, limit, maxCostUsd, modelCatalog, privacy, outboundSecrets: allSecrets, signal, onOutbound, onProgress: current => { liveBench.report = current; } });
          Object.assign(liveBench, { status: report.status, report });
        })().catch(error => { Object.assign(liveBench, { status: 'failed', error: signal.aborted ? 'Stopped.' : error.message }); });
        return send(res, 202, liveBenchView());
      }
      if(req.method==='GET'&&url.pathname==='/api/bench')return send(res,200,benchmark);
      if(req.method==='POST'&&url.pathname==='/api/bench') {
        if (runtime.getPrivacy().settings.ephemeralSession === true) {
          return send(res, 403, { error: 'Ephemeral / Burn Bag mode is active — persistent benchmark runs are paused.', code: 'EPHEMERAL_SESSION' });
        }
        await readBody(req);
        if(benchmark.status==='running')return send(res,409,{error:'Benchmark already running'});
        const burnEpoch = runtime._burnEpoch;
        const benchRunDir = path.join(dataDir,'benchmarks',new Date().toISOString().replaceAll(':','-'));
        benchmark={status:'running',report:null,progress:null,startedAt:new Date().toISOString()};
        benchmarkPromise=(async()=>{
          const {runBenchmark}=await import('../bench/run.mjs');
          const report=await runBenchmark({dataDir:benchRunDir,onProgress:progress=>{if (runtime._burnEpoch === burnEpoch) benchmark.progress=progress;}});
          if (runtime._burnEpoch !== burnEpoch) {
            await fs.rm(benchRunDir, { recursive: true, force: true }).catch(() => {});
            return;
          }
          benchmark={status:'completed',report};
          await fs.writeFile(benchmarkFile,JSON.stringify(report,null,2)+'\n',{mode:0o600});
        })().catch(error=>{
          if (runtime._burnEpoch !== burnEpoch) return;
          benchmark={status:'failed',error:error.message,report:null};
        });
        return send(res,202,{started:true});
      }
      if(req.method==='GET'&&STATIC_FILES[url.pathname]) {
        const [filename,mime]=STATIC_FILES[url.pathname];
        const served = await serveStaticAsset(req, res, path.join(publicDir, filename), mime, 'no-cache');
        if (served) return;
      }
      if(req.method==='GET'&&/^\/vendor\/[\w.-]+\.(js|css)$/.test(url.pathname)) {
        const vendorFile=path.join(publicDir,url.pathname.slice(1));
        const mime=url.pathname.endsWith('.css')?'text/css':'text/javascript';
        try { const served = await serveStaticAsset(req, res, vendorFile, mime, 'no-cache'); if (served) return; } catch {}
      }
      return send(res,404,{error:'Not found'});
    } catch(error) {
      const boundaryCategory = classifyBoundaryError(error);
      const status = error.status
        || (error.code === 'TASK_NOT_FOUND' || error.code === 'DIRECTORY_NOT_FOUND' ? 404
          : error.code === 'WORKSPACE_READ_ONLY' || error.code === 'PROTECTED_DIRECTORY' || error.code === 'GRANT_EXCEEDS_SAVED_MAX' ? 403
          : error.code === 'LIVE_EDIT_CONFIRMATION_REQUIRED' || error.code === 'OVERLAPPING_ROOT' || error.code === 'WORKSPACE_IDENTITY_CHANGED' ? 409
          : 400);
      if(!res.headersSent)send(res,status,{
        error:redact(String(error?.message||'Request failed')),
        code: error.code || (error instanceof URIError ? 'INVALID_PATH_ENCODING' : 'REQUEST_ERROR'),
        ...(boundaryCategory ? { boundaryCategory } : {}),
        ...(error.effectivePath ? { effectivePath: error.effectivePath } : {}),
        ...(error.hasGit !== undefined ? { hasGit: Boolean(error.hasGit) } : {}),
        ...(error.undoBehavior ? { undoBehavior: error.undoBehavior } : {}),
      });
      else res.end();
    }
  });
  server.requestTimeout=15000;server.headersTimeout=10000;
  return {server,runtime,autopilot,get benchmark(){return benchmark;},get accessUrl(){return session.accessUrl(baseUrl);},
    async listen(port=Number(process.env.G0D_PORT||4317)) {
      await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>{server.off('error',reject);resolve();});});
      baseUrl=`http://127.0.0.1:${server.address().port}`;
      try {await session.publishToken(server.address().port); sessionReady = true;} catch(error){await new Promise(resolve=>server.close(resolve));throw error;}
      return baseUrl;
    },
    close(){
      if(closePromise)return closePromise;
      closing=true;
      mcpSignIn.cancel();
      liveBench.controller?.abort();
      for (const t of activeRaceTimers) clearTimeout(t);
      activeRaceTimers.clear();
      for (const client of [...sseClients]) client.close();
      server.closeIdleConnections();
      server.closeAllConnections?.();
      closePromise=(async()=>{
        try { autopilot.close(); } catch {}
        try { updateManager.close(); } catch {}
        try { localWhisper.close(); } catch {}
        await Promise.allSettled([
          Promise.resolve().then(() => localEngine.close()),
          Promise.resolve().then(() => dreams.shutdown()),
          Promise.resolve().then(() => northStar.close()),
          Promise.resolve().then(() => worktrees.close()),
        ]);
        const outcomes=await Promise.allSettled([new Promise(resolve=>server.close(()=>resolve())),runtime.close(),benchmarkPromise,liveBench.promise]);
        await session.close();
        const failure=outcomes.find(value=>value.status==='rejected');if(failure)throw failure.reason;
      })();
      return closePromise;
    }
  };
}

const isDirectMain = (argv1, metaUrl) => {
  if (!argv1) return false;
  const selfPath = fileURLToPath(metaUrl);
  try { return pathsEqual(realpathSync(argv1), realpathSync(selfPath)); }
  catch { return pathsEqual(path.resolve(argv1), path.resolve(selfPath)); }
};
if(isDirectMain(process.argv[1], import.meta.url)) {
  const envFile=path.join(path.dirname(fileURLToPath(import.meta.url)),'..', '.env');
  await loadDotEnv(envFile);
  const dataDir = path.resolve(process.env.G0D_DATA_DIR || path.join(projectDir, '.g0dc0d3'));
  const nativeIdx = process.argv.indexOf('--native-keychain');
  const keychain = nativeIdx >= 2 && process.argv[nativeIdx + 1]
    ? nativeKeychain(process.argv[nativeIdx + 1], dataDir)
    : process.platform === 'linux'
      ? linuxSecretToolKeychain(dataDir)
      : process.platform === 'win32'
        ? windowsDpapiKeychain(dataDir)
        : undefined;
  const app=await createApp({auth:true, dataDir, keychain});
  try {await app.listen();process.stdout.write(`G0DM0D3 ${APP_VERSION}\n${app.accessUrl}\nState: ${app.runtime.store.dataDir}\nPrivate local launch link; keep it on this machine. Ctrl-C to stop.\n`);}
  catch(error){await app.close();throw error;}
  const shutdown = () => {
    app.close().then(
      () => process.exit(0),
      err => { process.stderr.write(`${err?.message || err}\n`); process.exit(1); }
    );
  };
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal, shutdown);
  if (process.argv.includes('--exit-on-stdin-eof')) {
    process.stdin.resume();
    process.stdin.once('end', shutdown);
    process.stdin.once('close', shutdown);
  }
}
