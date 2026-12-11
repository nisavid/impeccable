import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateReleaseIdentity } from '../scripts/lib/repack-release-identity.mjs';
const reservationSha = 'a'.repeat(64), inputs = 'b'.repeat(64), archive = 'c'.repeat(64), commit = 'd'.repeat(40);
const reservation = { schema: 1, version: '4.10.0', binding: { inputsSha256: inputs } };
const candidate = { version: '4.10.0', tag: 'repack-v4.10.0', reservationSha256: reservationSha, archive: { name: 'impeccable-4.10.0.zip', sha256: archive } };
const snapshot = { candidate: reservationSha, reservationSha256: reservationSha, inputsSha256: inputs, commit };
const request = { candidate: reservationSha, reservation: { sha256: reservationSha }, tag: candidate.tag, assetName: candidate.archive.name, assetSha256: archive, commit };
test('binds tag and asset to the reserved candidate and snapshot', () => {
  assert.equal(validateReleaseIdentity(request, reservation, candidate, snapshot), '4.10.0');
  assert.throws(() => validateReleaseIdentity({ ...request, tag: 'repack-v9.0.0' }, reservation, candidate, snapshot), /mismatch/);
  assert.throws(() => validateReleaseIdentity({ ...request, assetName: 'impeccable-9.0.0.zip' }, reservation, candidate, snapshot), /mismatch/);
  assert.throws(() => validateReleaseIdentity(request, reservation, candidate, { ...snapshot, inputsSha256: 'e'.repeat(64) }), /mismatch/);
});
test('titles a release Impeccable and its version, never its repack-v tag', async () => {
  const { releaseTitle } = await import('../scripts/lib/repack-release-identity.mjs');
  assert.equal(releaseTitle('repack-v4.10.0'), 'Impeccable 4.10.0');
  assert.equal(releaseTitle('repack-v4.10.1+from.4.10.0'), 'Impeccable 4.10.1+from.4.10.0');
  for (const tag of ['repack-v', 'skill-v4.10.0', 'Impeccable 4.10.0', undefined]) assert.throws(() => releaseTitle(tag), /invalid release tag/);
});
