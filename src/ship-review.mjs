import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { gitPublishTarget } from './git.mjs';
import { requireGitBinary } from './win-native.mjs';
import { resolveHostGhBinary } from './runner.mjs';
import { GITHUB, githubRepository, secretsIn, ship, shippingEnv } from './ship.mjs';
import { redactOutboundText } from './privacy.mjs';
import { sha256, stableJson } from './stable-json.mjs';

const fail = (message, status = 409) => Object.assign(new Error(message), { code: 'SHIP_REVIEW', status });
const stale = () => fail('The review expired or something changed. Review the files again.');
const hash = value => sha256(stableJson(value));

function command(binary, args, signal, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { cwd: os.homedir(), signal, env: shippingEnv(), timeout: 30000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => error ? reject(fail('GitHub is unavailable. Check your connection, repository access and gh auth login.')) : resolve(stdout.trim()));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

async function connect(task, signal) {
  const { origin, prefix } = await gitPublishTarget(task.sourcePath).catch(() => { throw fail('Open a GitHub project with an origin remote.'); });
  const repo = githubRepository(origin);
  if (!repo) throw fail('Ship it supports github.com repositories only.');
  const binary = await resolveHostGhBinary({ deniedRoots: [task.sourcePath, task.workspace] });
  if (!binary) throw fail('Install GitHub CLI and run gh auth login first.');
  const gh = (args, input = '') => command(binary, args, signal, input);
  const info = JSON.parse(await gh(['repo', 'view', repo, '--json', 'id,nameWithOwner,defaultBranchRef,visibility,viewerPermission']));
  if (info.nameWithOwner?.toLowerCase() !== repo.toLowerCase() || !['PUBLIC', 'PRIVATE', 'INTERNAL'].includes(info.visibility)
      || !['ADMIN','MAINTAIN','WRITE'].includes(info.viewerPermission) || !info.defaultBranchRef?.name)
    throw fail('Check the repository, default branch and your write permission.');
  const global = key => command(requireGitBinary(task.sourcePath), ['config', '--global', '--get', key], signal).catch(() => '');
  const login = await gh(['api', 'user', '--jq', '.login']);
  if (!login || !info.id) throw fail('Sign in with gh auth login and try again.');
  const author = { name: await global('user.name'), email: await global('user.email') };
  const helper = binary.replaceAll('\\', '/').replaceAll("'", "'\\''");
  return { gh, destination: { repo, login, repositoryId: info.id, prefix, base: info.defaultBranchRef.name, visibility: info.visibility }, author,
    remote: GITHUB + '/' + repo, credentialHelper: "!'"+helper+"' auth git-credential" };
}

function reviewedFiles(files, paths) {
  if (!Array.isArray(paths) || !paths.length || new Set(paths).size !== paths.length) throw fail('Select files to publish.');
  const selected = files.filter(f => paths.includes(f.path) && !f.unsupported);
  if (selected.length !== paths.length) throw stale();
  return selected;
}

function safeReceipt(runtime, id, receipt) {
  runtime.store.updateTask(id, task => ({ ...task, shipReceipt: receipt }), 'ship.receipt',
    { repo: receipt.repo, branch: receipt.branch, commit: receipt.commit, number: receipt.number });
  return receipt;
}

async function openPullRequest(runtime, id, receipt, gh) {
  const { repo, branch, base, title, body } = receipt;
  const url = await gh(['pr','create','--repo',repo,'--head',branch,'--base',base,'--title',title,'--body-file','-'], body);
  const number = Number(url.split('/').at(-1));
  if (!Number.isSafeInteger(number) || number < 1 || url.toLowerCase() !== (GITHUB + '/' + repo + '/pull/' + number).toLowerCase())
    throw fail('Check GitHub to confirm the pull request.');
  return safeReceipt(runtime, id, { ...receipt, url, number });
}

// No tool registration. Only the authenticated owner UI can acquire and redeem a review.
export function createShipReview(runtime, { connectHost = connect, publish = ship } = {}) {
  const plans = new Map();
  return async (id, action, input) => {
    const { policySignal: signal, extraSecrets } = runtime.outboundOptions();
    const privacy = runtime.getPrivacy().settings;
    if (privacy.localOnly !== false || privacy.strictZdr || privacy.privateOnly) throw fail('GitHub publishing is off in Local only and Private modes.', 403);
    const current = runtime.getTask(id);
    if (current.crewMember || current.workspaceMode !== 'copy' || !current.sourcePath) throw stale();
    const prior = current.shipReceipt;
    if (['ship-status','ship-log','ship-retry'].includes(action)) {
      if (!prior || input.commit !== prior.commit) throw stale();
      await runtime.sourceChanges.root(current);
      const { gh, destination } = await connectHost(current, signal);
      if (hash(destination) !== prior.destinationHash) throw stale();
      if (action === 'ship-retry') {
        if (prior.number) throw stale();
        const head = await gh(['api', 'repos/' + prior.repo + '/git/ref/heads/' + prior.branch, '--jq', '.object.sha']);
        if (head !== prior.commit || runtime.getTask(id).shipReceipt?.commit !== prior.commit) throw stale();
        return openPullRequest(runtime, id, prior, gh);
      }
      if (!prior.number) throw stale();
      const info = JSON.parse(await gh(['pr','view',String(prior.number),'--repo',prior.repo,'--json','headRefOid,state,mergeable,reviewDecision,statusCheckRollup,latestReviews,comments']));
      if (info.headRefOid !== prior.commit) throw stale();
      const checks = (info.statusCheckRollup || []).map(c => ({ name: c.name || c.context, status: c.conclusion || c.status || c.state,
        run: c.detailsUrl?.startsWith(GITHUB+'/'+prior.repo+'/actions/runs/') ? c.detailsUrl.split('/')[7] : null }));
      if (action === 'ship-log') {
        if (!/^\d+$/.test(input.run) || !checks.some(c => c.status === 'FAILURE' && c.run === input.run)) throw stale();
        const log = await gh(['run','view',input.run,'--repo',prior.repo,'--log-failed']);
        return { log: redactOutboundText(log, extraSecrets).text.slice(-20000) };
      }
      const inline = await gh(['api', 'repos/'+prior.repo+'/pulls/'+prior.number+'/comments?per_page=10&sort=created&direction=desc'])
        .then(raw => JSON.parse(raw)).catch(() => null);
      const comments = [...(info.latestReviews || []), ...(info.comments || []), ...(Array.isArray(inline) ? inline.reverse() : [])]
        .slice(-20).map(c => [c.author?.login || c.user?.login, c.path && (c.path + ':' + (c.line || c.original_line || '–')),
          String(c.body || c.state || '').slice(0, 2000)].filter(Boolean).join(' · '));
      if (!Array.isArray(inline)) comments.push('Inline comments unavailable. Check GitHub.');
      return { state: info.state, mergeable: info.mergeable, review: info.reviewDecision, checks, comments };
    }
    return runtime.sourceChanges.shipFiles(id, async ({ task, files, after, snapshotHash }) => {
      const plan = plans.get(id);
      plans.delete(id);
      if (action === 'ship') {
        if (!plan || plan.id !== input.previewId || plan.expires <= Date.now()) throw stale();
      }
      const { gh, destination, remote, credentialHelper, author } = await connectHost(task, signal);
      const updating = action === 'ship' ? plan.updating : input.update === true;
      const fingerprint = hash({ destination, snapshotHash, epoch: task.epoch, contract: task.contractVersion, prior: prior?.commit, updating });
      const { repo, prefix, base } = destination;
      const common = { remote, credentialHelper, prefix, base, signal, localOnly: privacy.localOnly };
      if (updating) {
        if (!prior?.number || prior.destinationHash !== hash(destination) || prior.branch === base) throw stale();
        const info = JSON.parse(await gh(['pr', 'view', String(prior.number), '--repo', repo, '--json', 'headRefOid,state']));
        if (info.headRefOid !== prior.commit || info.state !== 'OPEN') throw stale();
        common.update = { expected: prior.commit };
        // Rebuild the last published baseline without retaining source contents in the task.
        const changes = new Map(files.map(f => [f.path, f]));
        for (const name of prior.published) {
          const next = after.get(name);
          const encoded = (prefix + name).split('/').map(encodeURIComponent).join('/');
          const before = prior.deleted.includes(name) ? null : Buffer.from(await gh(['api', 'repos/'+repo+'/contents/'+encoded+'?ref='+prior.commit, '--jq', '.content']), 'base64').toString('utf8');
          if ((next?.content ?? null) === before) changes.delete(name);
          else changes.set(name, { path: name, before, after: next?.content ?? null, unsupported: !!next && (next.encoding || typeof next.content !== 'string') });
        }
        files = [...changes.values()];
      }
      if (action === 'ship-preview' && !input.paths) {
        if (!files.length) throw fail('No changes in this project copy.');
        // Never copy transcript, reasoning, paths of excluded files or raw prompts into PR text.
        const title = redactOutboundText(String(task.title || 'Update project').split('\n')[0], extraSecrets).text.slice(0, 96);
        const suggestion = { title, body: '## Summary\n' + title + '\n\n## Verification\n' +
          (task.verification?.passed === true ? 'Workspace checks passed. Verify the selected files in CI.' : 'Review the selected changes and run project checks.') };
        return { destination, author, fingerprint, suggestion, files, warnings: secretsIn(files.filter(f => !f.unsupported)) };
      }
      const preview = action === 'ship-preview';
      if (!preview && action !== 'ship') throw stale();
      if (fingerprint !== (preview ? input.fingerprint : plan.fingerprint)) throw stale();
      const selected = reviewedFiles(files, input.paths);
      const warnings = secretsIn(selected).map(w => w.path);
      if (!Array.isArray(input.allowSecrets) || hash(input.allowSecrets) !== hash(warnings)) throw fail('Confirm each flagged file by its exact name.');
      const fields = preview ? { branch: input.branch, title: input.title, body: input.body, author: { name: input.name, email: input.email } } : plan.fields;
      if (updating && fields.branch !== prior.branch) throw stale();
      const metadata = [fields.branch, fields.title, fields.body, fields.author.name, fields.author.email];
      if (metadata.some(v => typeof v !== 'string' || v.length > 10000) ||
          redactOutboundText(metadata.join('\n'), extraSecrets).count) throw fail('Check the title and description for private information.');
      if (!preview && (hash(plan.paths) !== hash(input.paths) || hash(plan.warnings) !== hash(warnings))) throw stale();
      for (const file of selected) {
        if (extraSecrets?.some(secret => typeof secret === 'string' && secret.length >= 8 && file.after?.includes(secret)))
          throw fail('A selected file contains a saved credential. Remove it before publishing.');
      }
      signal?.throwIfAborted();
      const result = await publish({ ...common, ...fields, files: selected, allowSecrets: warnings, push: !preview, expectedParent: preview ? undefined : plan.parent });
      if (preview) {
        const review = { id: randomUUID(), updating, fingerprint, paths: input.paths, warnings, fields, parent: result.parent, expires: Date.now() + 600000 };
        plans.set(id, review);
        setTimeout(() => { if (plans.get(id) === review) plans.delete(id); }, 600000).unref();
        return { previewId: review.id };
      }
      const deleted = new Set(updating ? prior.deleted : []);
      for (const f of selected) f.after === null ? deleted.add(f.path) : deleted.delete(f.path);
      const published = [...new Set([...(updating ? prior.published : []), ...input.paths])];
      const receipt = safeReceipt(runtime, id, { ...(updating ? prior : {}), repo, base, branch: fields.branch, title: fields.title, body: fields.body,
        published, deleted: [...deleted],
        destinationHash: hash(destination), commit: result.commit, paths: input.paths, time: new Date().toISOString() });
      if (updating) return receipt;
      return openPullRequest(runtime, id, receipt, gh).catch(() => receipt);
    });
  };
}
