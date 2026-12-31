import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { gate3 } from '../scripts/lib/repack-gate3.mjs';

function fixture() {
  let tag = null, draft = null, asset = null, calls = [];
  const bytes = Buffer.from('candidate');
  return {
    bytes, calls,
    adapter: {
      async verifyBoundary() { calls.push('boundary'); return { custody: 'held', inventory: 'complete', candidate: 'candidate-1', attemptSettled: true }; },
      async readTag() { calls.push('read-tag'); return tag; },
      async createTag(value) { calls.push('create-tag'); if (tag) throw Error('tag exists'); tag = value; },
      async readDraft() { calls.push('read-draft'); return draft; },
      async createDraft(value) { calls.push('create-draft'); draft = { ...value, id: 123 }; },
      async readAssetObservation() { calls.push('read-asset'); return asset ? { releaseId: 123, assetId: 456, bytes: asset } : null; },
      async readAssetIdentity() { return asset ? { releaseId: 123, assetId: 456 } : null; },
      async uploadAsset(_id, value) { calls.push('upload'); asset = Buffer.from(value); },
    },
    setTag(value) { tag = value; }, setDraft(value) { draft = { ...value, id: 123 }; }, setAsset(value) { asset = value; },
  };
}
const request = { candidate: 'candidate-1', tag: 'repack-v4.10.0', commit: 'a'.repeat(40), assetName: 'impeccable-4.10.0.zip' };

test('creates a draft and reads back the exact asset; retry is idempotent', async () => {
  const f = fixture();
  assert.equal((await gate3(f.adapter, request, f.bytes)).outcome, 'draft-verified');
  await gate3(f.adapter, request, f.bytes);
  assert.equal(f.calls.filter(x => x === 'create-tag').length, 1);
  assert.equal(f.calls.filter(x => x === 'create-draft').length, 1);
  assert.equal(f.calls.filter(x => x === 'upload').length, 1);
});

test('asks for a draft titled Impeccable and the version, and refuses a draft readback with another title', async () => {
  const f = fixture(); const created = [];
  const create = f.adapter.createDraft;
  f.adapter.createDraft = async value => { created.push(value); await create(value); };
  await gate3(f.adapter, request, f.bytes);
  assert.deepEqual(created, [{ tag: request.tag, title: 'Impeccable 4.10.0', draft: true, prerelease: false }]);
  for (const title of ['repack-v4.10.0', 'Impeccable 4.10.1', undefined]) {
    const g = fixture();
    g.adapter.createDraft = async value => { g.setDraft({ ...value, title }); };
    await assert.rejects(gate3(g.adapter, request, g.bytes), /draft conflict or failed readback/, String(title));
    assert.ok(!g.calls.includes('upload'));
    const h = fixture(); h.setTag(request.commit); h.setDraft({ tag: request.tag, title, draft: true, prerelease: false });
    await assert.rejects(gate3(h.adapter, request, h.bytes), /draft conflict or failed readback/, String(title));
    assert.ok(!h.calls.includes('upload'));
  }
});

test('refuses to finish when the draft title changes after the upload', async () => {
  const f = fixture(); let reads = 0;
  const read = f.adapter.readDraft;
  f.adapter.readDraft = async () => { const draft = await read(); return draft && (++reads === 3 ? { ...draft, title: 'repack-v4.10.0' } : draft); };
  await assert.rejects(gate3(f.adapter, request, f.bytes), /draft changed/);
  assert.equal(f.calls.filter(x => x === 'upload').length, 1);
});

test('stops before mutation when inventory is unknown', async () => {
  const f = fixture(); f.adapter.verifyBoundary = async () => ({ custody: 'held', inventory: 'unknown', candidate: 'candidate-1' });
  await assert.rejects(gate3(f.adapter, request, f.bytes), /boundary/);
  assert.deepEqual(f.calls, []);
});

test('resumes a matching interrupted draft without replacing a conflicting asset', async () => {
  const f = fixture(); f.setTag(request.commit); f.setDraft({ id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: true, prerelease: false });
  await gate3(f.adapter, request, f.bytes);
  assert.ok(!f.calls.includes('create-tag') && !f.calls.includes('create-draft'));
  f.setAsset(Buffer.from('different'));
  await assert.rejects(gate3(f.adapter, request, f.bytes), /asset conflict/);
  assert.equal(f.calls.filter(x => x === 'upload').length, 1);
});

test('reconciles a lost upload response before retrying', async () => {
  const f = fixture();
  const upload = f.adapter.uploadAsset;
  f.adapter.uploadAsset = async (id, value) => { await upload(id, value); throw Error('response lost'); };
  await assert.rejects(gate3(f.adapter, request, f.bytes), /response lost/);
  await gate3(f.adapter, request, f.bytes);
  assert.equal(f.calls.filter(x => x === 'upload').length, 1);
});

