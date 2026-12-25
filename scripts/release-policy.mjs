import { pathToFileURL } from 'node:url';
import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

export function validateReleasePolicy({ tag, prerelease = false, allowUnsignedMac = false }) {
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag || '')) throw new Error('Invalid release tag');
  if (tag.includes('-') && !prerelease) throw new Error('A prerelease tag must be explicitly marked as a prerelease; it cannot enter the stable channel.');
  return { tag, prerelease, allowUnsignedMac };
}

// Only availability flags reach preflight. Both architectures must use the
// same signing mode, and signed builds must pass final DMG verification.
export function macSigningMode(policy, hasCertificate, hasNotary) {
  if (hasCertificate && hasNotary) return 'developer-id';
  if (policy.allowUnsignedMac) return 'adhoc';
  if (!hasCertificate) throw new Error('Missing macOS Developer ID inputs. Refusing to publish an ad-hoc build.');
  throw new Error('Missing Apple notarization inputs. Refusing to publish an unnotarized build.');
}

// Recheck the actual publish inputs after the matrix builds merge. Tag events
// have no workflow_dispatch inputs, so an absent flag means stable.
export function verifyPublishAssets({ tag, prerelease, signing, files }) {
  if (!['developer-id', 'adhoc'].includes(signing)) throw new Error('Missing macOS signing result.');
  validateReleasePolicy({ tag, prerelease, allowUnsignedMac: signing === 'adhoc' });
  const version = tag.slice(1);
  const expected = [
    `G0DM0D3-${version}-windows-x64.zip`,
    ...['arm64', 'x64'].flatMap(arch => [
      `G0DM0D3-${version}-macos-${arch}.dmg`,
      `g0dm0d3-${version}-linux-${arch}.tar.gz`,
      `g0dm0d3_${version}_${arch === 'x64' ? 'amd64' : arch}.deb`,
    ]),
  ];
  const missing = expected.filter(name => !files.includes(name));
  const extra = files.filter(name => !expected.includes(name));
  if (missing.length || extra.length || files.length !== expected.length)
    throw new Error(`Release assets do not match ${tag}. Missing [${missing.join(', ')}]. Unexpected [${extra.join(', ')}].`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--check-assets') {
    verifyPublishAssets({ tag: process.env.TAG, prerelease: process.env.PRERELEASE === 'true',
      signing: process.env.MAC_SIGNING, files: readdirSync('release-assets') });
    process.exit(0);
  }
  const { RAW_INPUT_TAG, RAW_REF, REF_TYPE, HAS_CERTIFICATE, HAS_NOTARY, GITHUB_OUTPUT } = process.env;
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  const tag = RAW_INPUT_TAG || (REF_TYPE === 'tag' ? RAW_REF : '') || `v${version}`;
  const policy = validateReleasePolicy({ tag, prerelease: process.env.PRERELEASE === 'true', allowUnsignedMac: process.env.ALLOW_UNSIGNED === 'true' });
  // workflow_dispatch may run on a branch while naming an existing tag. Never
  // label binaries built from one commit as a release of another commit.
  let taggedCommit;
  try { taggedCommit = execFileSync('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
  if (taggedCommit && taggedCommit !== execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()) throw new Error('Release tag points to a different commit than this build. Check out the tag or choose a new version.');
  if (tag !== `v${version}`) throw new Error(`Tag ${tag} does not match package.json version ${version}`);
  const signing = macSigningMode(policy, HAS_CERTIFICATE === 'true', HAS_NOTARY === 'true');
  console.log(`${tag} macOS signing mode = ${signing}`);
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `version=${version}\nmac_signing=${signing}\n`);
}
