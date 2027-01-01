import { messageCharLimit } from './attachment-limits.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { decodeAnyText } from './text-encoding.mjs';
import { readBoundedFile } from './broker.mjs';
import { getFixture } from '../fixtures/index.mjs';
import { gitInit, trackedProjectFiles } from './git.mjs';
import { isPathWithin, pathsEqual } from './win-native.mjs';
import {
  WORKSPACE_MODES,
  isProtectedDirectoryPath,
  validateCandidateDirectory,
  detectGitUndoInfo,
  createSessionDirectoryGrant,
} from './workspace-grants.mjs';

/** Start a conversation without importing or granting access to a project. */
export async function createConversationTask(runtime, dataDir, input = {}) {
  if (Object.keys(input).some(key => !['objective', 'title', 'providerIds', 'persona', 'effort', 'contextMode', 'policy', 'answerRace', 'ultraplinian', 'generation', 'planMode', 'permissionRules', 'attachments', 'execution'].includes(key)))
    throw Object.assign(new Error('Conversations accept objective, title, providerIds, persona, effort, contextMode, policy, generation, planMode, permissionRules, attachments, execution, ultraplinian and an optional answer race.'), { code: 'INVALID_CONVERSATION' });
  const objectiveLimit = messageCharLimit(input.objective);
  if (typeof input.objective !== 'string' || !input.objective.trim() || input.objective.length > objectiveLimit)
    throw Object.assign(new Error(`A message of 1–${objectiveLimit} characters is required.`), { code: 'INVALID_CONVERSATION' });
  if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 200))
    throw Object.assign(new Error('Conversation title must be at most 200 characters.'), { code: 'INVALID_CONVERSATION' });
  const providerIds = input.providerIds;
  if (!Array.isArray(providerIds) || !providerIds.length || providerIds.length > 10 || providerIds.some(id => {
    const provider = typeof id === 'string' && runtime.selectedProvider(id, 'conversation');
    return !provider || !provider.kind || provider.kind === 'scripted' || provider.available === false || provider.closed;
  })) throw Object.assign(new Error('Choose a configured live model to start a conversation.'), { code: 'LIVE_PROVIDER_REQUIRED' });
  const workspace = path.join(path.resolve(dataDir), 'workspaces', randomUUID());
  await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
  try { await gitInit(workspace); } catch {}
  try {
    return await runtime.createTask({
      title: input.title, objective: input.objective, workspace, workspaceKind: 'conversation',
      providers: providerIds, persona: input.persona, ...(input.effort !== undefined ? { effort: input.effort } : {}), ...(input.contextMode !== undefined ? { contextMode: input.contextMode } : {}), answerRace: input.answerRace, generation: input.generation, policy: input.policy,
      execution: input.execution && typeof input.execution === 'object'
        ? { enabled: Boolean(input.execution.enabled), network: Boolean(input.execution.enabled && input.execution.network), ...(input.execution.enabled && input.execution.fullAccess === true ? { fullAccess: true } : {}), timeoutMs: Number.isInteger(input.execution.timeoutMs) ? input.execution.timeoutMs : 120000 }
        : { enabled: false, network: false }, checks: [], acceptance: { mode: 'owner' }, planMode: Boolean(input.planMode),
      ...(input.permissionRules !== undefined ? { permissionRules: input.permissionRules } : {}),
      ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
      ...(input.ultraplinian ? { ultraplinian: true } : {}),
      constraints: ['No project is attached. Files default to this conversation\'s isolated working folder; if the owner asks to read or save a file in a host folder such as ~/Desktop or ~/Documents, call repo.read or repo.write with that path directly so the harness can prompt the owner inline for folder permission.', 'Commands and network access are disabled unless the owner explicitly changes the execution grants.']
    });
  } catch (error) {
    await fs.rm(workspace, { recursive: true, force: true });
    throw error;
  }
}