test('rejects an existing tag for a different commit before creating a draft', async () => {
  const f = fixture(); f.setTag('b'.repeat(40));
  await assert.rejects(gate3(f.adapter, request, f.bytes), /tag conflict/);
  assert.ok(!f.calls.includes('create-draft'));
});

test('stops when exclusive custody is lost before a draft write', async () => {
  const f = fixture(); let checks = 0;
  f.adapter.verifyBoundary = async () => ({ custody: ++checks < 3 ? 'held' : 'lost', inventory: 'complete', candidate: 'candidate-candidate' });
  await assert.rejects(gate3(f.adapter, { ...request, candidate: 'candidate-candidate' }, f.bytes), /boundary/);
  assert.ok(!f.calls.includes('create-draft'));
});

test('publishes then advances marketplace, and safely retries both', async () => {
  const { publish, advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); let release = { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: true, prerelease: false }; let market = null; const actions = [];
  Object.assign(f.adapter, {
    async readRelease() { return { ...release }; },
    async publishRelease() { actions.push('publish'); release.draft = false; },
    async readMarketplace() { return market; },
    async verifyMarketplaceCandidate() { return true; },
    async verifyMarketplace(target) { return target === market; },
    async advanceMarketplace(expected, target) { assert.equal(market, expected); actions.push('advance'); market = target; },
    async readAssetId() { return 456; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
  });
  f.setTag(request.commit); f.setDraft({ id: 123, tag: request.tag, draft: true, prerelease: false }); f.setAsset(f.bytes);
  const target = request.commit, previous = market;
  await publish(f.adapter, request, f.bytes);
  await publish(f.adapter, request, f.bytes);
  await advanceMarketplace(f.adapter, request, f.bytes, previous, target);
  await advanceMarketplace(f.adapter, request, f.bytes, previous, target);
  assert.deepEqual(actions, ['publish', 'advance']);
});

test('marketplace never advances before publication or on a changed prior ref', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); let writes = 0; f.setTag(request.commit); f.setAsset(f.bytes);
  Object.assign(f.adapter, {
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: true, prerelease: false }; },
    async readMarketplace() { return 'b'.repeat(40); },
    async advanceMarketplace() { writes++; },
    async readAssetId() { return 456; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
  });
  await assert.rejects(advanceMarketplace(f.adapter, request, f.bytes, null, request.commit), /published/);
  assert.equal(writes, 0);
});

test('rejects a changed marketplace instead of replacing it', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let writes = 0;
  Object.assign(f.adapter, {
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async readAssetId() { return 456; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
    async verifyMarketplaceCandidate() { return true; },
    async readMarketplace() { return 'd'.repeat(40); },
    async advanceMarketplace() { writes++; },
  });
  await assert.rejects(advanceMarketplace(f.adapter, request, f.bytes, null, request.commit), /marketplace conflict/);
  assert.equal(writes, 0);
});

test('creates a marketplace ref only when its expected prior state is absent', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let ref = null;
  Object.assign(f.adapter, {
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async readAssetId() { return 456; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
    async verifyMarketplaceCandidate() { return true; },
    async readMarketplace() { return ref; },
    async advanceMarketplace(old, next) { assert.equal(old, null); ref = next; },
    async verifyMarketplace(next) { return ref === next; },
  });
  await advanceMarketplace(f.adapter, request, f.bytes, null, request.commit);
  assert.equal(ref, request.commit);
});

test('reconciles a publish response lost after the release was published', async () => {
  const { publish } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let draft = true, writes = 0;
  Object.assign(f.adapter, {
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft, prerelease: false }; },
    async readAssetId() { return 456; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
    async publishRelease() { writes++; draft = false; throw Error('response lost'); },
  });
  await assert.rejects(publish(f.adapter, request, f.bytes), /response lost/);
  assert.equal((await publish(f.adapter, request, f.bytes)).outcome, 'published-verified');
  assert.equal(writes, 1);
});

test('reconciles a marketplace response lost after the ref moved', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let ref = null, writes = 0;
  Object.assign(f.adapter, {
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async readAssetId() { return 456; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
    async verifyMarketplaceCandidate() { return true; },
    async readMarketplace() { return ref; },
    async advanceMarketplace(old, next) { writes++; ref = next; throw Error('response lost'); },
    async verifyMarketplace(next) { return ref === next; },
  });
  await assert.rejects(advanceMarketplace(f.adapter, request, f.bytes, null, request.commit), /response lost/);
  assert.equal((await advanceMarketplace(f.adapter, request, f.bytes, null, request.commit)).outcome, 'marketplace-verified');
  assert.equal(writes, 1);
});

