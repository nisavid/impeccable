import { strictJson } from './repack-strict-json.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bindHostExecutable } from './repack-host-executable.mjs';
import { verifyTagProvider } from './repack-tag-provider.mjs';
import { withIsolatedObjects } from './repack-isolate-objects.mjs';
import { pushTag } from './repack-tag-transport.mjs';
import { releaseTitle } from './repack-release-identity.mjs';

export function validateReleaseTarget({ repository, remote, request }) {
  if (repository !== 'nisavid/impeccable' || remote !== `https://github.com/${repository}.git`) throw Error('invalid destination');
  if (!request || typeof request.assetName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+\-]*$/.test(request.assetName) || typeof request.tag !== 'string' || !/^repack-v[0-9A-Za-z.+-]+$/.test(request.tag)) throw Error('invalid release identity');
}

const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

// The version that a fork marketplace catalog offers, or null when the catalog
// is not the fork's one-plugin marketplace.
function catalogVersion(catalog) {
  if (catalog?.name !== 'nisavid-impeccable' || !Array.isArray(catalog.plugins) || catalog.plugins.length !== 1) return null;
  const [plugin] = catalog.plugins;
  return plugin?.name === 'impeccable' && plugin.source === './plugins/impeccable' && typeof plugin.version === 'string' ? plugin.version : null;
}

// Reads a snapshot commit object as the `commit` step writes it: a root commit
// with no other headers. The dates keep their offsets in ISO 8601.
function parseSnapshotCommit(raw) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); } catch { throw Error('snapshot commit unreadable'); }
  const person = '([^<>\\n]+) <([^<>\\n]+)> (\\d+) ([+-])(\\d{2})(\\d{2})';
  const match = new RegExp(`^tree ([a-f0-9]{40})\\nauthor ${person}\\ncommitter ${person}\\n\\n([^]*)$`).exec(text);
  if (!match) throw Error('snapshot commit unreadable');
  const identity = ([name, email, seconds, sign, hours, minutes]) => {
    const offset = (sign === '-' ? -60 : 60) * (Number(hours) * 60 + Number(minutes));
    const local = new Date((Number(seconds) + offset) * 1000).toISOString().replace('.000Z', '');
    return { name, email, date: offset ? `${local}${sign}${hours}:${minutes}` : `${local}Z` };
  };
  return { tree: match[1], author: identity(match.slice(2, 8)), committer: identity(match.slice(8, 14)), message: match[14] };
}

