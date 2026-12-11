import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { reviewedMarketplaceAdapter } from '../scripts/lib/repack-marketplace-executor.mjs';
const sha = c => c.repeat(40), target = sha('a'), catalog = sha('b'), tree = sha('c');
const endpoint = 'sha256:' + createHash('sha256').update('https://github.com/nisavid/impeccable.git').digest('hex');
test('passes exact plan and digest to executor and independently checks remote tree', async () => {
  const calls = [];
  const adapter = reviewedMarketplaceAdapter({ repository: 'nisavid/impeccable', versionkeepingBinding: {}, repoPath: '/repo', catalogBlob: catalog, pluginTree: tree, runExecutor: (path, repo, bytes, digest) => { calls.push({ path, repo, bytes, digest }); return { status: 'verified' }; }, readRemote: async () => ({ ref: 'refs/heads/marketplace', sha: target, catalogBlob: catalog, pluginTree: tree }) });
  const bytes = Buffer.from(JSON.stringify({ status: 'ready', destination: { config_profile: 'host-compatible', endpoint_fingerprint: endpoint } })); const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal((await adapter.executeReviewedPlan(bytes, digest)).status, 'verified');
  assert.equal(calls[0].bytes, bytes); assert.equal(calls[0].digest, digest);
  assert.deepEqual(await adapter.readMarketplaceEvidence(target), { ref: 'refs/heads/marketplace', sha: target, endpoint, catalogMatches: true });
});
test('rejects a changed plan and a mismatched remote catalog', async () => {
  const adapter = reviewedMarketplaceAdapter({ repository: 'nisavid/impeccable', versionkeepingBinding: {}, repoPath: '/repo', catalogBlob: catalog, pluginTree: tree, runExecutor: () => assert.fail('must not execute'), readRemote: async () => ({ ref: 'refs/heads/marketplace', sha: target, catalogBlob: sha('d'), pluginTree: tree }) });
  await assert.rejects(adapter.executeReviewedPlan(Buffer.from('changed'), 'e'.repeat(64)), /digest/);
  assert.equal((await adapter.readMarketplaceEvidence(target)).catalogMatches, false);
});

