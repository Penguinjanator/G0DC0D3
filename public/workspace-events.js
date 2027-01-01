/* G0DC0D3 Workspace Interactions, Project Popover & Local/HF Stack Controller (split from app.js) */
'use strict';

function closeAllTaskRowMenus() {
  $$('.task-row-menu:not(.hidden)').forEach(m => {
    m.classList.add('hidden');
    m.style.top = '';
    m.style.left = '';
  });
  $$('.task-item-row.menu-open').forEach(r => r.classList.remove('menu-open'));
  $$('[data-task-menu-trigger][aria-expanded="true"]').forEach(b => b.setAttribute('aria-expanded', 'false'));
}

function openTaskRowMenu(row, anchorPoint = null) {
  if (!row) return;
  const menu = row.querySelector('.task-row-menu');
  const trigger = row.querySelector('[data-task-menu-trigger]');
  if (!menu) return;
  const wasOpen = !menu.classList.contains('hidden');
  closeAllTaskRowMenus();
  if (wasOpen && !anchorPoint) return;
  menu.classList.remove('hidden');
  row.classList.add('menu-open');
  trigger?.setAttribute('aria-expanded', 'true');
  const rect = (trigger && trigger.getBoundingClientRect().width > 0 ? trigger : row).getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const menuW = Math.max(218, Math.ceil(menuRect.width || 226));
  const menuH = Math.max(124, Math.ceil(menuRect.height || 180));
  const margin = 10;
  let left = anchorPoint ? anchorPoint.x : (rect.right - menuW);
  let top = anchorPoint ? anchorPoint.y : (rect.bottom + 4);
  if (top + menuH > window.innerHeight - margin) {
    top = anchorPoint ? Math.max(margin, anchorPoint.y - menuH - 4) : Math.max(margin, rect.top - menuH - 4);
  }
  if (left + menuW > window.innerWidth - margin) left = window.innerWidth - menuW - margin;
  if (left < margin) left = margin;
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.querySelector('.task-row-menu-item')?.focus({ preventScroll: true });
}

document.addEventListener('click', (event) => {
  if (!event.target.closest('.task-row-menu') && !event.target.closest('[data-task-menu-trigger]')) {
    closeAllTaskRowMenus();
  }
}, true);

document.addEventListener('keydown', (event) => {
  const menu = event.target?.closest?.('.task-row-menu:not(.hidden)');
  if (!menu) return;
  const items = [...menu.querySelectorAll('[role="menuitem"]:not([disabled])')];
  if (!items.length) return;
  const idx = items.indexOf(document.activeElement);
  if (event.key === 'ArrowDown' || (event.key === 'ArrowRight' && document.activeElement?.classList?.contains('task-row-ap-chip'))) {
    event.preventDefault();
    items[(idx + 1) % items.length]?.focus();
  } else if (event.key === 'ArrowUp' || (event.key === 'ArrowLeft' && document.activeElement?.classList?.contains('task-row-ap-chip'))) {
    event.preventDefault();
    items[(idx - 1 + items.length) % items.length]?.focus();
  } else if (event.key === 'Home') {
    event.preventDefault();
    items[0]?.focus();
  } else if (event.key === 'End') {
    event.preventDefault();
    items[items.length - 1]?.focus();
  } else if (event.key === 'Tab') {
    closeAllTaskRowMenus();
  }
});