// The caller must establish the single-coordinator and fresh-inventory
// preconditions outside GitHub. This adapter does not establish either.
// `confirmFresh` throws once the evidence has expired; an adapter built without
// it can read but not write.
export function githubAdapter({ repository, remote, request, boundary, qualification, confirmFresh = () => { throw Error('evidence freshness check unavailable'); }, tagPush = pushTag, verifyProvider, ghExecutable = '/usr/bin/gh', environment, timeoutMs = 30000 }) {
  validateReleaseTarget({ repository, remote, request });
  const title = releaseTitle(request.tag);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw Error('invalid provider timeout');
  const checkGh = bindHostExecutable(ghExecutable);
  const provider = verifyProvider ?? (() => verifyTagProvider(execFileSync, ghExecutable, checkGh));
  const env = environment ?? { PATH: '/usr/bin:/bin', HOME: process.env.HOME, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}), ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
  const runRaw = (command, args, opts = {}) => {
    try { if (command === ghExecutable) checkGh(); const value = execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env, timeout: timeoutMs, ...opts }); if (command === ghExecutable) checkGh(); return value; }
    catch (error) {
      const missing = Number.isInteger(error.status) && error.status !== 0 && /\(HTTP 404\)/.test(String(error.stderr));
      const safe = new Error(missing ? 'GitHub object not found' : 'provider command failed or outcome unknown');
      safe.stderr = missing ? '(HTTP 404)' : '';
      throw safe;
    }
  };
  const run = (command, args, opts) => runRaw(command, args, opts).trim();
  const api = (path, args = [], options = {}) => run(ghExecutable, ['api', path, ...args], options);
  const path = suffix => `repos/${repository}/${suffix}`;
  // Reads every page of a listing through an empty terminal page.
  const listing = (suffix, label) => {
    const all = [];
    for (let page = 1; page <= 100; page++) {
      const rows = strictJson(api(path(`${suffix}?per_page=100&page=${page}`)));
      if (!Array.isArray(rows)) throw Error(`${label} page invalid`);
      if (!rows.length) return all;
      all.push(...rows);
    }
    throw Error(`${label} pagination incomplete`);
  };
  // GitHub documents get-by-tag and get-by-ID as returning published releases,
  // so drafts are found by reading every page of the release list through an
  // empty terminal page. Absence is that complete listing without the tag; any
  // provider error, a 404 for the list included, stops.
  const release = (tag = request.tag) => {
    const rows = listing('releases', 'release');
    if (rows.some(row => typeof row?.tag_name !== 'string')) throw Error('release listing invalid');
    const matches = rows.filter(row => row.tag_name === tag);
    if (matches.length > 1) throw Error('ambiguous release tag');
    const row = matches[0] ?? null;
    if (row && (!Number.isSafeInteger(row.id) || row.id < 1)) throw Error('release identity unavailable');
    return row;
  };
  const asset = () => {
    const row = release();
    if (!row) return null;
    if (!Number.isSafeInteger(row.id) || row.id < 1) throw Error('release identity unavailable');
    const assets = listing(`releases/${row.id}/assets`, 'release asset');
    const after = release();
    if (!after || after.id !== row.id || after.tag_name !== row.tag_name || after.draft !== row.draft || after.prerelease !== row.prerelease) throw Error('release changed during asset inventory');
    if (assets.some(a => !Number.isSafeInteger(a.id) || !Number.isSafeInteger(a.size) || typeof a.name !== 'string') || new Set(assets.map(a => a.id)).size !== assets.length) throw Error('release asset inventory invalid');
    const matches = assets.filter(a => a.name === request.assetName);
    if (assets.some(a => a.name !== request.assetName) || matches.length > 1) throw Error('unexpected or ambiguous asset');
    return { releaseId: row.id, asset: matches[0] ?? null, inventory: assets.map(a => ({ id: a.id, name: a.name, size: a.size })) };
  };

  const hostedTree = id => {
    const row = strictJson(api(path(`git/trees/${id}`)));
    if (row?.truncated !== false || !Array.isArray(row.tree)) throw Error('marketplace tree incomplete');
    return row.tree;
  };
  const entry = (entries, name, type) => {
    const matches = entries.filter(item => item.path === name && item.type === type && oid(item.sha));
    if (matches.length !== 1) throw Error('marketplace entry unavailable');
    return matches[0].sha;
  };
  const hostedCatalogBlob = root => entry(hostedTree(entry(root, '.claude-plugin', 'tree')), 'marketplace.json', 'blob');

  // Runs `use` over the isolated snapshot once its catalog and plugin tree match
  // the request, and returns null when they do not.
  const withMarketplaceCandidate = (target, use) => {
    if (!oid(request.catalogBlob) || !oid(request.pluginTree) || typeof request.objectDirectory !== 'string' || !Array.isArray(request.expectedObjects)) return null;
    return withIsolatedObjects({ objectDirectory: request.objectDirectory, expectedObjects: request.expectedObjects, commit: target }, ({ bare, env: gitEnv }) => {
      const args = [`--git-dir=${bare}`];
      const catalogBlob = run('/usr/bin/git', [...args, 'rev-parse', `${target}:.claude-plugin/marketplace.json`], { env: gitEnv });
      const pluginTree = run('/usr/bin/git', [...args, 'rev-parse', `${target}:plugins/impeccable`], { env: gitEnv });
      if (catalogBlob !== request.catalogBlob || pluginTree !== request.pluginTree) return null;
      if (run('/usr/bin/git', [...args, 'cat-file', '-t', pluginTree], { env: gitEnv }) !== 'tree' || run('/usr/bin/git', [...args, 'cat-file', '-t', catalogBlob], { env: gitEnv }) !== 'blob') return null;
      const catalog = strictJson(run('/usr/bin/git', [...args, 'show', `${target}:.claude-plugin/marketplace.json`], { env: gitEnv }));
      if (catalogVersion(catalog) !== request.tag.slice('repack-v'.length)) return null;
      return use(() => runRaw('/usr/bin/git', [...args, 'cat-file', 'commit', target], { env: gitEnv, encoding: 'buffer' }));
    });
  };

  const mutate = action => { checkGh(); provider(); confirmFresh(); try { return action(); } finally { checkGh(); provider(); } };
  return {
    async verifyBoundary() { return boundary(); },
    async verifyQualification() { return qualification(); },
    async readTag(tag) {
      try {
        const row = strictJson(api(path(`git/ref/tags/${encodeURIComponent(tag)}`)));
        if (row.ref !== `refs/tags/${tag}` || row.object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(row.object.sha)) throw Error('invalid tag readback');
        return row.object.sha;
      } catch (e) {
        if (/\(HTTP 404\)/.test(String(e.stderr))) return null;
        throw e;
      }
    },
    async createTag(commit) { tagPush({ repository, objectDirectory: request.objectDirectory, expectedObjects: request.expectedObjects, tag: request.tag, commit, confirmFresh }); },
    async readDraft() { const row = release(); return row && { id: row.id, tag: row.tag_name, title: row.name, draft: row.draft, prerelease: row.prerelease }; },
    async createDraft() { mutate(() => api(path('releases'), ['--method', 'POST', '-f', `tag_name=${request.tag}`, '-f', `name=${title}`, '-F', 'draft=true', '-F', 'prerelease=false'])); },
    async readRelease(tag) { const row = release(tag); return row && { id: row.id, tag: row.tag_name, title: row.name, draft: row.draft, prerelease: row.prerelease }; },
    async readAssetIdentity() { const row = asset(); return row?.asset ? { releaseId: row.releaseId, assetId: row.asset.id } : null; },
    // GitHub reset a repack draft's tag to an untagged- placeholder when an
    // update left tag_name out, so publication sends the tag with draft=false
    // and reads the release back.
    async publishRelease(expectedId) {
      const row = release();
      if (row?.draft !== true || row.id !== expectedId || !Number.isSafeInteger(row.id) || row.name !== title) throw Error('draft identity unavailable');
      mutate(() => api(path(`releases/${expectedId}`), ['--method', 'PATCH', '-f', `tag_name=${request.tag}`, '-F', 'draft=false']));
      const after = release();
      if (after?.id !== expectedId || after.draft !== false || after.tag_name !== request.tag || after.name !== title) throw Error('publish readback mismatch');
    },
    async readAssetObservation() {
      const listing = asset(); if (!listing?.asset) return null;
      const row = listing.asset;
      if (!Number.isSafeInteger(listing.releaseId)) throw Error('release identity unavailable');
      if (!Number.isSafeInteger(row.id) || !Number.isSafeInteger(row.size) || row.size < 1 || row.size > 256 * 1024 * 1024) throw Error('asset identity or size unavailable');
      try {
        checkGh();
        const bytes = execFileSync(ghExecutable, ['api', path(`releases/assets/${row.id}`), '-H', 'Accept: application/octet-stream'], { stdio: ['ignore', 'pipe', 'pipe'], env, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
        checkGh();
        if (bytes.length !== row.size) throw Error('asset size mismatch');
        const after = asset();
        if (!after || after.releaseId !== listing.releaseId || after.asset?.id !== row.id || after.asset?.size !== row.size || JSON.stringify(after.inventory) !== JSON.stringify(listing.inventory)) throw Error('asset replaced');
        return { releaseId: listing.releaseId, assetId: row.id, bytes };
      } catch { throw Error('asset readback failed or size mismatch'); }
    },
    async uploadAsset(releaseId, bytes) {
      if (!Number.isSafeInteger(releaseId) || releaseId < 1) throw Error('invalid release ID');
      const dir = mkdtempSync(join(tmpdir(), 'repack-upload-'));
      try { const file = join(dir, request.assetName); writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 }); mutate(() => run(ghExecutable, ['api', `https://uploads.github.com/repos/${repository}/releases/${releaseId}/assets?name=${encodeURIComponent(request.assetName)}`, '--method', 'POST', '-H', 'Content-Type: application/octet-stream', '--input', file])); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    },
    async readMarketplace() {
      try {
        const row = strictJson(api(path('git/ref/heads/marketplace')));
        if (row.ref !== 'refs/heads/marketplace' || row.object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(row.object.sha)) throw Error('invalid marketplace readback');
        return row.object.sha;
      } catch (e) {
        if (/\(HTTP 404\)/.test(String(e.stderr))) return null;
        throw e;
      }
    },
    async advanceMarketplace(previous, target) {
      if (previous !== null) throw Error('create-only marketplace write requires an absent prior ref');
      mutate(() => api(path('git/refs'), ['--method', 'POST', '-f', 'ref=refs/heads/marketplace', '-f', `sha=${target}`]));
    },
    async readCommit(id) {
      const row = strictJson(api(path(`git/commits/${id}`)));
      if (row?.sha !== id || !oid(row.tree?.sha) || !Array.isArray(row.parents) || row.parents.some(parent => !oid(parent?.sha))) throw Error('invalid commit readback');
      return { tree: row.tree.sha, parents: row.parents.map(parent => parent.sha) };
    },
    async readCatalogVersion(tree) {
      const id = hostedCatalogBlob(hostedTree(tree));
      const row = strictJson(api(path(`git/blobs/${id}`)));
      if (row?.sha !== id || row.encoding !== 'base64' || typeof row.content !== 'string') throw Error('invalid catalog readback');
      const version = catalogVersion(strictJson(Buffer.from(row.content, 'base64')));
      if (version === null) throw Error('marketplace catalog unrecognized');
      return version;
    },
    // Active rules only: GitHub leaves out rules in disabled and evaluate-mode
    // rulesets.
    async readMarketplaceRules() { return listing('rules/branches/marketplace', 'branch rule').map(rule => rule?.type); },
    // The commit copies the snapshot's identities, dates and message, so it
    // publishes no new text. GitHub returns the ID it stored.
    async createAdvanceCommit({ tree, author, committer, message }, parent) {
      const body = JSON.stringify({ message, tree, parents: [parent], author, committer });
      const row = strictJson(mutate(() => api(path('git/commits'), ['--method', 'POST', '-H', 'Content-Type: application/json', '--input', '-'], { input: body, stdio: ['pipe', 'pipe', 'pipe'] })));
      if (!oid(row?.sha)) throw Error('advance commit identity unavailable');
      return row.sha;
    },
    // `force` is sent as the JSON boolean false, so GitHub refuses any update
    // that is not a fast-forward.
    async fastForwardMarketplace(commit) { mutate(() => api(path('git/refs/heads/marketplace'), ['--method', 'PATCH', '-f', `sha=${commit}`, '-F', 'force=false'])); },
    async readRemoteMarketplaceTree(target) {
      const first = await this.readMarketplace();
      if (first !== target) throw Error('marketplace ref mismatch');
      const root = hostedTree(target);
      const catalogBlob = hostedCatalogBlob(root);
      const pluginTree = entry(hostedTree(entry(root, 'plugins', 'tree')), 'impeccable', 'tree');
      const second = await this.readMarketplace();
      if (second !== first) throw Error('marketplace changed during readback');
      return { ref: 'refs/heads/marketplace', sha: second, catalogBlob, pluginTree };
    },
    async verifyMarketplaceCandidate(target) { return withMarketplaceCandidate(target, () => true) === true; },
    // The verified candidate's tree and commit metadata, or null.
    async readMarketplaceCandidate(target) { return withMarketplaceCandidate(target, readCommitObject => parseSnapshotCommit(readCommitObject())); },
    async verifyMarketplace(target) {
      const observed = await this.readRemoteMarketplaceTree(target);
      return observed.sha === target && observed.catalogBlob === request.catalogBlob && observed.pluginTree === request.pluginTree;
    },
  };
}
