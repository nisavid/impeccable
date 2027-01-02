import { createHash } from 'node:crypto';
import { releaseTitle } from './repack-release-identity.mjs';
import { compareReservedVersions } from './repack-version.mjs';
// The state machine for a release's hosted acts: tag, draft, publish and
// marketplace. `githubAdapter` in repack-github.mjs is its GitHub adapter. The
// operator must hold an independently established exclusive release boundary
// throughout each call; neither module can establish that boundary.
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

// A ref that already names this act's result is accepted only from a settled
// earlier attempt, under custody still held.
async function requireSettledCustody(adapter, request) {
  const custody = await adapter.verifyBoundary(request);
  if (custody?.custody !== 'held' || custody?.inventory !== 'complete' || custody?.candidate !== request.candidate || custody?.attemptSettled !== true) throw Error('custody or prior attempt not settled');
}

// `previous: null` creates the branch at the snapshot. A commit ID advances the
// existing branch from that commit.
export async function advanceMarketplace(adapter, request, bytes, previous, target) {
  if (previous !== null) return advanceExistingMarketplace(adapter, request, bytes, previous, target);
  if (!/^[a-f0-9]{40}$/.test(target)) throw Error('invalid marketplace ref');
  await verifiedRelease(adapter, request, bytes, false);
  if (target !== request.commit) throw Error('marketplace target differs from qualified snapshot');
  if (await adapter.verifyMarketplaceCandidate(target) !== true) throw Error('marketplace candidate verification unavailable');
  let current = await adapter.readMarketplace();
  if (current === target) await requireSettledCustody(adapter, request);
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

export function requireAdvancePrevious(previous, target) {
  if (typeof previous !== 'string' || !/^[a-f0-9]{40}$/.test(previous)) throw Error('invalid previous marketplace commit');
  if (previous === target) throw Error('previous marketplace commit is the target');
}

// The branch must already hold a published release's bytes, at a version below
// the reserved one. The version comes from the hosted catalog, not the request.
async function requireReleasedHead(adapter, request, previous) {
  const { tree } = await adapter.readCommit(previous);
  const version = await adapter.readCatalogVersion(tree);
  if (compareReservedVersions(request.tag.slice('repack-v'.length), version) <= 0) throw Error('reserved version is not above the marketplace version');
  const tag = `repack-v${version}`;
  const tagged = await adapter.readTag(tag);
  if (tagged === null || (await adapter.readCommit(tagged)).tree !== tree) throw Error('marketplace head differs from its tagged release');
  const release = await adapter.readRelease(tag);
  if (release?.tag !== tag || release.title !== releaseTitle(tag) || release.draft !== false || release.prerelease !== false) throw Error('marketplace head has no published release');
}

// Every snapshot is a root commit, so the branch cannot fast-forward to one.
// The advance commit has the snapshot's tree and the branch's head as its only
// parent, and the branch moves to it without force. Every precondition read
// comes before the first write, and nothing is removed from the branch.
async function advanceExistingMarketplace(adapter, request, bytes, previous, target) {
  requireAdvancePrevious(previous, target);
  await verifiedRelease(adapter, request, bytes, false);
  if (target !== request.commit) throw Error('marketplace target differs from qualified snapshot');
  const snapshot = await adapter.readMarketplaceCandidate(target);
  if (!snapshot) throw Error('marketplace candidate verification unavailable');
  const isAdvance = commit => commit.tree === snapshot.tree && commit.parents.length === 1 && commit.parents[0] === previous;
  let head = await adapter.readMarketplace();
  // Another head is accepted only as this advance, already made by a settled
  // earlier attempt.
  const recovering = head !== previous;
  if (recovering) {
    if (head === null || !isAdvance(await adapter.readCommit(head))) throw Error('marketplace conflict');
    await requireSettledCustody(adapter, request);
  }
  await requireReleasedHead(adapter, request, previous);
  if ((await adapter.readCommit(target)).tree !== snapshot.tree) throw Error('hosted snapshot tree differs from the qualified snapshot');
  const rules = await adapter.readMarketplaceRules();
  if (!['deletion', 'non_fast_forward'].every(type => rules.includes(type))) throw Error('marketplace branch rules missing');
  if (!recovering) {
    await verifiedRelease(adapter, request, bytes, false);
    head = await adapter.createAdvanceCommit(snapshot, previous);
    if (!isAdvance(await adapter.readCommit(head))) throw Error('advance commit readback failed');
    await verifiedRelease(adapter, request, bytes, false);
    await adapter.fastForwardMarketplace(head);
  }
  if (await adapter.readMarketplace() !== head) throw Error('marketplace readback failed');
  if (await adapter.verifyMarketplace(head) !== true) throw Error('marketplace catalog readback failed');
  await verifiedRelease(adapter, request, bytes, false);
  return { outcome: 'marketplace-verified', head, snapshot: target, previous };
}
