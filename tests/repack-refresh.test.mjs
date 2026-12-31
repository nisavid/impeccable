import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { githubTransport } from '../scripts/lib/repack-acquisition.mjs';
import { collectUpstreamReleases, reconcileReleaseIdentity, reconcileReleaseAssetBytes } from '../scripts/lib/repack-release-collection.mjs';
import { refresh, summarize } from '../scripts/repack-refresh.mjs';
import { sha256 } from '../scripts/repack.mjs';
import { fixture, json, stageSources } from './lib/repack-fixture.mjs';

const firstPage = 'https://api.github.com/repos/pbakaus/impeccable/releases?per_page=100&page=1';
const nextPage = 'https://api.github.com/repositories/1097346685/releases?per_page=100&page=2';

function fixtures(...pages) {
  const pending = new Map(pages);
  return async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.ok(pending.has(url), `Unexpected request: ${url}`);
    const page = pending.get(url);
    pending.delete(url);
    return page;
  };
}

function page(rows, { link, requestId = 'fixture', status = 200 } = {}) {
  const headers = { 'x-github-request-id': requestId };
  if (link !== undefined) headers.link = link;
  return new Response(JSON.stringify(rows), { status, headers });
}

test('collects through the last GitHub release page and preserves the complete rows and page evidence', async () => {
  const first = { id: 123, tag_name: 'skill-v4.8.0', draft: false, prerelease: false, assets: [{ id: 101 }] };
  const second = { id: 456, tag_name: 'skill-v4.9.0', draft: false, prerelease: false, assets: [{ id: 102 }] };
  const fetchPage = fixtures(
    [firstPage, page([first], { link: `<${nextPage}>; rel="next", <${nextPage}>; rel="last"`, requestId: 'first' })],
    [nextPage, page([second], { link: `<${firstPage}>; rel="prev", <${firstPage}>; rel="first"`, requestId: 'second' })],
  );
  const result = await collectUpstreamReleases(fetchPage);
  assert.deepEqual(result.listing, { complete: true, releases: [first, second] });
  assert.deepEqual(result.pages, [
    { url: firstPage, requestId: 'first', link: `<${nextPage}>; rel="next", <${nextPage}>; rel="last"`, count: 1 },
    { url: nextPage, requestId: 'second', link: `<${firstPage}>; rel="prev", <${firstPage}>; rel="first"`, count: 1 },
  ]);
});

test('rejects a missing next link before the previously advertised last page', async () => {
  const lastPage = nextPage.replace('page=2', 'page=3');
  const fetchPage = fixtures(
    [firstPage, page([{ id: 1 }], { link: `<${nextPage}>; rel="next", <${lastPage}>; rel="last"` })],
    [nextPage, page([{ id: 2 }], { link: `<${firstPage}>; rel="prev"` })],
  );
  await assert.rejects(collectUpstreamReleases(fetchPage), /pagination did not advance/);
});

test('rejects a next link targeting a different repository', async () => {
  const otherRepo = nextPage.replace('1097346685', '1');
  const fetchPage = fixtures([firstPage, page([{ id: 1 }], { link: `<${otherRepo}>; rel="next"` })]);
  await assert.rejects(collectUpstreamReleases(fetchPage), /Unexpected GitHub release pagination URL/);
});

test('rejects a skipped page', async () => {
  const skipped = nextPage.replace('page=2', 'page=3');
  const fetchPage = fixtures([firstPage, page([{ id: 1 }], { link: `<${skipped}>; rel="next"` })]);
  await assert.rejects(collectUpstreamReleases(fetchPage), /pagination did not advance/);
});

test('rejects a failed later page instead of returning a partial listing', async () => {
  const fetchPage = fixtures(
    [firstPage, page([{ id: 1 }], { link: `<${nextPage}>; rel="next"` })],
    [nextPage, page({ message: 'Unavailable' }, { status: 503 })],
  );
  await assert.rejects(collectUpstreamReleases(fetchPage), /HTTP 503/);
});