export async function createFixtureTask(runtime, dataDir, input = {}) {
  const fixture = getFixture(input.fixtureId || 'task-board');
  const workspace = path.join(path.resolve(dataDir), 'workspaces', randomUUID());
  await fs.mkdir(workspace, {recursive:true,mode:0o700});
  try {
    for (const [relative, content] of Object.entries(fixture.files)) {
      const filename = path.join(workspace,relative);
      await fs.mkdir(path.dirname(filename),{recursive:true});
      await fs.writeFile(filename,content,{mode:0o600});
    }
    try { await gitInit(workspace); } catch {}
    return await runtime.createTask({
      title:input.title || fixture.title,
      objective:input.objective || fixture.objective,
      constraints:fixture.constraints,
      workspace,fixtureId:fixture.id,acceptance:{checkType:fixture.checkType,fixtureVersion:fixture.version||1},
      providers:input.providerIds || ['scripted-primary','scripted-fallback'],
      policy:input.policy,execution:input.execution,checks:input.checks,persona:input.persona,scenario:input.scenario || 'normal',planMode:Boolean(input.planMode),
      ...(input.permissionRules !== undefined ? { permissionRules: input.permissionRules } : {}),
      ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
      ...(input.ultraplinian ? { ultraplinian: true } : {})
    });
  } catch (error) {
    await fs.rm(workspace,{recursive:true,force:true});
    throw error;
  }
}

export function fileDiff(initialFiles, currentFiles) {
  const before = new Map(initialFiles.map(file => [file.path, file]));
  const after = new Map(currentFiles.map(file => [file.path, file]));
  return [...new Set([...before.keys(), ...after.keys()])].sort()
    .filter(name => {
      const b = before.get(name);
      const a = after.get(name);
      if (!b || !a) return true;
      if (b.content !== a.content) return true;
      return Boolean(b.sha256 && a.sha256 && b.sha256 !== a.sha256);
    })
    .map(name => {
      const b = before.get(name);
      const a = after.get(name);
      const isBinary = (b && b.content === null) || (a && a.content === null);
      return {
        path: name,
        before: b?.content ?? null,
        after: a?.content ?? null,
        ...(isBinary ? { binary: true, beforeBytes: b?.bytes ?? null, afterBytes: a?.bytes ?? null } : {})
      };
    });
}

const sourceExtensions=new Set(['.js','.mjs','.cjs','.ts','.tsx','.jsx','.json','.md','.txt','.py','.rs','.go','.java','.c','.h','.cpp','.hpp','.css','.scss','.html','.vue','.svelte','.sql','.yaml','.yml','.toml','.xml','.sh','.swift','.kt','.rb','.php','.graphql','.proto','.ini','.cfg','.lock','.csv','.svg']);
const excludedDirs=new Set(['node_modules','vendor','dist','build','target','coverage','__pycache__','.venv','venv','.next','.cache','.pytest_cache']);
const specialNames=new Set(['Makefile','Dockerfile','LICENSE','NOTICE','Gemfile','Rakefile','Justfile','Procfile']);
const safeDotFiles=new Set(['.gitignore','.gitattributes','.editorconfig','.eslintrc','.eslintrc.json','.eslintrc.js','.eslintrc.cjs','.prettierrc','.prettierrc.json','.prettierrc.js','.prettierignore','.nvmrc','.node-version','.python-version','.tool-versions','.env.example','.env.sample','.env.template','.dockerignore','.browserslistrc','.stylelintrc','.stylelintrc.json']);
const safeDotDirs=new Set(['.github']);
// Files that commonly hold a password, key or login. They stay out of project copies.
const PRIVATE_NAME=/(?:^|[._-])(?:secret|secrets|credentials|private[-_]?key)(?:[._-]|$)|\.(?:pem|key|p12|pfx|jks|keystore|kdbx?|ppk|ovpn|gpg|pgp|mobileprovision)$|^id_(?:rsa|dsa|ecdsa|ed25519)|htpasswd$|^\w*token(?:\.txt)?$/i;
const DATABASE_NAME=/\.(?:sqlite3?|db3?)(?:-(?:wal|shm|journal))?$/i;
const isPrivateName = name => PRIVATE_NAME.test(name) || DATABASE_NAME.test(name);
const SQLITE_HEADER=Buffer.from('SQLite format 3\0');
const PRIVATE_KEY=/-----BEGIN [A-Z ]*PRIVATE KEY/;
const MAX_COPY_BINARY=8*1024*1024;
const hash=content=>createHash('sha256').update(content).digest('hex');

