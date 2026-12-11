import { createHash } from 'node:crypto';
import { prepareMarketplace, completeMarketplace } from './repack-marketplace-review.mjs';
import { releaseTitle } from './repack-release-identity.mjs';
// Offline state-machine prototype. The adapter must hold an independently
// verified exclusive release boundary throughout this call. No production
// adapter is provided; this module alone cannot establish that boundary.
export async function createReleaseTag(adapter, request) {
  if (!request?.candidate || !/^repack-v[0-9A-Za-z.+-]+$/.test(request.tag) || !/^[a-f0-9]{40}$/.test(request.commit)) throw Error('invalid request');
  const check = async () => { const state = await adapter.verifyBoundary(request); if (state?.custody !== 'held' || state?.inventory !== 'complete' || state?.candidate !== request.candidate) throw Error('release boundary unavailable'); return state; };
  await check();
  let tag = await adapter.readTag(request.tag);
  if (tag === null) { await check(); await adapter.createTag(request.commit); tag = await adapter.readTag(request.tag); }
  else if (tag === request.commit && (await check()).attemptSettled !== true) throw Error('custody or prior attempt not settled');
  if (tag !== request.commit) throw Error('tag conflict or failed readback');
  await check();
  return { outcome: 'tag-verified' };
}

export async function gate3(adapter, request, bytes, { createTag = true } = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || !request?.candidate || !/^repack-v[0-9A-Za-z.+-]+$/.test(request.tag) || !/^[a-f0-9]{40}$/.test(request.commit) || !request.assetName) throw Error('invalid request');
  const title = releaseTitle(request.tag);
  const checkBoundary = async () => {
    const state = await adapter.verifyBoundary(request);
    if (state?.custody !== 'held' || state?.inventory !== 'complete' || state?.candidate !== request.candidate) throw Error('release boundary unavailable');
    return state;
  };
  await checkBoundary();
  let tag = await adapter.readTag(request.tag);
  if (tag === null && createTag) {
    await checkBoundary();
    await adapter.createTag(request.commit);
    tag = await adapter.readTag(request.tag);
  }
  if (tag !== request.commit) throw Error('tag conflict or failed readback');
  let draft = await adapter.readDraft(request.tag);
  if (draft === null) {
    await checkBoundary();
    await adapter.createDraft({ tag: request.tag, title, draft: true, prerelease: false });
    draft = await adapter.readDraft(request.tag);
  } else if ((await checkBoundary()).attemptSettled !== true) throw Error('custody or prior attempt not settled');
  if (!Number.isSafeInteger(draft?.id) || draft?.tag !== request.tag || draft?.title !== title || draft?.draft !== true || draft?.prerelease !== false) throw Error('draft conflict or failed readback');
  let asset = await adapter.readAssetObservation(request.assetName);
  if (asset === null) {
    await checkBoundary();
    const currentDraft = await adapter.readDraft(request.tag);
    if (currentDraft?.id !== draft.id || currentDraft?.tag !== request.tag || currentDraft?.title !== title || currentDraft?.draft !== true || currentDraft?.prerelease !== false) throw Error('draft changed before upload');
    if (await adapter.readTag(request.tag) !== request.commit) throw Error('tag changed before upload');
    await adapter.uploadAsset(draft.id, bytes);
    asset = await adapter.readAssetObservation(request.assetName);
  }
  if (!Buffer.isBuffer(asset?.bytes) || !asset.bytes.equals(bytes) || asset.releaseId !== draft.id || !Number.isSafeInteger(asset.assetId)) throw Error('asset conflict or failed readback');
  const assetId = asset.assetId;
  if (!Number.isSafeInteger(assetId)) throw Error('asset identity unavailable');
  await checkBoundary();
  if (await adapter.readTag(request.tag) !== request.commit) throw Error('tag changed');
  const finalDraft = await adapter.readDraft(request.tag);
  if (finalDraft?.id !== draft.id || finalDraft?.tag !== request.tag || finalDraft?.title !== title || finalDraft?.draft !== true || finalDraft?.prerelease !== false) throw Error('draft changed');
  const currentAsset = await adapter.readAssetIdentity();
  if (currentAsset?.releaseId !== draft.id || currentAsset?.assetId !== assetId) throw Error('asset replaced');
  return { outcome: 'draft-verified', releaseId: draft.id, assetId };
}

async function verifiedRelease(adapter, request, bytes, expectedDraft) {
  const boundary = await adapter.verifyBoundary(request);
  if (boundary?.custody !== 'held' || boundary?.inventory !== 'complete' || boundary?.candidate !== request.candidate) throw Error('release boundary unavailable');
  const qualification = await adapter.verifyQualification(request);
  if (qualification?.candidate !== request.candidate || qualification?.qualified !== true || qualification.snapshot !== request.commit || qualification.archiveSha256 !== createHash('sha256').update(bytes).digest('hex')) throw Error('qualification unavailable');
  if (await adapter.readTag(request.tag) !== request.commit) throw Error('tag conflict');
  const release = await adapter.readRelease(request.tag);
  if (release?.tag !== request.tag || release.title !== releaseTitle(request.tag) || release.prerelease !== false || (expectedDraft !== undefined && release.draft !== expectedDraft)) throw Error('published release required');
  const asset = await adapter.readAssetObservation(request.assetName);
  if (!Buffer.isBuffer(asset?.bytes) || !asset.bytes.equals(bytes) || asset.releaseId !== release.id) throw Error('asset conflict');
  const assetId = asset.assetId;
  if (!Number.isSafeInteger(release.id) || !Number.isSafeInteger(assetId) || qualification.releaseId !== release.id || qualification.assetId !== assetId) throw Error('release or asset identity unavailable or replaced');
  return { ...release, assetId };
}