test('rejects invalid or repeated release IDs', async () => {
  await assert.rejects(collectUpstreamReleases(fixtures([firstPage, page([{ id: '1' }])])), /Invalid or duplicate/);
  const fetchPage = fixtures(
    [firstPage, page([{ id: 1 }], { link: `<${nextPage}>; rel="next"` })],
    [nextPage, page([{ id: 1 }])],
  );
  await assert.rejects(collectUpstreamReleases(fetchPage), /Invalid or duplicate/);
});

test('accepts a terminal empty listing and rejects an error object served as JSON', async () => {
  const result = await collectUpstreamReleases(fixtures([firstPage, page([])]));
  assert.deepEqual(result.listing, { complete: true, releases: [] });
  await assert.rejects(
    collectUpstreamReleases(fixtures([firstPage, page({ message: 'Unavailable' })])),
    /Invalid GitHub release page/,
  );
});

test('rejects an empty advertised continuation after a full first page', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }));
  const fetchPage = fixtures(
    [firstPage, page(rows, { link: `<${nextPage}>; rel="next", <${nextPage}>; rel="last"` })],
    [nextPage, page([], { link: `<${firstPage}>; rel="prev"` })],
  );
  await assert.rejects(collectUpstreamReleases(fetchPage), /Empty GitHub release continuation/);
});

test('rejects a first link that points to page two', async () => {
  const fetchPage = fixtures(
    [firstPage, page([{ id: 1 }], { link: `<${nextPage}>; rel="next"` })],
    [nextPage, page([{ id: 2 }], { link: `<${nextPage}>; rel="first"` })],
  );
  await assert.rejects(collectUpstreamReleases(fetchPage), /Unexpected first GitHub release page/);
});

test('rejects a previous link that points to the current page', async () => {
  const fetchPage = fixtures(
    [firstPage, page([{ id: 1 }], { link: `<${nextPage}>; rel="next"` })],
    [nextPage, page([{ id: 2 }], { link: `<${nextPage}>; rel="prev"` })],
  );
  await assert.rejects(collectUpstreamReleases(fetchPage), /Unexpected previous GitHub release page/);
});

test('rejects a previous link on the first page', async () => {
  const fetchPage = fixtures([firstPage, page([{ id: 1 }], { link: `<${firstPage}>; rel="prev"` })]);
  await assert.rejects(collectUpstreamReleases(fetchPage), /Unexpected previous GitHub release page/);
});

function releaseIdentityFixture() {
  const tag = 'skill-v4.10.0';
  const release = {
    id: 123,
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [
      { id: 21, name: 'universal.zip.sig.json', size: 348 },
      { id: 42, name: 'other.zip', size: 38 },
      { id: 20, name: 'universal.zip', size: 1234 },
    ],
  };
  const snapshot = {
    release,
    tag: { name: tag, tagObject: 'a'.repeat(40), commit: 'b'.repeat(40) },
  };
  return { selected: structuredClone(release), before: structuredClone(snapshot), after: structuredClone(snapshot) };
}

test('reconciles the selected release, pre- and post-collection tag identities and consumed asset records', () => {
  const input = releaseIdentityFixture();
  input.after.release.assets.reverse();
  assert.deepEqual(reconcileReleaseIdentity(input), {
    releaseId: 123,
    tag: 'skill-v4.10.0',
    tagObject: 'a'.repeat(40),
    commit: 'b'.repeat(40),
    assets: [
      { id: 20, name: 'universal.zip', size: 1234 },
      { id: 21, name: 'universal.zip.sig.json', size: 348 },
    ],
  });
});

test('rejects a release that disappears, changes its identity, or becomes a draft or prerelease', () => {
  for (const change of [{ id: 124 }, { tag_name: 'skill-v4.10.1' }, { draft: true }, { prerelease: true }]) {
    const input = releaseIdentityFixture();
    Object.assign(input.after.release, change);
    assert.throws(() => reconcileReleaseIdentity(input), /release identity changed/);
  }
  const input = releaseIdentityFixture();
  delete input.before.release;
  assert.throws(() => reconcileReleaseIdentity(input), /release identity changed/);
});