test('preserves the qualified marketplace when release asset readback differs', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); f.setTag(request.commit); f.setAsset(Buffer.from('wrong bytes'));
  let ref = 'b'.repeat(40), writes = 0;
  Object.assign(f.adapter, {
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async readAssetId() { return 456; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
    async verifyMarketplaceCandidate() { return true; },
    async readMarketplace() { return ref; },
    async advanceMarketplace(_old, next) { writes++; ref = next; },
    async verifyMarketplace(next) { return ref === next; },
  });
  await assert.rejects(advanceMarketplace(f.adapter, request, f.bytes, null, request.commit), /asset conflict/);
  assert.equal(writes, 0); assert.equal(ref, 'b'.repeat(40));
});

test('a lost tag acknowledgement stops before draft and a later reconciled read resumes', async () => {
  const f = fixture();
  const create = f.adapter.createTag;
  f.adapter.createTag = async value => { await create(value); throw Error('tag response lost'); };
  await assert.rejects(gate3(f.adapter, request, f.bytes), /response lost/);
  assert.ok(!f.calls.includes('create-draft'));
  assert.equal((await gate3(f.adapter, request, f.bytes)).outcome, 'draft-verified');
  assert.equal(f.calls.filter(x => x === 'create-tag').length, 1);
});

test('does not upload when the draft has become published before upload', async () => {
  const f = fixture(); f.setTag(request.commit);
  let reads = 0;
  f.adapter.readDraft = async () => ({ id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: ++reads === 1, prerelease: false });
  await assert.rejects(gate3(f.adapter, request, f.bytes), /draft/);
  assert.ok(!f.calls.includes('upload'));
});

test('does not upload to a prerelease or unknown draft', async () => {
  for (const prerelease of [true, undefined]) {
    const f = fixture(); f.setTag(request.commit);
    f.adapter.readDraft = async () => ({ id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: true, prerelease });
    await assert.rejects(gate3(f.adapter, request, f.bytes), /draft/);
    assert.ok(!f.calls.includes('upload'));
  }
});

test('rejects a different marketplace snapshot even when structurally accepted', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let writes = 0;
  Object.assign(f.adapter, {
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async readAssetId() { return 456; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
    async verifyMarketplaceCandidate() { return true; },
    async advanceMarketplace() { writes++; },
  });
  await assert.rejects(advanceMarketplace(f.adapter, request, f.bytes, null, 'c'.repeat(40)), /differs from qualified snapshot/);
  assert.equal(writes, 0);
});

test('refuses to publish if an identically named asset was replaced', async () => {
  const { publish } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let ids = 0, writes = 0;
  Object.assign(f.adapter, {
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: true, prerelease: false }; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
    async readAssetObservation() { return { releaseId: 123, assetId: ++ids === 1 ? 456 : 457, bytes: f.bytes }; },
    async publishRelease() { writes++; },
  });
  await assert.rejects(publish(f.adapter, request, f.bytes), /replaced/);
  assert.equal(writes, 0);
});

test('rejects downloaded bytes associated with a replaced release or asset', async () => {
  const { publish } = await import('../scripts/lib/repack-gate3.mjs');
  for (const observation of [{ releaseId: 124, assetId: 456 }, { releaseId: 123, assetId: 457 }]) {
    const f = fixture(); f.setTag(request.commit); let writes = 0;
    Object.assign(f.adapter, {
      async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: true, prerelease: false }; },
      async verifyQualification() { return { candidate: request.candidate, qualified: true, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex'), releaseId: 123, assetId: 456 }; },
      async readAssetObservation() { return { ...observation, bytes: f.bytes }; },
      async publishRelease() { writes++; },
    });
    await assert.rejects(publish(f.adapter, request, f.bytes), /conflict|replaced/);
    assert.equal(writes, 0);
  }
});

test('detects a changed release asset after marketplace creation', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let ref = null;
  Object.assign(f.adapter, {
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
    async verifyMarketplaceCandidate() { return true; }, async readMarketplace() { return ref; },
    async advanceMarketplace(_old, next) { ref = next; f.setAsset(Buffer.from('replaced')); },
    async verifyMarketplace(next) { return ref === next; },
  });
  await assert.rejects(advanceMarketplace(f.adapter, request, f.bytes, null, request.commit), /asset conflict/);
  assert.equal(ref, request.commit); // Detection cannot undo exposure.
});

test('the marketplace step refuses a missing or malformed prior commit, and the target itself, before provider access', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  for (const previous of [undefined, '', 'b'.repeat(39), 'B'.repeat(40), 'refs/heads/marketplace', ['b'.repeat(40)], request.commit]) {
    let reads = 0;
    const adapter = { async verifyBoundary() { reads++; throw Error('provider called'); } };
    await assert.rejects(advanceMarketplace(adapter, request, Buffer.from('candidate'), previous, request.commit), /previous marketplace commit/);
    assert.equal(reads, 0);
  }
});