export function publishablePath(relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || relative.includes('\\') || /[\x00-\x1f\x7f]/.test(relative)) return false;
  const parts = relative.split('/');
  for (let i = 0; i < parts.length; i++) {
    const name = parts[i];
    if (!name || excludedDirs.has(name.toLowerCase()) || isPrivateName(name)) return false;
    if (name.startsWith('.')) {
      const isLast = i === parts.length - 1;
      if (isLast ? !safeDotFiles.has(name.toLowerCase()) : !safeDotDirs.has(name.toLowerCase())) return false;
    }
  }
  return true;
}

const CHECK_MANIFEST_PATHS = new Set(['package.json', 'pyproject.toml', 'pytest.ini', 'Cargo.toml', 'go.mod', 'Makefile']);

export function detectProjectChecks(files = []) {
  const checks = [];
  const seen = new Set();
  const add = (name, command, source) => {
    if (!command || seen.has(command)) return;
    seen.add(command);
    checks.push({ name, command, source });
  };
  const byPath = new Map();
  for (const file of Array.isArray(files) ? files : []) {
    if (file && typeof file.path === 'string') byPath.set(file.path, file);
  }
  const pkg = byPath.get('package.json');
  if (pkg && typeof pkg.content === 'string') {
    try {
      const parsed = JSON.parse(pkg.content);
      const scripts = parsed?.scripts && typeof parsed.scripts === 'object' ? parsed.scripts : {};
      if (typeof scripts.test === 'string' && scripts.test.trim() && !/no test specified/i.test(scripts.test)) {
        add('Test', 'npm test', 'package.json');
      }
      if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim()) {
        add('Typecheck', 'npm run typecheck', 'package.json');
      }
      if (typeof scripts.lint === 'string' && scripts.lint.trim()) {
        add('Lint', 'npm run lint', 'package.json');
      }
      if (typeof scripts.build === 'string' && scripts.build.trim()) {
        add('Build', 'npm run build', 'package.json');
      }
    } catch {}
  }
  if (byPath.has('pytest.ini')) {
    add('Pytest', 'pytest', 'pytest.ini');
  } else if (byPath.has('pyproject.toml')) {
    add('Pytest', 'pytest', 'pyproject.toml');
  }
  if (byPath.has('Cargo.toml')) {
    add('Cargo test', 'cargo test', 'Cargo.toml');
  }
  if (byPath.has('go.mod')) {
    add('Go test', 'go test ./...', 'go.mod');
  }
  const makefile = byPath.get('Makefile');
  if (makefile && typeof makefile.content === 'string' && /^test\s*:/m.test(makefile.content)) {
    add('Make test', 'make test', 'Makefile');
  }
  return checks;
}

/** Read a filtered source copy; reject observed symlinks and leave the original unchanged.
 * Revalidation catches ordinary ancestor changes; this is not fd-relative openat traversal.
 */
const FORBIDDEN_SYSTEM_SUBTREES = ['/etc', '/private/etc', '/System', '/Library', '/usr', '/bin', '/sbin', '/dev', '/proc', '/sys', '/boot', '/var/db', '/private/var/db', '/var/root', '/private/var/root', '/var/log', '/private/var/log'];
const FORBIDDEN_EXACT_DIRS = new Set(['/var', '/private/var']);