export async function publish(adapter, request, bytes) {
  const release = await verifiedRelease(adapter, request, bytes);
  if (release.draft === true) {
    const before = await verifiedRelease(adapter, request, bytes, true);
    if (before.id !== release.id || before.assetId !== release.assetId) throw Error('release or asset replaced');
    await adapter.publishRelease(release.id);
  } else if (release.draft === false) {
    if ((await adapter.verifyBoundary(request))?.attemptSettled !== true) throw Error('custody or prior attempt not settled');
  } else throw Error('release state unknown');
  const after = await verifiedRelease(adapter, request, bytes, false);
  if (after.id !== release.id || after.assetId !== release.assetId) throw Error('release or asset replaced');
  return { outcome: 'published-verified' };
}

export async function advanceMarketplace(adapter, request, bytes, previous, target) {
  if (previous !== null) throw Error('create-only marketplace requires absent prior ref');
  if (!/^[a-f0-9]{40}$/.test(target)) throw Error('invalid marketplace ref');
  await verifiedRelease(adapter, request, bytes, false);
  if (target !== request.commit) throw Error('marketplace target differs from qualified snapshot');
  if (await adapter.verifyMarketplaceCandidate(target) !== true) throw Error('marketplace candidate verification unavailable');
  let current = await adapter.readMarketplace();
  if (current === target) {
    const custody = await adapter.verifyBoundary(request);
    if (custody?.custody !== 'held' || custody?.inventory !== 'complete' || custody?.candidate !== request.candidate || custody?.attemptSettled !== true) throw Error('custody or prior attempt not settled');
  }
  if (current !== target) {
    if (current !== previous) throw Error('marketplace conflict');
    await verifiedRelease(adapter, request, bytes, false);
    await adapter.advanceMarketplace(previous, target);
    current = await adapter.readMarketplace();
  }
  if (current !== target) throw Error('marketplace readback failed');
  if (await adapter.verifyMarketplace(target) !== true) throw Error('marketplace catalog readback failed');
  await verifiedRelease(adapter, request, bytes, false);
  return { outcome: 'marketplace-verified' };
}

// The Versionkeeping executor is a separate reviewed operation. A missing or
// uncertain receipt must be reconciled before a new attempt.
export async function advanceReviewedMarketplace(adapter, request, bytes, planBytes, digest, binding) {
  await verifiedRelease(adapter, request, bytes, false);
  if (binding.candidate !== request.candidate || binding.snapshot !== request.commit || binding.archiveSha256 !== createHash('sha256').update(bytes).digest('hex')) throw Error('marketplace candidate binding mismatch');
  const canonicalEndpoint = 'sha256:' + createHash('sha256').update('https://github.com/nisavid/impeccable.git').digest('hex');
  if (binding.endpoint !== canonicalEndpoint) throw Error('marketplace endpoint mismatch');
  const prepared = prepareMarketplace(planBytes, digest, binding);
  if (await adapter.verifyMarketplaceCandidate(prepared.target) !== true) throw Error('marketplace candidate verification unavailable');
  if (await adapter.readMarketplace() !== prepared.previous) throw Error('marketplace changed; reconcile before retry');
  await verifiedRelease(adapter, request, bytes, false);
  const receipt = await adapter.executeReviewedPlan(planBytes, digest);
  const observed = await adapter.readMarketplaceEvidence(prepared.target);
  const result = completeMarketplace(prepared, receipt, observed);
  await verifiedRelease(adapter, request, bytes, false);
  return result;
}

export async function recoverReviewedMarketplace(adapter, request, bytes, planBytes, digest, binding) {
  const boundary = await adapter.verifyBoundary(request);
  if (boundary?.custody !== 'held' || boundary?.inventory !== 'complete' || boundary?.candidate !== request.candidate || boundary?.attemptSettled !== true) throw Error('custody or prior attempt not settled');
  await verifiedRelease(adapter, request, bytes, false);
  if (binding.candidate !== request.candidate || binding.snapshot !== request.commit || binding.archiveSha256 !== createHash('sha256').update(bytes).digest('hex')) throw Error('marketplace candidate binding mismatch');
  const canonicalEndpoint = 'sha256:' + createHash('sha256').update('https://github.com/nisavid/impeccable.git').digest('hex');
  if (binding.endpoint !== canonicalEndpoint) throw Error('marketplace endpoint mismatch');
  const prepared = prepareMarketplace(planBytes, digest, binding);
  const observed = await adapter.readMarketplaceEvidence(prepared.target);
  if (observed?.ref !== 'refs/heads/marketplace' || observed.sha !== prepared.target || observed.endpoint !== prepared.endpoint || observed.catalogMatches !== true) throw Error('marketplace readback differs; reconcile before retry');
  await verifiedRelease(adapter, request, bytes, false);
  return { outcome: 'marketplace-verified', target: prepared.target };
}
