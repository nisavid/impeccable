import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pushTag, tagPushArgs } from '../scripts/lib/repack-tag-transport.mjs';

test('stops before invoking Git when object inventory is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tag-transport-test-'));
  try {
    assert.throws(() => pushTag({ repository: 'nisavid/impeccable', objectDirectory: dir, tag: 'repack-v4.10.0', commit: 'a'.repeat(40) }), /invalid/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects a noncanonical destination before invoking Git', () => {
  assert.throws(() => pushTag({ repository: '../other', objectDirectory: '/tmp', tag: 'repack-v4.10.0', commit: 'a'.repeat(40) }), /invalid/);
});

// Runs the argv pushTag ships against a local bare receiver. Only the GitHub
// URL and the gh helper are swapped, each exactly once, for local stand-ins.
test('the shipped push argv creates only an absent tag through the GitHub-scoped helper', () => {
  const root = mkdtempSync(join(tmpdir(), 'tag-transport-argv-'));
  const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const git = (cwd, ...args) => execFileSync('/usr/bin/git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    const source = join(root, 'source'), remote = join(root, 'remote.git'), hooks = join(root, 'hooks'), stub = join(root, 'helper');
    mkdirSync(hooks); git(root, 'init', '-q', source); git(root, 'init', '--bare', '-q', remote);
    writeFileSync(stub, '#!/bin/sh\n[ "$1" = get ] && printf "username=stub\\npassword=stub-credential\\n"\nexit 0\n', { mode: 0o755 });
    const commit = label => { git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', label); return git(source, 'rev-parse', 'HEAD'); };
    const candidate = commit('candidate'), competitor = commit('competitor');
    // A helper configured in the repository must be cleared by the shipped argv.
    git(source, 'config', 'credential.helper', '!f() { [ "$1" = get ] && printf "username=planted\\npassword=planted-credential\\n"; }; f');
    const tag = 'repack-v4.10.0', ref = `refs/tags/${tag}`;
    const shipped = sha => tagPushArgs({ bare: join(source, '.git'), hooks, tag, commit: sha });
    const args = shipped(candidate);
    // Every flag is pinned: hooks from the isolated root, no inherited helper,
    // TLS verification, no redirects, no fsmonitor, and no signing prompt.
    assert.deepEqual(args, [`--git-dir=${join(source, '.git')}`, '-c', `core.hooksPath=${hooks}`, '-c', 'credential.helper=', '-c', 'credential.https://github.com.helper=!/usr/bin/gh auth git-credential', '-c', 'http.sslVerify=true', '-c', 'http.followRedirects=false', '-c', 'core.fsmonitor=false', '-c', 'push.gpgSign=false', 'push', `--force-with-lease=${ref}:`, 'https://github.com/nisavid/impeccable.git', `${candidate}:${ref}`]);
    const local = list => {
      const swaps = [['https://github.com/nisavid/impeccable.git', remote], ['credential.https://github.com.helper=!/usr/bin/gh auth git-credential', `credential.https://github.com.helper=!${stub}`]];
      for (const [from] of swaps) assert.equal(list.filter(arg => arg === from).length, 1, `shipped argv must contain ${from} once`);
      return list.map(arg => swaps.find(([from]) => from === arg)?.[1] ?? arg);
    };
    const push = sha => spawnSync('/usr/bin/git', local(shipped(sha)), { cwd: root, env, encoding: 'utf8' });
    assert.equal(push(candidate).status, 0);
    assert.equal(git(root, '--git-dir', remote, 'rev-parse', ref), candidate);
    assert.equal(git(root, '--git-dir', remote, 'cat-file', '-t', ref), 'commit');
    assert.notEqual(push(competitor).status, 0);
    assert.equal(git(root, '--git-dir', remote, 'rev-parse', ref), candidate);
    const config = local(args).slice(0, args.indexOf('push'));
    const fill = host => spawnSync('/usr/bin/git', [...config, 'credential', 'fill'], { cwd: root, env, encoding: 'utf8', input: `protocol=https\nhost=${host}\n\n` });
    assert.match(fill('github.com').stdout, /^password=stub-credential$/m);
    const other = fill('example.com');
    assert.notEqual(other.status, 0); assert.doesNotMatch(other.stdout, /stub-credential|planted-credential/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
