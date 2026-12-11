import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { prepareMarketplace, completeMarketplace } from '../scripts/lib/repack-marketplace-review.mjs';
const old = 'b'.repeat(40), snapshot = 'a'.repeat(40), archive = 'c'.repeat(64), endpoint = 'sha256:' + createHash('sha256').update('https://github.com/nisavid/impeccable.git').digest('hex');
const binding = { previous: old, snapshot, archiveSha256: archive, candidate: 'candidate', endpoint, authorizedRemovals: [], qualification: { candidate: 'candidate', releaseId: 123, assetId: 456, snapshot, archiveSha256: archive, qualified: true } };
const plan = () => ({ status: 'ready', destination: { ref: 'refs/heads/marketplace', endpoint_fingerprint: endpoint, config_profile: 'host-compatible' }, source_sha: snapshot, request: { source_sha: snapshot, removal_authorized_commits: [] }, target: { present: true, sha: old }, target_only_shas: [], push: { source_sha: snapshot, ref: 'refs/heads/marketplace', refspec: `${snapshot}:refs/heads/marketplace`, expected_target: { present: true, sha: old }, lease: `--force-with-lease=refs/heads/marketplace:${old}` } });
const pack = p => { const bytes = Buffer.from(JSON.stringify(p)); return [bytes, createHash('sha256').update(bytes).digest('hex')]; };
test('binds a reviewed plan and requires matching verified completion and readback', () => {
  const prepared = prepareMarketplace(...pack(plan()), binding);
  const receipt = { status: 'verified', source_sha: snapshot, destination: { ref: 'refs/heads/marketplace', endpoint_fingerprint: endpoint } };
  assert.equal(completeMarketplace(prepared, receipt, { ref: 'refs/heads/marketplace', sha: snapshot, endpoint, catalogMatches: true }).outcome, 'marketplace-verified');
  assert.throws(() => completeMarketplace(prepared, { ...receipt, status: 'unknown' }, { ref: 'refs/heads/marketplace', sha: snapshot, endpoint, catalogMatches: true }), /reconcile/);
});
test('rejects changed lease, unauthorized removals and unqualified candidate', () => {
  const p = plan(); p.target.sha = 'e'.repeat(40); assert.throws(() => prepareMarketplace(...pack(p), binding), /plan mismatch/);
  const q = plan(); q.target_only_shas = ['e'.repeat(40)]; assert.throws(() => prepareMarketplace(...pack(q), binding), /authorization/);
  assert.throws(() => prepareMarketplace(...pack(plan()), { ...binding, qualification: { ...binding.qualification, archiveSha256: 'f'.repeat(64) } }), /qualification/);
});

