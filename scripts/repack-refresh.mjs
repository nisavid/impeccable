#!/usr/bin/env node
// Checks upstream's latest stable skill release against this fork's last
// publication and, when a reviewed enrollment covers that release, builds and
// validates a repack candidate. It writes only to its work directory: it makes
// no tag, release, or branch. docs/agents/repack-workflows.md describes it.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireInputs, FORK_API, getJson, githubTransport, metadataOptions, readCommitTree, readRef, UPSTREAM_API } from './lib/repack-acquisition.mjs';
import { collectUpstreamReleases } from './lib/repack-release-collection.mjs';
import { requireExposureInventory, selectRelease } from './lib/repack-version.mjs';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const REPACK_TAG = /^repack-v(\d+)\.(\d+)\.(\d+)(?:\+from\.\d+\.\d+\.\d+)?$/;
const RELEASE_RECORD = 'plugins/impeccable/RELEASE.json';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const tagVersion = tag => tag.slice('repack-v'.length);

function compareVersions(a, b) {
  const [left, right] = [a, b].map(version => version.split('+')[0].split('.').map(Number));
  const index = left.findIndex((part, i) => part !== right[i]);
  return index < 0 ? 0 : left[index] - right[index];
}

async function listAll(request, url) {
  const rows = [];
  for (let page = 1; page <= 20; page++) {
    const response = await request(`${url}?per_page=100&page=${page}`, metadataOptions);
    if (response.status !== 200) throw new Error(`GitHub returned HTTP ${response.status}: ${new URL(url).pathname}`);
    const batch = await response.json();
    if (!Array.isArray(batch)) throw new Error('Invalid GitHub list page.');
    rows.push(...batch);
    if (!/rel="next"/.test(response.headers.get('link') ?? '')) return rows;
  }
  throw new Error('GitHub list pagination did not end.');
}

// Reads what this fork has published. The last qualified publication is the
// published release that `marketplace` serves. An advance gives the branch a new
// commit with the tagged snapshot's tree, so the two are matched by tree, not by
// commit. The release record in that tree names the version, so if two tags
// share a tree, only the tag of that version matches.
// `unfinished` names a publication that stopped partway.
async function readPublication(request) {
  const tags = new Map((await listAll(request, `${FORK_API}/git/matching-refs/tags/repack-v`)).map(row => {
    const name = row?.ref?.slice('refs/tags/'.length);
    if (!REPACK_TAG.test(name) || row.object?.type !== 'commit') throw new Error('Unexpected repack tag; reconcile it first.');
    return [name, row.object.sha];
  }));
  const published = (await listAll(request, `${FORK_API}/releases`))
    .filter(row => row?.draft === false && row.prerelease === false && REPACK_TAG.test(row.tag_name));
  if (published.some(row => !tags.has(row.tag_name))) throw new Error('A published repack release has no tag; reconcile it first.');
  const byVersion = (a, b) => compareVersions(tagVersion(b), tagVersion(a));
  const versions = [...tags.keys()].sort(byVersion).map(tagVersion);
  published.sort((a, b) => byVersion(a.tag_name, b.tag_name));
  const marketplace = await readRef(request, FORK_API, 'heads/marketplace');
  if (!marketplace) return { versions, last: null, unfinished: published.length ? 'marketplace-behind' : versions.length ? 'release-unpublished' : null };
  const response = await request(`${FORK_API}/contents/${RELEASE_RECORD}?ref=${marketplace.sha}`, { ...metadataOptions, headers: { ...metadataOptions.headers, accept: 'application/vnd.github.raw+json' } });
  if (response.status !== 200) throw new Error(`GitHub returned HTTP ${response.status} for the last release record.`);
  const { allocation, upstream } = await response.json();
  const qualified = published.find(row => tagVersion(row.tag_name) === allocation?.version);
  const commit = qualified && tags.get(qualified.tag_name);
  if (!qualified || await readCommitTree(request, FORK_API, commit) !== await readCommitTree(request, FORK_API, marketplace.sha)) {
    throw new Error('marketplace holds no published repack release; reconcile it first.');
  }
  if (upstream?.repository !== 'pbakaus/impeccable' || !Array.isArray(upstream.assets)) throw new Error('Invalid last release record.');
  const last = { version: tagVersion(qualified.tag_name), releaseId: qualified.id, commit, marketplaceCommit: marketplace.sha, publishedAt: qualified.published_at, upstream };
  const newestPublished = tagVersion(published[0].tag_name);
  const unfinished = compareVersions(versions[0], newestPublished) > 0 ? 'release-unpublished'
    : newestPublished !== last.version ? 'marketplace-behind' : null;
  return { versions, last, unfinished };
}

