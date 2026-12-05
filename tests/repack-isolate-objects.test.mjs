import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { withIsolatedObjects } from '../scripts/lib/repack-isolate-objects.mjs';

test('copies exactly the frozen reachable objects and rejects an incomplete inventory', () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-isolate-test-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    writeFileSync(join(root, 'file'), 'fixture'); git('add', 'file');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
    const commit = git('rev-parse', 'HEAD');
    const objects = git('rev-list', '--objects', '--no-object-names', commit).split('\n');
    const options = { objectDirectory: join(root, '.git/objects'), commit, expectedObjects: objects };
    const type = withIsolatedObjects(options, ({ bare, env }) => execFileSync('/usr/bin/git', [`--git-dir=${bare}`, 'cat-file', '-t', commit], { env, encoding: 'utf8' }).trim());
    assert.equal(type, 'commit');
    assert.throws(() => withIsolatedObjects({ ...options, expectedObjects: [commit] }, () => assert.fail('must not proceed')), /object count mismatch|inventory mismatch/);
    assert.throws(() => withIsolatedObjects({ ...options, expectedObjects: [...objects, 'f'.repeat(40)] }, () => assert.fail('must not proceed')), /object count mismatch|inventory mismatch/);
    assert.throws(() => withIsolatedObjects({ ...options, expectedObjects: [...objects, commit] }, () => assert.fail('must not proceed')), /invalid object inventory/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
