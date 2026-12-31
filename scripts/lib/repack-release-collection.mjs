import { createHash } from 'node:crypto';

const github = 'https://api.github.com';
const releasePaths = [
  '/repos/pbakaus/impeccable/releases',
  '/repositories/1097346685/releases',
];
const pageSize = 100;
const firstPage = `${github}${releasePaths[0]}?per_page=${pageSize}&page=1`;

function pageLinks(header) {
  if (header === null) return new Map();
  const links = new Map();
  for (const entry of header.split(',')) {
    const match = /^\s*<([^<>\s]+)>;\s*rel="(next|prev|first|last)"\s*$/.exec(entry);
    if (!match || links.has(match[2])) throw new Error('Invalid GitHub release pagination header.');
    links.set(match[2], match[1]);
  }
  return links;
}

function releasePageNumber(link) {
  const url = new URL(link);
  const page = url.searchParams.get('page');
  if (url.origin !== github || url.username || url.password || url.hash || !releasePaths.includes(url.pathname)
    || [...url.searchParams].length !== 2 || url.searchParams.get('per_page') !== String(pageSize)
    || !/^[1-9][0-9]*$/.test(page ?? '') || !Number.isSafeInteger(Number(page))) {
    throw new Error('Unexpected GitHub release pagination URL.');
  }
  return Number(page);
}

export async function collectUpstreamReleases(fetchPage) {
  const pages = [];
  const releases = [];
  const releaseIds = new Set();
  let url = firstPage;
  let lastPage;
  while (url) {
    const response = await fetchPage(url, {
      redirect: 'error',
      cache: 'no-store',
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    });
    if (response.status !== 200) throw new Error(`GitHub release page returned HTTP ${response.status}.`);
    const rows = await response.json();
    if (!Array.isArray(rows) || rows.length > pageSize) throw new Error('Invalid GitHub release page.');
    for (const release of rows) {
      if (!Number.isSafeInteger(release?.id) || release.id < 1 || releaseIds.has(release.id)) {
        throw new Error('Invalid or duplicate GitHub release ID.');
      }
      releaseIds.add(release.id);
      releases.push(release);
    }
    const link = response.headers.get('link');
    pages.push({ url, requestId: response.headers.get('x-github-request-id'), link, count: rows.length });
    const links = pageLinks(link);
    if (rows.length === 0 && (pages.length > 1 || links.has('next'))) {
      throw new Error('Empty GitHub release continuation.');
    }
    const first = links.get('first');
    if (first && releasePageNumber(first) !== 1) {
      throw new Error('Unexpected first GitHub release page.');
    }
    const previous = links.get('prev');
    if (previous && releasePageNumber(previous) !== pages.length - 1) {
      throw new Error('Unexpected previous GitHub release page.');
    }
    const next = links.get('next');
    const last = links.get('last');
    const advertisedLast = last && releasePageNumber(last);
    if (advertisedLast && lastPage && advertisedLast !== lastPage) {
      throw new Error('GitHub changed the last release page during pagination.');
    }
    lastPage ??= advertisedLast;
    if ((next && (releasePageNumber(next) !== pages.length + 1 || (lastPage !== undefined && lastPage <= pages.length)))
      || (!next && lastPage !== undefined && lastPage !== pages.length)) {
      throw new Error('GitHub release pagination did not advance through consecutive pages.');
    }
    url = next;
  }
  return { listing: { complete: true, releases }, pages };
}

const requiredAssets = ['universal.zip', 'universal.zip.sig.json'];
const stableSkillTag = /^skill-v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;

function releaseAssets(release) {
  if (!Array.isArray(release.assets)) throw new Error('Missing upstream release assets.');
  return requiredAssets.map(name => {
    const matches = release.assets.filter(asset => asset?.name === name);
    if (matches.length !== 1) throw new Error(`Expected one upstream release asset named ${name}.`);
    const { id, size } = matches[0];
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(size) || size <= 0
      || release.assets.filter(asset => asset?.id === id).length !== 1) {
      throw new Error(`Invalid or ambiguous upstream release asset identity: ${name}.`);
    }
    return { id, name, size };
  });
}

function isObjectId(value) {
  return typeof value === 'string' && value.length === 40 && /^[0-9a-f]+$/.test(value);
}

export function reconcileReleaseIdentity({ selected, before, after }) {
  const releaseId = selected?.id;
  const tag = selected?.tag_name;
  if (!Number.isSafeInteger(releaseId) || releaseId <= 0 || typeof tag !== 'string'
    || stableSkillTag.exec(tag)?.[0] !== tag || selected.draft !== false || selected.prerelease !== false) {
    throw new Error('Expected a selected published stable upstream skill release.');
  }
  const assets = releaseAssets(selected);
  for (const snapshot of [before, after]) {
    const release = snapshot?.release;
    if (release?.id !== releaseId || release.tag_name !== tag || release.draft !== false || release.prerelease !== false) {
      throw new Error('Upstream release identity changed.');
    }
    if (releaseAssets(release).some(({ id, size }, index) => id !== assets[index].id || size !== assets[index].size)) {
      throw new Error('Upstream release asset identity changed.');
    }
    const resolved = snapshot.tag;
    if (resolved?.name !== tag || !isObjectId(resolved.tagObject) || !isObjectId(resolved.commit)) {
      throw new Error('Invalid resolved upstream tag identity.');
    }
  }
  const { tagObject, commit } = before.tag;
  if (after.tag.tagObject !== tagObject || after.tag.commit !== commit) {
    throw new Error('Upstream tag or peeled commit changed.');
  }
  return { releaseId, tag, tagObject, commit, assets };
}

export function reconcileReleaseAssetBytes({ selected, before, after, assetBytes }) {
  const identity = reconcileReleaseIdentity({ selected, before, after });
  if (!Array.isArray(assetBytes) || assetBytes.length !== identity.assets.length) {
    throw new Error('Expected exactly the two upstream release asset buffers.');
  }
  const assets = identity.assets.map(asset => {
    const matches = assetBytes.filter(input => input?.id === asset.id);
    if (matches.length !== 1) throw new Error(`Expected one buffer for upstream release asset ID ${asset.id}.`);
    const { bytes } = matches[0];
    if (!Buffer.isBuffer(bytes) || bytes.length !== asset.size) {
      throw new Error(`Upstream release asset buffer or size mismatch: ${asset.name}.`);
    }
    return { ...asset, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  return { ...identity, assets };
}