test('existing-marketplace route binds qualification, reviewed executor and final readback', async () => {
  const { advanceReviewedMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const bytes = Buffer.from('fixture'); const hash = createHash('sha256').update(bytes).digest('hex');
  const bound = { ...binding, archiveSha256: hash, qualification: { ...binding.qualification, archiveSha256: hash } };
  const request = { candidate: 'candidate', commit: snapshot, tag: 'repack-v4.10.0', assetName: 'asset.zip' };
  let ref = old, writes = 0;
  const adapter = {
    async verifyBoundary() { return { custody: 'held', inventory: 'complete', candidate: request.candidate }; },
    async readAssetId() { return 456; },
    async verifyQualification() { return bound.qualification; },
    async readTag() { return snapshot; }, async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async readAssetObservation() { return { releaseId: 123, assetId: 456, bytes }; }, async verifyMarketplaceCandidate() { return true; },
    async readMarketplace() { return ref; },
    async executeReviewedPlan() { writes++; ref = snapshot; return { status: 'verified', source_sha: snapshot, destination: { ref: 'refs/heads/marketplace', endpoint_fingerprint: endpoint } }; },
    async readMarketplaceEvidence() { return { ref: 'refs/heads/marketplace', sha: ref, endpoint, catalogMatches: true }; },
  };
  assert.equal((await advanceReviewedMarketplace(adapter, request, bytes, ...pack(plan()), bound)).outcome, 'marketplace-verified');
  await assert.rejects(advanceReviewedMarketplace(adapter, request, bytes, ...pack(plan()), bound), /reconcile/);
  assert.equal(writes, 1);
});

test('rejects a ready plan without the selected host-compatible profile', () => {
  const p = plan(); p.destination.config_profile = 'hardened';
  assert.throws(() => prepareMarketplace(...pack(p), binding), /plan mismatch/);
});

test('lost acknowledgement recovers read-only only after custody and attempt settlement', async () => {
  const { recoverReviewedMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const bytes = Buffer.from('fixture'), hash = createHash('sha256').update(bytes).digest('hex');
  const bound = { ...binding, archiveSha256: hash, qualification: { ...binding.qualification, archiveSha256: hash } };
  const request = { candidate: 'candidate', commit: snapshot, tag: 'repack-v4.10.0', assetName: 'asset.zip' };
  let writes = 0, settled = false, ref = snapshot;
  const adapter = {
    async verifyBoundary() { return { custody: 'held', inventory: 'complete', candidate: request.candidate, attemptSettled: settled }; },
    async readAssetId() { return 456; },
    async verifyQualification() { return bound.qualification; }, async readTag() { return snapshot; },
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; }, async readAssetObservation() { return { releaseId: 123, assetId: 456, bytes }; },
    async readMarketplaceEvidence() { return { ref: 'refs/heads/marketplace', sha: ref, endpoint, catalogMatches: true }; },
    async executeReviewedPlan() { writes++; },
  };
  await assert.rejects(recoverReviewedMarketplace(adapter, request, bytes, ...pack(plan()), bound), /settled/);
  settled = true;
  assert.equal((await recoverReviewedMarketplace(adapter, request, bytes, ...pack(plan()), bound)).outcome, 'marketplace-verified');
  ref = 'f'.repeat(40);
  await assert.rejects(recoverReviewedMarketplace(adapter, request, bytes, ...pack(plan()), bound), /reconcile/);
  assert.equal(writes, 0);
});

test('detects a changed release asset after reviewed marketplace execution', async () => {
  const { advanceReviewedMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const bytes = Buffer.from('fixture'), hash = createHash('sha256').update(bytes).digest('hex');
  const bound = { ...binding, archiveSha256: hash, qualification: { ...binding.qualification, archiveSha256: hash } };
  const request = { candidate: 'candidate', commit: snapshot, tag: 'repack-v4.10.0', assetName: 'asset.zip' };
  let ref = old, asset = bytes;
  const adapter = {
    async verifyBoundary() { return { custody: 'held', inventory: 'complete', candidate: request.candidate }; },
    async verifyQualification() { return bound.qualification; }, async readTag() { return snapshot; },
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async readAssetObservation() { return { releaseId: 123, assetId: 456, bytes: asset }; },
    async verifyMarketplaceCandidate() { return true; }, async readMarketplace() { return ref; },
    async executeReviewedPlan() { ref = snapshot; asset = Buffer.from('replaced'); return { status: 'verified', source_sha: snapshot, destination: { ref: 'refs/heads/marketplace', endpoint_fingerprint: endpoint } }; },
    async readMarketplaceEvidence() { return { ref: 'refs/heads/marketplace', sha: ref, endpoint, catalogMatches: true }; },
  };
  await assert.rejects(advanceReviewedMarketplace(adapter, request, bytes, ...pack(plan()), bound), /asset conflict/);
  assert.equal(ref, snapshot); // The write has happened; this detects rather than prevents it.
});

test('recovery detects an asset change during marketplace readback without executing', async () => {
  const { recoverReviewedMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const bytes = Buffer.from('fixture'), hash = createHash('sha256').update(bytes).digest('hex');
  const bound = { ...binding, archiveSha256: hash, qualification: { ...binding.qualification, archiveSha256: hash } };
  const request = { candidate: 'candidate', commit: snapshot, tag: 'repack-v4.10.0', assetName: 'asset.zip' };
  let asset = bytes, executions = 0;
  const adapter = {
    async verifyBoundary() { return { custody: 'held', inventory: 'complete', candidate: request.candidate, attemptSettled: true }; },
    async verifyQualification() { return bound.qualification; }, async readTag() { return snapshot; },
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async readAssetObservation() { return { releaseId: 123, assetId: 456, bytes: asset }; },
    async readMarketplaceEvidence() { asset = Buffer.from('replaced'); return { ref: 'refs/heads/marketplace', sha: snapshot, endpoint, catalogMatches: true }; },
    async executeReviewedPlan() { executions++; },
  };
  await assert.rejects(recoverReviewedMarketplace(adapter, request, bytes, ...pack(plan()), bound), /asset conflict/);
  assert.equal(executions, 0);
});
