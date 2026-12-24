/* G0DC0D3 Conversation Autopilot UI Controller
 * Modular controller for right-click Autopilot dialog, live composer countdown banner,
 * Twin profile sync, and periodic countdown refresh (resilient to HTTP 304 caching).
 */
'use strict';
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (v) => (typeof window.G0DApp?.escapeHTML === 'function'
    ? window.G0DApp.escapeHTML(v)
    : String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

  let dialogTaskId = null;
  let countdownTimer = null;

  function formatRemaining(expiresAt) {
    const ms = Date.parse(expiresAt || '') - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return '<1m';
    const totalMin = Math.ceil(ms / 60000);
    if (totalMin < 60) return `${totalMin}m`;
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }

  function hasReadyTwinProfile(twin) {
    if (!twin || typeof twin !== 'object') return false;
    const p = twin.profile || {};
    return Number(p.sampleCount || 0) > 0
      || Boolean(twin.lastSynthesizedAt)
      || (Boolean(String(p.personaSummary || '').trim()) && Array.isArray(p.styleDirectives) && p.styleDirectives.length > 0 && !String(p.personaSummary).startsWith('Opt-in digital twin prototype.'));
  }

  function ensureCountdownTicker() {
    const state = window.G0DApp?.getState?.();
    const anyActive = Boolean(
      state?.tasks?.some(t => t?.autopilot?.active) ||
      window.G0DApp?.getSelectedData?.()?.task?.autopilot?.active
    );
    if (anyActive && !countdownTimer) {
      countdownTimer = setInterval(() => {
        const curTask = window.G0DApp?.getSelectedData?.()?.task;
        if (curTask?.autopilot?.active) renderBanner(curTask);
        // Update sidebar countdown badges in place (preserves keyboard focus even on 304 polls)
        const stNow = window.G0DApp?.getState?.();
        const tasksNow = Array.isArray(stNow?.tasks) ? stNow.tasks : [];
        let missingBadge = false;
        for (const t of tasksNow) {
          if (!t?.autopilot?.active) continue;
          const badge = document.querySelector(`[data-task-row="${CSS.escape(t.id)}"] .task-autopilot-badge`);
          if (badge) {
            badge.textContent = `∞ ${formatRemaining(t.autopilot.expiresAt)}`;
          } else {
            missingBadge = true;
          }
        }
        if (missingBadge && typeof window.G0DApp?.renderTasks === 'function') {
          window.G0DApp.renderTasks();
        }
        const stillAny = Boolean(
          tasksNow.some(t => t?.autopilot?.active) ||
          curTask?.autopilot?.active
        );
        if (!stillAny && countdownTimer) {
          clearInterval(countdownTimer);
          countdownTimer = null;
        }
      }, 15000);
    } else if (!anyActive && countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  function renderBanner(task) {
    const banner = $('#autopilot-live-banner');
    if (!banner) return;
    const ap = task?.autopilot;
    if (!task || !ap?.active) {
      banner.classList.add('hidden');
      if (banner.dataset.taskId !== '') {
        banner.dataset.taskId = '';
        banner.dataset.lastHtml = '';
        banner.textContent = '';
      }
      ensureCountdownTicker();
      return;
    }
    const rem = formatRemaining(ap.expiresAt);
    const turns = `${Number(ap.turnsCompleted || 0)}/${Number(ap.maxTurns || 40)} turns`;
    const modeTag = ap.useTwin ? 'Overseer Twin' : 'Goal prompter';
    const milestoneClip = ap.milestone ? ` · Target: ${ap.milestone.length > 68 ? ap.milestone.slice(0, 65) + '…' : ap.milestone}` : '';
    const metaText = `${modeTag} · ${rem} left · ${turns}${milestoneClip}`;
    banner.classList.remove('hidden');
    const existingMeta = banner.dataset.taskId === task.id ? banner.querySelector('.autopilot-live-meta') : null;
    if (existingMeta) {
      if (existingMeta.textContent !== metaText) existingMeta.textContent = metaText;
    } else {
      const html =
        `<span class="autopilot-live-dot" aria-hidden="true"></span>` +
        `<span class="autopilot-live-title">∞ Autopilot</span>` +
        `<span class="autopilot-live-meta">${esc(metaText)}</span>` +
        `<span class="autopilot-live-actions">` +
          `<button type="button" class="button button-quiet autopilot-banner-btn" data-autopilot-task="${esc(task.id)}">Configure</button>` +
          `<button type="button" class="button button-secondary autopilot-banner-btn is-danger" data-stop-autopilot-task="${esc(task.id)}">Stop</button>` +
        `</span>`;
      banner.dataset.taskId = task.id;
      banner.dataset.lastHtml = html;
      banner.innerHTML = html;
    }
    ensureCountdownTicker();
  }

  function syncPresetChips(minutes) {
    const n = Number(minutes) || 30;
    $$('#autopilot-dialog [data-ap-preset]').forEach(btn => {
      const active = Number(btn.dataset.apPreset) === n;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function updateTwinStatus() {
    const statusEl = $('#autopilot-twin-status');
    const synthBtn = $('#autopilot-twin-synth-btn');
    const state = window.G0DApp?.getState?.();
    const twin = state?.twinState;
    const samples = Number(twin?.profile?.sampleCount || 0);
    const ready = hasReadyTwinProfile(twin);
    if (statusEl) {
      if (samples > 0) {
        statusEl.textContent = `Overseer Twin ready (${samples} local prompt samples · ${twin.profile.preferredEffort || 'medium'} effort).`;
      } else if (ready) {
        statusEl.textContent = 'Custom Overseer Twin persona ready (saved locally).';
      } else {
        statusEl.textContent = 'No Twin profile synthesized yet — click Synthesize now or customize in Loops → Continue working → Overseer Twin profile.';
      }
    }
    if (synthBtn) {
      synthBtn.textContent = ready ? '↻ Refresh Twin' : '✦ Synthesize now';
    }
  }

  function syncTwinState(nextTwin) {
    const state = window.G0DApp?.getState?.();
    if (state && nextTwin && typeof nextTwin === 'object') {
      state.twinState = nextTwin;
    }
    if ($('#autopilot-dialog')?.open) updateTwinStatus();
  }

  function open(taskId, overrides = {}) {
    const dlg = $('#autopilot-dialog');
    if (!dlg || !taskId) return;
    dialogTaskId = taskId;
    const selectedData = window.G0DApp?.getSelectedData?.();
    const state = window.G0DApp?.getState?.();
    const task = (selectedData?.task?.id === taskId ? selectedData.task : null)
      || state?.tasks?.find(t => t.id === taskId);
    const ap = task?.autopilot || null;
    const title = task?.title || 'this conversation';
    const targetEl = $('#autopilot-dialog-target');
    if (targetEl) {
      targetEl.textContent = `Start a new run for “${title}” with fresh time and turn limits. To keep your current limits, resume in Loops.`;
    }
    const apSettings = state?.autopilotSettings || {};
    const durationMinutes = Math.min(1440, Math.max(1, Number(overrides.durationMinutes ?? ap?.durationMinutes ?? apSettings.defaultDurationMinutes ?? 30)));
    const minutesInput = $('#autopilot-minutes');
    if (minutesInput) minutesInput.value = String(durationMinutes);
    syncPresetChips(durationMinutes);
    const milestoneInput = $('#autopilot-milestone');
    if (milestoneInput) milestoneInput.value = ap?.milestone || '';
    const useTwinEl = $('#autopilot-use-twin');
    if (useTwinEl) {
      const defaultTwin = apSettings.explicitDefaultUseTwin
        ? Boolean(apSettings.defaultUseTwin)
        : hasReadyTwinProfile(state?.twinState);
      useTwinEl.checked = ap ? Boolean(ap.useTwin) : defaultTwin;
    }
    const maxTurnsEl = $('#autopilot-max-turns');
    if (maxTurnsEl) maxTurnsEl.value = String(ap?.maxTurns || defaultTurns(durationMinutes));
    const cooldownEl = $('#autopilot-cooldown');
    if (cooldownEl) cooldownEl.value = String(ap?.cooldownSec ?? 4);
    const stopCmdEl = $('#autopilot-stop-cmd');
    if (stopCmdEl) stopCmdEl.value = ap?.stopCommand || '';
    const pauseHumanEl = $('#autopilot-pause-human');
    if (pauseHumanEl) pauseHumanEl.checked = ap?.pauseOnUserMessage !== false;
    const stopBtn = $('#autopilot-stop-btn');
    if (stopBtn) stopBtn.classList.toggle('hidden', !ap?.active);
    const submitBtn = $('#autopilot-submit');
    if (submitBtn) submitBtn.textContent = ap ? 'Start new window' : 'Start Autopilot';
    const errEl = $('#autopilot-error');
    if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
    updateTwinStatus();
    if (!dlg.open) dlg.showModal();
    milestoneInput?.focus({ preventScroll: true });
  }

  const inFlightTasks = new Set();

  function defaultTurns(minutes) {
    return Math.min(400, Math.max(25, Math.round(minutes)));
  }

  async function quickStart(taskId, durationMinutes = 30) {
    if (!taskId || inFlightTasks.has(taskId)) return;
    inFlightTasks.add(taskId);
    const mins = Math.max(1, Math.min(1440, Math.round(Number(durationMinutes) || 30)));
    try {
      const state = window.G0DApp?.getState?.();
      const apSettings = state?.autopilotSettings || {};
      const payload = {
        durationMinutes: mins,
        maxTurns: defaultTurns(mins),
        ...(apSettings.explicitDefaultUseTwin && typeof apSettings.defaultUseTwin === 'boolean' ? { useTwin: apSettings.defaultUseTwin } : {}),
      };
      const res = await window.G0DApp.api(`/api/tasks/${encodeURIComponent(taskId)}/autopilot`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (window.G0DApp.getSelectedId() === taskId && res?.task) {
        window.G0DApp.updateSelectedTask?.(res.task);
        renderBanner(res.task);
      }
      const hrsLabel = mins >= 60 && mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
      const usedTwin = Boolean(res?.autopilot?.useTwin ?? payload.useTwin);
      window.G0DApp.toast(`Autopilot active for ${hrsLabel}${usedTwin ? ' (Overseer Twin)' : ''} — click Configure to add a milestone.`);
      await window.G0DApp.refresh();
      ensureCountdownTicker();
      if (window.G0DLoops?.isOpen?.()) window.G0DLoops.refresh?.();
    } catch (err) {
      window.G0DApp?.toast?.(err?.message || 'Could not start Autopilot.');
    } finally {
      inFlightTasks.delete(taskId);
    }
  }

  async function stop(taskId) {
    if (!taskId || inFlightTasks.has(taskId)) return;
    inFlightTasks.add(taskId);
    try {
      const res = await window.G0DApp.api(`/api/tasks/${encodeURIComponent(taskId)}/autopilot`, {
        method: 'DELETE',
        body: JSON.stringify({ reason: 'Stopped by user' }),
      });
      if (window.G0DApp.getSelectedId() === taskId && res?.task) {
        window.G0DApp.updateSelectedTask?.(res.task);
        renderBanner(res.task);
      }
      window.G0DApp.toast('Conversation Autopilot stopped.');
      await window.G0DApp.refresh();
      if (window.G0DLoops?.isOpen?.()) window.G0DLoops.refresh?.();
    } catch (err) {
      window.G0DApp?.toast?.(err?.message || 'Could not stop Autopilot.');
    } finally {
      inFlightTasks.delete(taskId);
    }
  }

  $('#autopilot-dialog')?.addEventListener('click', async (event) => {
    const presetBtn = event.target.closest('[data-ap-preset]');
    if (presetBtn) {
      const mins = Number(presetBtn.dataset.apPreset) || 30;
      const minEl = $('#autopilot-minutes');
      if (minEl) minEl.value = String(mins);
      const maxEl = $('#autopilot-max-turns');
      if (maxEl) maxEl.value = String(defaultTurns(mins));
      syncPresetChips(mins);
      return;
    }
    if (event.target.closest('#autopilot-stop-btn') && dialogTaskId) {
      const tid = dialogTaskId;
      $('#autopilot-dialog')?.close();
      await stop(tid);
      return;
    }
    if (event.target.closest('#autopilot-twin-synth-btn')) {
      const btn = $('#autopilot-twin-synth-btn');
      if (btn) { btn.disabled = true; btn.textContent = 'Analyzing…'; }
      try {
        const res = await window.G0DApp.api('/api/twin/synthesize', { method: 'POST', body: '{}' });
        if (res?.twin) syncTwinState(res.twin);
        if (window.G0DLoops?.isOpen?.()) window.G0DLoops.refresh?.();
        const useTwinEl = $('#autopilot-use-twin');
        if (useTwinEl) useTwinEl.checked = true;
        const n = Number(res?.twin?.profile?.sampleCount || 0);
        window.G0DApp.toast(n > 0
          ? `Overseer Twin synthesized from ${n} local prompts.`
          : 'Baseline Overseer Twin persona ready — chat more to enrich with your personal style.');
      } catch (err) {
        window.G0DApp.toast(err?.message || 'Could not synthesize Twin profile.');
      } finally {
        if (btn) btn.disabled = false;
        updateTwinStatus();
      }
    }
  });

  $('#autopilot-minutes')?.addEventListener('input', (event) => {
    syncPresetChips(Number(event.target.value));
  });

  $('#autopilot-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const targetTaskId = dialogTaskId;
    if (!targetTaskId) return;
    const errEl = $('#autopilot-error');
    const submitBtn = $('#autopilot-submit');
    if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
    if (submitBtn) submitBtn.disabled = true;
    try {
      const durationMinutes = Math.max(1, Math.min(1440, Math.round(Number($('#autopilot-minutes')?.value) || 30)));
      const rawCdStr = String($('#autopilot-cooldown')?.value ?? '').trim();
      const rawCd = rawCdStr === '' ? 4 : Number(rawCdStr);
      const payload = {
        durationMinutes,
        milestone: ($('#autopilot-milestone')?.value || '').trim(),
        useTwin: Boolean($('#autopilot-use-twin')?.checked),
        maxTurns: Math.max(1, Math.min(500, Math.round(Number($('#autopilot-max-turns')?.value) || defaultTurns(durationMinutes)))),
        cooldownSec: Math.max(0, Math.min(300, Math.round(Number.isFinite(rawCd) ? rawCd : 4))),
        stopCommand: ($('#autopilot-stop-cmd')?.value || '').trim(),
        pauseOnUserMessage: Boolean($('#autopilot-pause-human')?.checked),
      };
      const res = await window.G0DApp.api(`/api/tasks/${encodeURIComponent(targetTaskId)}/autopilot`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      $('#autopilot-dialog')?.close();
      if (window.G0DApp.getSelectedId() === targetTaskId && res?.task) {
        window.G0DApp.updateSelectedTask?.(res.task);
        renderBanner(res.task);
      }
      const hrsLabel = durationMinutes >= 60 && durationMinutes % 60 === 0 ? `${durationMinutes / 60}h` : `${durationMinutes}m`;
      window.G0DApp.toast(`Autopilot active for ${hrsLabel}${payload.useTwin ? ' (Overseer Twin)' : ''}.`);
      await window.G0DApp.refresh();
      ensureCountdownTicker();
      if (window.G0DLoops?.isOpen?.()) window.G0DLoops.refresh?.();
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || 'Could not start Autopilot.';
        errEl.classList.remove('hidden');
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  window.G0DAutopilot = Object.freeze({
    formatRemaining,
    hasReadyTwinProfile,
    renderBanner,
    open,
    quickStart,
    defaultTurns,
    stop,
    syncTwinState,
    ensureCountdownTicker,
  });
})();
