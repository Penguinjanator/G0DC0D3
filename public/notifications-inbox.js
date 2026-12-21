/* Unified Sidebar Notifications Inbox — Advisor proposals, approvals, interrupted runs, updates & setup nudges */
(function initNotificationsInbox() {
  const DISMISSED_KEY = 'g0d_dismissed_notif_nudges_v1';
  const prevTaskStatuses = new Map();
  const recentCompletions = []; // [{ id, title, at }]
  let notifBusy = false;

  function loadDismissedNudges() {
    try {
      const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(DISMISSED_KEY) : null;
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  }

  function saveDismissedNudges(set) {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(DISMISSED_KEY, JSON.stringify([...set]));
      }
    } catch {}
  }

  function esc(str) {
    if (typeof escapeHTML === 'function') return escapeHTML(str);
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Pure builder for unified notification items so it can be unit-tested directly.
   */
  function buildNotificationItems({
    tasks = [],
    advisor = null,
    overseer = null,
    hypertuner = null,
    overwatch = null,
    completions = [],
    dismissedNudges = new Set(),
    selectedId = null,
  } = {}) {
    const items = [];
    const safeTasks = Array.isArray(tasks) ? tasks : [];

    // 1. Pending approvals (highest priority)
    for (const t of safeTasks) {
      if (!t?.pendingApproval) continue;
      const ap = t.pendingApproval;
      const targetSnippet = String(ap.target || ap.tool || '').trim().slice(0, 90);
      items.push({
        id: `approval:${t.id}:${ap.id || ''}`,
        kind: 'approval',
        severity: 'high',
        badge: 'Approval',
        title: t.title || 'Pending approval',
        body: targetSnippet ? `${ap.tool || 'Tool'}: ${targetSnippet}` : 'Waiting for your confirmation.',
        taskId: t.id,
        actionLabel: t.id === selectedId ? 'Focus' : 'Open chat',
      });
    }

    // 2. Interrupted / outcome_unknown tasks needing owner or Overseer review
    for (const t of safeTasks) {
      if (t?.status !== 'blocked') continue;
      const code = t.blocker?.code || '';
      if (code !== 'OUTCOME_UNKNOWN' && code !== 'RESTART_RECONCILIATION') continue;
      items.push({
        id: `review:${t.id}`,
        kind: 'review',
        severity: 'high',
        badge: 'Needs review',
        title: t.title || 'Interrupted operation',
        body: String(t.blocker?.message || 'An interrupted command needs reconciliation before continuing.').slice(0, 140),
        taskId: t.id,
        actionLabel: 'Inspect',
      });
    }

    // 3. Open Overseer Advisor proposals (1-click Apply / Dismiss)
    const proposals = Array.isArray(advisor?.proposals) ? advisor.proposals : [];
    for (const p of proposals) {
      if (!p || p.status !== 'open') continue;
      const impact = p.impact === 'high' ? 'high' : p.impact === 'medium' ? 'medium' : 'low';
      items.push({
        id: `advisor:${p.id}`,
        kind: 'advisor',
        severity: impact,
        badge: `Advisor · ${impact}`,
        title: p.title || 'Improvement proposal',
        body: String(p.rationale || p.summary || '').slice(0, 160),
        proposalId: p.id,
      });
    }

    // 4. Overwatch security alerts
    const owAlerts = Number(overwatch?.unreadAlerts || 0);
    if (owAlerts > 0 || overwatch?.unreadReport) {
      items.push({
        id: 'overwatch:alerts',
        kind: 'overwatch',
        severity: owAlerts > 0 ? 'high' : 'medium',
        badge: 'Overwatch',
        title: owAlerts > 0 ? `${owAlerts} security alert${owAlerts === 1 ? '' : 's'}` : 'New Overwatch sweep report',
        body: 'Review security findings in the Overseer panel.',
      });
    }

    // 5. Smart setup nudges (dismissible per session)
    const ovSettings = overseer?.settings || {};
    if (ovSettings.enabled && ovSettings.posture === 'reactive' && !dismissedNudges.has('nudge:overseer-proactive')) {
      items.push({
        id: 'nudge:overseer-proactive',
        kind: 'nudge_overseer',
        severity: 'info',
        badge: 'Tip',
        title: 'Overseer is on Unblock Only',
        body: 'Enable Full Co-Pilot so Overseer coaches long runs mid-flight and audits premature stops.',
        actionLabel: 'Enable Full Co-Pilot',
      });
    }
    const htMode = hypertuner?.mode;
    const htObs = Number(hypertuner?.totalObservations || 0);
    if (htMode === 'passive' && htObs >= 3 && !dismissedNudges.has('nudge:hypertuner-active')) {
      items.push({
        id: 'nudge:hypertuner-active',
        kind: 'nudge_hypertuner',
        severity: 'info',
        badge: 'Tip',
        title: `HyperTuner has ${htObs} observations`,
        body: 'Switch from Passive to Active so sampling adapts automatically for tool loops.',
        actionLabel: 'Enable Active',
      });
    }

    // 6. Recently completed background chats
    for (const c of Array.isArray(completions) ? completions : []) {
      if (!c?.id) continue;
      items.push({
        id: `completed:${c.id}`,
        kind: 'completed',
        severity: 'low',
        badge: 'Finished',
        title: c.title || 'Conversation finished',
        body: 'Completed in the background.',
        taskId: c.id,
        actionLabel: 'Open chat',
      });
    }

    return items;
  }

  function observeTasksForNotifications(tasks) {
    if (!Array.isArray(tasks)) return;
    const activeSet = new Set(['running', 'verifying', 'recovering']);
    const curSelected = typeof selectedId !== 'undefined' ? selectedId : null;
    for (const t of tasks) {
      if (!t?.id) continue;
      const prev = prevTaskStatuses.get(t.id);
      if (prev && activeSet.has(prev) && t.status === 'completed' && t.id !== curSelected) {
        const existingIdx = recentCompletions.findIndex(c => c.id === t.id);
        if (existingIdx >= 0) recentCompletions.splice(existingIdx, 1);
        recentCompletions.unshift({ id: t.id, title: t.title || 'Conversation', at: Date.now() });
        if (recentCompletions.length > 6) recentCompletions.length = 6;
      }
      prevTaskStatuses.set(t.id, t.status);
    }
    // Remove completion notices for tasks the user already opened
    if (curSelected) {
      const idx = recentCompletions.findIndex(c => c.id === curSelected);
      if (idx >= 0) recentCompletions.splice(idx, 1);
    }
  }

  function currentNotificationItems() {
    return buildNotificationItems({
      tasks: typeof state !== 'undefined' ? state.tasks : [],
      advisor: typeof advisorData !== 'undefined' && advisorData ? advisorData : (typeof state !== 'undefined' ? state.advisor : null),
      overseer: typeof overseerData !== 'undefined' && overseerData ? overseerData : (typeof state !== 'undefined' ? state.overseer : null),
      hypertuner: typeof state !== 'undefined' ? state.hypertuner : null,
      overwatch: typeof overwatchData !== 'undefined' && overwatchData ? overwatchData : (typeof state !== 'undefined' ? state.overwatch : null),
      completions: recentCompletions,
      dismissedNudges: loadDismissedNudges(),
      selectedId: typeof selectedId !== 'undefined' ? selectedId : null,
    });
  }

  function renderNotificationsBadgeAndPopover() {
    if (typeof document === 'undefined') return;
    const btn = document.getElementById('notifications-toggle');
    const badge = document.getElementById('notifications-badge');
    const pop = document.getElementById('notifications-popover');
    const body = document.getElementById('notifications-popover-body');
    const items = currentNotificationItems();
    const count = items.length;
    const hasHigh = items.some(i => i.severity === 'high');

    if (btn && badge) {
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.classList.toggle('hidden', count === 0);
      badge.classList.toggle('is-urgent', hasHigh);
      btn.classList.toggle('has-unread', count > 0);
      btn.title = count === 0
        ? 'Notifications · All caught up'
        : `Notifications · ${count} item${count === 1 ? '' : 's'} need attention`;
    }

    if (!pop || !body || pop.classList.contains('hidden')) return;

    if (count === 0) {
      body.innerHTML = '<div class="notif-empty"><strong>All caught up</strong><p>Approvals, Advisor proposals, Overwatch alerts, and finished background runs appear here.</p></div>';
      return;
    }

    const html = items.map(item => {
      let actions = '';
      if (item.kind === 'advisor') {
        actions = `
          <button type="button" class="button button-primary notif-btn" data-notif-apply-proposal="${esc(item.proposalId)}" ${notifBusy ? 'disabled' : ''}>Apply</button>
          <button type="button" class="button button-quiet notif-btn" data-notif-dismiss-proposal="${esc(item.proposalId)}" ${notifBusy ? 'disabled' : ''}>Dismiss</button>
        `;
      } else if (item.kind === 'approval' || item.kind === 'review') {
        actions = `<button type="button" class="button button-secondary notif-btn" data-notif-open-task="${esc(item.taskId)}">${esc(item.actionLabel || 'Open')}</button>`;
      } else if (item.kind === 'overwatch') {
        actions = `<button type="button" class="button button-secondary notif-btn" data-notif-open-overseer>Review in Overseer</button>`;
      } else if (item.kind === 'nudge_overseer') {
        actions = `
          <button type="button" class="button button-primary notif-btn" data-notif-enable-copilot ${notifBusy ? 'disabled' : ''}>${esc(item.actionLabel)}</button>
          <button type="button" class="button button-quiet notif-btn" data-notif-dismiss-nudge="${esc(item.id)}">Dismiss</button>
        `;
      } else if (item.kind === 'nudge_hypertuner') {
        actions = `
          <button type="button" class="button button-primary notif-btn" data-notif-enable-hypertuner ${notifBusy ? 'disabled' : ''}>${esc(item.actionLabel)}</button>
          <button type="button" class="button button-quiet notif-btn" data-notif-dismiss-nudge="${esc(item.id)}">Dismiss</button>
        `;
      } else if (item.kind === 'completed') {
        actions = `
          <button type="button" class="button button-secondary notif-btn" data-notif-open-task="${esc(item.taskId)}">${esc(item.actionLabel || 'Open')}</button>
          <button type="button" class="button button-quiet notif-btn" data-notif-dismiss-completed="${esc(item.taskId)}">Dismiss</button>
        `;
      }
      return `
        <article class="notif-item is-${esc(item.severity)}">
          <div class="notif-item-head">
            <span class="notif-pill is-${esc(item.severity)}">${esc(item.badge)}</span>
            <strong class="notif-item-title">${esc(item.title)}</strong>
          </div>
          ${item.body ? `<p class="notif-item-body">${esc(item.body)}</p>` : ''}
          ${actions ? `<div class="notif-item-actions">${actions}</div>` : ''}
        </article>
      `;
    }).join('');

    body.innerHTML = `${html}<div class="notif-footer"><button type="button" class="button button-quiet notif-btn" data-notif-open-advisor>All Advisor proposals →</button></div>`;
  }

  function toggleNotificationsPopover(force) {
    if (typeof document === 'undefined') return;
    const pop = document.getElementById('notifications-popover');
    const btn = document.getElementById('notifications-toggle');
    if (!pop) return;
    const open = typeof force === 'boolean' ? force : pop.classList.contains('hidden');
    if (open && typeof closeAllPopovers === 'function') closeAllPopovers('notifications-popover');
    pop.classList.toggle('hidden', !open);
    btn?.setAttribute('aria-expanded', String(open));
    if (open) renderNotificationsBadgeAndPopover();
  }

  function bindNotificationsUi() {
    if (typeof document === 'undefined') return;
    const btn = document.getElementById('notifications-toggle');
    const pop = document.getElementById('notifications-popover');
    if (!btn || !pop || btn.dataset.notifBound === '1') return;
    btn.dataset.notifBound = '1';

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleNotificationsPopover();
    });

    pop.addEventListener('click', async (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      if (target.closest('[data-close-notifications-popover]')) {
        toggleNotificationsPopover(false);
        return;
      }
      const openTaskBtn = target.closest('[data-notif-open-task]');
      if (openTaskBtn) {
        const taskId = openTaskBtn.getAttribute('data-notif-open-task');
        toggleNotificationsPopover(false);
        if (taskId && typeof selectTask === 'function') await selectTask(taskId);
        return;
      }
      const dismissDoneBtn = target.closest('[data-notif-dismiss-completed]');
      if (dismissDoneBtn) {
        const taskId = dismissDoneBtn.getAttribute('data-notif-dismiss-completed');
        const idx = recentCompletions.findIndex(c => c.id === taskId);
        if (idx >= 0) recentCompletions.splice(idx, 1);
        renderNotificationsBadgeAndPopover();
        return;
      }
      const applyBtn = target.closest('[data-notif-apply-proposal]');
      if (applyBtn) {
        const id = applyBtn.getAttribute('data-notif-apply-proposal');
        if (!id || notifBusy) return;
        notifBusy = true;
        renderNotificationsBadgeAndPopover();
        try {
          if (typeof applyAdvisorProposal === 'function') await applyAdvisorProposal(id);
          else if (typeof api === 'function') await api('/api/advisor/apply', { method: 'POST', body: JSON.stringify({ id }) });
          if (typeof refresh === 'function') await refresh();
        } finally {
          notifBusy = false;
          renderNotificationsBadgeAndPopover();
        }
        return;
      }
      const dismissPropBtn = target.closest('[data-notif-dismiss-proposal]');
      if (dismissPropBtn) {
        const id = dismissPropBtn.getAttribute('data-notif-dismiss-proposal');
        if (!id || notifBusy) return;
        notifBusy = true;
        renderNotificationsBadgeAndPopover();
        try {
          if (typeof dismissAdvisorProposal === 'function') await dismissAdvisorProposal(id);
          else if (typeof api === 'function') await api('/api/advisor/dismiss', { method: 'POST', body: JSON.stringify({ id }) });
          if (typeof refresh === 'function') await refresh();
        } finally {
          notifBusy = false;
          renderNotificationsBadgeAndPopover();
        }
        return;
      }
      if (target.closest('[data-notif-enable-copilot]')) {
        if (notifBusy) return;
        notifBusy = true;
        renderNotificationsBadgeAndPopover();
        try {
          if (typeof api === 'function') {
            const updated = await api('/api/overseer', { method: 'PATCH', body: JSON.stringify({ posture: 'proactive' }) });
            if (typeof overseerData !== 'undefined') overseerData = updated;
          }
          if (typeof toast === 'function') toast('Overseer switched to Full Co-Pilot.');
          if (typeof refresh === 'function') await refresh();
        } catch (err) {
          if (typeof toast === 'function') toast(err?.message || 'Could not update Overseer.');
        } finally {
          notifBusy = false;
          renderNotificationsBadgeAndPopover();
        }
        return;
      }
      if (target.closest('[data-notif-enable-hypertuner]')) {
        if (notifBusy) return;
        notifBusy = true;
        renderNotificationsBadgeAndPopover();
        try {
          if (typeof api === 'function') {
            await api('/api/hypertuner', { method: 'PATCH', body: JSON.stringify({ mode: 'active' }) });
          }
          if (typeof toast === 'function') toast('HyperTuner switched to Active mode.');
          if (typeof refresh === 'function') await refresh();
        } catch (err) {
          if (typeof toast === 'function') toast(err?.message || 'Could not update HyperTuner.');
        } finally {
          notifBusy = false;
          renderNotificationsBadgeAndPopover();
        }
        return;
      }
      const dismissNudgeBtn = target.closest('[data-notif-dismiss-nudge]');
      if (dismissNudgeBtn) {
        const nudgeId = dismissNudgeBtn.getAttribute('data-notif-dismiss-nudge');
        if (nudgeId) {
          const set = loadDismissedNudges();
          set.add(nudgeId);
          saveDismissedNudges(set);
          renderNotificationsBadgeAndPopover();
        }
        return;
      }
      if (target.closest('[data-notif-open-overseer]')) {
        toggleNotificationsPopover(false);
        if (typeof toggleOverseerPopover === 'function') toggleOverseerPopover(true);
        return;
      }
      if (target.closest('[data-notif-open-advisor]')) {
        toggleNotificationsPopover(false);
        if (typeof openSettings === 'function') openSettings('advisor');
      }
    });

    document.addEventListener('click', (e) => {
      if (pop.classList.contains('hidden')) return;
      const target = e.target instanceof Node ? e.target : null;
      if (target && (pop.contains(target) || btn.contains(target))) return;
      toggleNotificationsPopover(false);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !pop.classList.contains('hidden')) {
        toggleNotificationsPopover(false);
      }
    });
  }

  const exported = {
    buildNotificationItems,
    observeTasks: observeTasksForNotifications,
    render: renderNotificationsBadgeAndPopover,
    toggle: toggleNotificationsPopover,
    bind: bindNotificationsUi,
  };

  if (typeof window !== 'undefined') {
    window.G0DNotifications = exported;
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bindNotificationsUi, { once: true });
    } else {
      bindNotificationsUi();
    }
  }
  globalThis.__G0DNotificationsModule = exported;
})();