document.addEventListener('click', (event) => {
  $$('.task-more[open]').forEach(menu=>{if(!menu.contains(event.target)||event.target.closest('button,a'))menu.open=false;});
  const command = event.target.closest('[data-command-index]');
  if (command) { event.stopPropagation(); event.stopImmediatePropagation(); runCommand(Number(command.dataset.commandIndex)); return; }
  const fileButton = event.target.closest('[data-open-file]');
  if (fileButton) { fileJumpTarget = null; fileSelections.set(selectedId,fileButton.dataset.openFile); renderFileTree(); renderFilePreview(); $$('.file-tree-item').find(item => item.dataset.openFile === fileSelections.get(selectedId))?.focus({preventScroll:true}); return; }
  const crewButton = event.target.closest('[data-crew-action]');
  if (crewButton) { crewAction(crewButton.dataset.crewAction); return; }
  if (event.target.closest('[data-crew-review]')) { openCrewReview(); return; }
  const removeMention = event.target.closest('[data-remove-mention]');
  if (removeMention) { removeDraftMention(removeMention.dataset.removeMention); return; }
  if (event.target.closest('#conclave-race-btn')) {
    event.stopPropagation();
    toggleUltraPopover(undefined, 'conclave-race-btn');
    return;
  }
  const approvalMoreBtn = event.target.closest('#approval-more-btn');
  if (approvalMoreBtn) {
    const menu = $('#approval-more-menu');
    if (menu) {
      const opening = menu.classList.contains('hidden');
      menu.classList.toggle('hidden', !opening);
      approvalMoreBtn.setAttribute('aria-expanded', String(opening));
    }
    return;
  }
  const approvalBtn = event.target.closest('[data-approval-decision]');
  if (approvalBtn && selectedData?.task) {
    $('#approval-more-menu')?.classList.add('hidden');
    $('#approval-more-btn')?.setAttribute('aria-expanded', 'false');
    resolveApprovalAction(selectedData.task, approvalBtn.dataset.approvalDecision);
    return;
  }
  if (!event.target.closest('#approval-split-allow')) {
    const openMenu = $('#approval-more-menu');
    if (openMenu && !openMenu.classList.contains('hidden')) {
      openMenu.classList.add('hidden');
      $('#approval-more-btn')?.setAttribute('aria-expanded', 'false');
    }
  }
  const forkCp = event.target.closest('[data-fork-checkpoint]');
  if (forkCp && selectedData?.task) {
    forkTaskAction(selectedData.task, { fromHash: forkCp.dataset.forkCheckpoint });
    return;
  }
  const restoreCp = event.target.closest('[data-restore-checkpoint]');
  if (restoreCp && selectedData?.task) {
    const task = selectedData.task;
    const hash = restoreCp.dataset.restoreCheckpoint;
    confirmModal({
      title: 'Restore Git checkpoint?',
      message: task.workspaceMode === 'live_rw'
        ? `This is your real project, not a copy. Your branch goes back to ${hash.slice(0, 8)}. Your later commits leave the branch, and unsaved edits and new files are deleted for good.`
        : `This runs git reset --hard and git clean -fd to ${hash.slice(0, 8)}, discarding later commits and uncommitted workspace edits.`,
      confirmLabel: task.workspaceMode === 'live_rw' ? 'Reset my project' : 'Restore checkpoint',
      danger: true,
    }).then(ok => { if (ok && selectedData?.task?.id === task.id) restoreCheckpointAction(task, hash); });
    return;
  }
  const commitToggle = event.target.closest('[data-commit-toggle]');
  if (commitToggle && selectedData?.task) {
    commitFormOpen = !commitFormOpen;
    changesSignature = '';
    renderChanges(selectedData.diff || []);
    if (commitFormOpen) $('#changes-commit-message')?.focus();
    return;
  }
  if (event.target.closest('[data-commit-cancel]')) {
    commitFormOpen = false;
    changesSignature = '';
    if (selectedData) renderChanges(selectedData.diff || []);
    return;
  }
  if (event.target.closest('[data-open-privacy]')) {
    openSettings('privacy');
    return;
  }
  const renameCurrent = event.target.closest('[data-rename-current]');
  if (renameCurrent && selectedData?.task) {
    renameCurrent.closest('details')?.removeAttribute('open');
    startInlineRename(selectedData.task, $('#selected-title'));
    return;
  }
  const retitleRowBtn = event.target.closest('[data-retitle-task]');
  if (retitleRowBtn) {
    event.stopPropagation();
    const t = state.tasks.find(item => item.id === retitleRowBtn.dataset.retitleTask);
    if (t) retitleTaskAction(t);
    return;
  }
  const dismissRowMenus = () => closeAllTaskRowMenus();
  const autopilotQuickBtn = event.target.closest('[data-autopilot-quick]');
  if (autopilotQuickBtn) {
    event.stopPropagation();
    dismissRowMenus();
    const tid = autopilotQuickBtn.dataset.autopilotQuick;
    const mins = Number(autopilotQuickBtn.dataset.apMinutes) || 120;
    window.G0DAutopilot?.quickStart?.(tid, mins);
    return;
  }
  const autopilotRowBtn = event.target.closest('[data-autopilot-task]');
  if (autopilotRowBtn) {
    event.stopPropagation();
    dismissRowMenus();
    openAutopilotDialog(autopilotRowBtn.dataset.autopilotTask);
    return;
  }
  const stopAutopilotRowBtn = event.target.closest('[data-stop-autopilot-task]');
  if (stopAutopilotRowBtn) {
    event.stopPropagation();
    dismissRowMenus();
    stopAutopilotForTask(stopAutopilotRowBtn.dataset.stopAutopilotTask);
    return;
  }
  const overwatchScanRowBtn = event.target.closest('[data-overwatch-scan-task]');
  if (overwatchScanRowBtn) {
    event.stopPropagation();
    dismissRowMenus();
    runTaskOverwatchScanAction(overwatchScanRowBtn.dataset.overwatchScanTask);
    return;
  }
  const renameRowBtn = event.target.closest('[data-rename-task]');
  if (renameRowBtn) {
    event.stopPropagation();
    dismissRowMenus();
    const t = state.tasks.find(item => item.id === renameRowBtn.dataset.renameTask);
    const nameEl = renameRowBtn.closest('.task-item-row')?.querySelector('.task-item-name');
    if (t && nameEl) startInlineRename(t, nameEl);
    return;
  }
  const pinRowBtn = event.target.closest('[data-pin-task]');
  if (pinRowBtn) {
    event.stopPropagation();
    dismissRowMenus();
    togglePinTask(pinRowBtn.dataset.pinTask);
    return;
  }
  const deleteRowBtn = event.target.closest('[data-delete-task]');
  if (deleteRowBtn) {
    event.stopPropagation();
    dismissRowMenus();
    const t = state.tasks.find(item => item.id === deleteRowBtn.dataset.deleteTask);
    if (t) purgeTaskAction(t);
    return;
  }
  const purgeBtn = event.target.closest('[data-purge-task]');
  if (purgeBtn && selectedData?.task) {
    purgeBtn.closest('details')?.removeAttribute('open');
    purgeTaskAction(selectedData.task);
    return;
  }
  const copyTranscript = event.target.closest('[data-copy-transcript]');
  if (copyTranscript && selectedData?.task) {
    copyTranscriptAction(selectedData.task, copyTranscript.classList.contains('copy-transcript-btn') ? copyTranscript : null);
    return;
  }
  const copyPr = event.target.closest('[data-copy-pr-summary]');
  if (copyPr && selectedData?.task) {
    const diff = selectedData.diff || [];
    const statsByPath = new Map(diff.map(item => [item.path, diffFileStats(item)]));
    const md = formatPrSummaryMarkdown(selectedData.task, diff, statsByPath);
    navigator.clipboard.writeText(md)
      .then(() => {
        copyPr.classList.add('copied');
        copyPr.textContent = 'Copied ✓';
        clearTimeout(copyCodeTimers.get(copyPr));
        copyCodeTimers.set(copyPr, setTimeout(() => {
          copyPr.classList.remove('copied');
          copyPr.textContent = 'Copy PR summary';
        }, 1800));
        toast('PR summary copied to clipboard.');
      })
      .catch(error => toast(error?.message || 'Could not copy PR summary.'));
    return;
  }
  const copyPatch = event.target.closest('[data-copy-patch]');
  if (copyPatch && selectedData?.task) {
    const taskId = selectedData.task.id;
    copyPatch.disabled = true;
    fetch(`/api/tasks/${encodeURIComponent(taskId)}/patch`, { cache: 'no-store' })
      .then(async res => {
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || `Patch export failed (${res.status}).`);
        }
        return res.text();
      })
      .then(patchText => navigator.clipboard.writeText(patchText))
      .then(() => {
        copyPatch.classList.add('copied');
        copyPatch.textContent = 'Copied ✓';
        clearTimeout(copyCodeTimers.get(copyPatch));
        copyCodeTimers.set(copyPatch, setTimeout(() => {
          copyPatch.classList.remove('copied');
          copyPatch.textContent = 'Copy patch';
        }, 1800));
        toast('Patch copied.');
      })
      .catch(error => toast(error?.message || 'Could not copy patch.'))
      .finally(() => { copyPatch.disabled = false; });
    return;
  }
  const stripAction = event.target.closest('[data-strip-action]');
  if (stripAction) {
    const task = selectedData?.task;
    if (task && stripAction.dataset.stripAction === 'compact') compactTaskAction(task);
    else if (task && stripAction.dataset.stripAction === 'undo') {
      confirmModal({
        title: 'Undo latest workspace checkpoint?',
        message: 'This resets workspace files to the previous git checkpoint and discards uncommitted edits.',
        confirmLabel: 'Undo checkpoint',
        danger: true,
      }).then(ok => { if (ok && selectedData?.task?.id === task.id) rewindTaskAction(task, 1); });
    }
    else if (task && stripAction.dataset.stripAction === 'fork') forkTaskAction(task);
    else if (task && stripAction.dataset.stripAction === 'save-skill') saveTaskAsSkillAction(task);
    return;
  }
  const wrapCode = event.target.closest('[data-wrap-code]');
  if (wrapCode) {
    const pre = wrapCode.closest('.message-code-block')?.querySelector('pre.message-code');
    if (pre) {
      const wrapped = pre.classList.toggle('is-wrapped');
      wrapCode.setAttribute('aria-pressed', String(wrapped));
      wrapCode.classList.toggle('is-active', wrapped);
    }
    return;
  }
  const collapseCode = event.target.closest('[data-collapse-code]');
  if (collapseCode) {
    const block = collapseCode.closest('.message-code-block');
    if (block) {
      const collapsed = block.classList.toggle('is-collapsed');
      collapseCode.setAttribute('aria-expanded', String(!collapsed));
      collapseCode.textContent = collapsed ? 'Expand' : 'Collapse';
    }
    return;
  }
  const codeHeaderClick = event.target.closest('.message-code-header');
  if (codeHeaderClick && !event.target.closest('button')) {
    const btn = codeHeaderClick.querySelector('[data-collapse-code]');
    if (btn) { btn.click(); return; }
  }
  const copyCode = event.target.closest('[data-copy-code]');
  if (copyCode) {
    const fullCopyText = copyCode.dataset.copyFullId && window.__g0dFileCopyStore?.get(copyCode.dataset.copyFullId);
    if (copyCode.closest('.file-card') && typeof fullCopyText !== 'string') {
      toast('Full file unavailable. Open it in Files to copy.');
      return;
    }
    const codeEl = copyCode.closest('.message-code-block')?.querySelector('pre code');
    const textToCopy = typeof fullCopyText === 'string' ? fullCopyText : codeEl?.textContent;
    if (typeof textToCopy === 'string') {
      if (!copyCode.dataset.defaultLabel) copyCode.dataset.defaultLabel = copyCode.textContent.trim() || 'Copy';
      navigator.clipboard.writeText(textToCopy).then(() => {
        copyCode.classList.add('copied');
        copyCode.textContent = 'Copied ✓';
        clearTimeout(copyCodeTimers.get(copyCode));
        copyCodeTimers.set(copyCode, setTimeout(() => {
          copyCode.classList.remove('copied');
          copyCode.textContent = copyCode.dataset.defaultLabel || 'Copy';
        }, 1800));
        toast('Code copied.');
      }).catch(() => toast('Copy unavailable. Select the code block to copy it.'));
    }
    return;
  }
  const zoomImg = event.target.closest('[data-zoom-image]');
  if (zoomImg) {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overlay = document.createElement('div');
    overlay.className = 'preview-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', zoomImg.dataset.zoomName || 'Image preview');
    overlay.innerHTML = `<div class="preview-frame image-lightbox-frame"><div class="preview-toolbar"><span>${escapeHTML(zoomImg.dataset.zoomName || 'Image')}</span><button type="button" class="icon-button" aria-label="Close image preview">×</button></div><div class="image-lightbox-body"><img src="${escapeHTML(zoomImg.dataset.zoomImage)}" alt="${escapeHTML(zoomImg.dataset.zoomName || 'Image preview')}"></div></div>`;
    document.body.appendChild(overlay);
    const closeBtn = overlay.querySelector('.icon-button');
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Tab') { e.preventDefault(); closeBtn?.focus(); }
    };
    const close = () => {
      document.removeEventListener('keydown', onKey);
      overlay.remove();
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    };
    document.addEventListener('keydown', onKey);
    closeBtn?.addEventListener('click', close);
    overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
    closeBtn?.focus();
    return;
  }
  const mentionFileBtn = event.target.closest('[data-mention-file]');
  if (mentionFileBtn) {
    const filePath = mentionFileBtn.dataset.mentionFile;
    const input = $('#composer-input');
    if (filePath && input) {
      const prefix = input.value && !/\s$/.test(input.value) ? ' ' : '';
      input.value = `${input.value}${prefix}@${filePath} `;
      captureComposerDraft();
      resizeComposer();
      renderComposer();
      input.focus();
      toast(`Mentioned @${filePath}`);
    }
    return;
  }
  const openLocalBtn = event.target.closest('[data-open-local-preview]');
  if (openLocalBtn) {
    const href = String(openLocalBtn.dataset.openLocalPreview || '').trim();
    const label = String(openLocalBtn.dataset.previewLabel || '').trim();
    if (href && typeof openLocalUrlPreview === 'function') {
      openLocalUrlPreview(href, label);
    }
    return;
  }
  // Intercept regular clickable localhost links inside chat messages so they open in the right sidebar
  // (Cmd/Ctrl/Shift/middle-click still opens externally).
  const anchorEl = event.target.closest('a[href]');
  if (anchorEl && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0
      && !anchorEl.closest('#artifact-dock') && !anchorEl.hasAttribute('data-sign-in-link') && !anchorEl.hasAttribute('data-open-external') && typeof normalizeLocalPreviewUrl === 'function' && typeof openLocalUrlPreview === 'function') {
    const localUrl = normalizeLocalPreviewUrl(anchorEl.getAttribute('href') || anchorEl.href);
    if (localUrl) {
      event.preventDefault();
      openLocalUrlPreview(localUrl.href);
      return;
    }
  }
  const openFileBtn = event.target.closest('[data-open-workspace-file]');
  if (openFileBtn && selectedId) {
    let rawPath = String(openFileBtn.dataset.openWorkspaceFile || '').replace(/^\.\//, '');
    try { if (/%[0-9A-Fa-f]{2}/.test(rawPath)) rawPath = decodeURIComponent(rawPath); } catch {}
    const lineNum = Number(openFileBtn.dataset.openWorkspaceLine || 0);
    const wsSet = new Set(Array.isArray(selectedData?.files) ? selectedData.files.map(f => f.path) : []);
    for (const ev of (selectedData?.events || [])) {
      if (ev?.type === 'tool.completed' && ev.data) {
        const r = ev.data.result || {};
        const a = ev.data.args || {};
        for (const p of [r.path, r.pdfPath, r.previewPath, r.artifactPath, r.entry, a.path, a.outputPath]) {
          if (typeof p === 'string' && p.trim()) wsSet.add(p.trim().replace(/^\.\//, ''));
        }
      }
    }
    const wsFiles = [...wsSet];
    const resolveClickPath = (p) => {
      if (!p) return '';
      if (wsSet.has(p)) return p;
      const noAt = p.replace(/^@/, '');
      if (wsSet.has(noAt)) return noAt;
      if (wsSet.has(`@${noAt}`)) return `@${noAt}`;
      if (wsSet.has(`@artifacts/${noAt}`)) return `@artifacts/${noAt}`;
      if (wsSet.has(`artifacts/${noAt}`)) return `artifacts/${noAt}`;
      // Handle absolute paths (e.g. file:///.../artifacts/deck.html) by matching workspace suffix
      const norm = p.replace(/^\/+/, '');
      for (const candidate of wsFiles) {
        const cNoAt = candidate.replace(/^@/, '');
        if (norm.endsWith(`/${cNoAt}`) || norm === cNoAt) return candidate;
      }
      const base = noAt.split('/').pop();
      if (base && base.includes('.')) {
        const tailMatches = wsFiles.filter(f => f === base || f.endsWith(`/${base}`));
        if (tailMatches.length === 1) return tailMatches[0];
      }
      return p;
    };
    const filePath = resolveClickPath(rawPath);
    const isPreviewable = /\.(?:html?|svg|pdf|png|jpe?g|webp|gif|md|markdown)$/i.test(filePath);
    if (isPreviewable && !(Number.isInteger(lineNum) && lineNum > 0) && typeof openLivePreview === 'function') {
      const label = filePath.split('/').pop() || filePath;
      openLivePreview({ taskId: selectedId, entry: filePath, title: label });
      return;
    }
    fileSelections.set(selectedId, filePath);
    if (Number.isInteger(lineNum) && lineNum > 0) {
      fileJumpTarget = { path: filePath, line: lineNum };
    } else {
      fileJumpTarget = null;
    }
    const d = dirtyTabs.files; chooseTab('files'); if (!d) { renderFileTree(); renderFilePreview(); }
    return;
  }
  const toggleDockBtn = event.target.closest('[data-toggle-artifact-dock]');
  if (toggleDockBtn && lastDetectedArtifact) {
    if (lastDetectedArtifact.source === 'agent-browser' && window.G0DBrowserLive?.toggle) {
      window.G0DBrowserLive.toggle();
    } else if (artifactDockState.open && $('#artifact-dock').classList.contains('hidden')) {
      setReviewPreviewHidden(false);
    } else if (artifactDockState.open) {
      closeArtifactDock({ recordDismiss: true });
    } else if (lastDetectedArtifact.source === 'agent-browser') {
      openAgentBrowserDock(lastDetectedArtifact);
    } else if (lastDetectedArtifact.source === 'workspace') {
      openLivePreview({ taskId: lastDetectedArtifact.taskId, entry: lastDetectedArtifact.entry, title: lastDetectedArtifact.title, artifactKey: lastDetectedArtifact.artifactKey });
    } else {
      openLivePreview({ html: lastDetectedArtifact.html, files: lastDetectedArtifact.files, entry: lastDetectedArtifact.entry, title: lastDetectedArtifact.title, artifactKey: lastDetectedArtifact.artifactKey });
    }
    return;
  }
  const wsPreviewBtn = event.target.closest('[data-workspace-preview]');
  if (wsPreviewBtn && selectedId) {
    openLivePreview({ taskId: selectedId, entry: wsPreviewBtn.dataset.workspacePreview });
    return;
  }
  const toggleRawBtn = event.target.closest('[data-toggle-raw]');
  if (toggleRawBtn) {
    const key = toggleRawBtn.dataset.toggleRaw;
    const panel = toggleRawBtn.closest('.message-main')?.querySelector(`[data-raw-panel="${CSS.escape(key)}"]`);
    const nextOpen = !openDetails.has(key);
    if (nextOpen) openDetails.add(key);
    else openDetails.delete(key);
    toggleRawBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
    panel?.classList.toggle('hidden', !nextOpen);
    return;
  }
  const reconcileOverseerBtn = event.target.closest('[data-reconcile-overseer]');
  if (reconcileOverseerBtn && selectedData?.task) {
    void reviewInterruptedStepWithOverseer(reconcileOverseerBtn);
    return;
  }
  const reconcileBtn = event.target.closest('[data-reconcile-unknown]');
  if (reconcileBtn && selectedData?.task) {
    void reviewInterruptedStep(reconcileBtn);
    return;
  }
  const continueBtn = event.target.closest('[data-continue-output]');
  if (continueBtn && selectedData?.task) {
    const tid = continueBtn.dataset.continueOutput;
    continueBtn.disabled = true;
    toast('Continuing from where it stopped…');
    api(`/api/tasks/${encodeURIComponent(tid)}/message`, {
      method: 'POST',
      body: JSON.stringify({ message: 'Continue seamlessly from the exact character where you stopped without repeating anything.', messageId: crypto.randomUUID(), mode: 'queue' })
    }).then(() => refresh()).catch(err => {
      toast(err.message || 'Could not continue response.');
      continueBtn.disabled = false;
    });
    return;
  }
  const inlineCrown = event.target.closest('[data-inline-crown]');
  if (inlineCrown && selectedData?.task) {
    const inlineTaskId = selectedData.task.id;
    const winnerId = inlineCrown.dataset.inlineCrown;
    const raceId = inlineCrown.dataset.inlineRaceId || null;
    inlineCrown.disabled = true;
    api(`/api/tasks/${encodeURIComponent(inlineTaskId)}/race-crown`, {
      method: 'POST',
      body: JSON.stringify({ winnerId, raceId })
    }).then(res => {
      const lbl = providerById(winnerId)?.label || winnerId;
      const d = res.delta >= 0 ? `+${res.delta}` : String(res.delta);
      toast(`♛ Crowned ${lbl} (${d} Elo → ${res.eloAfter} · ${res.tier?.label || 'Ranked'})`);
      inlineCrown.textContent = `♛ Crowned (${d})`;
      window.G0DConclave?.loadLeaderboard?.();
      window.G0DConclave?.loadSnapshot?.(inlineTaskId);
      if (res.task && selectedData?.task?.id === inlineTaskId) selectedData.task = res.task;
    }).catch(err => {
      toast(err.message || 'Could not crown contender.');
      inlineCrown.disabled = false;
    });
    return;
  }
  const regenBtn = event.target.closest('[data-regenerate-last]');
  if (regenBtn && selectedData?.task) {
    const task = selectedData.task;
    if (task.workspaceKind !== 'conversation' || ACTIVE.has(task.status) || task.draining || isCrewBusy(task)) return;
    const lastFollowup = task.followups?.at(-1);
    const messageId = lastFollowup ? lastFollowup.id : 'objective';
    const message = lastFollowup ? lastFollowup.message : task.objective;
    regenBtn.disabled = true;
    toast('Regenerating response…');
    api(`/api/tasks/${encodeURIComponent(task.id)}/rewind`, {
      method: 'POST',
      body: JSON.stringify({ messageId, revision: task.conversationRevision || 0, message, regenerate: true })
    }).then(() => refresh()).catch(err => {
      toast(err.message || 'Could not regenerate response.');
      regenBtn.disabled = false;
    });
    return;
  }
  const inspectWorker = event.target.closest('[data-open-conclave]');
  if (inspectWorker) {
    window.G0DConclave?.open?.({ lens: 'stage', workerId: inspectWorker.dataset.inspectWorker });
    return;
  }
  if (event.target.closest('[data-open-privacy-settings]')) {
    openSettings('privacy');
    return;
  }
  const saveTurnSkillBtn = event.target.closest('[data-save-turn-skill]');
  if (saveTurnSkillBtn && selectedData?.task) {
    const msgEl = saveTurnSkillBtn.closest('.message-assistant');
    const copyEl = msgEl?.querySelector('.copy-response[data-copy-text], .copy-response[data-copy-key]');
    const msgText = copyEl?.dataset.copyText || (copyEl?.dataset.copyKey ? window.__copyTextStore?.get(copyEl.dataset.copyKey) : '') || msgEl?.querySelector('.message-body')?.innerText || '';
    const stripMd = s => String(s || '').replace(/^#+\s*/, '').replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim();
    const firstHeading = msgText.split('\n').map(stripMd).find(Boolean) || '';
    const taskTitleClean = stripMd(selectedData.task.title || '');
    const preferredSlug = (firstHeading.length <= 42 && !/^response from\b/i.test(firstHeading))
      ? firstHeading
      : (taskTitleClean || firstHeading || 'saved-playbook');
    saveTaskAsSkillAction(selectedData.task, '', {
      name: preferredSlug.slice(0, 36),
      description: (firstHeading && !/^response from\b/i.test(firstHeading) ? firstHeading : taskTitleClean || firstHeading).slice(0, 140),
      instructions: msgText.trim(),
    });
    return;
  }
  const cmdRerunBtn = event.target.closest('[data-cmd-rerun]');
  if (cmdRerunBtn) {
    const cmd = String(cmdRerunBtn.dataset.cmdRerun || '').trim();
    if (cmd) {
      chooseTab('timeline');
      const input = $('#composer-input');
      if (input) {
        input.value = `Re-run \`${cmd}\` and report the result.`;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        requestAnimationFrame(() => {
          input.focus();
          try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
        });
        toast('Command loaded into composer — press Enter to re-run.');
      }
    }
    return;
  }
  const cmdFixBtn = event.target.closest('[data-cmd-fix]');
  if (cmdFixBtn) {
    const cmd = String(cmdFixBtn.dataset.cmdFix || '').trim();
    const exitCode = String(cmdFixBtn.dataset.cmdExit || '?');
    const tail = String(cmdFixBtn.dataset.cmdOutput || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim();
    if (cmd) {
      chooseTab('timeline');
      const input = $('#composer-input');
      if (input) {
        input.value = `Fix the failing command \`${cmd}\` (exit ${exitCode})${tail ? `:\n\`\`\`\n${tail}\n\`\`\`` : '.'}`;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        requestAnimationFrame(() => {
          input.focus();
          try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
        });
        toast('Failing command loaded into composer — press Enter to fix.');
      }
    }
    return;
  }
  const expandThinkBtn = event.target.closest('[data-expand-thinking]');
  if (expandThinkBtn) {
    event.preventDefault();
    event.stopPropagation();
    const block = expandThinkBtn.closest('.thinking-block');
    if (block) {
      if (!block.open) block.open = true;
      const nextTall = !block.classList.contains('is-tall');
      block.classList.toggle('is-tall', nextTall);
      if (block.classList.contains('thinking-live')) {
        streamThinkingExpanded = true;
        streamThinkingTall = nextTall;
      }
      expandThinkBtn.setAttribute('aria-pressed', String(nextTall));
      expandThinkBtn.textContent = nextTall ? '⤡' : '⤢';
      expandThinkBtn.title = nextTall ? 'Restore thinking box height' : 'Expand thinking box height';
      expandThinkBtn.setAttribute('aria-label', nextTall ? 'Restore thinking box height' : 'Expand thinking box height');
      const body = block.querySelector('.thinking-body');
      if (body) {
        body.style.height = '';
        if (block.classList.contains('thinking-live') && streamThinkingPinned) {
          body.scrollTop = body.scrollHeight;
          requestAnimationFrame(() => { if (streamThinkingPinned) body.scrollTop = body.scrollHeight; });
        }
      }
    }
    return;
  }
  const followThinkBtn = event.target.closest('[data-thinking-follow]');
  if (followThinkBtn) {
    event.preventDefault();
    event.stopPropagation();
    streamThinkingPinned = true;
    followThinkBtn.classList.add('hidden');
    const pre = followThinkBtn.closest('.thinking-block')?.querySelector('.thinking-body');
    if (pre) pre.scrollTop = pre.scrollHeight;
    return;
  }
  const openLiveThinkBtn = event.target.closest('[data-open-live-thinking]');
  if (openLiveThinkBtn) {
    streamThinkingExpanded = true;
    streamThinkingTall = true;
    streamThinkingPinned = true;
    updateLiveStreamSlot();
    const liveDetails = $('.thinking-block.thinking-live');
    if (liveDetails) {
      liveDetails.open = true;
      liveDetails.classList.add('is-tall');
      const expBtn = liveDetails.querySelector('[data-expand-thinking]');
      if (expBtn) {
        expBtn.setAttribute('aria-pressed', 'true');
        expBtn.textContent = '⤡';
        expBtn.title = 'Restore thinking box height';
        expBtn.setAttribute('aria-label', 'Restore thinking box height');
      }
      liveDetails.querySelector('[data-thinking-follow]')?.classList.add('hidden');
      liveDetails.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const pre = liveDetails.querySelector('.thinking-body');
      if (pre) {
        pre.style.height = '';
        pre.scrollTop = pre.scrollHeight;
        requestAnimationFrame(() => { if (streamThinkingPinned) pre.scrollTop = pre.scrollHeight; });
      }
    }
    return;
  }
  const mermaidTabBtn = event.target.closest('[data-mermaid-tab]');
  if (mermaidTabBtn) {
    const blockEl = mermaidTabBtn.closest('.mermaid-inline-block');
    const mode = mermaidTabBtn.dataset.mermaidTab === 'source' ? 'source' : 'diagram';
    if (blockEl) {
      blockEl.dataset.mermaidMode = mode;
      blockEl.querySelectorAll('[data-mermaid-tab]').forEach(btn => {
        const active = btn.dataset.mermaidTab === mode;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      const canvasEl = blockEl.querySelector('.mermaid-inline-canvas');
      const preEl = blockEl.querySelector('pre.message-code');
      canvasEl?.classList.toggle('hidden', mode !== 'diagram');
      preEl?.classList.toggle('hidden', mode !== 'source');
    }
    return;
  }
  const planCommentBtn = event.target.closest('[data-plan-comment]');
  if (planCommentBtn) {
    const snippet = String(planCommentBtn.dataset.planComment || '').trim();
    const input = $('#composer-input');
    if (input && snippet) {
      const prefix = `Regarding plan step "${snippet}": `;
      const existing = input.value.trim();
      input.value = existing ? `${existing}\n${prefix}` : prefix;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
      toast('Added plan note to composer — refine or approve when ready.');
    }
    return;
  }
  const previewCodeBtn = event.target.closest('[data-preview-code]');
  if (previewCodeBtn) {
    const blockEl = previewCodeBtn.closest('.message-code-block');
    const msgEl = previewCodeBtn.closest('.message-assistant');
    const codeEl = blockEl?.querySelector('pre code');
    if (codeEl) {
      const sourceText = String(codeEl.textContent || '');
      if (!sourceText.trim()) {
        toast('Nothing to preview — code block is empty.');
        return;
      }
      const lang = (previewCodeBtn.dataset.previewLang || 'html').toLowerCase();
      if (lang === 'mermaid') {
        const svg = typeof window.renderMermaidToSvg === 'function' ? window.renderMermaidToSvg(sourceText) : null;
        if (!svg) {
          toast('Could not render Mermaid diagram — check diagram syntax.');
          return;
        }
        openLivePreview({ html: svg, files: { 'diagram.mmd': sourceText, 'diagram.svg': svg }, entry: 'diagram.svg', title: 'Mermaid Diagram', auto: false });
        return;
      }
      const copyEl = msgEl?.querySelector('.copy-response[data-copy-text], .copy-response[data-copy-key]');
      const rawMsgText = copyEl?.dataset.copyText || (copyEl?.dataset.copyKey ? window.__copyTextStore?.get(copyEl.dataset.copyKey) : '') || '';
      const bundle = lang === 'svg'
        ? { html: codeEl.textContent, files: { 'preview.svg': codeEl.textContent }, entry: 'preview.svg', title: 'preview.svg' }
        : (rawMsgText ? extractArtifactBundle(rawMsgText) : null) || (msgEl ? extractBundleFromMessageElement(msgEl, blockEl) : null);
      if (bundle) {
        openLivePreview({ html: bundle.html, files: bundle.files, entry: bundle.entry, title: bundle.title, auto: false });
      } else {
        openLivePreview({ html: codeEl.textContent, title: lang === 'svg' ? 'preview.svg' : 'preview.html', auto: false });
      }
    }
    return;
  }
  const previewBtn = event.target.closest('[data-preview-content]');
  if (previewBtn) {
    try {
      const html = decodeURIComponent(escape(atob(previewBtn.dataset.previewContent)));
      const fileTitle = previewBtn.closest('.file-card')?.querySelector('.file-card-path')?.textContent?.trim() || 'preview.html';
      openLivePreview({ html, title: fileTitle });
    } catch { toast('Preview failed.'); }
    return;
  }
  const review = event.target.closest('[data-review-task]');
  if (review && (review.dataset.reviewTask !== selectedId || selectedData?.task?.id !== selectedId)) return;
  if (event.target.closest('[data-source-preview]')) { openSourceReview(); return; }
  const undoSource = event.target.closest('[data-source-undo]');
  if (undoSource) { openSourceReview('undo', undoSource.dataset.sourceUndo); return; }
  const inspectSource = event.target.closest('[data-source-inspect]');
  if (inspectSource) { inspectSourceApplication(inspectSource.dataset.sourceInspect); return; }
  const removeMessage = event.target.closest('[data-remove-message]');
  if (removeMessage && selectedId) {
    const taskId = selectedId;
    removeMessage.disabled = true;
    api(`/api/tasks/${encodeURIComponent(taskId)}/message`, { method: 'DELETE', body: JSON.stringify({ messageId: removeMessage.dataset.removeMessage }) })
      .then(() => refresh()).catch(error => { toast(error.message); removeMessage.disabled = false; });
    return;
  }
  const close = event.target.closest('[data-close]');
  if (close) { document.getElementById(close.dataset.close)?.close(); return; }
  const menuTrigger = event.target.closest('[data-task-menu-trigger]');
  if (menuTrigger) {
    event.stopPropagation();
    openTaskRowMenu(menuTrigger.closest('.task-item-row'));
    return;
  }
  const taskButton = event.target.closest('[data-select-task]');
  if (taskButton) { selectTask(taskButton.dataset.selectTask); return; }
  const starter = event.target.closest('[data-starter-prompt]');
  if (starter) {
    const input = $('#composer-input');
    if (input) { input.value = starter.dataset.starterPrompt; input.focus(); resizeComposer(); renderComposer(); }
    return;
  }
  const fixture = event.target.closest('[data-create-fixture]');
  if (fixture) { if ($('#settings-dialog')?.open) $('#settings-dialog').close(); openCreate(fixture.dataset.createFixture); return; }
  const source = event.target.closest('[data-create-source]');
  if (source) { setCreateSource(source.dataset.createSource); return; }
  const connection = event.target.closest('[data-connection-task]');
  if (connection) {
    if (connection.dataset.connectionTask !== selectedId || selectedData?.task?.id !== selectedId) return;
    if (event.target.closest('[data-model-settings]')) { void openSettings('models'); return; }
  }
  if (review && event.target.closest('[data-run-checks]')) { void runSavedChecks(selectedData.task); return; }
  if (event.target.closest('[data-review-checks]')) { chooseTab('checks'); return; }
  const action = event.target.closest('[data-action]');
  if (action) {
    if (review && (!needsOwnerReview(selectedData.task) || selectedData.task.sourceBusy || sourceActionBusy || selectedData.task.draining)) return;
    taskAction(action.dataset.action);
    return;
  }
  const tab = event.target.closest('[data-tab]');
  if (tab) { chooseTab(tab.dataset.tab); return; }
  if (event.target.closest('[data-mobile-inspector]')) setInspector(true, true);
});

async function reviewInterruptedStep(button) {
  const { reconcileUnknown: id, operation: operationId, resolution } = button.dataset;
  const isBulk = !operationId;
  const unresolvedOps = (selectedData?.operations || []).filter(op => !['succeeded', 'failed'].includes(op.status));
  const step = isBulk ? null : unresolvedOps.find(op => op.id === operationId);
  if ((!isBulk && !step) || (isBulk && !unresolvedOps.length) || id !== selectedId || pendingStepReviews.has(id) || !$('#confirm-dialog')) return;
  const bulkCount = unresolvedOps.length;
  const target = step ? interruptedStepTarget(step) : '';
  const ok = await confirmModal(isBulk
    ? {
        title: `Mark all ${bulkCount} interrupted steps as ${resolution}?`,
        message: unresolvedOps.map(op => [op.name, interruptedStepTarget(op)].filter(Boolean).join(' · ')).join('\n')
          + '\n\nCheck each result first. This records your decision without rerunning anything. The agent stays paused.',
        confirmLabel: `Mark all ${resolution}`,
      }
    : {
        title: `Mark this step as ${resolution}?`,
        message: `${step.name} ${target}\nCheck the actual result first. This records your decision without rerunning anything. The agent stays paused.`,
        confirmLabel: `Mark ${resolution}`,
      });
  if (!ok || selectedId !== id || button.disabled || pendingStepReviews.has(id)) return;
  const setBusy = busy => {
    if (busy) pendingStepReviews.add(id);
    else pendingStepReviews.delete(id);
    for (const choice of document.querySelectorAll('[data-reconcile-unknown], [data-reconcile-overseer]')) {
      if ((choice.dataset.reconcileUnknown || choice.dataset.reconcileOverseer) === id) choice.disabled = busy;
    }
  };
  setBusy(true);
  try {
    const payload = isBulk ? { operationIds: unresolvedOps.map(op => op.id), resolution, resume: false } : { operationId, resolution, resume: false };
    const res = await api(`/api/tasks/${encodeURIComponent(id)}/reconcile`, {
      method: 'POST', body: JSON.stringify(payload),
    });
    const count = Number(res?.resolvedCount) || (isBulk ? bulkCount : 1);
    toast(isBulk ? `${count} steps marked ${resolution} — click Resume to continue.` : `Step marked ${resolution} — click Resume to continue.`);
    if (selectedId === id) await selectTask(id);
  } catch (error) {
    toast(error.message);
    if (error.code === 'REVIEW_STALE' && selectedId === id) await selectTask(id);
  } finally { setBusy(false); }
}

async function reviewInterruptedStepWithOverseer(button) {
  const { reconcileOverseer: id, operation: operationId } = button.dataset;
  if (!id || !operationId || id !== selectedId || pendingStepReviews.has(id)) return;
  const originalLabel = button.textContent;
  const setBusy = busy => {
    if (busy) pendingStepReviews.add(id);
    else pendingStepReviews.delete(id);
    for (const choice of document.querySelectorAll('[data-reconcile-unknown], [data-reconcile-overseer]')) {
      if ((choice.dataset.reconcileUnknown || choice.dataset.reconcileOverseer) === id) choice.disabled = busy;
    }
    button.textContent = busy ? '✦ Overseer reviewing…' : originalLabel;
  };
  setBusy(true);
  try {
    const res = await api(`/api/tasks/${encodeURIComponent(id)}/reconcile`, {
      method: 'POST',
      body: JSON.stringify({ operationId, overseer: true, resume: true }),
    });
    if (res?.ok) {
      toast(`Overseer marked ${res.resolution}${res.reason ? ` (${res.reason})` : ''}${res.resumed ? ' — resuming.' : '.'}`);
    } else {
      toast(res?.reason || 'Overseer could not confirm this step; please choose manually.');
    }
    if (selectedId === id) await selectTask(id);
  } catch (error) {
    toast(error.message);
  } finally {
    setBusy(false);
  }
}

async function runSavedChecks(task) {
  if (actionBusy || sourceActionBusy || !needsOwnerReview(task) || !task.checks?.length
      || task.checksContractVersion !== (task.contractVersion || 1) || !$('#confirm-dialog')) return;
  const commands = task.checks.map(c => c.command);
  const expectedSnapshotHash = selectedData?.snapshotHash;
  const shell = commands.some(command => !VerificationUI.isFile(command));
  const ok = await confirmModal({
    title: 'Run saved checks?',
    message: [shell ? 'Commands may change workspace files.' : 'File checks are read-only.',
      'The agent stays idle. Nothing is accepted or applied.', ...commands].join('\n'),
    confirmLabel: 'Run checks',
  });
  const current = selectedData?.task;
  if (!ok || selectedId !== task.id || current?.id !== task.id || current.epoch !== task.epoch
      || !needsOwnerReview(current) || current.draining || current.sourceBusy || sourceActionBusy) return;
  await taskAction('run-checks', { expectedEpoch: task.epoch, expectedSnapshotHash, commands });
}

$('#source-review-confirm').addEventListener('click', confirmSourceReview);
$('#source-review-files').addEventListener('change', event => {
  const input = event.target.closest('[data-source-file]'), review = sourceReview;
  if (!input || review?.mode !== 'apply' || !review.files || sourceActionBusy || review.failed) return;
  const file = review.files[Number(input.dataset.sourceFile)];
  if (file && !file.conflict) { if (input.checked) review.selected.add(file.path); else review.selected.delete(file.path); }
  updateSourceSelection();
});
$('#source-select-all').addEventListener('click', () => {
  if (!sourceReview?.selected || sourceActionBusy || sourceReview.failed) return;
  sourceReview.selected = new Set(sourceReview.files.filter(file => !file.conflict).map(file => file.path)); updateSourceSelection();
});
$('#source-select-none').addEventListener('click', () => {
  if (!sourceReview?.selected || sourceActionBusy || sourceReview.failed) return;
  sourceReview.selected.clear(); updateSourceSelection();
});
$('#source-review-dialog').addEventListener('close', () => { sourceReview = null; });
$('#crew-review-confirm').addEventListener('click', confirmCrewReview);
$('#crew-review-dialog').addEventListener('close', () => { crewReview = null; ($('[data-crew-review]') || $('#crew-details > summary'))?.focus({ preventScroll: true }); });

$('#command-open')?.addEventListener('click', openCommands);
$('#header-command-open')?.addEventListener('click', openCommands);
function toggleConclave() {
  dismissDrawers();
  window.G0DConclave?.toggle({ lens: 'stage', focus: true });
}
$('#conclave-toggle-btn')?.addEventListener('click', toggleConclave);
$('#conclave-sidebar-btn')?.addEventListener('click', toggleConclave);
$('#browser-toggle-btn')?.addEventListener('click', () => window.G0DBrowserLive?.toggle());
$('#command-palette-dialog')?.addEventListener('close', () => { if (commandReturnFocus?.isConnected && !commandReturnFocus.closest('[inert]')) commandReturnFocus.focus({ preventScroll: true }); });
$('#palette-input')?.addEventListener('input', () => { findMessages($('#palette-input').value); commandIndex = 0; renderCommands(); });
$('#palette-input')?.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    commandIndex = event.key === 'Home' ? 0 : event.key === 'End' ? commandItems.length - 1 : Math.max(0, Math.min(commandItems.length - 1, commandIndex + (event.key === 'ArrowDown' ? 1 : -1)));
    renderCommands(); $(`#command-option-${commandIndex}`)?.scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter') {
    event.preventDefault();
    event.stopPropagation();
    runCommand(commandIndex >= 0 && commandIndex < commandItems.length ? commandIndex : 0);
  }
});
$('#command-palette-dialog')?.addEventListener('keydown', event => {
  if (event.isComposing || event.target === $('#palette-input')) return;
  if (event.key === 'Enter' && commandItems.length) {
    const opt = event.target?.closest?.('[data-command-index]');
    if (!opt) return;
    event.preventDefault();
    event.stopPropagation();
    runCommand(Number(opt.dataset.commandIndex));
  }
});
$('#panel-changes').addEventListener('submit', event => {
  if (event.target.id === 'changes-commit-form') {
    event.preventDefault();
    if (selectedData?.task) commitWorkspaceAction(selectedData.task, $('#changes-commit-message')?.value || '');
  }
});
$('#panel-changes').addEventListener('keydown', event => {
  if (event.key === 'Escape' && event.target.id === 'changes-commit-message') {
    event.preventDefault();
    event.stopPropagation();
    commitFormOpen = false;
    changesSignature = '';
    if (selectedData) renderChanges(selectedData.diff || []);
  }
});
$('#panel-changes').addEventListener('change', event => { if (event.target.id === 'change-file') { changeSelections.set(selectedId, event.target.value); renderChanges(selectedData?.diff || []); $('#change-file')?.focus({ preventScroll: true }); } });
$('#panel-changes').addEventListener('submit', event => {
  const form = event.target.closest('[data-diff-comment-form]');
  if (!form) return;
  event.preventDefault();
  const note = form.querySelector('.diff-comment-input')?.value?.trim();
  if (!note) return;
  const target = diffCommentTarget;
  const end = Number(form.elements.end.value);
  const file = selectedData?.diff?.find(f => f.path === target?.path);
  const content = target?.side === 'old' ? file?.before : file?.after;
  if (!target || !Number.isInteger(end) || end < target.line || end > (content?.split('\n').length || 0)) return toast('Choose a line in this version of the file.');
  codingPane.attach(target, note, end);
  diffCommentTarget = null;
  changesSignature = '';
  if (selectedData) renderChanges(selectedData.diff || []);

});
document.addEventListener('click', event => {
  const splitBtn = event.target.closest('[data-split-view]');
  if (splitBtn) {
    const files = selectedData?.files || [];
    const current = fileSelections.get(selectedId);
    const other = files.find(f => f.path !== current);
    if (other) { splitPaneFile = other.path; renderFilePreview(); }
    return;
  }
  const closeSplit = event.target.closest('[data-close-split]');
  if (closeSplit) { splitPaneFile = null; renderFilePreview(); return; }
  const diffModeBtn = event.target.closest('[data-diff-view-mode]');
  if (diffModeBtn) {
    const mode = diffModeBtn.dataset.diffViewMode;
    if (mode === 'unified' || mode === 'split') {
      diffViewMode = mode;
      try { localStorage.setItem('g0dc0d3.diffViewMode', mode); } catch {}
      changesSignature = '';
      if (selectedData) renderChanges(selectedData.diff || []);
    }
    return;
  }
  const diffCommentBtn = event.target.closest('[data-diff-comment]');
  if (diffCommentBtn) {
    diffCommentTarget = {
      hash: selectedData?.snapshotHash,
      path: diffCommentBtn.dataset.commentPath,
      line: Number(diffCommentBtn.dataset.commentLine) || 1,
      side: diffCommentBtn.dataset.commentSide || 'new',
    };
    changesSignature = '';
    if (selectedData) renderChanges(selectedData.diff || []);
    setTimeout(() => $('.diff-comment-input')?.focus(), 0);
    return;
  }
  if (event.target.closest('[data-diff-comment-cancel]')) {
    diffCommentTarget = null;
    changesSignature = '';
    if (selectedData) renderChanges(selectedData.diff || []);
    return;
  }
  const diffItem = event.target.closest('[data-select-diff]');
  if (diffItem) { changeSelections.set(selectedId, diffItem.dataset.selectDiff); renderChanges(selectedData?.diff || []); return; }
  const viewChange = event.target.closest('[data-view-change]');
  if (viewChange) { changeSelections.set(selectedId, viewChange.dataset.viewChange); $$('.workspace-tab').find(tab => tab.dataset.tab === 'changes')?.click(); return; }
  const copyBtn = event.target.closest('[data-copy-text], [data-copy-key]');
  if (copyBtn) {
    if (!copyBtn.dataset.origHtml) copyBtn.dataset.origHtml = copyBtn.innerHTML;
    const isIconOnly = Boolean(copyBtn.querySelector('svg')) && !copyBtn.textContent.trim();
    const copyVal = copyBtn.dataset.copyText ?? window.__copyTextStore?.get(copyBtn.dataset.copyKey) ?? '';
    navigator.clipboard.writeText(copyVal).then(() => {
      copyBtn.classList.add('copied');
      if (isIconOnly) {
        copyBtn.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 10l3 3 7-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      } else {
        copyBtn.textContent = 'Copied ✓';
      }
      setTimeout(() => {
        copyBtn.classList.remove('copied');
        copyBtn.innerHTML = copyBtn.dataset.origHtml || 'Copy';
      }, 1500);
    }).catch(() => {});
    return;
  }
  const hunkBtn = event.target.closest('[data-hunk-action]');
  if (hunkBtn && selectedId && selectedData?.diff) {
    const filePath = hunkBtn.dataset.hunkPath;
    const hunkIndex = parseInt(hunkBtn.dataset.hunkIndex, 10);
    const action = hunkBtn.dataset.hunkAction;
    if (action === 'accept') {
      const hunkEl = hunkBtn.closest('.diff-hunk');
      const rKey = reviewKey(filePath, hunkIndex);
      const reviewed = hunkEl?.classList.toggle('is-reviewed');
      if (reviewed) reviewedHunks.add(rKey);
      else reviewedHunks.delete(rKey);
      hunkBtn.setAttribute('aria-pressed', String(Boolean(reviewed)));
      toast(reviewed ? 'Hunk marked reviewed.' : 'Hunk review mark cleared.');
      return;
    }
    const entry = selectedData.diff.find(d => d.path === filePath);
    if (!entry || entry.before == null || entry.after == null) {
      toast('Hunk-level reject is only available for modified files.');
      return;
    }
    const newContent = reconstructFileWithHunkAction(entry.before, entry.after, hunkIndex, action);
    if (newContent == null) return;
    const taskId = selectedId;
    hunkBtn.disabled = true;
    api(`/api/tasks/${encodeURIComponent(taskId)}/hunk`, {
      // The text below is built from the version on screen. The hash lets the app refuse when the file has changed since.
      method: 'POST', body: JSON.stringify({ path: filePath, content: newContent, expectedHash: selectedData.files?.find(f => f.path === filePath)?.sha256 })
    }).then(result => {
      if (result.diff && selectedId === taskId && selectedData) { selectedData.diff = result.diff; const file = selectedData.files?.find(f => f.path === filePath); if (file && result.sha256) Object.assign(file, { sha256: result.sha256, content: newContent }); changesSignature = ''; renderChanges(result.diff); }
    }).catch(err => {
      toast(err.message || 'Hunk edit failed');
      if (selectedId === taskId && selectedData?.task) { selectedData.task = { ...selectedData.task, version: -1 }; refresh(); }
    })
    .finally(() => { hunkBtn.disabled = false; });
    return;
  }
}, true);
let fileFilterTimer = null;
$('#panel-files').addEventListener('input',event=>{if(event.target.id==='file-filter'){fileQueries.set(selectedId,event.target.value);if(fileFilterTimer)clearTimeout(fileFilterTimer);fileFilterTimer=setTimeout(()=>{fileFilterTimer=null;renderFileTree();},80);}});
let composerAttachments = [];
let composerFileAttachments = [];
// Files that wait in other chats. In memory only, for the last few chats.
const stashedAttachments = new Map();
let attachmentReads = 0;
let videoPreparation = null;

function safeTextPrefix(text, length) {
  const last = text.charCodeAt(length - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

function addComposerDocument(name, text, meta, excerpt = false) {
  const limit = state.attachmentLimits.messageChars;
  if (composerFileAttachments.length >= state.attachmentLimits.documents) {
    toast(`Up to ${state.attachmentLimits.documents} documents per message.`);
    return false;
  }
  excerpt ||= text.length > limit;
  const content = safeTextPrefix(text, limit).replace(/<\/attached_file>/gi, '<\\/attached_file>');
  composerFileAttachments.push({ name: name.slice(0, 120), content, meta: meta + (excerpt ? ' · excerpt' : ''), excerpt });
  return true;
}

function clipTypeFor(file, limits) {
  const ext = file.name?.includes('.') ? file.name.split('.').pop().toLowerCase() : '';
  if (Object.hasOwn(limits.clipTypes, ext)) return limits.clipTypes[ext];
  return Object.values(limits.clipTypes).includes(file.type) ? file.type : '';
}
function readMediaFile(file, mediaType) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: (file.name || 'attachment').slice(0,120), mediaType, dataUrl: String(reader.result) });
    reader.onerror = () => reject(new Error('Could not read ' + file.name));
    reader.readAsDataURL(file.slice(0, file.size, mediaType));
  });
}
async function compressVideo(file, mediaType) {
  if (videoPreparation) throw new Error('Wait for the current video to finish first.');
  const controller = new AbortController();
  videoPreparation = controller;
  updateAttachmentNotice();
  try {
    const { dataUrl, bytes } = await api('/api/attachments/video', {
      method: 'POST', headers: { 'Content-Type': mediaType }, body: file, signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    const name = file.name.replace(/\.[^.]+$/, '').slice(0, 100) + '.compressed.mp4';
    return { name, mediaType: 'video/mp4', dataUrl, compressedMB: (bytes / 1024 ** 2).toFixed(1) };
  } finally {
    videoPreparation = null;
    updateAttachmentNotice();
  }
}
function clipRequirements() {
  return [...new Set(composerAttachments.flatMap(a => a.mediaType.startsWith('video/') ? ['Video'] : a.mediaType.startsWith('audio/') ? ['Audio'] : []))];
}
function clipIssue(task, needs) {
  if (!needs.length) return '';
  if (task ? task.answerRace : RecoveryUI.preferences().answerRace) return 'Turn off Conclave Race and choose one model for audio or video.';
  const id = task?.pendingProviders?.[0] || task?.providerId || newConversationProviders()[0];
  const model = providerById(id);
  if (model && needs.every(label => modelMediaLabels(model).includes(label)) && !modelEligibilityReason(model, task)) return '';
  return 'Choose a Venice model labeled ' + needs.join(' and ') + ' to send this file.';
}
function updateAttachmentNotice(issue = null) {
  const note = $('#composer-attachment-notice');
  if (!note) return;
  const files = composerFileAttachments;
  const plan = files.length ? planFileAttachments($('#composer-input').value.trim() || 'Please analyze the attached file(s).') : [];
  const partial = plan.filter(b => b.file.excerpt || b.length < b.file.content.length).length;
  const hint = partial ? `${partial} of ${files.length} documents excerpted. Open a project for full-file access.` :
    plan.some(b => b.length > 25000) || files.length > 1 ? 'Large files may be excerpted to fit the model’s context.' : '';
  const needs = clipRequirements();
  const compressed = composerAttachments.some(a => a.compressedMB);
  const quality = compressed ? 'Large videos will be sent as compressed copies. Quality may be lower.' : 'Original media will be sent to the selected model.';
  const mediaHint = needs.length ? (issue ?? clipIssue(selectedId ? selectedData?.task : null, needs)) || quality : '';
  if (videoPreparation) {
    if (!note.querySelector('button')) {
      note.textContent = 'Compressing video on this device… ';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'text-button';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => videoPreparation?.abort());
      note.append(cancel);
    }
  } else {
    const text = attachmentReads ? 'Preparing attachments…' : [mediaHint, hint].filter(Boolean).join(' ');
    if (note.textContent !== text) note.textContent = text;
  }
  note.classList.toggle('hidden', !note.textContent);
}

function clearComposerAttachments() {
  videoPreparation?.abort();
  composerAttachments = [];
  composerFileAttachments = [];
  renderComposerAttachments();
}

function switchComposerAttachments(from, to) {
  videoPreparation?.abort();
  stashedAttachments.delete(from);
  if (from && (composerAttachments.length || composerFileAttachments.length)) stashedAttachments.set(from, { media: composerAttachments, files: composerFileAttachments });
  while (stashedAttachments.size > 4) stashedAttachments.delete(stashedAttachments.keys().next().value);
  const waiting = stashedAttachments.get(to);
  stashedAttachments.delete(to);
  composerAttachments = waiting?.media || [];
  composerFileAttachments = waiting?.files || [];
  renderComposerAttachments();
}

/** The message with these files has been sent. */
function sentComposerAttachments(key) {
  if (composerScope === key) clearComposerAttachments();
  else stashedAttachments.delete(key);
}

function renderComposerAttachments() {
  const tray = $('#composer-attachments');
  if (!tray) return;
  const total = composerAttachments.length + composerFileAttachments.length;
  updateAttachmentNotice();
  tray.classList.toggle('hidden', !total);
  if (!total) { tray.textContent = ''; renderComposer(); return; }
  const imgChips = composerAttachments.map((att, idx) =>
    `<span class="attachment-chip" role="listitem">${att.mediaType.startsWith('image/') ? `<img class="attachment-thumb" src="${escapeHTML(att.dataUrl)}" alt="${escapeHTML(att.name)}">` : `<span class="attachment-file-size">${att.compressedMB ? 'Compressed · ' + escapeHTML(att.compressedMB) + ' MB' : att.mediaType.startsWith('audio/') ? 'Audio' : 'Video'}</span>`}<span class="attachment-name">${escapeHTML(att.name)}</span><button type="button" class="icon-button attachment-remove" data-remove-attachment="${idx}" aria-label="Remove ${escapeHTML(att.name)}">×</button></span>`
  );
  const fileChips = composerFileAttachments.map((f, idx) =>
    `<span class="attachment-chip attachment-file-chip" role="listitem"><span class="attachment-file-icon" aria-hidden="true">▤</span><span class="attachment-name" title="${escapeHTML(f.name)}">${escapeHTML(f.name)}</span><span class="attachment-file-size">${escapeHTML(f.meta || '')}</span><button type="button" class="icon-button attachment-remove" data-remove-file-attachment="${idx}" aria-label="Remove ${escapeHTML(f.name)}">×</button></span>`
  );
  tray.innerHTML = [...imgChips, ...fileChips].join('');
  renderComposer();
}

async function encodeImageAttachment(file) {
  const allowed = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const mediaType = allowed.has(file.type) ? file.type : 'image/png';
  if (mediaType === 'image/gif' && file.size <= 2 * 1024 * 1024) {
    return readMediaFile(file, mediaType);
  }
  // Avoid creating a second, base64 copy of a large source image.
  const url = URL.createObjectURL(file);
  const img = new Image();
  try {
    img.src = url;
    await img.decode();
  } finally { URL.revokeObjectURL(url); }
  const maxDim = 1600;
  const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(img, 0, 0, w, h);
  const outType = mediaType === 'image/png' ? 'image/png' : 'image/jpeg';
  let dataUrl = canvas.toDataURL(outType, 0.88);
  if (dataUrl.length > 3.5 * 1024 * 1024) dataUrl = canvas.toDataURL('image/jpeg', 0.78);
  const finalType = dataUrl.startsWith('data:image/jpeg') ? 'image/jpeg' : outType;
  return { name: (file.name || `screenshot.${finalType === 'image/png' ? 'png' : 'jpg'}`).slice(0, 120), mediaType: finalType, dataUrl };
}

async function addComposerFiles(fileList, sourceLabel = '') {
  const files = [...(fileList || [])].filter(Boolean);
  if (!files.length) return 0;
  const limits = state.attachmentLimits;
  if (!limits) { toast('Wait for the workspace to finish loading.'); return 0; }
  const scope = composerScope, version = selectionVersion;
  const current = () => composerScope === scope && selectionVersion === version;
  let added = 0;
  attachmentReads++;
  updateAttachmentNotice();
  renderComposer();
  try {
    for (const file of files) {
      if (!current()) break;
      const image = /^image\/(png|jpeg|webp|gif)$/i.test(file.type);
      const pdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
      const clip = image || pdf ? '' : clipTypeFor(file, limits);
      if (clip && !file.size) { toast(file.name + ' is empty.'); continue; }
      if (!image && !pdf && !clip && (/^(video|audio)\//.test(file.type) || /\.(?:avi|mkv|wmv|m4v|opus|wma|docx?|xlsx?|pptx?|zip|rar|7z|gz)$/i.test(file.name))) {
        toast(file.name + ' is unsupported. Try MP4, MP3, PDF or plain text.');
        continue;
      }
      const video = clip.startsWith('video/');
      const maxMB = video ? limits.videoMB : clip ? limits.clipMB : image || pdf ? limits.mediaMB : limits.textMB;
      if (file.size > maxMB * 1024 * 1024) { toast(video ? 'Choose a video up to 1 GB.' : `${file.name} exceeds the ${maxMB} MB limit.`); continue; }
      if ((image || clip) ? composerAttachments.length >= limits.images : composerFileAttachments.length >= limits.documents) {
        toast(image || clip ? `Up to ${limits.images} media files per message.` : `Up to ${limits.documents} documents per message.`);
        continue;
      }
      try {
        if (image || clip) {
          const encoded = video && file.size > limits.clipMB * 1024 ** 2
            ? await compressVideo(file, clip)
            : clip ? await readMediaFile(file, clip) : await encodeImageAttachment(file);
          if (!current()) break;
          if (video && composerAttachments.filter(a => a.mediaType.startsWith('video/')).length >= limits.videos) {
            toast(`Up to ${limits.videos} videos per message.`);
            continue;
          }
          const bytes = [...composerAttachments, encoded].reduce((sum, item) => sum + item.dataUrl.length -
            (item.mediaType.startsWith('image/') ? 0 : item.dataUrl.indexOf(',') + 1), 0);
          if (composerAttachments.length >= limits.images || (!clip && encoded.dataUrl.length > limits.imageMB * 1024 * 1024) || bytes > limits.totalImageMB * 1024 * 1024) {
            toast(`${file.name} won’t fit. Remove a file or reduce its size.`);
            continue;
          }
          composerAttachments.push(encoded);
        } else if (pdf) {
          const res = await api('/api/attachments/extract', { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: file });
          if (!current()) break;
          const text = res.text || '[No extractable text found in PDF. Attach page images for vision analysis.]';
          if (!addComposerDocument(file.name, text, `${res.pages || 1}p · ${text.length.toLocaleString()} chars`, res.truncated)) continue;
        } else {
          // Read only a bounded prefix, even for gigabyte-scale logs.
          const prefix = file.slice(0, limits.messageChars * 4);
          const text = await prefix.text();
          if (!current()) break;
          if (text.includes('\u0000')) { toast(`${file.name} appears to be an unsupported binary file.`); continue; }
          const size = file.size >= 1024 ** 3 ? (file.size / 1024 ** 3).toFixed(1) + ' GB' : file.size >= 1024 * 1024 ? `${(file.size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(0.1, file.size / 1024).toFixed(1)} KB`;
          if (!addComposerDocument(file.name || 'file.txt', text, size, file.size > prefix.size)) continue;
        }
        added++;
      } catch (error) {
        if (error.name === 'AbortError') break;
        if (current()) toast(error.message || `Could not attach ${file.name}.`);
      }
    }
  } finally {
    attachmentReads--;
    renderComposerAttachments();
  }
  if (current() && added === files.length && sourceLabel) toast(`Attached ${added} ${sourceLabel}file${added === 1 ? '' : 's'}.`);
  return added;
}

$('#composer-attach-image')?.addEventListener('click', () => $('#composer-image-input')?.click());
$('#composer-image-input')?.addEventListener('change', event => {
  addComposerFiles(event.target.files);
  event.target.value = '';
});
$('#composer-attachments')?.addEventListener('click', event => {
  const rm = event.target.closest('[data-remove-attachment]');
  if (rm) {
    const idx = Number(rm.dataset.removeAttachment);
    if (Number.isInteger(idx) && idx >= 0 && idx < composerAttachments.length) {
      composerAttachments.splice(idx, 1);
      renderComposerAttachments();
    }
    return;
  }
  const rmFile = event.target.closest('[data-remove-file-attachment]');
  if (rmFile) {
    const idx = Number(rmFile.dataset.removeFileAttachment);
    if (Number.isInteger(idx) && idx >= 0 && idx < composerFileAttachments.length) {
      composerFileAttachments.splice(idx, 1);
      renderComposerAttachments();
    }
  }
});
$('#composer-input')?.addEventListener('paste', event => {
  const items = [...(event.clipboardData?.items || [])];
  const files = items.filter(it => it.kind === 'file').map(it => it.getAsFile()).filter(Boolean);
  if (files.length) {
    event.preventDefault();
    addComposerFiles(files, 'pasted ');
    return;
  }
  const pasted = event.clipboardData?.getData('text/plain') || '';
  if (!pasted) return;
  if (pasted.length > 4000 || pasted.split(/\r?\n/, 80).length >= 80) {
    if (!state.attachmentLimits) return;
    event.preventDefault();
    const maxPasteIdx = composerFileAttachments.reduce((max, f) => {
      const m = /^pasted-(\d+)\.txt$/i.exec(f.name || '');
      return m ? Math.max(max, Number(m[1])) : max;
    }, 0);
    if (addComposerDocument(`pasted-${maxPasteIdx + 1}.txt`, pasted, `${pasted.length.toLocaleString()} chars`)) {
      renderComposerAttachments();
      toast('Attached long paste.');
    }
  }
});
$('#panel-timeline')?.addEventListener('toggle', event => {
  const details = event.target;
  if (!(details instanceof HTMLDetailsElement) || !details.open) return;
  const lazyKey = details.dataset.lazyFileDisclosure;
  if (!lazyKey) return;
  const fullText = window.__lazyFileBodies?.get(lazyKey);
  if (typeof fullText !== 'string') return;
  const pre = details.querySelector('pre.message-file-body');
  if (pre && !pre.textContent) {
    pre.textContent = fullText;
    return;
  }
  const div = details.querySelector('div.message-full');
  if (div && !div.innerHTML) {
    div.innerHTML = formatMessageBody(fullText);
  }
}, true);
$('#composer-form')?.addEventListener('dragover', event => {
  if ([...(event.dataTransfer?.types || [])].includes('Files')) {
    event.preventDefault();
    $('#composer-form').classList.add('is-drop-target');
  }
});
$('#composer-form')?.addEventListener('dragleave', event => {
  if (!event.currentTarget.contains(event.relatedTarget)) {
    $('#composer-form').classList.remove('is-drop-target');
  }
});
$('#composer-form')?.addEventListener('drop', event => {
  $('#composer-form').classList.remove('is-drop-target', 'is-folder-drop-target');
  const files = [...(event.dataTransfer?.files || [])];
  if (files.length) {
    event.preventDefault();
    addComposerFiles(files, 'dropped ');
    return;
  }
  const uriRaw = (event.dataTransfer?.getData('text/uri-list') || event.dataTransfer?.getData('text/plain') || '').trim();
  if (uriRaw) {
    const firstLine = uriRaw.split(/\r?\n/).find(l => l && !l.startsWith('#')) || '';
    const candidate = firstLine.startsWith('file://') ? decodeURIComponent(firstLine.replace(/^file:\/\/(?:localhost)?/i, '')) : firstLine;
    if (/^(\/|[A-Za-z]:[\\/])/.test(candidate)) {
      event.preventDefault();
      handleDroppedFolderPath(candidate);
    }
  }
});

$('#new-task')?.addEventListener('click', newConversation);
$('#rename-task-btn')?.addEventListener('click', () => {
  if (selectedData?.task) startInlineRename(selectedData.task, $('#selected-title'));
});
// Build the outline only on demand, from the selected conversation's visible history.
$('#open-chapters')?.addEventListener('click', () => {
  const dialog = $('#chapters-dialog');
  const history = $('#timeline-history');
  if (!history || history.parentElement.dataset.taskId !== selectedId) return;
  const list = $('#chapter-list');
  const scroller = $('#task-content');
  const top = scroller.getBoundingClientRect().top;
  const clean = text => text.replace(/\s+/g, ' ').trim().slice(0, 180);
  let prompt = '';
  let pending;
  let current;
  const entries = [];
  for (const message of history.children) {
    if (message.matches('.message-user')) {
      prompt = clean(message.querySelector('.message-body :is(.message-preview,.message-text)')?.textContent || '');
      pending = { target: message, title: prompt || 'Attachment', detail: '' };
      entries.push(pending);
    } else if (message.matches('.message-assistant')) {
      for (const heading of message.querySelectorAll(CHAPTER_HEADING)) {
        const title = clean(heading.textContent);
        if (!title) continue;
        if (pending) {
          pending.title = title;
          pending.detail = prompt;
          pending = null;
        } else {
          entries.push({ target: heading, title, detail: prompt });
        }
      }
    }
  }
  const fragment = document.createDocumentFragment();
  for (const [index, { target, title, detail }] of entries.entries()) {
    const button = document.createElement('button');
    button.type = 'button';
    const number = document.createElement('span');
    number.textContent = String(index + 1).padStart(2, '0');
    const label = document.createElement('span');
    label.textContent = title;
    button.append(number, label);
    if (detail) {
      const excerpt = document.createElement('small');
      excerpt.textContent = detail;
      button.append(excerpt);
    }
    if (target.getBoundingClientRect().top <= top + 40) current = button;
    button.onclick = () => {
      dialog.close();
      if (!target.isConnected || history.parentElement.dataset.taskId !== selectedId) return;
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16;
      updateLatestButton();
    };
    fragment.append(button);
  }
  list.replaceChildren(fragment);
  (current || list.firstElementChild)?.setAttribute('aria-current', 'location');
  dialog.showModal();
  current?.scrollIntoView({ block: 'nearest' });
});

$('#chapter-filter')?.addEventListener('input', event => {
  const query = event.target.value.trim().toLowerCase();
  for (const button of $('#chapter-list').children) {
    button.hidden = !button.textContent.toLowerCase().includes(query);
  }
  setVisible('#chapter-empty', !$('#chapter-list button:not([hidden])'));
});
$('#chapters-dialog')?.addEventListener('keydown', event => {
  if (event.isComposing) return;
  const options = [...$('#chapter-list').querySelectorAll('button:not([hidden])')];
  if (event.key === 'Enter' && event.target === $('#chapter-filter')) {
    event.preventDefault();
    options[0]?.click();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const next = options.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1);
    (next < 0 ? $('#chapter-filter') : options[next])?.focus();
  }
});
$('#chapters-dialog')?.addEventListener('close', () => {
  $('#chapter-filter').value = '';
  $('#chapter-list').replaceChildren();
  setVisible('#chapter-empty', false);
});

$('#selected-title')?.addEventListener('dblclick', () => {
  if (selectedData?.task) startInlineRename(selectedData.task, $('#selected-title'));
});
$('#new-thread').addEventListener('click', newConversation);
$('#sidebar-brand')?.addEventListener('click', (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  newConversation();
});
function openNetworkPopover(anchorBtn) {
  const pop = $('#network-popover');
  if (!pop || !anchorBtn) { openSettings('tools'); return; }
  const opening = pop.classList.contains('hidden');
  if (typeof closeAllPopovers === 'function') closeAllPopovers('network-popover');
  if (opening) {
    if (typeof syncSecurityPostureChrome === 'function') syncSecurityPostureChrome();
    const r = anchorBtn.getBoundingClientRect();
    pop.classList.remove('hidden');
    const pw = pop.offsetWidth || 290;
    const left = Math.max(12, Math.min(window.innerWidth - pw - 12, r.right - pw));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(r.bottom + 8)}px`;
    anchorBtn.setAttribute('aria-expanded', 'true');
  } else {
    pop.classList.add('hidden');
    anchorBtn.setAttribute('aria-expanded', 'false');
  }
}
// Keep one hint visible across pointer and keyboard input. The buttons
// retain their accessible names and states even when no hint is showing.
{
  // Paint outside the button's clipping and stacking contexts, including docked previews.
  const hint = document.createElement('div');
  hint.className = 'toolbar-hint';
  hint.setAttribute('aria-hidden', 'true');
  if (hint.showPopover) hint.popover = 'manual';
  let active, timer;
  function hideHint() {
    clearTimeout(timer);
    hint.remove();
    active = null;
  }
  function showHint(button, immediate = false) {
    hideHint();
    const group = button.closest('.header-actions, .preview-bar');
    if (!group || group.querySelector('details[open]')) return;
    if (button.matches('.artifact-mode-btn') && button.querySelector('span')?.offsetWidth) return;
    active = button;
    function reveal() {
      const rect = button.getBoundingClientRect();
      if (!rect.width || !button.dataset.hint) return hideHint();
      const description = button.getAttribute('aria-description');
      hint.classList.toggle('has-description', Boolean(description));
      hint.textContent = button.dataset.hint;
      if (description) {
        const detail = document.createElement('span');
        detail.textContent = description;
        hint.append(detail);
      }
      document.body.append(hint);
      hint.showPopover?.();
      const { offsetWidth: width, offsetHeight: height } = hint;
      const left = rect.left + (rect.width - width) / 2;
      const bottom = button.closest('.app-header')?.getBoundingClientRect().bottom ?? rect.bottom;
      const top = bottom + height + 14 <= innerHeight ? bottom + 6 : rect.top - height - 8;
      hint.style.left = Math.round(Math.max(8, Math.min(left, innerWidth - width - 8))) + 'px';
      hint.style.top = Math.round(Math.max(8, top)) + 'px';
    }
    if (immediate) reveal();
    else timer = setTimeout(reveal, 200);
  }
  for (const root of document.querySelectorAll('.header-actions, #artifact-dock')) {
    root.addEventListener('pointerenter', e => {
      if (e.pointerType !== 'touch' && e.target.matches('[data-hint]')) showHint(e.target);
    }, true);
    root.addEventListener('focusin', e => {
      if (e.target.matches('[data-hint]:focus-visible')) showHint(e.target, true);
    });
    for (const event of ['pointerleave', 'focusout', 'click', 'contextmenu']) {
      root.addEventListener(event, e => {
        if (event === 'pointerleave' ? active === e.target : active?.contains(e.target)) hideHint();
      }, true);
    }
  }
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !active) return;
    // Dismissing a keyboard hint must not also pause a running task.
    if (e.target === active) { e.preventDefault(); e.stopPropagation(); }
    hideHint();
  }, true);
  window.addEventListener('resize', hideHint);
  // Chat output can scroll while the pointer stays on a stationary toolbar.
  window.addEventListener('scroll', e => {
    if (active && e.target.contains?.(active)) hideHint();
  }, true);
  window.addEventListener('blur', hideHint);
}

$('#header-airgap-pill')?.addEventListener('click', (event) => {
  event.stopPropagation();
  openNetworkPopover(event.currentTarget);
});
$('#header-airgap-pill')?.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  event.stopPropagation();
  openNetworkPopover($('#header-airgap-pill'));
});
$('#header-shell-pill')?.addEventListener('click', async (event) => {
  event.stopPropagation();
  const btn = $('#header-shell-pill');
  if (event.shiftKey) { openNetworkPopover(btn); return; }
  if (!state.executionAvailable) { toast('Sandboxed shell is unavailable on this host.'); return; }
  const task = selectedData?.task;
  if (selectedId && task?.id !== selectedId) return;
  const savedPrefs = RecoveryUI.preferences();
  if (shellPermissionBusy) return;
  const currentOn = selectedId ? Boolean(task.execution?.enabled) : draftExecution().enabled;
  const nextOn = !currentOn;
  if (!selectedId) {
    try { localStorage.setItem('g0dc0d3.defaults', JSON.stringify({ ...savedPrefs, executionEnabled: nextOn })); }
    catch { toast('Could not save the shell default.'); return; }
    draftShellNetwork = false;
    if (typeof syncSecurityPostureChrome === 'function') syncSecurityPostureChrome();
    toast(nextOn ? 'Sandboxed Shell ON (default for new chats).' : 'Sandboxed Shell OFF (remembered for new chats).');
    return;
  }
  shellPermissionBusy = true;
  if (btn) btn.disabled = true;
  try {
    const { task: updated } = await api(`/api/tasks/${encodeURIComponent(task.id)}/execution`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: nextOn, network: nextOn ? Boolean(task.execution?.network) : false, timeoutMs: task.execution?.timeoutMs || 120000 }),
    });
    if (selectedId === task.id && selectedData) renderSelected({ ...selectedData, task: updated }, true);
    toast(nextOn ? 'Sandboxed Shell ON for this chat.' : 'Sandboxed Shell OFF for this chat.');
  } catch (err) {
    toast(err?.message || 'Could not update shell permission.');
  } finally {
    shellPermissionBusy = false;
    if (btn) btn.disabled = false;
    syncSecurityPostureChrome();
  }
});
$('#header-shell-pill')?.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  event.stopPropagation();
  openNetworkPopover($('#header-shell-pill'));
});
$('#net-pop-private')?.addEventListener('change', async event => {
  const toggle = event.target;
  const privateOnly = toggle.checked;
  toggle.disabled = true;
  try {
    const result = await api('/api/privacy', { method: 'PATCH',
      body: JSON.stringify({ privateOnly, expectedSettings: state.privacy?.settings }) });
    syncSecurityPostureChrome(result);
    if (typeof renderPrivacySettings === 'function') renderPrivacySettings(result);
    if (typeof renderComposer === 'function') renderComposer();
    await refresh();
  } catch (error) {
    // Cleanup can fail after the policy has already been committed.
    try { syncSecurityPostureChrome(await api('/api/privacy')); }
    catch { toggle.checked = !privateOnly; }
    toast(error.message || 'Could not confirm privacy settings.');
  } finally { toggle.disabled = false; }
});
$('#net-pop-web')?.addEventListener('change', async (event) => {
  const input = event.target;
  const allowWeb = Boolean(input.checked);
  input.disabled = true;
  try {
    const res = await api('/api/privacy', { method: 'PATCH', body: JSON.stringify({ localOnly: !allowWeb }) });
    if (typeof renderPrivacySettings === 'function') renderPrivacySettings(res);
    if (typeof syncSecurityPostureChrome === 'function') syncSecurityPostureChrome(res);
    toast(allowWeb ? 'Local Only disabled. Tool approval rules still apply.' : 'Local Only enabled for all chats.');
  } catch (err) {
    input.checked = !allowWeb;
    toast(err?.message || 'Could not update network posture.');
  } finally {
    input.disabled = false;
  }
});
$('#net-pop-shell')?.addEventListener('change', async (event) => {
  const task = selectedId && selectedData?.task?.id === selectedId ? selectedData.task : null;
  if (shellPermissionBusy || shellNetworkBlock(task)) return syncSecurityPostureChrome();
  const allowNet = event.target.checked;
  if (!allowNet && task && !task.execution?.enabled) return syncSecurityPostureChrome();
  const version = selectionVersion;
  const project = pendingProject;
  shellPermissionBusy = true;
  event.target.disabled = true;
  try {
    if (allowNet && !(task ? task.execution?.enabled : draftExecution().enabled)) {
      event.target.checked = false;
      const confirmed = $('#confirm-dialog') && await confirmModal({
        title: 'Enable Shell and network?',
        message: 'Allow sandboxed commands to run and access the network in this chat only. Your defaults stay unchanged.',
        confirmLabel: 'Enable both',
      });
      if (!confirmed || version !== selectionVersion || (!task && project !== pendingProject)
        || shellNetworkBlock(task ? selectedData?.task : null)) return;
    }
    if (!task) {
      draftShellNetwork = allowNet;
      draftShellOffline = !allowNet;
      return;
    }
    const { task: updated } = await api(`/api/tasks/${encodeURIComponent(task.id)}/execution`, {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        network: allowNet,
        sshAgent: allowNet ? Boolean(selectedData.task.execution?.sshAgent) : false,
        githubAccess: allowNet ? Boolean(selectedData.task.execution?.githubAccess) : false,
        projectApi: allowNet ? Boolean(selectedData.task.execution?.projectApi) : false,
        timeoutMs: selectedData.task.execution?.timeoutMs || 120000,
      }),
    });
    if (selectedId === task.id && selectedData) renderSelected({ ...selectedData, task: updated }, true);
    toast(allowNet ? 'Shell command network enabled for this chat.' : 'Shell command network disabled for this chat.');
  } catch (err) {
    toast(err?.message || 'Could not update shell network permission.');
  } finally {
    shellPermissionBusy = false;
    syncSecurityPostureChrome();
  }
});
$('#net-pop-ssh-agent')?.addEventListener('change', async (event) => {
  const task = selectedId && selectedData?.task?.id === selectedId ? selectedData.task : null;
  if (!task || shellPermissionBusy || shellNetworkBlock(task) || !task.execution?.network) return syncSecurityPostureChrome();
  const allowSsh = event.target.checked;
  shellPermissionBusy = true;
  event.target.disabled = true;
  try {
    const { task: updated } = await api(`/api/tasks/${encodeURIComponent(task.id)}/execution`, {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        network: true,
        sshAgent: allowSsh,
        githubAccess: Boolean(selectedData.task.execution?.githubAccess),
        projectApi: Boolean(selectedData.task.execution?.projectApi),
        timeoutMs: selectedData.task.execution?.timeoutMs || 120000,
      }),
    });
    if (selectedId === task.id && selectedData) renderSelected({ ...selectedData, task: updated }, true);
    toast(allowSsh ? 'SSH agent signing enabled for this chat (~/.ssh keys remain blocked).' : 'SSH agent disabled for this chat.');
  } catch (err) {
    toast(err?.message || 'Could not update SSH agent permission.');
  } finally {
    shellPermissionBusy = false;
    syncSecurityPostureChrome();
  }
});
$('#net-pop-github')?.addEventListener('change', async (event) => {
  const task = selectedId && selectedData?.task?.id === selectedId ? selectedData.task : null;
  if (!task || shellPermissionBusy || shellNetworkBlock(task) || !task.execution?.network) return syncSecurityPostureChrome();
  const allowGh = event.target.checked;
  shellPermissionBusy = true;
  event.target.disabled = true;
  try {
    const { task: updated } = await api(`/api/tasks/${encodeURIComponent(task.id)}/execution`, {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        network: true,
        sshAgent: Boolean(selectedData.task.execution?.sshAgent),
        githubAccess: allowGh,
        projectApi: Boolean(selectedData.task.execution?.projectApi),
        timeoutMs: selectedData.task.execution?.timeoutMs || 120000,
      }),
    });
    if (selectedId === task.id && selectedData) renderSelected({ ...selectedData, task: updated }, true);
    toast(allowGh ? 'GitHub CLI & Git access enabled for this chat via host gh login.' : 'GitHub CLI & Git access disabled for this chat.');
  } catch (err) {
    toast(err?.message || 'Could not update GitHub CLI permission.');
  } finally {
    shellPermissionBusy = false;
    syncSecurityPostureChrome();
  }
});
$('#net-pop-project-api')?.addEventListener('change', async (event) => {
  const task = selectedId && selectedData?.task?.id === selectedId ? selectedData.task : null;
  if (!task || shellPermissionBusy || shellNetworkBlock(task) || !task.execution?.network) return syncSecurityPostureChrome();
  const allowProjectApi = event.target.checked;
  shellPermissionBusy = true;
  event.target.disabled = true;
  try {
    const { task: updated } = await api(`/api/tasks/${encodeURIComponent(task.id)}/execution`, {
      method: 'PATCH',
      body: JSON.stringify({
        enabled: true,
        network: true,
        sshAgent: Boolean(selectedData.task.execution?.sshAgent),
        githubAccess: Boolean(selectedData.task.execution?.githubAccess),
        projectApi: allowProjectApi,
        timeoutMs: selectedData.task.execution?.timeoutMs || 120000,
      }),
    });
    if (selectedId === task.id && selectedData) renderSelected({ ...selectedData, task: updated }, true);
    toast(allowProjectApi ? 'Project API access enabled for this chat (agent can request approval).' : 'Project API access disabled and revoked for this chat.');
  } catch (err) {
    toast(err?.message || 'Could not update Project API permission.');
  } finally {
    shellPermissionBusy = false;
    syncSecurityPostureChrome();
  }
});
$('#net-pop-revoke')?.addEventListener('click', async event => {
  const id = selectedId;
  if (!id || selectedData?.task?.id !== id) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const { task } = await api(`/api/tasks/${encodeURIComponent(id)}/project-access`, { method: 'DELETE' });
    if (selectedData?.task?.id === id) renderSelected({ ...selectedData, task }, true);
    toast('Project API access revoked for this chat.');
  } catch (err) { toast(err.message || 'Could not revoke project access.'); }
  finally { button.disabled = false; }
});
$('#net-pop-settings')?.addEventListener('click', () => {
  $('#network-popover')?.classList.add('hidden');
  $('#header-airgap-pill')?.setAttribute('aria-expanded', 'false');
  openSettings('tools');
});
document.addEventListener('click', (event) => {
  const pop = $('#network-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  if (!pop.contains(event.target) && !$('#header-airgap-pill')?.contains(event.target) && !$('#header-shell-pill')?.contains(event.target)) {
    pop.classList.add('hidden');
    $('#header-airgap-pill')?.setAttribute('aria-expanded', 'false');
    $('#header-shell-pill')?.setAttribute('aria-expanded', 'false');
  }
});
$('#todo-strip > summary')?.addEventListener('click', () => {
  const el = $('#todo-strip');
  if (el?.dataset.toggleKey) {
    todoStripUiState.userToggled.set(el.dataset.toggleKey, !el.open);
  }
});
$('#todo-strip')?.addEventListener('toggle', (event) => {
  const el = event.currentTarget;
  const sum = el.querySelector('summary');
  if (sum) sum.setAttribute('aria-expanded', String(el.open));
});
$('#todo-strip-dismiss')?.addEventListener('click', async (event) => {
  event.preventDefault();
  event.stopPropagation();
  const taskId = selectedData?.task?.id || selectedId;
  if (!taskId) return;
  setVisible('#todo-strip', false);
  setVisible('#todo-strip-dismiss', false);
  if (selectedData?.task) selectedData.task.todos = [];
  try {
    await api(`/api/tasks/${encodeURIComponent(taskId)}/todos-clear`, { method: 'POST', body: '{}' });
  } catch {}
});
wireHomeDashboard();
$('#panel-timeline')?.addEventListener('click', (event) => {
  const forkBtn = event.target.closest('[data-fork-from-seq]');
  if (forkBtn && selectedData?.task) {
    event.preventDefault();
    const seq = Number(forkBtn.dataset.forkFromSeq);
    if (Number.isInteger(seq) && seq > 0) {
      void forkTaskAction(selectedData.task, { upToSeq: seq });
    }
  }
});
$('#composer-form').addEventListener('submit', submitMessage);
$('#composer-input').addEventListener('input', () => {
  if (composerFileAttachments.length) updateAttachmentNotice();
  captureComposerDraft();
  scheduleResizeComposer();
  updateComposerInputFast();
});
$('#composer-input').addEventListener('keydown', (event) => {
  if (composerAutocompleteState.handleKeydown?.(event)) return;
  if (event.key === 'Tab' && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    if (typeof cyclePermissionMode === 'function') cyclePermissionMode();
    return;
  }
  if (event.key !== 'Enter' || event.isComposing || event.altKey) return;
  if (qolPrefs.sendKey === 'mod_enter') {
    if (!event.metaKey && !event.ctrlKey) return;
  } else if (event.shiftKey) {
    return;
  }
  if (composerAutocompleteState.visible && composerAutocompleteState.shouldDeferEnter()) {
    if (!event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      composerAutocompleteState.accept?.();
      return;
    }
    composerAutocompleteState.hide?.();
  }
  event.preventDefault();
  const sendBtn = $('#composer-send');
  if (sendBtn && !sendBtn.disabled && sendBtn.dataset.composerStop !== '1') {
    $('#composer-form').requestSubmit();
  }
});
$('#composer-project').addEventListener('click', (event) => {
  event.stopPropagation();
  toggleProjectPopover();
});
$('#project-new-task').addEventListener('click',()=>{ $('#project-dialog').close(); openCreate(undefined,{source:'project', objective:$('#composer-input').value,composerOrigin:selectedId || 'welcome'}); });
$('#project-dialog').addEventListener('close',()=>$('#composer-project').focus());
$('#composer-permissions')?.addEventListener('click', event => {
  event.stopPropagation();
  togglePermissionsPopover();
});
$('#composer-plan-mode')?.addEventListener('click',()=>togglePlanMode(selectedData?.task || null));
$('#composer-context-mode')?.addEventListener('click', (event) => {
  event.stopPropagation();
  toggleContextPopover();
});
$('#plan-approve-build')?.addEventListener('click',()=>approvePlanAndBuild(selectedData?.task || null));
$('#plan-keep-refining')?.addEventListener('click',()=>{
  const task = selectedData?.task;
  if (task) planBannerDismissedVersion.set(task.id, Number(task.version));
  setVisible('#plan-ready-banner', false);
  $('#composer-input')?.focus();
});
$('#composer-ultra').addEventListener('click',()=>toggleUltra(selectedData?.task || null));
$('#composer-recovery-settings').addEventListener('click',()=>{ setComposerOptionsOpen(false); openSettings('recovery'); });
$('#inspector-recovery-settings').addEventListener('click',()=>openSettings('recovery'));
$('#composer-model').addEventListener('click', openModels);
$('#composer-options-toggle')?.addEventListener('click', (event) => {
  event.stopPropagation();
  const shell = $('#composer-shell');
  setComposerOptionsOpen(!shell?.classList.contains('composer-options-open'));
});
$('#co-pop-close')?.addEventListener('click', (event) => {
  event.stopPropagation();
  setComposerOptionsOpen(false);
  $('#composer-options-toggle')?.focus();
});
$('#co-proxy-permissions')?.addEventListener('click', (event) => {
  event.stopPropagation();
  setComposerOptionsOpen(false);
  $('#composer-permissions')?.click();
});
$('#co-proxy-project')?.addEventListener('click', (event) => {
  event.stopPropagation();
  setComposerOptionsOpen(false);
  $('#composer-project')?.click();
});
$('#composer-parameters')?.addEventListener('click', () => {
  if ($('#composer-shell')?.classList.contains('composer-options-open')) setComposerOptionsOpen(false);
});
document.addEventListener('click', (event) => {
  const shell = $('#composer-shell');
  if (!shell?.classList.contains('composer-options-open')) return;
  if (event.target.closest('#composer-options-popover, #composer-options-toggle, #effort-popover, #context-popover, #permissions-popover, #ultra-popover, #project-popover, #model-picker, dialog[open]')) return;
  setComposerOptionsOpen(false);
});
function closeUltraPopover(restoreFocus = false) {
  const pop = $('#ultra-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  pop.classList.add('hidden');
  const opener = document.getElementById(pop.dataset.opener);
  if (opener?.getAttribute('aria-controls') === pop.id) opener.setAttribute('aria-expanded', 'false');
  if (restoreFocus) (opener?.getClientRects().length ? opener : $('#composer-input'))?.focus();
  delete pop.dataset.opener;
  lastDialogCloseAt = Date.now();
}

function resolveAnchorRect(btn) {
  const rect = btn?.getBoundingClientRect?.();
  if (rect && (rect.width > 0 || rect.height > 0)) return rect;
  const toggleRect = $('#composer-options-toggle')?.getBoundingClientRect?.();
  if (toggleRect && (toggleRect.width > 0 || toggleRect.height > 0)) return toggleRect;
  const formRect = $('#composer-form')?.getBoundingClientRect?.();
  if (formRect && (formRect.width > 0 || formRect.height > 0)) return formRect;
  return { left: 16, top: Math.max(180, window.innerHeight - 120), width: 100, height: 32 };
}

function positionUltraPopover() {
  const pop = $('#ultra-popover');
  const btn = document.getElementById(pop?.dataset.opener) || $('#composer-race');
  if (!pop || !btn || pop.classList.contains('hidden')) return;
  const rect = resolveAnchorRect(btn);
  const popW = Math.min(368, window.innerWidth - 24);
  const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.left));
  const below = window.innerHeight - (rect.bottom || rect.top) - pop.offsetHeight - 8;
  const bottom = Math.max(12, Math.min(window.innerHeight - pop.offsetHeight - 12, below >= 12 ? below : window.innerHeight - rect.top + 8));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.bottom = `${Math.round(bottom)}px`;
}

function activeUltraMode(task) {
  const racing = task ? task.answerRace : RecoveryUI.preferences().answerRace;
  if (racing) return 'manual_arena';
  return state.router?.mode || ultraRouterData?.settings?.mode || 'off';
}

async function applyUltraCustomArena(answerRace, targetTask = undefined) {
  const resolved = targetTask !== undefined ? targetTask : selectedData?.task;
  const task = resolved?.workspaceKind === 'conversation' ? resolved : null;
  if (task) {
    const res = await api(`/api/tasks/${encodeURIComponent(task.id)}/answer-race`, {
      method: 'PATCH',
      body: JSON.stringify({ answerRace }),
    });
    if (res?.task && selectedData?.task?.id === task.id) selectedData.task = res.task;
  } else {
    const defs = RecoveryUI.preferences();
    if (answerRace) defs.answerRace = answerRace;
    else delete defs.answerRace;
    try { localStorage.setItem('g0dc0d3.defaults', JSON.stringify(defs)); } catch {}
  }
  renderComposer();
  if (typeof renderRaceOptions === 'function') renderRaceOptions(task);
}

function availableArenaModels() {
  const seen = new Set();
  const out = [];
  for (const m of (veniceCatalog?.models || [])) {
    if (!m?.id || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  for (const p of liveProviders()) {
    if (!p?.id || seen.has(p.id) || p.kind !== 'http') continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

function renderUltraPopover() {
  const pop = $('#ultra-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  const task = selectedData?.task?.workspaceKind === 'conversation' ? selectedData.task : null;
  const mode = activeUltraMode(task);
  const racing = task ? task.answerRace : RecoveryUI.preferences().answerRace;
  const routerCfg = ultraRouterData?.settings || state.router || {};
  const arenaSize = [2, 3, 4].includes(Number(routerCfg.arenaSize)) ? Number(routerCfg.arenaSize) : 3;
  const metaMode = routerCfg.metacognition || 'smart';
  const arenaModels = availableArenaModels();
  const totalLiveModels = new Set([...liveProviders().map(p => p.id), ...(veniceCatalog?.models || []).map(m => m.id)]).size;
  const hasMultipleModels = totalLiveModels >= 2 || arenaModels.length >= 2;
  const arenaActive = mode === 'auto_arena' || mode === 'manual_arena';

  const modes = [
    ['off', 'Off', 'Use your selected model', false],
    ['auto_route', 'Auto', hasMultipleModels ? 'Pick one model for each new chat' : 'One model connected', false],
    ['auto_arena', 'Conclave Race', hasMultipleModels ? `Compare ${arenaSize} answers with a judge` : 'Needs 2+ connected models', !hasMultipleModels],
  ];

  const sizeSection = hasMultipleModels ? `
    <div class="ultra-pop-seg-row" aria-label="Conclave contender count">
      <span class="ultra-pop-seg-label">Contenders</span>
      <div class="ultra-pop-seg-pills">
        ${[2, 3, 4].map(n => `<button type="button" class="ultra-pop-pill${mode === 'auto_arena' && arenaSize === n ? ' active' : ''}" data-ultra-arena-size="${n}" ${ultraRouterBusy || (n > Math.max(2, totalLiveModels)) ? 'disabled' : ''}>${n}×</button>`).join('')}
      </div>
    </div>` : '';

  const customLineupBanner = mode === 'manual_arena' && racing?.models?.length ? `
    <div class="ultra-pop-custom-pill">
      <span>Custom lineup · <strong>${racing.models.length} writers</strong> + Judge</span>
      <button type="button" class="button button-quiet" data-ultra-open-settings="arena">Edit</button>
    </div>` : '';

  const metaSection = `
    <div class="ultra-pop-seg-row" aria-label="Metacognition mode">
      <span class="ultra-pop-seg-label">Metacognition</span>
      <div class="ultra-pop-seg-pills">
        ${[['off', 'Off'], ['smart', 'Smart'], ['auto_forge', 'Auto-Forge']].map(([id, lbl]) => `<button type="button" class="ultra-pop-pill${metaMode === id ? ' active' : ''}" data-ultra-meta-mode="${id}" ${ultraRouterBusy ? 'disabled' : ''}>${lbl}</button>`).join('')}
      </div>
    </div>`;

  const focusMode = pop.contains(document.activeElement) ? document.activeElement.dataset.ultraPopMode : null;
  const statusTag = mode === 'off' ? 'Off' : mode === 'auto_route' ? 'Auto active' : mode === 'manual_arena' ? `Custom ${racing?.models?.length || 2}× Conclave` : `Conclave Race · ${arenaSize} writers`;
  pop.innerHTML = `
    <div class="ultra-popover-head">
      <div><strong>Smart Router</strong><small>${escapeHTML(statusTag)}</small></div>
      <button type="button" class="icon-button" data-close-ultra-popover aria-label="Close Smart Router menu">×</button>
    </div>
    <div class="ultra-popover-modes" role="radiogroup" aria-label="Smart Router mode">
      ${modes.map(([id, title, desc, unavailable]) => {
        const isSelected = id === 'auto_arena' ? arenaActive : mode === id;
        return `<button type="button" class="ultra-pop-card${isSelected ? ' active' : ''}" role="radio" aria-checked="${isSelected}" data-ultra-pop-mode="${id}" ${ultraRouterBusy || unavailable ? 'disabled' : ''}><strong>${title}</strong><span>${desc}</span></button>`;
      }).join('')}
    </div>
    ${sizeSection}
    ${customLineupBanner}
    ${metaSection}
    <div class="ultra-popover-foot">
      <button type="button" class="button button-secondary ultra-pop-customize" data-ultra-open-settings="arena">⚙ Smart Router settings…</button>
      <span class="ultra-pop-status">${escapeHTML(task ? 'This chat' : 'Default')}</span>
    </div>`;
  positionUltraPopover();
  if (focusMode) pop.querySelector('[data-ultra-pop-mode="' + focusMode + '"]')?.focus({ preventScroll: true });
}

async function toggleUltraPopover(force, openerId = 'composer-input') {
  const pop = $('#ultra-popover');
  if (!pop) return;
  const open = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
  if (!open) { closeUltraPopover(); return; }
  closeAllPopovers('ultra-popover');
  pop.classList.remove('hidden');
  pop.dataset.opener = openerId;
  const opener = document.getElementById(openerId);
  if (opener?.getAttribute('aria-controls') === pop.id) opener.setAttribute('aria-expanded', 'true');
  renderUltraPopover();
  if (openerId === 'composer-input') (pop.querySelector('.ultra-pop-card.active:not(:disabled)') || pop.querySelector('[data-close-ultra-popover]'))?.focus({ preventScroll: true });
  if (!veniceCatalog?.models?.length) {
    loadVeniceCatalog().then(() => renderUltraPopover()).catch(() => {});
  }
}

$('#composer-race').addEventListener('click', event => {
  event.stopPropagation();
  toggleUltraPopover(undefined, event.currentTarget.id);
});
$('#ultra-mode-strip')?.addEventListener('click', event => {
  event.stopPropagation();
  toggleUltraPopover(undefined, event.currentTarget.id);
});

$('#ultra-popover')?.addEventListener('click', async event => {
  if (event.target.closest('[data-close-ultra-popover]')) { closeUltraPopover(true); return; }
  const openSettingsBtn = event.target.closest('[data-ultra-open-settings]');
  if (openSettingsBtn) {
    closeUltraPopover();
    await openSettings('autonomy', { scrollTo: openSettingsBtn.dataset.ultraOpenSettings === 'arena' ? '#race-options' : '#ultra-router-section' });
    const raceEl = $('#race-options');
    const target = (openSettingsBtn.dataset.ultraOpenSettings === 'arena' && raceEl && !raceEl.hidden)
      ? raceEl
      : $('#ultra-router-section');
    target?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }
  const sizeBtn = event.target.closest('[data-ultra-arena-size]');
  if (sizeBtn) {
    const n = Number(sizeBtn.dataset.ultraArenaSize);
    if ([2, 3, 4].includes(n)) {
      try {
        await applyUltraCustomArena(null);
        await updateUltraRouter({ mode: 'auto_arena', arenaSize: n }, `Conclave Race set to ${n} writers.`);
      } catch (err) {
        toast(err.message || 'Could not update Conclave size.');
      }
      renderUltraPopover();
    }
    return;
  }
  const metaBtn = event.target.closest('[data-ultra-meta-mode]');
  if (metaBtn) {
    const m = metaBtn.dataset.ultraMetaMode;
    try {
      await updateUltraRouter({ metacognition: m }, `Metacognition set to ${m === 'auto_forge' ? 'Auto-Forge' : m === 'smart' ? 'Smart' : 'Off'}.`);
    } catch (err) {
      toast(err.message || 'Could not update Metacognition.');
    }
    renderUltraPopover();
    return;
  }
  const modeBtn = event.target.closest('[data-ultra-pop-mode]');
  if (!modeBtn) return;
  const mode = modeBtn.dataset.ultraPopMode;
  try {
    await applyUltraCustomArena(null);
    const label = mode === 'off' ? 'Off' : mode === 'auto_route' ? 'Auto' : 'Conclave Race';
    await updateUltraRouter({ mode }, `Smart Router set to ${label}.`);
  } catch (err) {
    toast(err.message || 'Could not update Smart Router mode.');
  }
  renderUltraPopover();
});

function closeEffortPopover() {
  const pop = $('#effort-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  pop.classList.add('hidden');
  $('#composer-effort')?.setAttribute('aria-expanded', 'false');
  lastDialogCloseAt = Date.now();
}

function positionEffortPopover() {
  const pop = $('#effort-popover');
  const btn = $('#composer-effort');
  if (!pop || !btn || pop.classList.contains('hidden')) return;
  const rect = resolveAnchorRect(btn);
  const popW = pop.offsetWidth || Math.min(356, window.innerWidth - 24);
  const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.left));
  const bottom = Math.max(12, Math.min(window.innerHeight - pop.offsetHeight - 12, window.innerHeight - rect.top + 8));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.bottom = `${Math.round(bottom)}px`;
}

function localEffortDescription(hints, id, fallback) {
  const value = hints?.[id];
  if (value == null) return fallback;
  if (id === 'max' && value === hints.high) return 'Same reasoning request as High. More room for output when available.';
  if (value === 'off') return 'Ask the server to turn thinking off';
  if (typeof value === 'number') return `Request up to ${value.toLocaleString()} thinking tokens`;
  return `Request ${value} reasoning without a numeric budget`;
}

function renderEffortPopover() {
  const pop = $('#effort-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  const task = selectedData?.task || null;
  const current = activeEffort(task);
  const entries = Object.entries(EFFORT_META);
  const providerId = task?.pendingProviders?.[0] || task?.providerId || newConversationProviders()[0];
  const local = state.localProviders?.registered?.find(entry => entry.id === providerId);
  const hints = local?.effortHints;
  pop.innerHTML = `
    <div class="ultra-popover-head">
      <div><strong>Thinking effort</strong><small>${escapeHTML(EFFORT_META[current].label)}</small></div>
      <button type="button" class="icon-button" data-close-effort-popover aria-label="Close effort menu">×</button>
    </div>
    <div class="effort-pop-list" role="radiogroup" aria-label="Thinking effort level">
      ${entries.map(([id, meta]) => `<button type="button" class="ultra-pop-card effort-pop-card${current === id ? ' active' : ''}" role="radio" aria-checked="${current === id}" data-effort-choice="${id}" ${effortBusy ? 'disabled' : ''}><strong><span aria-hidden="true">${meta.icon}</span><span>${meta.label}</span></strong><span>${escapeHTML(localEffortDescription(hints, id, meta.desc))}</span></button>`).join('')}
    </div>
    ${hints ? `<small>${escapeHTML(local.stack)} · Context limits, retries and server settings can change these requests.</small>` : ''}
    <div class="ultra-popover-foot">
      <button type="button" class="button button-quiet effort-open-params" data-effort-open-params>Params…</button>
      <button type="button" class="button button-quiet" data-effort-open-hypertuner>HyperTuner</button>
    </div>`;
  positionEffortPopover();
}

function toggleEffortPopover(force) {
  const pop = $('#effort-popover');
  if (!pop) return;
  const open = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
  if (!open) { closeEffortPopover(); return; }
  closeAllPopovers('effort-popover');
  pop.classList.remove('hidden');
  $('#composer-effort')?.setAttribute('aria-expanded', 'true');
  renderEffortPopover();
}

$('#composer-effort')?.addEventListener('click', event => {
  event.stopPropagation();
  toggleEffortPopover();
});

$('#effort-popover')?.addEventListener('click', async event => {
  if (event.target.closest('[data-close-effort-popover]')) { closeEffortPopover(); return; }
  if (event.target.closest('[data-effort-open-params]')) {
    closeEffortPopover();
    $('#composer-parameters')?.click();
    return;
  }
  if (event.target.closest('[data-effort-open-hypertuner]')) {
    closeEffortPopover();
    if (typeof openSettings === 'function') openSettings('hypertuner');
    return;
  }
  const btn = event.target.closest('[data-effort-choice]');
  if (!btn) return;
  const level = btn.dataset.effortChoice;
  closeEffortPopover();
  await setEffortLevel(selectedData?.task || null, level);
});

function closeContextPopover() {
  const pop = $('#context-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  pop.classList.add('hidden');
  $('#composer-context-mode')?.setAttribute('aria-expanded', 'false');
  lastDialogCloseAt = Date.now();
}

function positionContextPopover() {
  const pop = $('#context-popover');
  const btn = $('#composer-context-mode');
  if (!pop || !btn || pop.classList.contains('hidden')) return;
  const rect = resolveAnchorRect(btn);
  const popW = pop.offsetWidth || Math.min(356, window.innerWidth - 24);
  const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.left));
  const bottom = Math.max(12, Math.min(window.innerHeight - pop.offsetHeight - 12, window.innerHeight - rect.top + 8));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.bottom = `${Math.round(bottom)}px`;
}

function renderContextPopover() {
  const pop = $('#context-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  const task = selectedData?.task || null;
  const current = activeContextMode(task);
  const entries = Object.entries(CONTEXT_MODE_META);
  pop.innerHTML = `
    <div class="ultra-popover-head">
      <div><strong>Context density</strong><small>${escapeHTML(CONTEXT_MODE_META[current]?.title || 'Unified Context')}</small></div>
      <button type="button" class="icon-button" data-close-context-popover aria-label="Close context density menu">×</button>
    </div>
    <div class="effort-pop-list" role="radiogroup" aria-label="Context density">
      ${entries.map(([id, meta]) => `<button type="button" class="ultra-pop-card effort-pop-card${current === id ? ' active' : ''}" role="radio" aria-checked="${current === id}" data-context-choice="${id}" ${contextModeBusy ? 'disabled' : ''}><strong><span aria-hidden="true">${meta.icon}</span><span>${meta.title}</span></strong><span>${meta.desc}</span></button>`).join('')}
    </div>
    <div class="ultra-popover-foot">
      <button type="button" class="button button-quiet" data-context-open-memory>Manage memories…</button>
      <button type="button" class="button button-quiet" data-context-open-privacy>Privacy</button>
    </div>`;
  positionContextPopover();
}

function toggleContextPopover(force) {
  const pop = $('#context-popover');
  if (!pop) return;
  const open = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
  if (!open) { closeContextPopover(); return; }
  closeAllPopovers('context-popover');
  pop.classList.remove('hidden');
  $('#composer-context-mode')?.setAttribute('aria-expanded', 'true');
  renderContextPopover();
}

$('#context-popover')?.addEventListener('click', async event => {
  if (event.target.closest('[data-close-context-popover]')) { closeContextPopover(); return; }
  if (event.target.closest('[data-context-open-memory]')) {
    closeContextPopover();
    if (typeof openSettings === 'function') openSettings('memory');
    return;
  }
  if (event.target.closest('[data-context-open-privacy]')) {
    closeContextPopover();
    if (typeof openSettings === 'function') openSettings('privacy');
    return;
  }
  const btn = event.target.closest('[data-context-choice]');
  if (!btn) return;
  const mode = btn.dataset.contextChoice;
  closeContextPopover();
  await setContextMode(selectedData?.task || null, mode);
});

function closePermissionsPopover() {
  const pop = $('#permissions-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  pop.classList.add('hidden');
  $('#composer-permissions')?.setAttribute('aria-expanded', 'false');
  lastDialogCloseAt = Date.now();
}

function positionPermissionsPopover() {
  const pop = $('#permissions-popover');
  const btn = $('#composer-permissions');
  if (!pop || !btn || pop.classList.contains('hidden')) return;
  const rect = resolveAnchorRect(btn);
  const popW = pop.offsetWidth || Math.min(356, window.innerWidth - 24);
  const left = Math.max(12, Math.min(window.innerWidth - popW - 12, rect.left));
  const bottom = Math.max(12, Math.min(window.innerHeight - pop.offsetHeight - 12, window.innerHeight - rect.top + 8));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.bottom = `${Math.round(bottom)}px`;
}

function renderPermissionsPopover() {
  const pop = $('#permissions-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  const task = selectedData?.task || null;
  const rules = task && Array.isArray(task.permissionRules)
    ? task.permissionRules
    : (Array.isArray(state.permissions?.rules) ? state.permissions.rules : []);
  const { preset: current, web, grants } = permissionSelection(rules);
  const scopeLabel = (task ? 'This conversation' : 'New chats and chats using defaults') +
    (web === 'deny' ? ' · Web blocked' : web === 'ask' ? ' · Ask for web' : '') +
    (grants ? ' · Saved grants' : '');
  pop.innerHTML = `
    <div class="ultra-popover-head">
      <div><strong>Permission gate</strong><small>${escapeHTML(scopeLabel)}</small></div>
      <button type="button" class="icon-button" data-close-permissions-popover aria-label="Close permission gate menu">×</button>
    </div>
    <div class="effort-pop-list" role="radiogroup" aria-label="Permission gate preset">
      ${workspacePermissionChoices().map(c => `<button type="button" class="ultra-pop-card effort-pop-card${current === c.id ? ' active' : ''}" role="radio" aria-checked="${current === c.id}" data-perm-choice="${c.id}"><strong><span aria-hidden="true">${c.icon}</span><span>${escapeHTML(c.label)}</span></strong><span>${c.desc}</span></button>`).join('')}
    </div>
    ${fullAccessRow(task, rules)}
    <div class="ultra-popover-foot">
      <button type="button" class="button button-quiet" data-perm-open-settings>Custom rules &amp; advanced →</button>
    </div>`;
  positionPermissionsPopover();
}

function fullAccessRow(task, rules) {
  const allowed = modeAllowsFullAccess(rules);
  const on = Boolean(allowed && (task ? task.execution : draftExecution())?.fullAccess);
  const busy = task && (ACTIVE.has(task.status) || task.draining);
  const note = !state.executionAvailable ? 'Commands are unavailable on this device.'
    : !allowed ? 'Choose Overseer or YOLO to use it.'
    : busy ? 'Pause this chat to change it.'
    : state.privacy?.settings?.localOnly || state.privacy?.settings?.privateOnly ? 'Folders and Git history. Privacy settings keep commands offline.'
    : 'Internet for commands, folders outside the project and Git history.';
  return `<label class="net-pop-row full-access-row" for="perm-full-access"><span><strong>Full access</strong><small id="perm-full-access-note">${escapeHTML(note)}</small></span>
    <input type="checkbox" role="switch" class="toggle" id="perm-full-access" aria-describedby="perm-full-access-note"${on ? ' checked' : ''}${allowed && state.executionAvailable && !busy ? '' : ' disabled'}></label>`;
}

$('#permissions-popover')?.addEventListener('change', async event => {
  if (event.target.id !== 'perm-full-access') return;
  const on = event.target.checked, task = selectedData?.task || null;
  if (selectedId && task?.id !== selectedId) return;
  event.target.disabled = true;
  try {
    if (task) {
      const locked = state.privacy?.settings?.localOnly || state.privacy?.settings?.privateOnly;
      const { task: updated } = await api(`/api/tasks/${encodeURIComponent(task.id)}/execution`, { method: 'PATCH',
        body: JSON.stringify({ enabled: true, network: on && !locked, sshAgent: false, githubAccess: false, projectApi: false, fullAccess: on, timeoutMs: Math.max(task.execution?.timeoutMs || 0, 120000) }) });
      if (selectedId === task.id && selectedData) renderSelected({ ...selectedData, task: updated }, true);
    } else saveShellDefaults(on ? { executionEnabled: true, fullAccess: true } : { fullAccess: false });
    toast(`Full access ${on ? 'on' : 'off'} for ${task ? 'this chat' : 'new chats'}.`);
  } catch (error) { toast(error.message); }
  finally { renderPermissionsPopover(); syncSecurityPostureChrome(); }
});

function togglePermissionsPopover(force) {
  const pop = $('#permissions-popover');
  if (!pop) return;
  const open = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
  if (!open) { closePermissionsPopover(); return; }
  closeAllPopovers('permissions-popover');
  pop.classList.remove('hidden');
  $('#composer-permissions')?.setAttribute('aria-expanded', 'true');
  renderPermissionsPopover();
}

$('#permissions-popover')?.addEventListener('click', async event => {
  if (event.target.closest('[data-close-permissions-popover]')) { closePermissionsPopover(); return; }
  if (event.target.closest('[data-perm-open-settings]')) {
    closePermissionsPopover();
    await openSettings('tools', { scrollTo: '#permission-gate-section' });
    return;
  }
  const btn = event.target.closest('[data-perm-choice]');
  if (!btn) return;
  const preset = btn.dataset.permChoice;
  closePermissionsPopover();
  const task = selectedData?.task || null;
  if (selectedId && task?.id !== selectedId) return;
  await applyPermissionPreset(preset, task);
});

// Only the focused approval button can be activated with Enter or Space.
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || $('#approval-more-menu')?.classList.contains('hidden')) return;
  $('#approval-more-menu')?.classList.add('hidden');
  $('#approval-more-btn')?.setAttribute('aria-expanded', 'false');
  $('#approval-more-btn')?.focus();
  event.preventDefault();
});
