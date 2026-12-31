import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import { MAX_OBSERVATION_AGE_MS } from '../scripts/lib/repack-exposure-packet.mjs';

const program = resolve('scripts/repack-publication.mjs');

// Evidence timestamps are canonical UTC seconds. Acts refuse observations older
// than the maximum age, so the fixtures observe an hour before the run.
const utcSeconds = ms => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
const observedAt = utcSeconds(Date.now() - 60 * 60 * 1000);
const expiresAt = at => utcSeconds(Date.parse(at) + MAX_OBSERVATION_AGE_MS);

function exposure(dir, candidate, rows = [], cutoff = observedAt) {
  const digest = b => crypto.createHash('sha256').update(b).digest('hex');
  const scope = Buffer.from(JSON.stringify({ attempt: 'attempt-1', coordinator: 'operator', cutoff, sources: ['private'] }));
  const source = Buffer.from(JSON.stringify({ attempt: 'attempt-1', coordinator: 'operator', sourceId: 'private', observedAt: cutoff, rows })); fs.writeFileSync(join(dir, 'source.txt'), source);
  const packet = Buffer.from(JSON.stringify({ candidate, attempt: 'attempt-1', coordinator: 'operator', cutoff, sources: [{ id: 'private', attempt: 'attempt-1', coordinator: 'operator', observedAt: cutoff, complete: true, evidencePath: join(dir, 'source.txt'), evidenceSha256: digest(source), rows }] }));
  fs.writeFileSync(join(dir, 'scope.json'), scope); fs.writeFileSync(join(dir, 'packet.json'), packet);
  return { exposureScope: { path: join(dir, 'scope.json'), sha256: digest(scope) }, exposurePacket: { path: join(dir, 'packet.json'), sha256: digest(packet) } };
}

function identity(dir, asset, commit = 'a'.repeat(40), version = '4.10.0') {
  const digest = b => crypto.createHash('sha256').update(b).digest('hex');
  const pin = (name, value) => { const bytes = Buffer.from(JSON.stringify(value)); fs.writeFileSync(join(dir, name), bytes); return { path: join(dir, name), sha256: digest(bytes) }; };
  const reservation = pin('reservation.json', { schema: 1, version, binding: { inputsSha256: 'b'.repeat(64) } });
  const candidate = reservation.sha256, assetSha256 = digest(asset), assetName = `impeccable-${version}.zip`;
  return { candidate, commit, tag: `repack-v${version}`, assetName, assetSha256, reservation,
    candidateRecord: pin('candidate.json', { version, tag: `repack-v${version}`, reservationSha256: candidate, archive: { name: assetName, sha256: assetSha256 } }),
    snapshotBinding: pin('snapshot.json', { candidate, reservationSha256: candidate, inputsSha256: 'b'.repeat(64), commit }) };
}

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const approved = file => ['--request-sha256', sha256(fs.readFileSync(file))];