test('separate draft operation refuses an absent tag without creating one', async () => {
  const f = fixture();
  await assert.rejects(gate3(f.adapter, request, f.bytes, { createTag: false }), /tag conflict/);
  assert.ok(!f.calls.includes('create-tag'));
});

test('same-target marketplace recovery requires settled prior attempt', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let settled = false, writes = 0;
  Object.assign(f.adapter, {
    async verifyBoundary() { return { custody: 'held', inventory: 'complete', candidate: request.candidate, attemptSettled: settled }; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async verifyMarketplaceCandidate() { return true; }, async readMarketplace() { return request.commit; },
    async verifyMarketplace() { return true; }, async advanceMarketplace() { writes++; },
  });
  await assert.rejects(advanceMarketplace(f.adapter, request, f.bytes, null, request.commit), /settled/);
  settled = true;
  assert.equal((await advanceMarketplace(f.adapter, request, f.bytes, null, request.commit)).outcome, 'marketplace-verified');
  assert.equal(writes, 0);
});

test('separate tag operation creates once and only accepts settled matching recovery', async () => {
  const { createReleaseTag } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); let settled = false;
  f.adapter.verifyBoundary = async () => ({ custody: 'held', inventory: 'complete', candidate: request.candidate, attemptSettled: settled });
  assert.equal((await createReleaseTag(f.adapter, request)).outcome, 'tag-verified');
  assert.ok(!f.calls.includes('create-draft'));
  await assert.rejects(createReleaseTag(f.adapter, request), /settled/);
  settled = true;
  assert.equal((await createReleaseTag(f.adapter, request)).outcome, 'tag-verified');
  assert.equal(f.calls.filter(x => x === 'create-tag').length, 1);
});

test('a false marketplace preflight stops before any marketplace write', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let writes = 0, preflights = 0;
  Object.assign(f.adapter, {
    async readRelease() { return { id: 123, tag: request.tag, title: 'Impeccable 4.10.0', draft: false, prerelease: false }; },
    async verifyQualification() { return { candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(f.bytes).digest('hex') }; },
    async verifyMarketplaceCandidate() { preflights++; return false; },
    async readMarketplace() { return null; },
    async advanceMarketplace() { writes++; },
  });
  await assert.rejects(advanceMarketplace(f.adapter, request, f.bytes, null, request.commit), /marketplace candidate verification unavailable/);
  assert.equal(preflights, 1);
  assert.equal(writes, 0);
});

const wrongTitles = ['repack-v4.10.0', 'Impeccable 4.10.1', undefined];
const qualifiedFor = bytes => ({ candidate: request.candidate, qualified: true, releaseId: 123, assetId: 456, snapshot: request.commit, archiveSha256: createHash('sha256').update(bytes).digest('hex') });

test('a settled publish retry over a published release with the wrong title rejects', async () => {
  const { publish } = await import('../scripts/lib/repack-gate3.mjs');
  for (const title of wrongTitles) {
    const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let writes = 0;
    Object.assign(f.adapter, {
      async readRelease() { return { id: 123, tag: request.tag, title, draft: false, prerelease: false }; },
      async verifyQualification() { return qualifiedFor(f.bytes); },
      async publishRelease() { writes++; },
    });
    await assert.rejects(publish(f.adapter, request, f.bytes), /published release required/, String(title));
    assert.equal(writes, 0);
  }
});

test('a draft with the wrong title fails the release check before publication is sent', async () => {
  const { publish } = await import('../scripts/lib/repack-gate3.mjs');
  for (const title of wrongTitles) {
    const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let writes = 0;
    Object.assign(f.adapter, {
      async readRelease() { return { id: 123, tag: request.tag, title, draft: true, prerelease: false }; },
      async verifyQualification() { return qualifiedFor(f.bytes); },
      async publishRelease() { writes++; },
    });
    await assert.rejects(publish(f.adapter, request, f.bytes), /published release required/, String(title));
    assert.equal(writes, 0);
  }
});

test('the marketplace step refuses a published release with the wrong title', async () => {
  const { advanceMarketplace } = await import('../scripts/lib/repack-gate3.mjs');
  for (const title of wrongTitles) {
    const f = fixture(); f.setTag(request.commit); f.setAsset(f.bytes); let writes = 0, ref = null;
    Object.assign(f.adapter, {
      async readRelease() { return { id: 123, tag: request.tag, title, draft: false, prerelease: false }; },
      async verifyQualification() { return qualifiedFor(f.bytes); },
      async verifyMarketplaceCandidate() { return true; }, async readMarketplace() { return ref; },
      async advanceMarketplace(_old, next) { writes++; ref = next; }, async verifyMarketplace(next) { return ref === next; },
    });
    await assert.rejects(advanceMarketplace(f.adapter, request, f.bytes, null, request.commit), /published release required/, String(title));
    assert.equal(writes, 0);
  }
});
