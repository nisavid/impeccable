import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// This fixture establishes Git's local exact-lease behavior. It does not
// qualify a credential provider or a hosted GitHub operation.
test('promotion replaces only the observed marketplace commit and preserves a newer ref', () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-marketplace-'));
  const remote = join(root, 'remote.git'), source = join(root, 'source');
  const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: source, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const ref = 'refs/heads/marketplace';
  const push = (expected, target) => spawnSync('/usr/bin/git', ['push', `--force-with-lease=${ref}:${expected}`, remote, `${target}:${ref}`], { cwd: source, env, encoding: 'utf8' });
  try {
    execFileSync('/usr/bin/git', ['init', '--bare', '-q', remote], { env });
    execFileSync('/usr/bin/git', ['init', '-q', source], { env });
    const commit = message => { git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', message); return git('rev-parse', 'HEAD'); };
    const initial = commit('initial'), qualified = commit('qualified'), newer = commit('other');
    assert.equal(push('', initial).status, 0);
    assert.notEqual(push('', qualified).status, 0);
    assert.equal(git('ls-remote', '--heads', remote, ref).split('\t')[0], initial);
    assert.equal(push(initial, qualified).status, 0);
    assert.equal(git('ls-remote', '--heads', remote, ref).split('\t')[0], qualified);
    assert.equal(push(qualified, newer).status, 0);
    assert.notEqual(push(qualified, initial).status, 0);
    assert.equal(git('ls-remote', '--heads', remote, ref).split('\t')[0], newer);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
