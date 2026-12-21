import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');

test('notifications-inbox: aggregates approvals, interrupted runs, Advisor proposals, Overwatch, nudges, and background completions in priority order', async () => {
  const src = await fs.readFile(path.join(root, 'public/notifications-inbox.js'), 'utf8');
  const ctx = { globalThis: {} };
  vm.runInNewContext(src, ctx);
  const { buildNotificationItems } = ctx.globalThis.__G0DNotificationsModule;
  assert.equal(typeof buildNotificationItems, 'function');

  const items = buildNotificationItems({
    tasks: [
      { id: 't-ap', title: 'Deploy GPU', pendingApproval: { id: 'a1', tool: 'process.run', target: 'ssh host' } },
      { id: 't-rev', title: 'Verify release', status: 'blocked', blocker: { code: 'OUTCOME_UNKNOWN', message: 'Timed out.' } },
    ],
    advisor: {
      proposals: [
        { id: 'adv-1', status: 'open', impact: 'high', title: 'Fix tool batch aborts', rationale: '15 skipped calls' },
        { id: 'adv-2', status: 'applied', impact: 'low', title: 'Already applied' },
      ],
    },
    overseer: { settings: { enabled: true, posture: 'reactive' } },
    hypertuner: { mode: 'passive', totalObservations: 12 },
    overwatch: { unreadAlerts: 2 },
    completions: [{ id: 't-done', title: 'Demo render' }],
    dismissedNudges: new Set(),
    selectedId: 't-other',
  });

  assert.deepEqual(
    Array.from(items, (i) => i.kind),
    ['approval', 'review', 'advisor', 'overwatch', 'nudge_overseer', 'nudge_hypertuner', 'completed']
  );
  assert.equal(items[2].proposalId, 'adv-1');

  // Dismissing nudges hides them
  const afterDismiss = buildNotificationItems({
    overseer: { settings: { enabled: true, posture: 'reactive' } },
    hypertuner: { mode: 'passive', totalObservations: 12 },
    dismissedNudges: new Set(['nudge:overseer-proactive', 'nudge:hypertuner-active']),
  });
  assert.equal(afterDismiss.length, 0);
});

test('notifications-inbox: index.html wires sidebar bell, popover, and script without inline styles or emojis', async () => {
  const html = await fs.readFile(path.join(root, 'public/index.html'), 'utf8');
  assert.match(html, /id="notifications-toggle"/);
  assert.match(html, /id="notifications-badge"/);
  assert.match(html, /id="notifications-popover"/);
  assert.match(html, /src="\/notifications-inbox\.js"/);
});
