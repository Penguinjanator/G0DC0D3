import { readAppBundleJs } from './helpers/frontend-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { Runtime } from '../src/runtime.mjs';
import { evaluateTask } from '../src/evaluator.mjs';

test('v0.3.4 sequential reads of different line ranges in a large file never trip stall_read_loop or force-compact', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-v034-data-'));
  const wsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'g0d-v034-ws-'));
  const bigLines = Array.from({ length: 1800 }, (_, i) => `// line ${i + 1}: const v${i + 1} = ${i + 1};`).join('\n');
  await fs.writeFile(path.join(wsDir, 'index.html'), bigLines, 'utf8');

  let step = 0;
  const sequentialReaderProvider = {
    id: 'seq-reader',
    label: 'Sequential Reader',
    model: 'seq-reader',
    kind: 'live',
    tier: 'standard',
    available: true,
    async turn() {
      step++;
      if (step <= 9) {
        const startLine = (step - 1) * 200 + 1;
        const endLine = startLine + 199;
        return {
          type: 'tool',
          calls: [{ id: `r_${step}`, name: 'repo.read', args: { path: 'index.html', startLine, endLine } }],
        };
      }
      return {
        type: 'message',
        text: 'Read all 1,800 lines of index.html cleanly with zero false stall or compaction!',
        finish: 'done',
      };
    },
  };

  const runtime = new Runtime({
    dataDir,
    providers: new Map([['seq-reader', sequentialReaderProvider]]),
    evaluator: evaluateTask,
    startScheduler: false,
  });
  try {
    const task = await runtime.createTask({
      title: 'Large file sequential read',
      objective: 'Inspect index.html thoroughly and summarize it.',
      workspace: wsDir,
      workspaceKind: 'conversation',
      providers: ['seq-reader'],
      acceptance: { mode: 'owner' },
    });
    const done = await runtime.run(task.id);
    const events = runtime.store.getEvents(task.id);
    const compactedEvents = events.filter(e => e.type === 'task.compacted');
    assert.ok(['completed', 'waiting_input'].includes(done.status), `Expected completed/waiting_input, got ${done.status}`);
    assert.notEqual(done.blocker?.code, 'NO_PROGRESS', 'Must not set a NO_PROGRESS blocker on sequential slice reads');
    assert.equal(compactedEvents.length, 0, 'Must never force-compact on sequential reads of distinct line ranges');
    assert.equal(step, 10);
  } finally {
    await runtime.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(wsDir, { recursive: true, force: true });
  }
});

test('v0.3.4 broker repo.read default window handles 32 KiB offset reads and 750-line slices + calm UX contracts', async () => {
  const brokerSrc = await fs.readFile(new URL('../src/broker.mjs', import.meta.url), 'utf8');
  const appSrc = await readAppBundleJs();
  assert.ok(brokerSrc.includes('startLine + 749'), 'lineMode window should allow up to 750 lines per read');
  assert.ok(brokerSrc.includes('limit = call.args.limit || 32768'), 'offset mode default should be 32 KiB');
  assert.ok(!appSrc.includes('class="compact-summary-card"'), 'Main chat prose must not splash Compacted cards');
  assert.ok(appSrc.includes('id="live-rail-reasoning"') && appSrc.includes('thinking-embedded'), 'Live reasoning must stay unified inside the calm live-work-rail card');
  assert.ok(appSrc.includes('live-spine-list'), 'Chronological activity & recovery spine must unify inside live-work-rail');
});

test('v0.3.4 ACP protocol clarity, zero timeout-cascade fallback, thinking-loop watchdog & steer session drop', async () => {
  const providersSrc = (await fs.readFile(new URL('../src/providers-http.mjs', import.meta.url), 'utf8'))
    + '\n' + (await fs.readFile(new URL('../src/providers-cli.mjs', import.meta.url), 'utf8'));
  const acpSrc = await fs.readFile(new URL('../src/acp-client.mjs', import.meta.url), 'utf8');
  const runtimeSrc = (await fs.readFile(new URL('../src/runtime.mjs', import.meta.url), 'utf8'))
    + '\n' + (await fs.readFile(new URL('../src/runtime-turns.mjs', import.meta.url), 'utf8'))
    + '\n' + (await fs.readFile(new URL('../src/runtime-recovery.mjs', import.meta.url), 'utf8'))
    + '\n' + (await fs.readFile(new URL('../src/runtime-lifecycle.mjs', import.meta.url), 'utf8'));

  // 1. Prompt protocol clarifies Host-Mediated JSON Tool Bridge so high-reasoning models don't spiral
  assert.ok(providersSrc.includes('HOST-MEDIATED JSON TOOL BRIDGE'), 'AntigravityCliProvider must frame JSON bridge unambiguously');
  assert.ok(providersSrc.includes('no tool-access conflict') || providersSrc.includes('There is NO conflict'), 'Prompt must reconcile plan-mode sandbox vs JSON tool bridge');

  // 2. STREAM_IDLE_TIMEOUT & THINKING_LOOP_TIMEOUT never fall through into a second 180s subprocess hang
  const catchIdx = providersSrc.indexOf("if (acpErr?.code === 'cancelled'");
  assert.ok(catchIdx > 0);
  const catchLine = providersSrc.slice(catchIdx, catchIdx + 320);
  assert.ok(catchLine.includes("'STREAM_IDLE_TIMEOUT'"), 'ACP catch must rethrow STREAM_IDLE_TIMEOUT immediately');
  assert.ok(catchLine.includes("'THINKING_LOOP_TIMEOUT'"), 'ACP catch must rethrow THINKING_LOOP_TIMEOUT immediately');

  // 3. ACP effort-scaled idle timeout & hard task deadline (no premature 135s reasoning cutoff)
  assert.ok(acpSrc.includes('STREAM_IDLE_TIMEOUT'), 'AcpClient must enforce sliding stream inactivity timeout');
  assert.ok(acpSrc.includes('effortIdleCeilingMs'), 'AcpClient idle timeout cap should scale with effort level');

  // 4. Runtime drops ACP session on steer preemption and avoids timeout retry cascades
  assert.ok(runtimeSrc.includes('STREAM_IDLE_TIMEOUT'), 'Runtime timeout handler must cover STREAM_IDLE_TIMEOUT');
  assert.ok(runtimeSrc.includes('if (turnPreemptedBySteer)') && runtimeSrc.includes('dropTaskSession'), 'Runtime must drop stale ACP session on steer preemption');
});
