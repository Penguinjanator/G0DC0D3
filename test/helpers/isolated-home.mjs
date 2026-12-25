// Test entry points must not discover the developer's installed app data, model
// caches, saved chats, hooks, or integration configuration via os.homedir().
// Explicit fixture homes supplied by individual tests continue to work.
import os from 'node:os';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const fixtureHome = realpathSync(mkdtempSync(join(os.tmpdir(), 'g0d-test-home-')));
os.homedir = () => fixtureHome;
syncBuiltinESMExports();
process.env.NODE_ENV = 'test';
process.env.G0D_TEST_SKIP_PS_PROBE = '1';
process.on('exit', () => { rmSync(fixtureHome, { recursive: true, force: true }); });