// A complete fork request for one act over a real one-commit snapshot graph.
// `rows` receives the request identity and returns the packet's exposure rows.
function actRequest(dir, operation, { version, rows = () => [], at = observedAt } = {}) {
  const source = join(dir, 'snapshot');
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', source]);
  fs.writeFileSync(join(source, 'file'), 'fixture'); git('add', 'file');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const commit = git('rev-parse', 'HEAD'), objects = git('rev-list', '--objects', '--no-object-names', commit).split('\n');
  const asset = Buffer.from('candidate'), ident = identity(dir, asset, commit, version), exp = exposure(dir, ident.candidate, rows(ident), at);
  const boundary = Buffer.from(JSON.stringify({ candidate: ident.candidate, operation, custody: 'held', inventory: 'complete', coordinator: 'operator', attempt: 'attempt-1', cutoff: at, scopeSha256: exp.exposureScope.sha256, packetSha256: exp.exposurePacket.sha256, confirmedAt: at }));
  const inventory = Buffer.from(JSON.stringify({ schema: 1, candidate: ident.candidate, commit, objects }));
  const qualification = Buffer.from(JSON.stringify({ candidate: ident.candidate, qualified: true, snapshot: commit, archiveSha256: sha256(asset), releaseId: 123, assetId: 456 }));
  fs.writeFileSync(join(dir, 'boundary.json'), boundary); fs.writeFileSync(join(dir, 'objects.json'), inventory); fs.writeFileSync(join(dir, 'asset.zip'), asset); fs.writeFileSync(join(dir, 'qualification.json'), qualification);
  const request = { ...exp, ...ident, repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', objectDirectory: join(source, '.git/objects'), asset: join(dir, 'asset.zip'), boundary: { path: join(dir, 'boundary.json'), sha256: sha256(boundary) }, objectInventory: { path: join(dir, 'objects.json'), sha256: sha256(inventory) }, qualification: { path: join(dir, 'qualification.json'), sha256: sha256(qualification) } };
  const file = join(dir, 'request.json'); fs.writeFileSync(file, JSON.stringify(request));
  return { file, request };
}

const noAdapter = () => assert.fail('adapter built');
const checked = (operation, requestSha256, at = observedAt) => ({ outcome: 'checked', operation, requestSha256, evidenceExpiresAt: expiresAt(at), evidenceFresh: true });

test('stops before creating a tag when publication prerequisites are unavailable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repack-publish-'));
  try {
    const remote = join(dir, 'remote.git');
    const source = join(dir, 'source');
    execFileSync('git', ['init', '--bare', '-q', remote]);
    execFileSync('git', ['init', '-q', source]);
    const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
    const commit = git('rev-parse', 'HEAD');
    const result = spawnSync(process.execPath, [program, 'tag', remote, '4.10.0', commit], { encoding: 'utf8', cwd: source });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Usage:/);
    assert.equal(git('ls-remote', '--refs', remote), '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refuses a request that names no fork destination before any provider call', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repack-request-'));
  try {
    const { writeFileSync } = fs;
    const { createHash } = crypto;
    const asset = Buffer.from('candidate');
    const ident = identity(dir, asset);
    const evidence = Buffer.from(JSON.stringify({ candidate: ident.candidate, operation: 'draft', custody: 'held', inventory: 'complete', coordinator: 'operator', attempt: 'attempt-1', cutoff: observedAt, scopeSha256: exposure(dir, ident.candidate).exposureScope.sha256, packetSha256: exposure(dir, ident.candidate).exposurePacket.sha256, confirmedAt: observedAt, observedAt: observedAt }));
    const digest = bytes => createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(dir, 'evidence.json'), evidence); writeFileSync(join(dir, 'asset.zip'), asset);
    const objects = Buffer.from(JSON.stringify({ schema: 1, candidate: ident.candidate, commit: 'a'.repeat(40), objects: ['a'.repeat(40)] }));
    writeFileSync(join(dir, 'objects.json'), objects);
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ ...exposure(dir, ident.candidate), ...ident, objectDirectory: dir, asset: join(dir, 'asset.zip'), assetSha256: digest(asset), boundary: { path: join(dir, 'evidence.json'), sha256: digest(evidence) }, objectInventory: { path: join(dir, 'objects.json'), sha256: digest(objects) } }));
    const result = spawnSync(process.execPath, [program, 'draft', join(dir, 'request.json'), ...approved(join(dir, 'request.json'))], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid destination/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('emits an existing-marketplace planner request without authorizing removals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repack-plan-'));
  try {
    const request = join(dir, 'request.json');
    fs.writeFileSync(request, JSON.stringify({ remote: 'origin', snapshot: 'a'.repeat(40), taskOwned: ['a'.repeat(40)] }));
    const result = spawnSync(process.execPath, [program, 'plan-marketplace', request, ...approved(request)], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.deepEqual(plan.removal_authorized_commits, []);
    assert.equal(plan.explicit_destination.ref, 'refs/heads/marketplace');
    assert.equal(plan.allow_create, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects an object inventory bound to a different candidate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repack-inventory-'));
  try {
    const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    const asset = Buffer.from('candidate');
    const ident = identity(dir, asset);
    const evidence = Buffer.from(JSON.stringify({ candidate: ident.candidate, operation: 'draft', custody: 'held', inventory: 'complete', coordinator: 'operator', attempt: 'attempt-1', cutoff: observedAt, scopeSha256: exposure(dir, ident.candidate).exposureScope.sha256, packetSha256: exposure(dir, ident.candidate).exposurePacket.sha256, confirmedAt: observedAt, observedAt: observedAt }));
    const objects = Buffer.from(JSON.stringify({ schema: 1, candidate: 'different', commit: 'a'.repeat(40), objects: ['a'.repeat(40)] }));
    for (const [name, bytes] of [['evidence.json', evidence], ['asset.zip', asset], ['objects.json', objects]]) fs.writeFileSync(join(dir, name), bytes);
    const req = { ...exposure(dir, ident.candidate), ...ident, objectDirectory: dir, asset: join(dir, 'asset.zip'), assetSha256: digest(asset), boundary: { path: join(dir, 'evidence.json'), sha256: digest(evidence) }, objectInventory: { path: join(dir, 'objects.json'), sha256: digest(objects) } };
    fs.writeFileSync(join(dir, 'request.json'), JSON.stringify(req));
    const result = spawnSync(process.execPath, [program, 'draft', join(dir, 'request.json'), ...approved(join(dir, 'request.json'))], { encoding: 'utf8' });
    assert.notEqual(result.status, 0); assert.match(result.stderr, /object inventory identity mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('documented bound planner input reaches disabled guard without invoking planner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repack-doc-planner-'));
  try {
    const binding = Buffer.from(JSON.stringify({ profile: 'host-compatible', python: '/usr/bin/python3', pythonSha256: 'a'.repeat(64), scripts: '/fixture/scripts', files: {} }));
    fs.writeFileSync(join(dir, 'binding.json'), binding); fs.writeFileSync(join(dir, 'planner-request.json'), '{}'); fs.writeFileSync(join(dir, 'issued.json'), '{}');
    const request = { issuedManifest: join(dir, 'issued.json'), snapshotRepository: '/fixture/snapshot', plannerRequest: join(dir, 'planner-request.json'), versionkeepingBinding: { path: join(dir, 'binding.json'), sha256: crypto.createHash('sha256').update(binding).digest('hex') } };
    fs.writeFileSync(join(dir, 'request.json'), JSON.stringify(request));
    const result = spawnSync(process.execPath, [program, 'plan-versionkeeping', join(dir, 'request.json'), ...approved(join(dir, 'request.json'))], { encoding: 'utf8' });
    assert.notEqual(result.status, 0); assert.match(result.stderr, /Existing-ref marketplace operations disabled/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects duplicate keys in a planner input before producing a request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repack-duplicate-'));
  try {
    const file = join(dir, 'request.json');
    fs.writeFileSync(file, `{"remote":"origin","remote":"other","snapshot":"${'a'.repeat(40)}","taskOwned":["${'a'.repeat(40)}"]}`);
    const result = spawnSync(process.execPath, [program, 'plan-marketplace', file, ...approved(file)], { encoding: 'utf8' });
    assert.notEqual(result.status, 0); assert.match(result.stderr, /duplicate JSON key/); assert.equal(result.stdout, '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI passes pinned objects through the GitHub adapter to an offline tag transport', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'repack-cli-fixture-'));
  try {
    const asset = Buffer.from('candidate'), ident = identity(dir, asset), digest = b => crypto.createHash('sha256').update(b).digest('hex');
    const exp = exposure(dir, ident.candidate);
    const boundary = Buffer.from(JSON.stringify({ candidate: ident.candidate, operation: 'tag', custody: 'held', inventory: 'complete', coordinator: 'operator', attempt: 'attempt-1', cutoff: observedAt, scopeSha256: exp.exposureScope.sha256, packetSha256: exp.exposurePacket.sha256, confirmedAt: observedAt }));
    const objects = Buffer.from(JSON.stringify({ schema: 1, candidate: ident.candidate, commit: ident.commit, objects: [ident.commit] }));
    fs.writeFileSync(join(dir, 'boundary.json'), boundary); fs.writeFileSync(join(dir, 'objects.json'), objects); fs.writeFileSync(join(dir, 'asset.zip'), asset);
    const req = { ...exp, ...ident, repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', expectedObjects: ['f'.repeat(40)], objectDirectory: dir, asset: join(dir, 'asset.zip'), boundary: { path: join(dir, 'boundary.json'), sha256: digest(boundary) }, objectInventory: { path: join(dir, 'objects.json'), sha256: digest(objects) } };
    const file = join(dir, 'request.json'), raw = Buffer.from(JSON.stringify(req)); fs.writeFileSync(file, raw);
    const { githubAdapter } = await import('../scripts/lib/repack-github.mjs');
    const fakeDir = mkdtempSync(join(process.cwd(), '.fixture-cli-gh-'));
    try {
      const gh = join(fakeDir, 'gh.cjs'), state = join(fakeDir, 'tag');
      fs.writeFileSync(gh, `#!${process.execPath}\nconst fs=require('fs'),p=process.argv[3],f=${JSON.stringify(state)}; if(p.includes('/git/ref/tags/')) { if(!fs.existsSync(f)) { console.error('not found (HTTP 404)'); process.exit(1); } process.stdout.write(JSON.stringify({ref:'refs/tags/repack-v4.10.0',object:{type:'commit',sha:fs.readFileSync(f,'utf8')}})); } else process.exit(1);\n`, { mode: 0o755 });
      let calls = 0;
      const factory = options => {
        calls++; assert.deepEqual(options.request.expectedObjects, [req.commit]);
        assert.notDeepEqual(options.request.expectedObjects, req.expectedObjects);
        return githubAdapter({ ...options, ghExecutable: gh, tagPush: ({ commit, expectedObjects }) => { assert.deepEqual(expectedObjects, [req.commit]); fs.writeFileSync(state, commit); } });
      };
      const result = await runPublicationCli(['tag', file, ...approved(file)], factory);
      assert.equal(result.outcome, 'tag-verified'); assert.equal(fs.readFileSync(state, 'utf8'), req.commit); assert.equal(calls, 1);
    } finally { rmSync(fakeDir, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refuses request bytes that differ from the approved digest before reading evidence', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'repack-digest-'));
  try {
    const { file } = actRequest(dir, 'tag');
    const approvedDigest = approved(file);
    await assert.rejects(runPublicationCli(['tag', file], noAdapter), /Usage:.*--request-sha256/);
    await assert.rejects(runPublicationCli(['tag', file, '--request-sha256', 'A'.repeat(64)], noAdapter), /Usage:/);
    fs.appendFileSync(file, ' ');
    await assert.rejects(runPublicationCli(['tag', file, ...approvedDigest], noAdapter), /request digest mismatch/);
    await assert.rejects(runPublicationCli(['check', file, ...approvedDigest], noAdapter), /request digest mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refuses a boundary record confirmed for a different operation', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'repack-operation-'));
  try {
    const { file } = actRequest(dir, 'draft');
    await assert.rejects(runPublicationCli(['tag', file, ...approved(file)], noAdapter), /custody confirmation mismatch/);
    await assert.rejects(runPublicationCli(['publish', file, ...approved(file)], noAdapter), /custody confirmation mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('check runs the local validations of the named operation and builds no adapter', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'repack-check-op-'));
  try {
    const { file, request } = actRequest(dir, 'tag');
    const digest = approved(file)[1];
    assert.deepEqual(await runPublicationCli(['check', file, '--request-sha256', digest], noAdapter), checked('tag', digest));
    const { remote: _remote, ...noDestination } = request;
    fs.writeFileSync(file, JSON.stringify(noDestination));
    await assert.rejects(runPublicationCli(['check', file, ...approved(file)], noAdapter), /invalid destination/);
    const objects = Buffer.from(JSON.stringify({ schema: 1, candidate: request.candidate, commit: request.commit, objects: [request.commit] }));
    fs.writeFileSync(join(dir, 'partial-objects.json'), objects);
    fs.writeFileSync(file, JSON.stringify({ ...request, objectInventory: { path: join(dir, 'partial-objects.json'), sha256: sha256(objects) } }));
    await assert.rejects(runPublicationCli(['check', file, ...approved(file)], noAdapter), /object count mismatch|inventory mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('check reports each first-release act its boundary names under that request digest', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  for (const operation of ['tag', 'draft', 'publish', 'marketplace']) {
    const dir = mkdtempSync(join(tmpdir(), `repack-check-${operation}-`));
    try {
      const { file, request } = actRequest(dir, operation);
      const digest = approved(file)[1];
      assert.deepEqual(await runPublicationCli(['check', file, '--request-sha256', digest], noAdapter), checked(operation, digest));
      if (operation === 'publish' || operation === 'marketplace') {
        const stale = Buffer.from(JSON.stringify({ candidate: request.candidate, qualified: true, snapshot: 'f'.repeat(40), archiveSha256: request.assetSha256 }));
        fs.writeFileSync(join(dir, 'stale-qualification.json'), stale);
        fs.writeFileSync(file, JSON.stringify({ ...request, qualification: { path: join(dir, 'stale-qualification.json'), sha256: sha256(stale) } }));
        await assert.rejects(runPublicationCli(['check', file, ...approved(file)], noAdapter), /qualification/);
      }
      // A falsy qualification is no qualification; tag and draft never read one.
      for (const literal of ['null', 'false', '0', '""']) {
        fs.writeFileSync(join(dir, 'falsy-qualification.json'), literal);
        fs.writeFileSync(file, JSON.stringify({ ...request, qualification: { path: join(dir, 'falsy-qualification.json'), sha256: sha256(Buffer.from(literal)) } }));
        const checked = runPublicationCli(['check', file, ...approved(file)], noAdapter);
        if (operation === 'publish' || operation === 'marketplace') await assert.rejects(checked, /qualification evidence unavailable/, `${operation} ${literal}`);
        else assert.equal((await checked).outcome, 'checked', `${operation} ${literal}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a draft act isolates its object graph before any adapter exists', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'repack-draft-objects-'));
  try {
    const { file, request } = actRequest(dir, 'draft');
    const partial = Buffer.from(JSON.stringify({ schema: 1, candidate: request.candidate, commit: request.commit, objects: [request.commit] }));
    fs.writeFileSync(join(dir, 'partial-objects.json'), partial);
    fs.writeFileSync(file, JSON.stringify({ ...request, objectInventory: { path: join(dir, 'partial-objects.json'), sha256: sha256(partial) } }));
    await assert.rejects(runPublicationCli(['draft', file, ...approved(file)], noAdapter), /object count mismatch|inventory mismatch/);
    fs.mkdirSync(join(dir, 'empty-objects'));
    fs.writeFileSync(file, JSON.stringify({ ...request, objectDirectory: join(dir, 'empty-objects') }));
    await assert.rejects(runPublicationCli(['draft', file, ...approved(file)], noAdapter), error => error.message === 'local Git cat-file failed');
    fs.writeFileSync(file, JSON.stringify(request));
    let built = 0;
    await assert.rejects(runPublicationCli(['draft', file, ...approved(file)], () => { built++; throw Error('adapter reached'); }), /adapter reached/);
    assert.equal(built, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// This release's own earlier acts: a lower version, and rows at the reserved
// version that carry this reservation and, where present, its own digests.
const ownRows = ident => [
  { version: '4.9.0', archiveSha256: 'c'.repeat(64) },
  { version: '4.10.0', reservationSha256: ident.candidate },
  { version: '4.10.0', reservationSha256: ident.candidate, archiveSha256: ident.assetSha256, inputsSha256: 'b'.repeat(64) },
];

test('check passes exposure rows from this release\'s own earlier acts for each first-release act', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  for (const [operation, version] of [['tag'], ['draft'], ['publish'], ['marketplace'], ['draft', '4.10.1+from.4.10.0']]) {
    const dir = mkdtempSync(join(tmpdir(), `repack-own-rows-${operation}-`));
    try {
      const rows = ident => version ? [{ version: '4.10.0', archiveSha256: 'c'.repeat(64) }, { version, reservationSha256: ident.candidate }] : ownRows(ident);
      const { file } = actRequest(dir, operation, { version, rows });
      const digest = approved(file)[1];
      assert.deepEqual(await runPublicationCli(['check', file, '--request-sha256', digest], noAdapter), checked(operation, digest));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a draft with this release\'s own exposure rows completes through a fake adapter that calls the boundary', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'repack-own-draft-'));
  try {
    const { file, request } = actRequest(dir, 'draft', { rows: ownRows });
    const confirmed = JSON.parse(fs.readFileSync(request.boundary.path, 'utf8'));
    let draft = null, asset = null, boundaries = 0;
    const factory = options => ({
      async verifyBoundary() { boundaries++; const custody = options.boundary(); assert.deepEqual(custody, confirmed); return custody; },
      async readTag() { return request.commit; },
      async readDraft() { return draft; }, async createDraft(value) { draft = { ...value, id: 123 }; },
      async readAssetObservation() { return asset && { releaseId: 123, assetId: 456, bytes: asset }; },
      async readAssetIdentity() { return asset && { releaseId: 123, assetId: 456 }; },
      async uploadAsset(_id, value) { asset = Buffer.from(value); },
    });
    assert.deepEqual(await runPublicationCli(['draft', file, ...approved(file)], factory), { outcome: 'draft-verified', releaseId: 123, assetId: 456 });
    assert.ok(boundaries >= 4, `boundary called ${boundaries} times`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the boundary returns custody for a clean exposure packet', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  for (const rows of [() => [], ownRows]) {
    const dir = mkdtempSync(join(tmpdir(), 'repack-clean-boundary-'));
    try {
      const { file, request } = actRequest(dir, 'tag', { rows });
      let custody;
      const factory = options => { custody = options.boundary(); throw Error('stopped after the boundary'); };
      await assert.rejects(runPublicationCli(['tag', file, ...approved(file)], factory), /stopped after the boundary/);
      assert.deepEqual(custody, JSON.parse(fs.readFileSync(request.boundary.path, 'utf8')));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a conflicting exposure row stops a real act and its check before any adapter exists', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const conflict = /Conflicting exposure at the reserved version/, above = /Exposed version is above the reserved version/;
  for (const [name, rows, expected, version] of [
    ['another reservation at the same version', () => [{ version: '4.10.0', reservationSha256: 'd'.repeat(64) }], conflict],
    ['another archive digest', ident => [{ version: '4.10.0', reservationSha256: ident.candidate, archiveSha256: 'd'.repeat(64) }], conflict],
    ['another inputs digest', ident => [{ version: '4.10.0', reservationSha256: ident.candidate, inputsSha256: 'd'.repeat(64) }], conflict],
    ['no digest', () => [{ version: '4.10.0' }], conflict],
    ['an equal number written differently', ident => [{ version: '4.10.1', reservationSha256: ident.candidate }], conflict, '4.10.1+from.4.10.0'],
    ['a higher patch', () => [{ version: '4.10.1+from.4.10.0' }], above],
    ['a newer line', () => [{ version: '4.11.0' }], above],
    ['an unparseable version', () => [{ version: 'not-a-version' }], /Invalid stable version/],
    ['a long unparseable version, shown only in part', () => [{ version: `service-assigned-${'7'.repeat(40)}` }], error => error.message === 'Invalid stable version: service-assigned-7777777...'],
    ['a malformed digest', () => [{ version: '4.9.0', archiveSha256: 'd'.repeat(63) }], /Invalid exposed identity digest/],
    ['a digest that is not a string', () => [{ version: '4.9.0', archiveSha256: ['d'.repeat(64)] }], /Invalid exposed identity digest/],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'repack-conflict-'));
    try {
      const { file } = actRequest(dir, 'draft', { version, rows: ident => [...ownRows(ident).slice(0, 1), ...rows(ident)] });
      await assert.rejects(runPublicationCli(['draft', file, ...approved(file)], noAdapter), expected, name);
      await assert.rejects(runPublicationCli(['check', file, ...approved(file)], noAdapter), expected, name);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('the existing-ref marketplace operations stop at the command line before any adapter exists', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  for (const operation of ['plan-versionkeeping', 'marketplace-reviewed', 'marketplace-recover']) {
    const dir = mkdtempSync(join(tmpdir(), `repack-disabled-${operation}-`));
    try {
      // A request complete enough for the first-release marketplace act.
      const { file } = actRequest(dir, 'marketplace');
      await assert.rejects(runPublicationCli([operation, file, ...approved(file)], noAdapter), /Existing-ref marketplace operations disabled/, operation);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('every act refuses observations older than the maximum age, and check reports the expiry', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const stale = utcSeconds(Date.now() - MAX_OBSERVATION_AGE_MS - 60 * 1000);
  for (const operation of ['tag', 'draft', 'publish', 'marketplace']) {
    const dir = mkdtempSync(join(tmpdir(), `repack-expired-${operation}-`));
    try {
      const { file } = actRequest(dir, operation, { at: stale });
      await assert.rejects(runPublicationCli([operation, file, ...approved(file)], noAdapter), error => error.message === 'observation evidence expired', operation);
      const digest = approved(file)[1];
      assert.deepEqual(await runPublicationCli(['check', file, '--request-sha256', digest], noAdapter), { ...checked(operation, digest, stale), evidenceFresh: false });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('the boundary refuses evidence that expires while the act runs', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'repack-expiring-boundary-'));
  const realNow = Date.now;
  try {
    const { file } = actRequest(dir, 'tag');
    let custody;
    const factory = options => {
      custody = options.boundary();
      // The observation is an hour old, so it is past the limit once the clock
      // moves on by the whole maximum age.
      Date.now = () => realNow() + MAX_OBSERVATION_AGE_MS;
      options.boundary();
      return assert.fail('expired boundary accepted');
    };
    await assert.rejects(runPublicationCli(['tag', file, ...approved(file)], factory), error => error.message === 'observation evidence expired');
    assert.equal(custody.operation, 'tag');
  } finally { Date.now = realNow; rmSync(dir, { recursive: true, force: true }); }
});

test('check and the acts agree on freshness to the millisecond of the limit', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'repack-limit-'));
  const realNow = Date.now;
  try {
    const { file } = actRequest(dir, 'publish');
    const limit = Date.parse(observedAt) + MAX_OBSERVATION_AGE_MS;
    for (const [now, evidenceFresh, stop] of [[limit, true, 'adapter reached'], [limit + 1, false, 'observation evidence expired']]) {
      Date.now = () => now;
      assert.equal((await runPublicationCli(['check', file, ...approved(file)], noAdapter)).evidenceFresh, evidenceFresh);
      await assert.rejects(runPublicationCli(['publish', file, ...approved(file)], () => { throw Error('adapter reached'); }), error => error.message === stop);
    }
  } finally { Date.now = realNow; rmSync(dir, { recursive: true, force: true }); }
});

// What can go wrong during the provider reads that follow the last boundary
// confirmation. `none` is the control: the same run then sends its write.
const duringReads = {
  none: { act() {}, stop: null },
  expiry: { act: () => { const { now } = Date; Date.now = () => now() + MAX_OBSERVATION_AGE_MS; }, stop: 'observation evidence expired' },
  'changed packet': { act: request => fs.appendFileSync(request.exposurePacket.path, ' '), stop: 'evidence digest mismatch' },
  'changed boundary': { act: request => fs.appendFileSync(request.boundary.path, ' '), stop: 'evidence digest mismatch' },
};

test('evidence that expires or changes during the reads before a draft write stops that write', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const { githubAdapter } = await import('../scripts/lib/repack-github.mjs');
  const realNow = Date.now;
  for (const [name, { act, stop }] of Object.entries(duringReads)) {
    const dir = mkdtempSync(join(tmpdir(), 'repack-draft-reads-')), fakeDir = mkdtempSync(join(process.cwd(), '.fixture-fresh-gh-'));
    try {
      const { file, request } = actRequest(dir, 'draft');
      const gh = join(fakeDir, 'gh.cjs'), log = join(fakeDir, 'writes');
      // Serves the tag and an empty release list, and logs any other request.
      fs.writeFileSync(gh, `#!${process.execPath}
const fs=require('fs'), a=process.argv.slice(2);
if(a.length===2&&a[1].includes('/git/ref/tags/')) process.stdout.write(JSON.stringify({ref:'refs/tags/${request.tag}',object:{type:'commit',sha:'${request.commit}'}}));
else if(a.length===2&&a[1].includes('/releases?per_page=100&page=')) process.stdout.write('[]');
else { fs.appendFileSync(${JSON.stringify(log)}, a.join(' ')+'\\n'); process.stdout.write('{}'); }
`, { mode: 0o755 });
      let providers = 0;
      const factory = options => githubAdapter({ ...options, ghExecutable: gh, verifyProvider: () => { if (++providers === 1) act(request); } });
      // The control's create is accepted but never listed, so its readback stops it.
      await assert.rejects(runPublicationCli(['draft', file, ...approved(file)], factory), error => error.message === (stop ?? 'draft conflict or failed readback'), name);
      const writes = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
      assert.equal(writes.length, stop ? 0 : 1, name);
      assert.equal(providers, stop ? 1 : 2, name);
    } finally { Date.now = realNow; rmSync(dir, { recursive: true, force: true }); rmSync(fakeDir, { recursive: true, force: true }); }
  }
});

test('evidence that expires or changes during the reads before a tag push stops the push', async () => {
  const { runPublicationCli } = await import('../scripts/repack-publication.mjs');
  const { githubAdapter } = await import('../scripts/lib/repack-github.mjs');
  const { pushTag } = await import('../scripts/lib/repack-tag-transport.mjs');
  const realNow = Date.now;
  for (const [name, { act, stop }] of Object.entries(duringReads)) {
    const dir = mkdtempSync(join(tmpdir(), 'repack-tag-reads-')), fakeDir = mkdtempSync(join(process.cwd(), '.fixture-fresh-gh-'));
    try {
      const { file, request } = actRequest(dir, 'tag');
      const gh = join(fakeDir, 'gh.cjs'), state = join(fakeDir, 'tag');
      fs.writeFileSync(gh, `#!${process.execPath}
const fs=require('fs'), f=${JSON.stringify(state)};
if(!fs.existsSync(f)) { console.error('not found (HTTP 404)'); process.exit(1); }
process.stdout.write(JSON.stringify({ref:'refs/tags/${request.tag}',object:{type:'commit',sha:fs.readFileSync(f,'utf8')}}));
`, { mode: 0o755 });
      let repositoryReads = 0, pushes = 0;
      const exec = (program, args) => {
        if (program === '/usr/bin/git') { pushes++; fs.writeFileSync(state, request.commit); return ''; }
        if (args[0] === 'auth') return JSON.stringify([{ active: true, login: 'nisavid', state: 'success', gitProtocol: 'https', tokenSource: 'keyring' }]);
        if (args[1] === 'user') return JSON.stringify({ login: 'nisavid' });
        // The second repository read is the last one before the push.
        if (++repositoryReads === 2) act(request);
        return JSON.stringify({ full_name: 'nisavid/impeccable', push: true });
      };
      const factory = options => githubAdapter({ ...options, ghExecutable: gh, tagPush: input => pushTag(input, { exec, bindExecutable: () => () => {} }) });
      const run = runPublicationCli(['tag', file, ...approved(file)], factory);
      if (stop) await assert.rejects(run, error => error.message === stop, name);
      else assert.deepEqual(await run, { outcome: 'tag-verified' });
      assert.equal(pushes, stop ? 0 : 1, name);
      assert.equal(repositoryReads, stop ? 2 : 3, name);
    } finally { Date.now = realNow; rmSync(dir, { recursive: true, force: true }); rmSync(fakeDir, { recursive: true, force: true }); }
  }
});
