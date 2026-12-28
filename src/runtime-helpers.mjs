/* Shared pure helpers and status constants for Runtime domain modules. */
import { attachmentLimits, messageCharLimit } from './attachment-limits.mjs';
import { isCatalogModel, veniceEndpoint } from './venice-catalog.mjs';
import { join, sep } from 'node:path';
import { promises as fs, constants as fsConstants } from 'node:fs';
import { snapshotWorkspace } from './broker.mjs';
import { replyOutcome } from './outcomes.mjs';

export { messageCharLimit };
export const active = new Set(['running', 'recovering', 'verifying']);
export const terminal = new Set(['completed', 'cancelled']);
export const turnFinished = task => task.status === 'completed' || (task.status === 'waiting_input' && task.blocker?.code === 'UNREGISTERED_ACCEPTANCE');
export function reconcileTodosForStatus(todos, status, blockerCode = null) {
  if (!Array.isArray(todos) || !todos.length) return todos;
  const finished = status === 'completed' || (status === 'waiting_input' && blockerCode === 'UNREGISTERED_ACCEPTANCE');
  if (finished) {
    // Models often leave the step they just finished marked as running. Any other open step stays open: the owner must see it.
    const open = todos.filter(item => item.status !== 'done');
    const status = open.length === 1 && open[0].status === 'in_progress' ? 'done' : 'pending';
    return todos.map(item => (item.status === 'in_progress' ? { ...item, status } : item));
  }
  const isActive = status === 'running' || status === 'recovering' || status === 'verifying' || status === 'queued';
  if (!isActive) return todos.map(item => (item.status === 'in_progress' ? { ...item, status: 'pending' } : item));
  return todos;
}
// Catalog models share the same Venice connection within a conversation.
export const catalogWaitKey = 'venice:direct-chat';
export const fault = (code, message) => Object.assign(new Error(message), { code });
export const taskSnapshot = workspace => snapshotWorkspace(workspace, { expectedRoot: workspace });
// Check the resolved provider, never capability claims supplied by a client.
export function assertClipSupport(attachments, provider, race) {
  for (const item of attachments || []) {
    const video = item.mediaType?.startsWith('video/');
    if (!video && !item.mediaType?.startsWith('audio/')) continue;
    if (race) throw fault('INVALID_ATTACHMENT', 'Choose one model to send audio or video. Turn off Conclave Race first.');
    const capability = video ? 'supportsVideoInput' : 'supportsAudioInput';
    if (provider?.baseUrl !== veniceEndpoint || provider.protocol !== 'openai-chat' || provider.modelMetadata?.[capability] !== true)
      throw fault('INVALID_ATTACHMENT', 'Select a Venice model labeled ' + (video ? 'Video' : 'Audio') + ' for this attachment.');
  }
}

export function validateAttachments(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw fault('INVALID_ATTACHMENT', 'Attachments must be an array.');
  if (raw.length > attachmentLimits.images) throw fault('INVALID_ATTACHMENT', `At most ${attachmentLimits.images} images or media files per message.`);
  let total = 0, videos = 0;
  const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', ...Object.values(attachmentLimits.clipTypes)]);
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw fault('INVALID_ATTACHMENT', `Attachment ${idx} must be an object.`);
    const mediaType = String(item.mediaType || '').toLowerCase();
    if (!allowedTypes.has(mediaType)) throw fault('INVALID_ATTACHMENT', 'Unsupported attachment type.');
    const dataUrl = typeof item.dataUrl === 'string' ? item.dataUrl : '';
    const image = mediaType.startsWith('image/');
    if (mediaType.startsWith('video/') && ++videos > attachmentLimits.videos)
      throw fault('INVALID_ATTACHMENT', 'At most three videos per message.');
    const prefix = `data:${mediaType};base64,`;
    // The 32 MiB budget includes image headers as before. Reserve the small
    // clip headers separately so a 24 MiB source fits exactly after encoding.
    total += dataUrl.length - (image ? 0 : prefix.length);
    if (total > attachmentLimits.totalImageMB * 1024 * 1024) throw fault('INVALID_ATTACHMENT', 'Encoded media exceed 32 MB combined.');
    if (image && dataUrl.length > attachmentLimits.imageMB * 1024 * 1024)
      throw fault('INVALID_ATTACHMENT', 'Each encoded image must fit within 4 MB.');
    if (!dataUrl.startsWith(prefix) || dataUrl.length === prefix.length || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataUrl.slice(prefix.length))
      || (!image && (dataUrl.length - prefix.length) % 4 !== 0))
      throw fault('INVALID_ATTACHMENT', 'Expected a base64 attachment matching its media type.');
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 120) : `${image ? 'image' : 'media'}-${idx + 1}`;
    return { name, mediaType, dataUrl };
  });
}

