#!/usr/bin/env node
// Live coding benchmark from a terminal. Keys come from the environment only:
// saved app keys can be read by the app alone, so for those use Settings → Advanced → Open diagnostics.
import path from 'node:path';
import { parseArgs } from 'node:util';
import { environmentProviders } from '../src/providers-cli.mjs';
import { environmentSecrets } from '../src/privacy.mjs';
import { createModelCatalog } from '../src/model-catalog.mjs';
import { createVeniceCatalog } from '../src/venice-catalog.mjs';
import { runPolyglot } from '../src/polyglot-benchmark.mjs';

try {
  const { values } = parseArgs({ options: { provider: { type: 'string' }, limit: { type: 'string', default: '34' }, 'max-cost': { type: 'string' }, out: { type: 'string', default: '.g0dc0d3/benchmarks/live' } } });
  const limit = Number(values.limit), maxCostUsd = Number(values['max-cost']);
  if (!values.provider || !values['max-cost']) throw new Error('Usage: node bench/polyglot.mjs --provider venice:MODEL --max-cost 5 [--limit 34] [--out FOLDER]\nSet G0D_VENICE_MODELS=MODEL and VENICE_API_KEY first. Repeat the command to continue a stopped run.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 34) throw new Error('--limit must be from 1 to 34.');
  const providers = new Map(environmentProviders()), provider = providers.get(values.provider);
  if (!provider) throw new Error(`"${values.provider}" is not connected. Available: ${[...providers.keys()].join(', ') || 'none'}`);
  await createVeniceCatalog(providers).list(); // Current Venice prices.
  const controller = new AbortController();
  process.once('SIGINT', () => { process.stderr.write('Stopping…\n'); controller.abort(); });
  let shown = 0;
  const dir = path.resolve(values.out);
  const report = await runPolyglot({ dir, provider, limit, maxCostUsd, modelCatalog: await createModelCatalog({ dataDir: dir }), outboundSecrets: environmentSecrets, signal: controller.signal, onProgress: ({ results, summary }) => {
    for (; shown < results.length; shown++) process.stderr.write(`${shown + 1}/${summary.planned} ${results[shown].id}: ${results[shown].error || (results[shown].passedAt ? `passed (try ${results[shown].passedAt})` : 'failed')}\n`);
  } });
  process.stdout.write(`${report.status}: ${report.summary.passedFirstTry}/${report.summary.graded} first try, ${report.summary.passedWithinTwo}/${report.summary.graded} within two, about $${report.summary.costUsd}\n${path.join(dir, 'RESULTS.md')}\n`);
  process.exitCode = report.status === 'completed' ? 0 : 1;
} catch (cause) { process.stderr.write(`${cause.message}\n`); process.exitCode = 2; }