test('stops the real executor when the Git principal is unbound', async () => {
  const { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'repack-executor-'));
  try {
    const executor = join(dir, 'execute_git_publication.py'); mkdirSync(join(dir, 'git_publication')); writeFileSync(join(dir, 'git_publication/adapter.py'), 'fixture'); writeFileSync(join(dir, 'plan_git_publication.py'), 'fixture');
    writeFileSync(executor, `import sys,json,hashlib\np=sys.argv[sys.argv.index('--plan')+1]\nd=sys.argv[sys.argv.index('--reviewed-plan-sha256')+1]\nb=open(p,'rb').read()\nprint(json.dumps({'status':'verified' if d=='sha256:'+hashlib.sha256(b).hexdigest() and json.loads(b)['destination']['config_profile']=='host-compatible' else 'blocked'}))\n`);
    const adapter = reviewedMarketplaceAdapter({ repository: 'nisavid/impeccable', versionkeepingBinding: { profile: 'host-compatible', python: '/usr/bin/python3', pythonSha256: createHash('sha256').update(readFileSync(realpathSync('/usr/bin/python3'))).digest('hex'), scripts: dir, files: Object.fromEntries(['plan_git_publication.py','execute_git_publication.py','git_publication/adapter.py'].map(name => [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')])) }, repoPath: dir, catalogBlob: catalog, pluginTree: tree, readRemote: async () => ({}) });
    const bytes = Buffer.from(JSON.stringify({ status: 'ready', destination: { config_profile: 'host-compatible', endpoint_fingerprint: endpoint } })), digest = createHash('sha256').update(bytes).digest('hex');
    await assert.rejects(adapter.executeReviewedPlan(bytes, digest), /credential principal not bound/g);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refuses the real executor even with an issued manifest', async () => {
  const { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'repack-executor-error-'));
  try {
    const executor = join(dir, 'execute_git_publication.py'); mkdirSync(join(dir, 'git_publication')); writeFileSync(join(dir, 'git_publication/adapter.py'), 'fixture'); writeFileSync(join(dir, 'plan_git_publication.py'), 'fixture'); writeFileSync(executor, 'import sys\nsys.exit(1)\n');
    const adapter = reviewedMarketplaceAdapter({ repository: 'nisavid/impeccable', versionkeepingBinding: { profile: 'host-compatible', python: '/usr/bin/python3', pythonSha256: createHash('sha256').update(readFileSync(realpathSync('/usr/bin/python3'))).digest('hex'), scripts: dir, files: Object.fromEntries(['plan_git_publication.py','execute_git_publication.py','git_publication/adapter.py'].map(name => [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')])) }, repoPath: dir, catalogBlob: catalog, pluginTree: tree, readRemote: async () => ({}) });
    const bytes = Buffer.from(JSON.stringify({ status: 'ready', destination: { config_profile: 'host-compatible', endpoint_fingerprint: endpoint } })), digest = createHash('sha256').update(bytes).digest('hex');
    await assert.rejects(adapter.executeReviewedPlan(bytes, digest), /credential principal not bound/g);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects a reviewed plan with a different profile before executor call', async () => {
  let calls = 0;
  const adapter = reviewedMarketplaceAdapter({ repository: 'nisavid/impeccable', versionkeepingBinding: {}, repoPath: '/repo', catalogBlob: catalog, pluginTree: tree, runExecutor: () => { calls++; }, readRemote: async () => ({}) });
  const bytes = Buffer.from(JSON.stringify({ status: 'ready', destination: { config_profile: 'hardened' } }));
  await assert.rejects(adapter.executeReviewedPlan(bytes, createHash('sha256').update(bytes).digest('hex')), /profile mismatch/);
  assert.equal(calls, 0);
});

test('rejects a reviewed plan for another endpoint before executor invocation', async () => {
  let writes = 0;
  const adapter = reviewedMarketplaceAdapter({ repository: 'nisavid/impeccable', versionkeepingBinding: {}, repoPath: '/repo', catalogBlob: catalog, pluginTree: tree, runExecutor: () => { writes++; }, readRemote: async () => ({}) });
  const bytes = Buffer.from(JSON.stringify({ status: 'ready', destination: { config_profile: 'host-compatible', endpoint_fingerprint: 'sha256:' + 'f'.repeat(64) } }));
  await assert.rejects(adapter.executeReviewedPlan(bytes, createHash('sha256').update(bytes).digest('hex')), /profile mismatch/);
  assert.equal(writes, 0);
});

test('the real executor guard stops digest-matching plans that omit actual graph commits', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'repack-forged-graph-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();
    git('init', '-q');
    const tree = git('mktree');
    const base = git('commit-tree', tree, '-m', 'base');
    const source = git('commit-tree', tree, '-p', base, '-m', 'source');
    const previous = git('commit-tree', tree, '-p', base, '-m', 'target');
    assert.equal(git('rev-list', `${previous}..${source}`), source);
    assert.equal(git('rev-list', `${source}..${previous}`), previous);
    const adapter = reviewedMarketplaceAdapter({ repository: 'nisavid/impeccable', versionkeepingBinding: {}, repoPath: dir, catalogBlob: catalog, pluginTree: 'c'.repeat(40), readRemote: async () => assert.fail('must not access remote') });
    for (const field of ['outgoing_shas', 'target_only_shas']) {
      const forged = { status: 'ready', destination: { config_profile: 'host-compatible', endpoint_fingerprint: endpoint }, source_sha: source, target: { present: true, sha: previous }, outgoing_shas: [source], target_only_shas: [previous], request: { task_owned_commits: [source], adopted_commits: [], removal_authorized_commits: [previous] } };
      forged[field] = [];
      const bytes = Buffer.from(JSON.stringify(forged)), digest = createHash('sha256').update(bytes).digest('hex');
      await assert.rejects(adapter.executeReviewedPlan(bytes, digest), /credential principal not bound/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