export async function previewWorkspace(sourcePath,{includeContent=false,maxBytes=256*1024*1024,maxFiles=25000}={}) {
  if(typeof sourcePath!=='string'||!path.isAbsolute(sourcePath))throw new Error('Choose an absolute project directory');
  const resolvedInput = path.resolve(sourcePath);
  if (isProtectedDirectoryPath(resolvedInput)) {
    throw Object.assign(new Error('System directories and protected credential/metadata directories cannot be attached as a project workspace.'), { code: 'PROTECTED_DIRECTORY', boundaryCategory: 'workspace_scope' });
  }
  const lst = await fs.lstat(resolvedInput);
  if (lst.isSymbolicLink()) {
    throw Object.assign(new Error('Symbolic links cannot be selected as a project workspace.'), { code: 'SYMLINK_DENIED', boundaryCategory: 'workspace_scope' });
  }
  const root=await fs.realpath(resolvedInput),stat=await fs.stat(root);
  if(!stat.isDirectory()||root===path.parse(root).root)throw new Error('Choose a project directory, not a filesystem root');
  if (isProtectedDirectoryPath(root)) {
    throw Object.assign(new Error('System directories and protected credential/metadata directories cannot be attached as a project workspace.'), { code: 'PROTECTED_DIRECTORY', boundaryCategory: 'workspace_scope' });
  }
  const files=[],omitted=[],checkCandidates=[],others=[],sources=[];let totalBytes=0,entries=0;
  async function verifyPath(full,expected) {
    const resolved=await fs.realpath(full);
    if(!pathsEqual(resolved,full) || !isPathWithin(resolved,root))throw new Error('Project path changed or traverses a symlink during import');
    const current=await fs.lstat(full);
    if(expected&&(current.ino!==expected.ino||current.dev!==expected.dev))throw new Error('Project entry changed during import');
    return current;
  }
  async function walk(directory,relative='',depth=0) {
    const directoryStat=await verifyPath(directory);
    const names=(await fs.readdir(directory)).sort();
    await verifyPath(directory,directoryStat);
    for(const name of names) {
      if(++entries>50000)throw new Error('Project scan exceeds 50,000 entries; choose a smaller source directory');
      const rel=relative?`${relative}/${name}`:name,full=path.join(directory,name);
      const omit=reason=>omitted.push({path:rel,reason});
      const lowerName=name.toLowerCase();
      if(excludedDirs.has(lowerName)){omit('hidden, dependency, or generated path');continue;}
      if(name.startsWith('.')&&!safeDotFiles.has(lowerName)&&!safeDotDirs.has(lowerName)){omit('hidden, dependency, or generated path');continue;}
      if(isPrivateName(name)){omit('credential or local-state filename');continue;}
      const before=await fs.lstat(full);
      if(before.isSymbolicLink()){omit('symlink');continue;}
      if(before.isDirectory()){
        if(name.startsWith('.')&&!safeDotDirs.has(lowerName)){omit('hidden, dependency, or generated path');continue;}
        if(depth>=16)omit('directory depth limit');else await walk(full,rel,depth+1);continue;
      }
      if(!before.isFile()){omit('special file');continue;}
      if(before.nlink!==1){omit('hard link');continue;}
      const source=safeDotFiles.has(lowerName)||sourceExtensions.has(path.extname(name).toLowerCase())||specialNames.has(name);
      // Pictures, documents, logs and the like wait, so that they never take the room source files need.
      if(source)sources.push([rel,full,before,omit,1024*1024]);else others.push([rel,full,before,omit,MAX_COPY_BINARY]);
    }
  }
  async function take(rel,full,before,omit,limit) {
      if(before.size>limit){omit(`file exceeds ${limit/1024/1024} MiB`);return;}
      if(files.length>=maxFiles||totalBytes+before.size>maxBytes){omit('copy size limit');return;}
      await verifyPath(full,before);
      const bytes=await readBoundedFile(full,limit,'READ_LIMIT',{expectedIdentity:before});
      const after=await verifyPath(full,before);
      if(before.mtimeMs!==after.mtimeMs||before.size!==after.size)throw new Error('Project file changed during import');
      if(bytes.length>limit||totalBytes+bytes.length>maxBytes){omit('copy size limit');return;}
      if(bytes.subarray(0,SQLITE_HEADER.length).equals(SQLITE_HEADER)){omit('SQLite database');return;}
      const decoded=decodeAnyText(bytes);
      if(decoded&&PRIVATE_KEY.test(decoded.text)){omit('private key');return;}
      // Older encodings, pictures and other binary files are copied byte for byte. Snapshots show them as non-text.
      const plain=decoded?.encoding==='utf-8'&&bytes.length<=1024*1024,content=plain?decoded.text:null;
      const executable = Boolean(before.mode & 0o111);
      const file={path:rel,bytes:bytes.length,sha256:hash(bytes),...(executable ? { executable: true } : {})};if(decoded&&decoded.encoding!=='utf-8')file.encoding=decoded.encoding;if(includeContent){file.content=content;if(!plain)file.data=bytes;}
      if(CHECK_MANIFEST_PATHS.has(rel)&&plain)checkCandidates.push({path:rel,content});
      files.push(file);totalBytes+=bytes.length;
  }
  await walk(root);
  const tracked = await trackedProjectFiles(root);
  // Round-robin within each depth so a single directory cannot dominate the copy.
  for (const group of [sources, others]) {
    const counts = new Map();
    const rank = group.map(item => {
      const name = item[0], folder = path.posix.dirname(name);
      const round = counts.get(folder) || 0;
      counts.set(folder, round + 1);
      return { item, depth: name.split('/').length, tracked: Number(tracked.has(name)), round };
    });
    rank.sort((a,b) => b.tracked - a.tracked || a.depth - b.depth || a.round - b.round || a.item[2].size - b.item[2].size);
    for (const {item} of rank) await take(...item);
  }
  files.sort((a,b)=>a.path<b.path?-1:1);
  await verifyPath(root,stat);
  const gitUndoCopy = await detectGitUndoInfo(root, 'copy');
  const gitUndoLiveRo = await detectGitUndoInfo(root, 'live_ro');
  const gitUndoLiveRw = await detectGitUndoInfo(root, 'live_rw');
  if(!files.length && !arguments[1]?.allowEmpty)throw new Error('No supported source files found in that directory');
  const snapshotHash=hash(JSON.stringify(files.map(({path,sha256})=>[path,sha256])));
  const suggestedChecks=detectProjectChecks(checkCandidates);
  return {
    sourcePath:root,
    sourceIdentity:{dev:stat.dev,ino:stat.ino,birthtimeMs:stat.birthtimeMs},
    hasGit:gitUndoLiveRw.hasGit,
    undoBehaviors:{
      copy:gitUndoCopy.undoBehavior,
      live_ro:gitUndoLiveRo.undoBehavior,
      live_rw:gitUndoLiveRw.undoBehavior,
    },
    files,omitted,totalBytes,snapshotHash,suggestedChecks,
    copyPolicy:'Project files & safe config dotfiles (.gitignore, .github, .env.example, lint/format configs); up to 25,000 files / 256 MiB, source files first / 1 MiB per source file, 8 MiB for others; secrets, databases, .git, dependencies, and linked paths excluded'
  };
}

