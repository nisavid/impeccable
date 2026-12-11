import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Local receiver observations only: no credential, GitHub, or production route.
test('create-only tag receiver reconciles races and rejects an annotated direct ref', () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-tag-receiver-'));
  const remote = join(root, 'remote.git'), source = join(root, 'source');
  const ref = 'refs/tags/repack-v4.10.0';
  const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const invoke = (cwd, ...args) => execFileSync('/usr/bin/git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const push = commit => spawnSync('/usr/bin/git', ['push', `--force-with-lease=${ref}:`, remote, `${commit}:${ref}`], { cwd: source, env, encoding: 'utf8' });
  const observe = () => ({ sha: invoke(root, '--git-dir', remote, 'rev-parse', ref), type: invoke(root, '--git-dir', remote, 'cat-file', '-t', ref), refs: invoke(root, '--git-dir', remote, 'for-each-ref', '--format=%(refname)') });
  try {
    execFileSync('/usr/bin/git', ['init', '--bare', '-q', remote], { env });
    execFileSync('/usr/bin/git', ['init', '-q', source], { env });
    const commit = label => { invoke(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', label); return invoke(source, 'rev-parse', 'HEAD'); };
    const candidate = commit('candidate'), competing = commit('competitor');
    assert.equal(push(candidate).status, 0);
    assert.deepEqual(observe(), { sha: candidate, type: 'commit', refs: ref });
    // Treat the successful push response as lost: reconcile by direct readback.
    assert.equal(observe().sha, candidate);
    assert.notEqual(push(competing).status, 0);
    assert.deepEqual(observe(), { sha: candidate, type: 'commit', refs: ref });
    // A separate receiver contains an annotated tag peeling to this commit.
    const other = join(root, 'annotated.git'); execFileSync('/usr/bin/git', ['init', '--bare', '-q', other], { env });
    invoke(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'tag', '-a', '-m', 'fixture', 'repack-v4.10.0', candidate);
    invoke(source, 'push', other, `${ref}:${ref}`);
    assert.equal(invoke(root, '--git-dir', other, 'cat-file', '-t', ref), 'tag');
    assert.equal(invoke(root, '--git-dir', other, 'rev-parse', `${ref}^{commit}`), candidate);
    assert.notEqual(invoke(root, '--git-dir', other, 'rev-parse', ref), candidate);
    const refused = spawnSync('/usr/bin/git', ['push', `--force-with-lease=${ref}:`, other, `${candidate}:${ref}`], { cwd: source, env, encoding: 'utf8' });
    assert.notEqual(refused.status, 0);
    assert.equal(invoke(root, '--git-dir', other, 'cat-file', '-t', ref), 'tag');
    assert.equal(invoke(root, '--git-dir', other, 'for-each-ref', '--format=%(refname)'), ref);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('two concurrent empty-lease creators cannot both replace the same ref', async () => {
  const { spawn } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'repack-tag-race-'));
  const remote = join(root, 'remote.git'), source = join(root, 'source'), ref = 'refs/tags/repack-v4.10.0';
  const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: source, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    execFileSync('/usr/bin/git', ['init', '--bare', '-q', remote], { env });
    execFileSync('/usr/bin/git', ['init', '-q', source], { env });
    const commit = label => { git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', label); return git('rev-parse', 'HEAD'); };
    const a = commit('a'), b = commit('b');
    const attempt = sha => new Promise((resolve, reject) => {
      const proc = spawn('/usr/bin/git', ['push', `--force-with-lease=${ref}:`, remote, `${sha}:${ref}`], { cwd: source, env, stdio: 'ignore' });
      proc.on('error', reject); proc.on('exit', resolve);
    });
    const statuses = await Promise.all([attempt(a), attempt(b)]);
    assert.equal(statuses.filter(x => x === 0).length, 1);
    assert.ok([a, b].includes(git('ls-remote', '--refs', remote, ref).split('\t')[0]));
    assert.equal(execFileSync('/usr/bin/git', ['--git-dir', remote, 'for-each-ref', '--format=%(refname)'], { env, encoding: 'utf8' }).trim(), ref);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