test('rejects a moved tag, a changed peeled commit, and a resolution for a different tag', () => {
  for (const field of ['tagObject', 'commit']) {
    const input = releaseIdentityFixture();
    input.after.tag[field] = 'c'.repeat(40);
    assert.throws(() => reconcileReleaseIdentity(input), /tag or peeled commit changed/);
  }
  const input = releaseIdentityFixture();
  input.before.tag.name = 'skill-v4.10.1';
  assert.throws(() => reconcileReleaseIdentity(input), /Invalid resolved upstream tag/);
});

test('requires both consumed assets in the selected release and each readback', () => {
  for (const readback of ['selected', 'before', 'after']) {
    const input = releaseIdentityFixture();
    const release = readback === 'selected' ? input.selected : input[readback].release;
    release.assets = release.assets.filter(asset => asset.name !== 'universal.zip.sig.json');
    assert.throws(() => reconcileReleaseIdentity(input), /Expected one upstream release asset/);
  }
});

test('rejects a consumed asset that changes ID or size and rejects ambiguous matching records', () => {
  for (const change of [{ id: 98 }, { size: 999 }]) {
    const input = releaseIdentityFixture();
    Object.assign(input.after.release.assets[0], change);
    assert.throws(() => reconcileReleaseIdentity(input), /asset identity changed/);
  }
  const duplicateName = releaseIdentityFixture();
  duplicateName.selected.assets.push({ id: 98, name: 'universal.zip', size: 1234 });
  assert.throws(() => reconcileReleaseIdentity(duplicateName), /Expected one upstream release asset/);

  const duplicateId = releaseIdentityFixture();
  duplicateId.before.release.assets.push({ id: 20, name: 'copy.zip', size: 1234 });
  assert.throws(() => reconcileReleaseIdentity(duplicateId), /Invalid or ambiguous/);
});

test('rejects malformed selected metadata, Git object IDs, and asset metadata', () => {
  const selected = releaseIdentityFixture();
  selected.selected.tag_name += '\n';
  assert.throws(() => reconcileReleaseIdentity(selected), /Expected a selected published stable/);

  const tag = releaseIdentityFixture();
  tag.after.tag.commit = 'b'.repeat(39) + '\n';
  assert.throws(() => reconcileReleaseIdentity(tag), /Invalid resolved upstream tag/);

  const asset = releaseIdentityFixture();
  asset.selected.assets[0].size = '348';
  assert.throws(() => reconcileReleaseIdentity(asset), /Invalid or ambiguous/);
});

function releaseAssetBytesFixture() {
  const input = releaseIdentityFixture();
  for (const release of [input.selected, input.before.release, input.after.release]) {
    release.assets.find(asset => asset.id === 20).size = 3;
    release.assets.find(asset => asset.id === 21).size = 5;
  }
  return {
    ...input,
    assetBytes: [
      { id: 21, bytes: Buffer.from('hello') },
      { id: 20, bytes: Buffer.from('abc') },
    ],
  };
}

