import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dispatchFirstRelease } from '../scripts/lib/repack-first-release-dispatch.mjs';

const bytes = Buffer.from('candidate'), hash = createHash('sha256').update(bytes).digest('hex');
const request = { candidate: 'candidate', commit: 'a'.repeat(40), tag: 'repack-v4.10.0', assetName: 'asset.zip', assetSha256: hash, previous: null, target: 'a'.repeat(40) };
const requestBytes = Buffer.from(JSON.stringify(request));
function fixture() {
  let tag = null, release = null, asset = null, market = null;
  const adapter = {
    async verifyBoundary() { return { candidate: request.candidate, custody: 'held', inventory: 'complete', attemptSettled: true }; },
    async verifyQualification() { return { candidate: request.candidate, snapshot: request.commit, archiveSha256: hash, qualified: true, releaseId: 123, assetId: 456 }; },
    async readTag() { return tag; }, async createTag(v) { tag = v; },
    async readDraft() { return release; }, async createDraft(v) { release = { ...v, id: 123 }; },
    async readRelease() { return release; }, async publishRelease() { release.draft = false; },
    async readAssetObservation() { return asset && { releaseId: 123, assetId: 456, bytes: asset }; },
    async readAssetIdentity() { return asset && { releaseId: 123, assetId: 456 }; }, async uploadAsset(_id, v) { asset = v; },
    async verifyMarketplaceCandidate() { return true; }, async readMarketplace() { return market; },
    async advanceMarketplace(_old, target) { market = target; }, async verifyMarketplace(target) { return market === target; },
  };
  return adapter;
}
test('the same dispatcher executes each independently admitted effect against an offline adapter', async () => {
  const adapter = fixture();
  for (const operation of ['tag', 'draft', 'publish', 'marketplace']) {
    const result = await dispatchFirstRelease({ operation, request, bytes, adapter });
    assert.match(result.outcome, /verified/);
  }
});
test('the deleted marketplace operations never access the adapter', async () => {
  const adapter = new Proxy({}, { get() { assert.fail('provider accessed'); } });
  for (const operation of ['plan-marketplace', 'plan-versionkeeping', 'marketplace-reviewed', 'marketplace-recover']) {
    await assert.rejects(dispatchFirstRelease({ operation, request, bytes, adapter }), /unsupported first-release operation/, operation);
  }
});
