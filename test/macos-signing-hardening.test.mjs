import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseMacCodesignDetails, verifyMacAppSignature } from '../src/updates.mjs';

test('verifyMacAppSignature rejects ad-hoc, missing TeamIdentifier, non-Developer-ID, and mismatched Team IDs', () => {
  const adhocOut = `Executable=/Applications/G0DM0D3.app/Contents/MacOS/G0DM0D3
Identifier=local.g0dc0d3.operator
Signature=adhoc
TeamIdentifier=not set
`;
  const parsedAdhoc = parseMacCodesignDetails(adhocOut);
  assert.equal(parsedAdhoc.adhoc, true);
  assert.equal(parsedAdhoc.teamId, null);
  assert.equal(parsedAdhoc.hasDeveloperId, false);
  assert.throws(() => verifyMacAppSignature(adhocOut), /ad-hoc signature/i);

  const missingTeamOut = `Authority=Developer ID Application: Example Corp (ABCDE12345)
TeamIdentifier=not set
`;
  assert.throws(() => verifyMacAppSignature(missingTeamOut), /TeamIdentifier/i);

  const nonDevIdOut = `Authority=Apple Development: dev@example.com (ABCDE12345)
TeamIdentifier=ABCDE12345
`;
  assert.throws(() => verifyMacAppSignature(nonDevIdOut), /Developer ID Application/i);

  const validOut = `Executable=/Volumes/G0DM0D3/G0DM0D3.app/Contents/MacOS/G0DM0D3
Identifier=local.g0dc0d3.operator
Authority=Developer ID Application: Lysios Inc (ABCDE12345)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
TeamIdentifier=ABCDE12345
`;
  assert.throws(() => verifyMacAppSignature(validOut, { expectedTeamId: 'ZZZZZ99999' }), /does not match installed app/i);

  const ok = verifyMacAppSignature(validOut, { expectedTeamId: 'ABCDE12345' });
  assert.equal(ok.adhoc, false);
  assert.equal(ok.teamId, 'ABCDE12345');
  assert.equal(ok.hasDeveloperId, true);
});

test('release workflow and package-macos.sh enforce fail-closed Developer ID signing and notarization', () => {
  const releaseYml = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const pkgSh = readFileSync(new URL('../scripts/package-macos.sh', import.meta.url), 'utf8');

  assert.match(releaseYml, /G0D_REQUIRE_SIGNED_RELEASE:\s*(?:'1'|\$\{\{\s*steps\.cert\.outputs\.require_signed\s*\}\})/);
  assert.match(releaseYml, /require_signed=1/);
  assert.match(releaseYml, /allow_unsigned_macos:[\s\S]*?default:\s*false/);
  assert.match(releaseYml, /verify:\s+needs: preflight/);
  assert.match(releaseYml, /if: needs\.preflight\.outputs\.mac_signing != 'adhoc'/);
  assert.match(releaseYml, /if \[ "\$MAC_SIGNING" = "adhoc" \]; then\s+printf/);
  assert.match(releaseYml, /--prerelease --latest=false/);
  assert.match(pkgSh, /Authority=Developer ID Application:/);
  assert.match(pkgSh, /TeamIdentifier=\[A-Z0-9\]\{10\}/);
  assert.match(pkgSh, /spctl --assess --type execute/);
  assert.match(pkgSh, /xcrun stapler validate/);
});

test('macOS installer retries transient image locks only and never skips verification', { skip: process.platform === 'win32' }, () => {
  const pkg = readFileSync(new URL('../scripts/package-macos.sh', import.meta.url), 'utf8');
  const block = pkg.match(/^retry_hdiutil\(\) \{[\s\S]*?^retry_hdiutil verify "\$dmg"$/m)[0];
  const simulate = (operation, error, failures) => spawnSync('/bin/sh', ['-c', `
    set -eu
    volume_mib=128 dmg_root="test root" dmg="test image.dmg"
    sleep() { :; }
    hdiutil() {
      echo "$1"
      if [ "$1" = "$operation" ] && [ "$attempt" -le "$failures" ]; then
        echo "$error" >&2
        return 17
      fi
    }
    ${block}
    echo verified
  `], { encoding: 'utf8', env: { operation, error, failures: String(failures) } });
  for (const [op, error] of [['create', 'Resource busy'], ['verify', 'Resource temporarily unavailable']]) {
    const retry = simulate(op, error, 1);
    assert.equal(retry.status, 0);
    assert.equal(retry.stdout, 'create\nverify\nverified\n');
    assert.equal(retry.stderr, op + '\n' + error + '\n');
    const delayed = simulate(op, error, 4);
    assert.equal(delayed.status, 0);
    assert.equal(delayed.stdout, 'create\nverify\nverified\n');
    assert.equal(delayed.stderr, (op + '\n' + error + '\n').repeat(4));
    for (const [message, count] of [[error, 5], ['Permission denied', 1]]) {
      const failed = simulate(op, message, 10);
      assert.equal(failed.status, 17);
      assert.equal(failed.stderr, (op + '\n' + message + '\n').repeat(count));
      assert.equal(failed.stdout, op === 'create' ? '' : 'create\n');
    }
  }
});
