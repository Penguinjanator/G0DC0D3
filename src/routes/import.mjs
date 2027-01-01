import { migrateWorkspace, previewWorkspace, supportedSource, workspaceHistory } from '../workspace-import.mjs';
import {
  discoverHarnessChats,
  importDiscoveredSessions,
  importNormalizedChat,
  parseUploadedExport,
} from '../chat-import.mjs';

const MAX_UPLOAD_BYTES = 24 * 1024 * 1024;

export async function handleImportRoutes({ req, res, url, readBody, send, runtime, dataDir, importHomeDir }) {
  if (req.method === 'POST' && url.pathname === '/api/import/workspace') {
    const input = await readBody(req, 512 * 1024);
    if (!supportedSource(input?.source)) {
      send(res, 400, { error: 'Choose a supported workspace.' });
      return true;
    }
    const result = input.previewOnly ? await previewWorkspace(runtime, importHomeDir, input.source, input)
      : await migrateWorkspace(runtime, importHomeDir, input);
    send(res, 200, result);
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/import/workspace/history') {
    send(res, 200, workspaceHistory(runtime.store, { source: url.searchParams.get('source') ?? 'codex', id: url.searchParams.get('id'), offset: url.searchParams.get('offset') }));
    return true;
  }
  const isEphemeral = () => runtime.getPrivacy().settings.ephemeralSession === true;

  if (req.method === 'GET' && url.pathname === '/api/import/discover') {
    const harness = url.searchParams.get('harness') || null;
    const query = url.searchParams.get('q') || '';
    const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 80;
    const result = await discoverHarnessChats({
      ...(importHomeDir ? { homeDir: importHomeDir } : {}),
      store: runtime.store,
      harness,
      query,
      limit,
    });
    send(res, 200, result);
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/import/sessions') {
    if (isEphemeral()) {
      send(res, 403, {
        error: 'Ephemeral / Burn Bag mode is active — persistent chat history imports are paused.',
        code: 'EPHEMERAL_SESSION',
      });
      return true;
    }
    const body = await readBody(req, 512 * 1024);
    const sessionIds = Array.isArray(body.sessionIds) ? body.sessionIds : [];
    const result = await importDiscoveredSessions({
      runtime,
      store: runtime.store,
      dataDir,
      ...(importHomeDir ? { homeDir: importHomeDir } : {}),
      sessionIds,
      options: {
        allowDuplicates: Boolean(body.allowDuplicates),
        extractMemories: Boolean(body.extractMemories),
      },
    });
    send(res, 200, result);
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/import/upload') {
    const body = await readBody(req, MAX_UPLOAD_BYTES);
    const filename = typeof body.filename === 'string' && body.filename.trim()
      ? body.filename.trim().slice(0, 200)
      : 'export.json';
    const content = typeof body.content === 'string' ? body.content : '';
    if (!content.trim()) {
      throw Object.assign(new Error('Upload file content is empty.'), { status: 400, code: 'EMPTY_UPLOAD' });
    }

    const parsedChats = parseUploadedExport(content, filename);
    if (!parsedChats.length) {
      throw Object.assign(
        new Error('Could not detect any chats in this file. Supported: ChatGPT/Claude.ai conversations.json, Claude Code / Codex / Antigravity .jsonl, Gemini CLI .json, G0DM0D3 export .json, or Markdown transcripts.'),
        { status: 400, code: 'UNSUPPORTED_IMPORT_FORMAT' },
      );
    }

    const existingMap = new Map();
    for (const t of runtime.store.listTaskSummaries()) {
      if (t?.importedFrom?.importKey) existingMap.set(t.importedFrom.importKey, t.id);
    }

    if (body.previewOnly) {
      send(res, 200, {
        ok: true,
        filename,
        totalFound: parsedChats.length,
        remaining: Math.max(0, parsedChats.length - 200),
        // New chats first, so that a second upload of a long file shows the next ones.
        sessions: [...parsedChats].sort((a, b) => Number(existingMap.has(a.importKey)) - Number(existingMap.has(b.importKey))).slice(0, 200).map(c => ({
          importKey: c.importKey,
          harness: c.harness,
          harnessLabel: c.harnessLabel,
          title: c.title,
          messageCount: c.messages.length,
          preview: (c.messages.find(m => m.role === 'user')?.text || c.messages[0]?.text || '').replace(/\s+/g, ' ').slice(0, 160),
          originalModel: c.originalModel,
          startedAt: c.startedAt,
          updatedAt: c.updatedAt,
          alreadyImported: existingMap.has(c.importKey),
          existingTaskId: existingMap.get(c.importKey) || null,
        })),
      });
      return true;
    }

    if (isEphemeral()) {
      send(res, 403, {
        error: 'Ephemeral / Burn Bag mode is active — persistent chat history imports are paused.',
        code: 'EPHEMERAL_SESSION',
      });
      return true;
    }

    let selectedSet = null;
    if (body.selectedKeys !== undefined) {
      if (!Array.isArray(body.selectedKeys)) {
        send(res, 400, { error: 'selectedKeys must be an array of import keys.', code: 'INVALID_IMPORT' });
        return true;
      }
      const cleanKeys = body.selectedKeys.filter(k => typeof k === 'string' && k.trim());
      if (!cleanKeys.length) {
        send(res, 400, { error: 'Select at least one conversation to import.', code: 'NO_SESSIONS_SELECTED' });
        return true;
      }
      selectedSet = new Set(cleanKeys);
    }
    const targets = selectedSet ? parsedChats.filter(c => selectedSet.has(c.importKey))
      : body.allowDuplicates ? parsedChats : [...parsedChats].sort((a, b) => Number(existingMap.has(a.importKey)) - Number(existingMap.has(b.importKey)));

    const results = [];
    let importedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let totalMemories = 0;

    for (const chat of targets.slice(0, 200)) {
      if (isEphemeral()) break;
      try {
        const r = await importNormalizedChat({
          runtime,
          store: runtime.store,
          dataDir,
          chat,
          options: {
            allowDuplicates: Boolean(body.allowDuplicates),
            extractMemories: Boolean(body.extractMemories),
          },
        });
        results.push(r);
        if (r.status === 'imported') {
          importedCount += 1;
          totalMemories += r.learnedMemories || 0;
        } else {
          skippedCount += 1;
        }
      } catch (error) {
        failedCount += 1;
        results.push({ importKey: chat.importKey, title: chat.title, status: 'failed', error: String(error?.message || error) });
      }
    }

    send(res, 200, {
      ok: true,
      filename,
      importedCount,
      skippedCount,
      failedCount,
      totalMemories,
      remaining: parsedChats.filter(chat => !existingMap.has(chat.importKey)).length - results.filter(row => row.status === 'imported' && !existingMap.has(row.importKey)).length,
      results,
    });
    return true;
  }

  return false;
}
