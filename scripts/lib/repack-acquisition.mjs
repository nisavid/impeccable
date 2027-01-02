import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { reconcileReleaseAssetBytes } from './repack-release-collection.mjs';
import { safePath } from './repack-zip.mjs';

const API = 'https://api.github.com';
export const UPSTREAM_API = `${API}/repos/pbakaus/impeccable`;
export const FORK_API = `${API}/repos/nisavid/impeccable`;
const UPSTREAM_REMOTE = 'https://github.com/pbakaus/impeccable.git';
const ASSET_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
const MAX_METADATA_BYTES = 32 * 1024 * 1024;
const MAX_ASSET_BYTES = 256 * 1024 * 1024;

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const objectId = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
export const metadataOptions = {
  redirect: 'error', cache: 'no-store',
  headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
};

async function readBody(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > limit) throw new Error('Response exceeds its size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// A Fetch-compatible transport with a request count, a deadline, and a size
// limit on each response. It sends the token only to api.github.com, and it
// records every response. The record drops the query string, because the query
// of an asset's download URL holds a temporary signature and run logs are public.
export function githubTransport({ token, fetchImpl = fetch, maxRequests = 60, timeoutMs = 120000 } = {}) {
  const observations = [];
  async function request(url, options = {}) {
    if (observations.length >= maxRequests) throw new Error('Request limit reached.');
    const target = new URL(url);
    const isApi = target.origin === API;
    const observation = { url: `${target.origin}${target.pathname}`, observedAt: new Date().toISOString() };
    if (isApi && target.search) observation.query = target.search;
    observations.push(observation);
    const headers = { ...options.headers, ...(token && isApi && { authorization: `Bearer ${token}` }) };
    const response = await fetchImpl(url, { ...options, headers, signal: AbortSignal.timeout(timeoutMs) });
    observation.status = response.status;
    observation.requestId = response.headers.get('x-github-request-id');
    if (response.redirected) throw new Error('The transport followed a redirect.');
    const isAsset = !isApi || target.pathname.includes('/releases/assets/');
    const bytes = await readBody(response, isAsset ? MAX_ASSET_BYTES : MAX_METADATA_BYTES);
    Object.assign(observation, { size: bytes.length, sha256: sha256(bytes) });
    return new Response(bytes, { status: response.status, headers: response.headers });
  }
  return { request, observations };
}

export async function getJson(request, url) {
  const response = await request(url, metadataOptions);
  if (response.status !== 200) throw new Error(`GitHub returned HTTP ${response.status}: ${new URL(url).pathname}`);
  return response.json();
}

// Returns {sha, type}, or null when the ref does not exist.
export async function readRef(request, repositoryApi, name) {
  const response = await request(`${repositoryApi}/git/ref/${name}`, metadataOptions);
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error(`GitHub returned HTTP ${response.status} for ref ${name}.`);
  const row = await response.json();
  if (row?.ref !== `refs/${name}` || !objectId(row.object?.sha) || !['commit', 'tag'].includes(row.object.type)) {
    throw new Error(`Invalid ref readback: ${name}`);
  }
  return { sha: row.object.sha, type: row.object.type };
}

// Returns the ID of a commit's root tree.
export async function readCommitTree(request, repositoryApi, commit) {
  const row = await getJson(request, `${repositoryApi}/git/commits/${commit}`);
  if (row?.sha !== commit || !objectId(row.tree?.sha)) throw new Error(`Invalid commit readback: ${commit}`);
  return row.tree.sha;
}

async function downloadAsset(request, id) {
  let url = `${UPSTREAM_API}/releases/assets/${id}`;
  for (let hop = 0; ; hop++) {
    const response = await request(url, { redirect: 'manual', cache: 'no-store', headers: { accept: 'application/octet-stream' } });
    if (response.status === 200) return Buffer.from(await response.arrayBuffer());
    if (!REDIRECTS.has(response.status)) throw new Error(`Asset download returned HTTP ${response.status}.`);
    if (hop === MAX_REDIRECTS) throw new Error('Asset redirect limit exceeded.');
    const location = response.headers.get('location');
    const next = location && URL.canParse(location, url) ? new URL(location, url) : null;
    if (next?.protocol !== 'https:' || !ASSET_HOSTS.has(next.hostname) || next.username || next.password || next.port || next.hash) {
      throw new Error('Unsupported asset redirect.');
    }
    url = next.href;
  }
}

const childEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };
const run = (command, ...args) => execFileSync(command, args, { env: childEnv, cwd: '/', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024, timeout: 600000 });