async function resolveInitialExtraDirectories(runtime, primaryRoot, rawExtras) {
  if (!Array.isArray(rawExtras) || !rawExtras.length) return [];
  const savedList = typeof runtime?.getSavedDirectories === 'function' ? runtime.getSavedDirectories() : [];
  const grants = [];
  for (const item of rawExtras) {
    if (!item || typeof item !== 'object') continue;
    const savedEntry = item.savedId ? savedList.find(s => s.id === item.savedId) || null : null;
    if (item.savedId && !savedEntry) {
      throw Object.assign(new Error(`Unknown saved directory "${item.savedId}".`), { code: 'EXTRA_DIR_UNAVAILABLE', boundaryCategory: 'workspace_scope' });
    }
    const grant = await createSessionDirectoryGrant({
      dirPath: savedEntry ? savedEntry.path : item.path,
      access: item.access ?? 'ro',
      alias: item.alias || null,
      savedEntry,
      primaryRoot,
      existingGrants: grants,
    });
    grants.push(grant);
  }
  return grants;
}

export async function createLiveWorkspaceTask(runtime, _dataDir, input = {}) {
  const mode = input.workspaceMode;
  if (mode !== 'live_ro' && mode !== 'live_rw') {
    throw Object.assign(new Error('workspaceMode must be "live_ro" or "live_rw".'), { code: 'INVALID_WORKSPACE_MODE', boundaryCategory: 'workspace_scope' });
  }
  if (typeof input.objective !== 'string' || !input.objective.trim()) {
    throw new Error('Describe the task or question for this live folder');
  }
  const providerIds = input.providerIds || [];
  if (!Array.isArray(providerIds) || !providerIds.length || providerIds.some(id => {
    const p = typeof id === 'string' && runtime.providers.get(id);
    return !p || (p.kind === 'scripted' && !input.allowScripted) || p.available === false || p.closed;
  })) throw new Error('Choose a configured live provider for your project');

  const validated = await validateCandidateDirectory(input.sourcePath);
  const gitInfo = await detectGitUndoInfo(validated.path, mode);
  if (mode === 'live_rw' && input.liveEditConfirmed !== true) {
    throw Object.assign(
      new Error(`Explicit owner confirmation is required before opening live folder "${validated.path}" for editing. ${gitInfo.undoBehavior}`),
      {
        code: 'LIVE_EDIT_CONFIRMATION_REQUIRED',
        boundaryCategory: 'workspace_scope',
        effectivePath: validated.path,
        hasGit: gitInfo.hasGit,
        undoBehavior: gitInfo.undoBehavior,
      }
    );
  }
  const extraDirectories = await resolveInitialExtraDirectories(runtime, validated.path, input.extraDirectories);
  const modeConstraint = mode === 'live_ro'
    ? `Live folder (${validated.path}) is opened READ-ONLY. File mutations and subprocess writes to the workspace are blocked.`
    : `Live folder (${validated.path}) is opened FOR EDITING with owner confirmation. Edits write directly to this directory. ${gitInfo.undoBehavior}`;
  const extraConstraint = extraDirectories.length
    ? `Approved extra directories: ${extraDirectories.map(g => `@extra/${g.alias} -> ${g.path} (${g.access})`).join(', ')}.`
    : null;
  const task = await runtime.createTask({
    title: input.title || (input.projectChat ? validated.label : undefined),
    objective: input.objective,
    workspace: validated.path,
    workspaceMode: mode,
    workspaceIdentity: validated.identity,
    workspaceGitInfo: gitInfo,
    extraDirectories,
    providers: providerIds,
    policy: input.policy,
    execution: input.execution,
    checks: input.checks,
    persona: input.persona,
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    ...(input.contextMode !== undefined ? { contextMode: input.contextMode } : {}),
    planMode: Boolean(input.planMode),
    ...(input.editorSession ? { editorSession: input.editorSession } : {}),
    ...(input.permissionRules !== undefined ? { permissionRules: input.permissionRules } : {}),
    ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
    ...(input.ultraplinian ? { ultraplinian: true } : {}),
    constraints: [
      modeConstraint,
      input.execution?.enabled
        ? 'Do not leave a command running in the background with & or nohup.'
        : 'Commands are off, so do not say that tests were run.',
      ...(extraConstraint ? [extraConstraint] : []),
    ],
    acceptance: { mode: 'owner' },
    fixtureId: null,
  });
  return runtime.store.updateTask(
    task.id,
    current => {
      current.sourcePath = validated.path;
      current.workspaceMode = mode;
      current.workspaceIdentity = validated.identity;
      current.workspaceGitInfo = gitInfo;
      current.extraDirectories = extraDirectories;
      return current;
    },
    'workspace.live_opened',
    {
      mode,
      sourcePath: validated.path,
      hasGit: gitInfo.hasGit,
      undoBehavior: gitInfo.undoBehavior,
      extraDirectories: extraDirectories.map(g => ({ id: g.id, alias: g.alias, path: g.path, access: g.access })),
    }
  );
}