export function validateMessage(message, messageId) {
  const limit = messageCharLimit(message, 250000);
  if (typeof message !== 'string' || !message.trim() || message.length > limit) throw fault('INVALID_MESSAGE', `Follow-up must contain 1–${limit} characters.`);
  if (messageId !== undefined && (typeof messageId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(messageId))) throw fault('INVALID_MESSAGE', 'Message ID must contain 1–100 letters, numbers, underscores or hyphens.');
}
export const MAX_SIDECARS_PER_TASK = 8;
export function checkMessageLimit(followups) {
  const activeFollowups = (Array.isArray(followups) ? followups : []).filter(f => f?.source !== 'import');
  const hasAttachments = activeFollowups.some(f => typeof f?.message === 'string' && f.message.includes('<attached_file '));
  const byteLimit = hasAttachments ? 24 * 1024 * 1024 : 16 * 1024 * 1024;
  // Measure only the text follow-up payload; binary media attachments are validated separately by validateAttachments.
  const textOnly = activeFollowups.map(f => (f && typeof f === 'object' ? (({ attachments: _omit, ...rest }) => rest)(f) : f));
  if (activeFollowups.length > 2000 || Buffer.byteLength(JSON.stringify(textOnly)) > byteLimit) throw fault('MESSAGE_LIMIT', 'This task has reached its follow-up context limit. Start a new task for additional requirements.');
}
export function withFollowups(task, followups) {
  const contractVersion = followups.at(-1).contractVersion;
  const stickyRefusal = task.policy?.stickyOnRefusal !== false;
  const declinedProviders = Array.isArray(task.routing?.declinedProviders) ? [...task.routing.declinedProviders] : [];
  const primaryDeclined = stickyRefusal && declinedProviders.includes(task.providers[0]);
  const cleanObjective = task.routing?.originalObjective || task.objective;
  const cleanFollowups = followups.map(f => f?.originalMessage ? { ...f, message: f.originalMessage, originalMessage: undefined } : f);
  const carryGuidance = task.routing?.overseerGuidanceStickyOnce && task.routing?.overseerGuidance
    ? { overseerGuidance: task.routing.overseerGuidance }
    : {};
  const proposed = { ...task, objective: cleanObjective, followups: cleanFollowups, acceptance: { mode: 'owner', reason: 'followup', contractVersion }, verification: null, completionKind: null, contractVersion, blocker: null, pendingApproval: null, approvedOnceCall: null, strategy: 'continue', recoveries: 0, totalRecoveries: (task.totalRecoveries || 0) + (task.recoveries || 0), stallSignature: null, stallTurns: 0, progressState: null, noWriteTurns: 0, repeatedReadTurns: 0, recentToolCalls: [], lastIncident: null, routing: { primaryId: task.providers[0], cooldowns: {}, primaryReturnUsed: primaryDeclined, contributions: {}, ...(primaryDeclined ? { declinedProviders } : {}), ...carryGuidance } };
  if (isCatalogModel(task.providers[0]) && task.policy.returnToPrimary && !primaryDeclined) {
    proposed.providerId = task.providers[0];
    proposed.providerIndex = 0;
  }
  proposed.originalAcceptance = Object.hasOwn(task, 'originalAcceptance') ? task.originalAcceptance : task.acceptance;
  delete proposed.completedAt; delete proposed.acceptedSnapshotHash;
  delete proposed.replyOutcome;
  return proposed;
}

export async function copyWorkspaceSafely(srcRoot, dstRoot) {
  const realSrc = await fs.realpath(srcRoot);
  const rootStat = await fs.lstat(realSrc);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw fault('WORKSPACE_INVALID', 'Source workspace must be a regular directory.');
  }
  await fs.mkdir(dstRoot, { recursive: true, mode: 0o700 });

  const walk = async (relDir = '') => {
    const srcDir = relDir ? join(realSrc, relDir) : realSrc;
    const dstDir = relDir ? join(dstRoot, relDir) : dstRoot;
    const dirReal = await fs.realpath(srcDir);
    if (dirReal !== srcDir || (dirReal !== realSrc && !dirReal.startsWith(realSrc + sep))) {
      throw fault('SYMLINK_DENIED', 'Workspace directory traverses a symbolic link.');
    }
    const entries = await fs.readdir(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.g0d-write-')) continue;
      const srcEntry = join(srcDir, entry.name);
      const dstEntry = join(dstDir, entry.name);
      const stat = await fs.lstat(srcEntry);
      if (stat.isSymbolicLink()) {
        throw fault('SYMLINK_DENIED', `Refusing to copy symbolic link during fork: ${relDir ? `${relDir}/${entry.name}` : entry.name}`);
      }
      const entryReal = await fs.realpath(srcEntry);
      if (entryReal !== srcEntry || !entryReal.startsWith(realSrc + sep)) {
        throw fault('SYMLINK_DENIED', 'Workspace entry escapes source directory.');
      }
      if (stat.isDirectory()) {
        await fs.mkdir(dstEntry, { recursive: true, mode: (stat.mode & 0o777) || 0o700 });
        await walk(relDir ? join(relDir, entry.name) : entry.name);
      } else if (stat.isFile()) {
        let handle;
        try {
          handle = await fs.open(srcEntry, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
          const fstat = await handle.stat();
          if (!fstat.isFile()) throw fault('SNAPSHOT_UNSUPPORTED', `Cannot copy non-regular file: ${entry.name}`);
          const data = await handle.readFile();
          await fs.writeFile(dstEntry, data, { mode: (fstat.mode & 0o777) || 0o600 });
        } catch (cause) {
          if (cause.code === 'ELOOP') throw fault('SYMLINK_DENIED', 'Symbolic links are not supported during fork.');
          throw cause;
        } finally {
          if (handle) await handle.close().catch(() => {});
        }
      } else {
        throw fault('SNAPSHOT_UNSUPPORTED', `Cannot copy special file during fork: ${entry.name}`);
      }
    }
  };
  await walk('');
}

export function attachRuntimeMixin(TargetClass, MixinClass) {
  for (const key of Reflect.ownKeys(MixinClass.prototype)) {
    if (key === 'constructor') continue;
    const desc = Object.getOwnPropertyDescriptor(MixinClass.prototype, key);
    if (desc) Object.defineProperty(TargetClass.prototype, key, desc);
  }
}