// True when upstream still serves exactly what the last publication consumed.
function sameInputs(selected, tagObject, upstream) {
  return selected.id === upstream.releaseId && tagObject === upstream.tagObject && upstream.assets.every(pinned => {
    const asset = selected.assets?.find(row => row?.id === pinned.id);
    return asset?.name === pinned.name && asset.size === pinned.size && (!asset.digest || asset.digest === `sha256:${pinned.sha256}`);
  });
}

function repack(...args) {
  try {
    const stdout = execFileSync(process.execPath, [path.join(repositoryRoot, 'scripts/repack.mjs'), ...args], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    let reason = 'no result';
    try { reason = JSON.parse(error.stderr).error; } catch {}
    throw new Error(`repack ${args[0]} failed: ${reason}`, { cause: error });
  }
}

function buildCandidate({ inputs, pin, policyFile, exposure, versions, procedureRevision }) {
  const write = (name, value) => {
    const filename = path.join(inputs, name);
    writeFileSync(filename, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
    return filename;
  };
  const request = { procedureRevision, universal: 'universal.zip', signature: 'universal.zip.sig.json', pin: 'pin.json', policy: policyFile, sourceRoot: 'source' };
  const { check } = repack('check', write('check-request.json', request));
  const reservations = path.join(inputs, 'reservations');
  const { reservation } = repack('reserve', write('reservation-request.json', {
    upstream: pin.version,
    inventory: { complete: true, records: [...exposure.records, ...versions.map(version => ({ version }))] },
    directory: reservations,
    binding: { procedureRevision, inputsSha256: check.inputsSha256 },
  }));
  const buildRequest = write('build-request.json', { ...request, reservation: `reservations/repack-v${reservation.version}.json` });
  const [first, second] = ['first', 'second'].map(name => path.join(inputs, name));
  const { candidate } = repack('build', buildRequest, first);
  repack('build', buildRequest, second);
  repack('validate', buildRequest, first);
  for (const name of [candidate.archive.name, 'candidate.json']) {
    if (!readFileSync(path.join(first, name)).equals(readFileSync(path.join(second, name)))) throw new Error(`Repeated builds differ: ${name}`);
  }
  return { version: candidate.version, tag: candidate.tag, archive: candidate.archive, reservationSha256: candidate.reservationSha256, policySha256: candidate.policySha256, inputsSha256: check.inputsSha256, engine: check.observedEngine.version };
}

// Runs one check and returns its record. It never throws: a failure is a
// record whose outcome is `failed`. `expectedArchive` is the archive digest
// that a repeated run must reproduce.
export async function refresh({ transport, directory, enrollment, procedureRevision, expectedArchive, upstreamRemote }) {
  const { request, observations } = transport;
  const record = { schema: 1, outcome: 'failed', startedAt: new Date().toISOString(), procedureRevision };
  const hold = reason => Object.assign(record, { outcome: 'held', reason });
  async function check() {
    const { listing, pages } = await collectUpstreamReleases(request);
    const selected = selectRelease(listing);
    const tag = selected.tag_name;
    const version = tag.slice('skill-v'.length);
    const ref = await readRef(request, UPSTREAM_API, `tags/${tag}`);
    if (!ref) throw new Error('The selected upstream release has no tag.');
    record.selected = { releaseId: selected.id, tag, tagObject: ref.sha, releasesListed: listing.releases.length, pages: pages.length };

    const { versions, last, unfinished } = await readPublication(request);
    record.lastPublication = last && { version: last.version, releaseId: last.releaseId, commit: last.commit, marketplaceCommit: last.marketplaceCommit, publishedAt: last.publishedAt, upstreamTag: last.upstream.tag };
    if (unfinished) return hold(unfinished);
    if (last) {
      const order = compareVersions(version, last.upstream.version);
      if (order < 0) throw new Error('The selected upstream release is older than the published one.');
      if (order === 0) {
        if (!sameInputs(selected, ref.sha, last.upstream)) throw new Error('Upstream changed a release that is already published here.');
        return Object.assign(record, { outcome: 'no-change' });
      }
    }

    const acceptanceFile = path.join(enrollment, 'acceptance.json');
    if (!existsSync(acceptanceFile)) return hold('enrollment-missing');
    const acceptance = JSON.parse(readFileSync(acceptanceFile, 'utf8'));
    if (acceptance?.schema !== 1 || typeof acceptance.upstream?.tag !== 'string') throw new Error('Invalid enrollment acceptance.');
    if (acceptance.upstream.tag !== tag) return hold('enrollment-needed');
    const policyFile = path.join(enrollment, 'policy.json');
    const policyBytes = readFileSync(policyFile);
    if (sha256(policyBytes) !== acceptance.policySha256) throw new Error('The policy differs from the accepted one.');
    if (acceptance.upstream.releaseId !== selected.id || acceptance.upstream.tagObject !== ref.sha) throw new Error('The upstream release differs from the accepted one.');
    requireExposureInventory(acceptance.exposure);

    const inputs = path.join(directory, 'inputs');
    const pin = await acquireInputs({ request, selected, policy: JSON.parse(policyBytes), directory: inputs, upstreamRemote });
    // The tag can change between the read above and the fetch.
    if (pin.tagObject !== acceptance.upstream.tagObject) throw new Error('The upstream tag differs from the accepted one.');
    if (pin.commit !== acceptance.upstream.commit) throw new Error('The upstream commit differs from the accepted one.');
    record.selected.commit = pin.commit;
    record.selected.assets = pin.assets;
    record.candidate = buildCandidate({ inputs, pin, policyFile: path.resolve(policyFile), exposure: acceptance.exposure, versions, procedureRevision });
    return Object.assign(record, { outcome: 'candidate' });
  }
  try {
    await check();
    if (expectedArchive && record.candidate?.archive.sha256 !== expectedArchive) throw new Error('This run did not reproduce the verified candidate.');
  } catch (error) {
    Object.assign(record, { outcome: 'failed', error: error.message });
  }
  return Object.assign(record, { completedAt: new Date().toISOString(), requests: observations });
}

const NOTES = {
  'no-change': 'The last publication already holds the selected upstream release.',
  candidate: 'A candidate passed every check. Nothing is published yet.',
  failed: 'The check failed. The last publication is unchanged, and this run says nothing about freshness.',
  'enrollment-missing': 'No reviewed enrollment is committed.',
  'enrollment-needed': 'The committed enrollment covers another upstream release, so this one needs a review.',
  'release-unpublished': 'A repack tag is newer than the last published release. Reconcile that publication first.',
  'marketplace-behind': 'The newest published release is not on `marketplace`. Reconcile that publication first.',
};

export function summarize(record) {
  const rows = [
    ['Outcome', record.reason ? `${record.outcome} (${record.reason})` : record.outcome],
    ['Started', record.startedAt], ['Completed', record.completedAt],
    ['Selected upstream release', record.selected?.tag ?? 'none'],
    ['Last qualified publication', record.lastPublication?.version ?? 'none read'],
    ['Candidate', record.candidate?.version ?? 'none'],
    ['Procedure revision', record.procedureRevision],
  ];
  return `## Repack refresh\n\n${NOTES[record.reason ?? record.outcome]}\n\n| | |\n| --- | --- |\n${rows.map(row => `| ${row.join(' | ')} |`).join('\n')}\n\n<details><summary>Full record</summary>\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n\n</details>\n`;
}

function report(record) {
  console.log(JSON.stringify(record));
  if (record.outcome === 'held' || record.outcome === 'candidate') console.log(`::warning title=Repack refresh::${NOTES[record.reason ?? record.outcome]}`);
  if (record.outcome === 'failed') console.log('::error title=Repack refresh::The check failed. The record in the job summary has the error.');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summarize(record));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `outcome=${record.outcome}\narchive=${record.candidate?.archive.sha256 ?? ''}\n`);
}

// The checkout must hold exactly the revision that the record names.
function executingRevision() {
  const git = (...args) => execFileSync('git', ['-C', repositoryRoot, ...args], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain', '--', 'scripts', 'repack-enrollment')) throw new Error('scripts/ or repack-enrollment/ differs from the checked-out commit.');
  return git('rev-parse', 'HEAD');
}

async function main([directory, flag, expectedArchive, ...extra]) {
  if (!directory || extra.length || (flag !== undefined && (flag !== '--expect-archive' || !/^[0-9a-f]{64}$/.test(expectedArchive ?? '')))) {
    console.error('Usage: node scripts/repack-refresh.mjs <new-work-directory> [--expect-archive <sha256>]');
    return 2;
  }
  const procedureRevision = executingRevision();
  mkdirSync(directory);
  const record = await refresh({
    transport: githubTransport({ token: process.env.GITHUB_TOKEN }),
    directory: path.resolve(directory), enrollment: path.join(repositoryRoot, 'repack-enrollment'), procedureRevision, expectedArchive,
  });
  report(record);
  return record.outcome === 'failed' ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