function openObjectStore(directory) {
  run('git', 'init', '--quiet', '--bare', '--template=', directory);
  const git = (...args) => run('git', `--git-dir=${directory}`, ...args);
  return {
    fetchTag: (remote, tag) => git('fetch', '--quiet', '--depth=1', '--no-tags', remote, `refs/tags/${tag}:refs/tags/${tag}`),
    resolve: name => git('rev-parse', '--verify', name).trim(),
    // `git archive` writes files as a checkout would, line endings included,
    // which is the form the enrollment pins. An `export-ignore` attribute can
    // drop a file, so compare the result with the commit's own listing.
    export(commit, paths, destination) {
      const archive = `${directory}.tar`;
      git('archive', '--format=tar', `--output=${archive}`, commit, '--', ...paths);
      run('tar', '-xf', archive, '-C', destination);
      for (const name of git('ls-tree', '-r', '-z', '--name-only', commit, '--', ...paths).split('\0').filter(Boolean)) {
        if (!lstatSync(path.join(destination, name), { throwIfNoEntry: false })?.isFile()) throw new Error(`Upstream file is missing or is not a regular file: ${name}`);
      }
    },
  };
}

// Collects one selected release into a new directory: both signed assets by
// asset ID, and the supplemental files exported from the release commit. The
// release and its tag are read before and after, and a difference between the
// two readings stops the collection. Returns the pin.
export async function acquireInputs({ request, selected, policy, directory, upstreamRemote = UPSTREAM_REMOTE }) {
  mkdirSync(directory);
  const tag = selected.tag_name;
  const store = openObjectStore(path.join(directory, 'upstream.git'));
  store.fetchTag(upstreamRemote, tag);
  const commit = store.resolve(`refs/tags/${tag}^{commit}`);
  async function snapshot() {
    const release = await getJson(request, `${UPSTREAM_API}/releases/${selected.id}`);
    const ref = await readRef(request, UPSTREAM_API, `tags/${tag}`);
    if (ref?.sha !== store.resolve(`refs/tags/${tag}`)) throw new Error('The upstream tag differs from the fetched tag.');
    return { release, tag: { name: tag, tagObject: ref.sha, commit } };
  }

  const before = await snapshot();
  const assetBytes = [];
  for (const name of ['universal.zip', 'universal.zip.sig.json']) {
    const asset = selected.assets?.find(row => row?.name === name);
    if (!Number.isSafeInteger(asset?.id) || asset.id < 1) throw new Error(`Missing upstream release asset: ${name}`);
    const bytes = await downloadAsset(request, asset.id);
    writeFileSync(path.join(directory, name), bytes, { flag: 'wx' });
    assetBytes.push({ id: asset.id, bytes });
  }

  const sourceRoot = path.join(directory, 'source');
  mkdirSync(sourceRoot);
  const supplemental = ['.claude-plugin/plugin.json', 'scripts/lib/assets/plugin-icon.png', ...policy.licenseFiles.map(file => safePath(file.name))].sort();
  // The Claude enrollment accounts for every file of the plugin tree.
  store.export(commit, [...supplemental, ...(Object.hasOwn(policy, 'claude') ? ['plugin'] : [])], sourceRoot);
  const sourceFiles = supplemental.map(name => {
    const filename = path.join(sourceRoot, name);
    return { path: name, mode: lstatSync(filename).mode & 0o100 ? 0o755 : 0o644, sha256: sha256(readFileSync(filename)) };
  });

  const identity = reconcileReleaseAssetBytes({ selected, before, after: await snapshot(), assetBytes });
  const pin = { schema: 1, repository: 'pbakaus/impeccable', version: tag.slice('skill-v'.length), ...identity, sourceFiles };
  writeFileSync(path.join(directory, 'pin.json'), `${JSON.stringify(pin, null, 2)}\n`, { flag: 'wx' });
  return pin;
}
