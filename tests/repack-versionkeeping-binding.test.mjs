import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runBoundVersionkeeping } from '../scripts/lib/repack-versionkeeping-binding.mjs';
const hash = x => createHash('sha256').update(x).digest('hex');
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'vk-bind-')); mkdirSync(join(root, 'git_publication'));
  const files = {};
  for (const name of ['plan_git_publication.py', 'execute_git_publication.py', 'git_publication/adapter.py']) { const data = Buffer.from(name); writeFileSync(join(root, name), data); files[name] = hash(data); }
  const issued = Buffer.from(JSON.stringify({ version: '0.1.0-alpha.7.snapshot.8', files }));
  return { root, issued, anchor: hash(issued), binding: { profile: 'host-compatible', python: '/usr/bin/python3', pythonSha256: hash(readFileSync(realpathSync('/usr/bin/python3'))), scripts: root, files } };
}
test('binds both operations to the selected runtime and explicit profile', () => {
  const f = fixture(), calls = [];
  try {
    const run = (python, args, options) => { calls.push({ python, args, env: options.env }); return { status: 'ready', destination: { config_profile: 'host-compatible' } }; };
    runBoundVersionkeeping(f.binding, 'planner', [], run, f.issued, f.anchor); runBoundVersionkeeping(f.binding, 'executor', [], run, f.issued, f.anchor);
    assert.equal(calls.length, 2); assert.ok(calls.every(c => c.env.VERSIONKEEPING_GIT_CONFIG_PROFILE === 'host-compatible'));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
test('stops before invocation for profile, runtime or imported-module changes', () => {
  const f = fixture(); let calls = 0; const run = () => { calls++; };
  try {
    assert.throws(() => runBoundVersionkeeping({ ...f.binding, profile: 'hardened' }, 'planner', [], run, f.issued, f.anchor), /binding/);
    assert.throws(() => runBoundVersionkeeping({ ...f.binding, pythonSha256: 'a'.repeat(64) }, 'executor', [], run, f.issued, f.anchor), /runtime/);
    writeFileSync(join(f.root, 'git_publication/adapter.py'), 'changed');
    assert.throws(() => runBoundVersionkeeping(f.binding, 'executor', [], run, f.issued, f.anchor), /source/);
    assert.equal(calls, 0);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
test('rejects a ready plan that names a different profile', () => {
  const f = fixture();
  try { assert.throws(() => runBoundVersionkeeping(f.binding, 'planner', [], () => ({ status: 'ready', destination: { config_profile: 'hardened' } }), f.issued, f.anchor), /profile mismatch/); }
  finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('executes from an isolated verified source copy without bytecode', () => {
  const f = fixture();
  try {
    runBoundVersionkeeping(f.binding, 'planner', [], (_python, args) => {
      assert.deepEqual(args.slice(0, 3), ['-s', '-E', '-B']);
      assert.notEqual(args[3], join(f.root, 'plan_git_publication.py'));
      assert.equal(readFileSync(args[3], 'utf8'), 'plan_git_publication.py');
      return { status: 'ready', destination: { config_profile: 'host-compatible' } };
    }, f.issued, f.anchor);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('requires independently anchored issued build identity before invoking either entry', () => {
  const f = fixture(); let calls = 0; const run = () => { calls++; };
  try {
    assert.throws(() => runBoundVersionkeeping(f.binding, 'planner', [], run), /issued identity unavailable/);
    assert.throws(() => runBoundVersionkeeping(f.binding, 'executor', [], run, f.issued, 'f'.repeat(64)), /issued identity unavailable/);
    const different = Buffer.from(JSON.stringify({ version: '0.1.0-alpha.7.snapshot.8', files: { ...f.binding.files, 'git_publication/adapter.py': 'f'.repeat(64) } }));
    assert.throws(() => runBoundVersionkeeping(f.binding, 'planner', [], run, different, hash(different)), /issued identity mismatch/);
    assert.equal(calls, 0);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('planner and executor adapters pass the issued bytes to the same independently anchored binding', async () => {
  const { planMarketplace, reviewedMarketplaceAdapter } = await import('../scripts/lib/repack-marketplace-executor.mjs');
  const f = fixture(); let calls = 0;
  try {
    const run = () => { calls++; return { status: 'ready', destination: { config_profile: 'host-compatible' } }; };
    const bound = (binding, op, args, _runner, issued) => runBoundVersionkeeping(binding, op, args, run, issued, f.anchor);
    assert.equal(planMarketplace(f.binding, f.root, Buffer.from('{}'), f.issued, () => assert.fail('unused'), bound).status, 'ready');
    const endpoint = 'sha256:' + hash(Buffer.from('https://github.com/nisavid/impeccable.git'));
    const plan = Buffer.from(JSON.stringify({ status: 'ready', destination: { config_profile: 'host-compatible', endpoint_fingerprint: endpoint } }));
    const adapter = reviewedMarketplaceAdapter({ repository: 'nisavid/impeccable', versionkeepingBinding: f.binding, issuedManifest: f.issued, repoPath: f.root, catalogBlob: 'a'.repeat(40), pluginTree: 'b'.repeat(40), readRemote: async () => ({}), runExecutor: (binding, _repo, _bytes, _digest, issued) => runBoundVersionkeeping(binding, 'executor', [], run, issued, f.anchor) });
    assert.equal((await adapter.executeReviewedPlan(plan, hash(plan))).status, 'ready');
    assert.equal(calls, 2);
    assert.throws(() => planMarketplace(f.binding, f.root, Buffer.from('{}'), undefined, () => {}, bound), /issued identity unavailable/);
    assert.throws(() => planMarketplace(f.binding, f.root, Buffer.from('{}'), Buffer.from('different'), () => {}, bound), /issued identity unavailable/);
    for (const issued of [undefined, Buffer.from('different')]) {
      const rejected = reviewedMarketplaceAdapter({ repository: 'nisavid/impeccable', versionkeepingBinding: f.binding, issuedManifest: issued, repoPath: f.root, catalogBlob: 'a'.repeat(40), pluginTree: 'b'.repeat(40), readRemote: async () => ({}), runExecutor: (binding, _repo, _bytes, _digest, value) => runBoundVersionkeeping(binding, 'executor', [], run, value, f.anchor) });
      await assert.rejects(rejected.executeReviewedPlan(plan, hash(plan)), /issued identity unavailable/);
    }
    assert.equal(calls, 2);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('without a caller anchor the adopted issued-manifest anchor is absent, so neither entry runs', () => {
  const f = fixture(); let calls = 0; const run = () => { calls++; return { status: 'ready', destination: { config_profile: 'host-compatible' } }; };
  try {
    // The same binding and manifest run when the anchor is supplied.
    runBoundVersionkeeping(f.binding, 'planner', [], run, f.issued, f.anchor);
    assert.equal(calls, 1);
    for (const operation of ['planner', 'executor']) assert.throws(() => runBoundVersionkeeping(f.binding, operation, [], run, f.issued), /issued identity unavailable/, operation);
    assert.equal(calls, 1);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