test('records SHA-256 for both asset buffers matched to the reconciled release by ID', () => {
  const input = releaseAssetBytesFixture();
  assert.deepEqual(reconcileReleaseAssetBytes(input), {
    releaseId: 123,
    tag: 'skill-v4.10.0',
    tagObject: 'a'.repeat(40),
    commit: 'b'.repeat(40),
    assets: [
      { id: 20, name: 'universal.zip', size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' },
      { id: 21, name: 'universal.zip.sig.json', size: 5, sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' },
    ],
  });
});

test('rejects missing, extra, duplicate, or substituted asset IDs', () => {
  const input = releaseAssetBytesFixture();
  const [signature, archive] = input.assetBytes;
  for (const assetBytes of [[archive], [signature, archive, archive]]) {
    assert.throws(() => reconcileReleaseAssetBytes({ ...input, assetBytes }), /exactly the two/);
  }
  for (const assetBytes of [[archive, archive], [archive, { ...signature, id: 42 }]]) {
    assert.throws(() => reconcileReleaseAssetBytes({ ...input, assetBytes }), /one buffer for upstream release asset ID/);
  }
});

test('rejects truncated, oversized, or non-buffer content for a reconciled asset ID', () => {
  const input = releaseAssetBytesFixture();
  const [signature, archive] = input.assetBytes;
  for (const bytes of [Buffer.from('ab'), Buffer.from('abcd'), 'abc']) {
    const assetBytes = [signature, { id: archive.id, bytes }];
    assert.throws(() => reconcileReleaseAssetBytes({ ...input, assetBytes }), /buffer or size mismatch: universal\.zip/);
  }
});

test('rejects changed release metadata even when the supplied asset buffers match the selected row', () => {
  const input = releaseAssetBytesFixture();
  input.after.release.assets.find(asset => asset.id === 20).id = 99;
  assert.throws(() => reconcileReleaseAssetBytes(input), /asset identity changed/);
});

// One synthetic upstream release and fork, answered without network access.
// `state` holds what GitHub returns, so a test changes it before a run.
function world(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'repack-refresh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (name, bytes) => {
    const filename = path.join(root, name);
    mkdirSync(path.dirname(filename), { recursive: true });
    writeFileSync(filename, bytes);
    return filename;
  };
  const input = fixture();
  stageSources(input, put, 'upstream');
  // As upstream does, so the commit stores LF and an export writes CRLF.
  put('upstream/.gitattributes', '*.cmd text eol=crlf\n');
  const env = { PATH: '/usr/bin:/bin', HOME: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: put('gitconfig', '[user]\nname = Fixture\nemail = fixture@example.invalid\n') };
  const git = (...args) => execFileSync('git', ['-C', path.join(root, 'upstream'), ...args], { env, encoding: 'utf8' }).trim();
  git('init', '--quiet', '--template=');
  git('add', '--all');
  git('commit', '--quiet', '--message=fixture');
  git('tag', '--annotate', '--message=fixture', 'skill-v4.8.0');
  const [tagObject, commit] = [git('rev-parse', 'skill-v4.8.0'), git('rev-parse', 'HEAD')];

  const row = { id: 101, tag_name: 'skill-v4.8.0', draft: false, prerelease: false, assets: input.pin.assets.map(({ id, name, size }) => ({ id, name, size })) };
  const state = {
    releases: [row], tagObject, assetHost: 'https://release-assets.githubusercontent.com',
    forkTags: [], forkReleases: [], marketplace: null, forkCommits: new Map(),
  };
  const requests = [];
  async function fetchImpl(url, options) {
    requests.push({ url, authorization: options.headers.authorization });
    const { origin, pathname, searchParams } = new URL(url);
    if (origin !== 'https://api.github.com') return new Response(pathname === '/1' ? input.universal : input.signature);
    const ref = (name, sha, type) => sha ? Response.json({ ref: `refs/${name}`, object: { sha, type } }) : Response.json({}, { status: 404 });
    const asset = /^\/repos\/pbakaus\/impeccable\/releases\/assets\/(\d)$/.exec(pathname);
    if (asset) return new Response(null, { status: 302, headers: { location: `${state.assetHost}/${asset[1]}?sig=temporary` } });
    const forkCommit = /^\/repos\/nisavid\/impeccable\/git\/commits\/(.+)$/.exec(pathname)?.[1];
    if (forkCommit) {
      const { tree, sha = forkCommit } = state.forkCommits.get(forkCommit) ?? {};
      return tree ? Response.json({ sha, tree: { sha: tree } }) : Response.json({}, { status: 404 });
    }
    switch (pathname) {
      case '/repos/pbakaus/impeccable/releases': return Response.json(state.releases);
      case '/repos/pbakaus/impeccable/releases/101': return Response.json(row);
      case '/repos/pbakaus/impeccable/git/ref/tags/skill-v4.8.0': {
        const response = ref('tags/skill-v4.8.0', state.tagObject, 'tag');
        state.afterTagRead?.();
        return response;
      }
      case '/repos/nisavid/impeccable/git/matching-refs/tags/repack-v': return Response.json(state.forkTags);
      case '/repos/nisavid/impeccable/releases': return Response.json(state.forkReleases);
      case '/repos/nisavid/impeccable/git/ref/heads/marketplace': return ref('heads/marketplace', state.marketplace, 'commit');
      case '/repos/nisavid/impeccable/contents/plugins/impeccable/RELEASE.json': {
        const record = state.forkCommits.get(searchParams.get('ref'))?.record;
        return record ? Response.json(record) : Response.json({}, { status: 404 });
      }
    }
    throw new Error(`Unexpected request: ${url}`);
  }

  const enrollment = path.join(root, 'enrollment');
  const policy = json(input.policy);
  const acceptance = {
    schema: 1, policySha256: sha256(policy),
    upstream: { releaseId: 101, tag: 'skill-v4.8.0', tagObject, commit },
    exposure: { complete: true, records: [{ version: '4.7.0' }] },
  };
  const enroll = (change = {}) => {
    put('enrollment/policy.json', policy);
    put('enrollment/acceptance.json', json({ ...acceptance, ...change }));
  };
  // Records version as published here from the same upstream release.
  const publish = (version, id, commitId) => {
    state.forkTags.push({ ref: `refs/tags/repack-v${version}`, object: { sha: commitId, type: 'commit' } });
    state.forkReleases.push({ id, tag_name: `repack-v${version}`, draft: false, prerelease: false, published_at: '2026-12-11T00:00:00Z' });
    state.forkCommits.set(commitId, { tree: sha256(commitId).slice(0, 40), record: { allocation: { version }, upstream: { ...input.pin, tagObject, commit } } });
    state.marketplace = commitId;
  };
  // Moves marketplace as an advance does: to a new commit with the tree of the
  // tagged snapshot.
  const advance = (snapshot, commitId) => {
    state.forkCommits.set(commitId, { ...state.forkCommits.get(snapshot) });
    state.marketplace = commitId;
  };
  // Replaces the upstream tag with a new tag object at the same commit.
  const recreateTag = () => {
    git('tag', '--annotate', '--force', '--message=recreated', 'skill-v4.8.0');
    state.tagObject = git('rev-parse', 'skill-v4.8.0');
    assert.notEqual(state.tagObject, tagObject);
    assert.equal(git('rev-parse', 'skill-v4.8.0^{commit}'), commit);
  };
  let runs = 0;
  const run = (options = {}) => {
    const directory = path.join(root, `run-${++runs}`);
    mkdirSync(directory);
    return refresh({ transport: githubTransport({ token: 'fixture-token', fetchImpl }), directory, enrollment, procedureRevision: 'c'.repeat(40), upstreamRemote: pathToFileURL(path.join(root, 'upstream')).href, ...options });
  };
  return { state, requests, row, acceptance, enroll, publish, advance, recreateTag, run };
}

test('builds a reproducible candidate for an enrolled release and records what it used', async t => {
  const w = world(t);
  w.enroll();
  const record = await w.run();
  assert.equal(record.outcome, 'candidate', record.error);
  assert.equal(record.candidate.version, '4.8.0');
  assert.equal(record.selected.commit, w.acceptance.upstream.commit);
  assert.equal(record.selected.assets.length, 2);
  assert.equal(record.procedureRevision, 'c'.repeat(40));
  assert.ok(Date.parse(record.startedAt) <= Date.parse(record.completedAt));
  assert.match(summarize(record), /Nothing is published yet/);

  // The token goes to the API alone, and the record keeps no download signature.
  for (const { url, authorization } of w.requests) {
    assert.equal(authorization, url.startsWith('https://api.github.com/') ? 'Bearer fixture-token' : undefined, url);
  }
  assert.doesNotMatch(JSON.stringify(record), /fixture-token|temporary/);

  const repeated = await w.run({ expectedArchive: record.candidate.archive.sha256 });
  assert.equal(repeated.outcome, 'candidate', repeated.error);
  const different = await w.run({ expectedArchive: '0'.repeat(64) });
  assert.equal(different.outcome, 'failed');
  assert.match(different.error, /did not reproduce/);
});

test('reports no change only while upstream still serves what was published', async t => {
  const w = world(t);
  w.publish('4.8.0', 7, 'd'.repeat(40));
  const record = await w.run();
  assert.equal(record.outcome, 'no-change', record.error);
  assert.deepEqual(record.lastPublication, { version: '4.8.0', releaseId: 7, commit: 'd'.repeat(40), marketplaceCommit: 'd'.repeat(40), publishedAt: '2026-12-11T00:00:00Z', upstreamTag: 'skill-v4.8.0' });

  w.row.assets[0].size++;
  const changed = await w.run();
  assert.equal(changed.outcome, 'failed');
  assert.match(changed.error, /changed a release that is already published/);
  assert.equal(changed.lastPublication.version, '4.8.0');
});

test('holds a release that no committed enrollment covers', async t => {
  const w = world(t);
  assert.equal((await w.run()).reason, 'enrollment-missing');
  w.enroll({ upstream: { ...w.acceptance.upstream, tag: 'skill-v4.7.0' } });
  const record = await w.run();
  assert.deepEqual([record.outcome, record.reason, record.candidate], ['held', 'enrollment-needed', undefined]);
});

test('holds while an earlier publication is unfinished and names the one marketplace serves', async t => {
  const w = world(t);
  w.publish('4.8.0', 7, 'd'.repeat(40));
  w.publish('4.8.1+from.4.8.0', 8, 'e'.repeat(40));
  w.state.marketplace = 'd'.repeat(40);
  const behind = await w.run();
  assert.deepEqual([behind.reason, behind.lastPublication.version], ['marketplace-behind', '4.8.0']);

  w.state.forkReleases.pop();
  const unpublished = await w.run();
  assert.deepEqual([unpublished.reason, unpublished.lastPublication.version], ['release-unpublished', '4.8.0']);

  // The tag whose release is not published holds these files.
  w.state.marketplace = 'e'.repeat(40);
  assert.match((await w.run()).error, /marketplace holds no published repack release/);
});

test('finds the release that an advanced marketplace serves by its tree', async t => {
  const w = world(t);
  w.publish('4.8.0', 7, 'd'.repeat(40));
  w.publish('4.8.1+from.4.8.0', 8, 'e'.repeat(40));
  w.advance('e'.repeat(40), 'f'.repeat(40));
  const record = await w.run();
  assert.equal(record.outcome, 'no-change', record.error);
  assert.deepEqual(record.lastPublication, {
    version: '4.8.1+from.4.8.0', releaseId: 8, commit: 'e'.repeat(40), marketplaceCommit: 'f'.repeat(40),
    publishedAt: '2026-12-11T00:00:00Z', upstreamTag: 'skill-v4.8.0',
  });

  // The next release is out, and the branch still holds the advance before it.
  w.publish('4.8.2+from.4.8.0', 9, 'a'.repeat(40));
  w.state.marketplace = 'f'.repeat(40);
  const behind = await w.run();
  assert.deepEqual([behind.reason, behind.lastPublication.version], ['marketplace-behind', '4.8.1+from.4.8.0']);
});

test('fails when marketplace differs from the published release that its record names', async t => {
  const w = world(t);
  w.publish('4.8.0', 7, 'd'.repeat(40));
  w.advance('d'.repeat(40), 'f'.repeat(40));
  const head = w.state.forkCommits.get('f'.repeat(40));
  const rejects = async (change, error) => {
    w.state.forkCommits.set('f'.repeat(40), { ...head, ...change });
    const record = await w.run();
    assert.deepEqual([record.outcome, record.lastPublication], ['failed', undefined]);
    assert.match(record.error, error);
  };
  const unmatched = /marketplace holds no published repack release/;
  await rejects({ tree: '0'.repeat(40) }, unmatched);
  await rejects({ record: { ...head.record, allocation: { version: '4.8.9+from.4.8.0' } } }, unmatched);
  await rejects({ record: { upstream: head.record.upstream } }, unmatched);
  await rejects({ record: null }, /HTTP 404 for the last release record/);
  await rejects({ tree: null }, /HTTP 404: .*\/git\/commits\//);
  await rejects({ tree: 'main' }, /Invalid commit readback/);
  await rejects({ sha: 'a'.repeat(40) }, /Invalid commit readback/);
});

test('takes the version from the release record when two releases share a tree', async t => {
  const w = world(t);
  w.publish('4.8.0', 7, 'd'.repeat(40));
  w.publish('4.8.1+from.4.8.0', 8, 'e'.repeat(40));
  const [older, newer] = ['d', 'e'].map(id => w.state.forkCommits.get(id.repeat(40)));

  // The newer tag holds the older release's files: the newer version is not
  // served, so the run holds instead of reporting it as published.
  w.state.forkCommits.set('e'.repeat(40), older);
  w.advance('d'.repeat(40), 'f'.repeat(40));
  const mislabeled = await w.run();
  assert.deepEqual([mislabeled.reason, mislabeled.lastPublication.version, mislabeled.lastPublication.commit], ['marketplace-behind', '4.8.0', 'd'.repeat(40)]);

  // The older tag holds the newer release's files: the newer one is served.
  w.state.forkCommits.set('d'.repeat(40), newer);
  w.state.forkCommits.set('e'.repeat(40), newer);
  w.advance('e'.repeat(40), 'f'.repeat(40));
  const served = await w.run();
  assert.equal(served.outcome, 'no-change', served.error);
  assert.deepEqual([served.lastPublication.version, served.lastPublication.commit], ['4.8.1+from.4.8.0', 'e'.repeat(40)]);
});

test('fails when the policy, the release, or the download route differs from the accepted one', async t => {
  const w = world(t);
  w.enroll({ policySha256: '0'.repeat(64) });
  assert.match((await w.run()).error, /policy differs/);
  w.enroll({ upstream: { ...w.acceptance.upstream, commit: '0'.repeat(40) } });
  assert.match((await w.run()).error, /upstream commit differs/);
  w.enroll();
  w.state.assetHost = 'https://example.invalid';
  assert.match((await w.run()).error, /Unsupported asset redirect/);
  w.state.tagObject = 'a'.repeat(40);
  assert.match((await w.run()).error, /upstream release differs/);
});

test('fails when the tag is recreated at the same commit after the first read of it', async t => {
  const w = world(t);
  w.enroll();
  w.state.afterTagRead = () => {
    w.state.afterTagRead = null;
    w.recreateTag();
  };
  const record = await w.run();
  assert.equal(record.outcome, 'failed');
  assert.match(record.error, /upstream tag differs from the accepted one/);
  assert.equal(record.selected.tagObject, w.acceptance.upstream.tagObject);
  assert.equal(record.candidate, undefined);
});

test('stops at the request limit and on a failed listing', async t => {
  const w = world(t);
  const fail = async () => Response.json({ message: 'Unavailable' }, { status: 503 });
  assert.match((await w.run({ transport: githubTransport({ fetchImpl: fail }) })).error, /HTTP 503/);
  assert.match((await w.run({ transport: githubTransport({ fetchImpl: fail, maxRequests: 0 }) })).error, /Request limit/);
});

test('the workflow stays off, free, read-only until publication, and limited to main', () => {
  const text = readFileSync(new URL('../.github/workflows/repack-refresh.yml', import.meta.url), 'utf8');
  const active = text.split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
  assert.match(active, /^on:\n {2}workflow_dispatch:\n\npermissions: \{\}$/m);
  assert.doesNotMatch(active, /schedule|cron/);
  assert.match(text, /^ {2}# schedule:\n {2}# {3}- cron: '23 \* \* \* \*'$/m);

  assert.deepEqual([...active.matchAll(/runs-on: (.*)/g)].map(match => match[1]), ['ubuntu-latest', 'ubuntu-latest']);
  assert.doesNotMatch(active, /secrets\.|artifact|actions\/cache|continue-on-error/);
  for (const [, action] of active.matchAll(/uses: (\S+)/g)) assert.match(action, /@[0-9a-f]{40}$/);

  const [verify, publish] = active.split(/^ {2}publish:$/m);
  assert.match(verify, /if: github\.repository == 'nisavid\/impeccable' && github\.ref == 'refs\/heads\/main'/);
  assert.match(verify, /cancel-in-progress: false/);
  assert.doesNotMatch(verify, /: write/);
  assert.deepEqual(publish.match(/\w+: write/g), ['contents: write']);
  assert.match(publish, /outcome == 'candidate' && vars\.REPACK_REFRESH_PUBLISH == 'true'/);
});