export async function createImportedTask(runtime,dataDir,input) {
  const requestedMode = input?.workspaceMode || 'copy';
  if (!WORKSPACE_MODES.includes(requestedMode)) {
    throw Object.assign(new Error(`Unknown workspaceMode "${requestedMode}". Choose copy, live_ro, or live_rw.`), { code: 'INVALID_WORKSPACE_MODE', boundaryCategory: 'workspace_scope' });
  }
  if (requestedMode === 'live_ro' || requestedMode === 'live_rw') {
    return createLiveWorkspaceTask(runtime, dataDir, input);
  }
  if(typeof input.objective!=='string'||!input.objective.trim())throw new Error('Describe the change to make');
  const providerIds=input.providerIds||[];
  if(!Array.isArray(providerIds)||!providerIds.length||providerIds.some(id=>{const p=typeof id==='string'&&runtime.providers.get(id);return !p||(p.kind==='scripted'&&!input.allowScripted)||p.available===false||p.closed;}))throw new Error('Choose a configured live provider for your project');
  const capture=await previewWorkspace(input.sourcePath,{includeContent:true});
  if(input.previewHash&&input.previewHash!==capture.snapshotHash)throw new Error('Source files changed since preview; preview the copy again');
  const workspace=path.join(path.resolve(dataDir),'workspaces',randomUUID());await fs.mkdir(workspace,{recursive:true,mode:0o700});
  try {
    for(const file of capture.files){const full=path.join(workspace,file.path);await fs.mkdir(path.dirname(full),{recursive:true});await fs.writeFile(full,file.data||file.content,{mode:file.executable?0o700:0o600});}
    try { await gitInit(workspace, { all: true }); } catch {}
    const extraDirectories = await resolveInitialExtraDirectories(runtime, workspace, input.extraDirectories);
    const gitInfo = await detectGitUndoInfo(capture.sourcePath, 'copy');
    const manifest={...capture,files:capture.files.map(({content,data,...file})=>file)};
    const task=await runtime.createTask({title:input.title||(input.projectChat?path.basename(capture.sourcePath):undefined),objective:input.objective,workspace,workspaceMode:'copy',workspaceGitInfo:gitInfo,extraDirectories,providers:providerIds,policy:input.policy,execution:input.execution,checks:input.checks,persona:input.persona,...(input.effort !== undefined ? { effort: input.effort } : {}),...(input.contextMode !== undefined ? { contextMode: input.contextMode } : {}),planMode:Boolean(input.planMode),
      ...(input.permissionRules !== undefined ? { permissionRules: input.permissionRules } : {}),
      ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
      ...(input.ultraplinian ? { ultraplinian: true } : {}),
      constraints:['Work only on the copied files. The original project must remain unchanged.',input.execution?.enabled ? 'Do not leave a command running in the background with & or nohup.' : 'Commands are off, so do not say that tests were run.','contextManifest.notCopied lists files that were left out of the copy. If the task needs one, tell the user which.'],
      acceptance:{mode:'owner'},fixtureId:null});
    return runtime.store.updateTask(task.id,current=>{current.sourcePath=capture.sourcePath;current.importManifest=manifest;current.workspaceMode='copy';current.workspaceGitInfo=gitInfo;current.extraDirectories=extraDirectories;return current;},'workspace.imported',{sourcePath:capture.sourcePath,workspaceMode:'copy',files:capture.files.length,omitted:capture.omitted.length,snapshotHash:capture.snapshotHash});
  } catch(error){await fs.rm(workspace,{recursive:true,force:true});throw error;}
}
