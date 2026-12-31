import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pushTag, tagPushArgs } from '../scripts/lib/repack-tag-transport.mjs';

const confirmFresh = () => {};

test('stops before invoking Git when object inventory is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tag-transport-test-'));
  try {
    assert.throws(() => pushTag({ repository: 'nisavid/impeccable', objectDirectory: dir, tag: 'repack-v4.10.0', commit: 'a'.repeat(40), confirmFresh }), /invalid/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects a noncanonical destination before invoking Git', () => {
  assert.throws(() => pushTag({ repository: '../other', objectDirectory: '/tmp', tag: 'repack-v4.10.0', commit: 'a'.repeat(40), confirmFresh }), /invalid/);
});

test('refuses a push without a freshness check before binding any executable', () => {
  const commit = 'a'.repeat(40), seam = { exec: () => assert.fail('command run'), bindExecutable: () => assert.fail('executable bound') };
  assert.throws(() => pushTag({ repository: 'nisavid/impeccable', objectDirectory: '/tmp', expectedObjects: [commit], tag: 'repack-v4.10.0', commit }, seam), error => error.message === 'invalid tag transport input');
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

// Runs pushTag's own body through its test seam: real isolation, the real
// provider check against a fake gh, and the shipped argv pushed to a local
// bare receiver with only the GitHub URL and the gh helper swapped.
test('pushTag runs end to end through its seam and creates only an absent tag', () => {
  const root = mkdtempSync(join(tmpdir(), 'tag-transport-seam-'));
  const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const git = (cwd, ...args) => execFileSync('/usr/bin/git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const planted = 'REPACK_TAG_TRANSPORT_PLANTED';
  process.env[planted] = 'parent-environment';
  try {
    const source = join(root, 'source'), remote = join(root, 'remote.git'), stub = join(root, 'helper');
    git(root, 'init', '-q', source); git(root, 'init', '--bare', '-q', remote);
    writeFileSync(stub, '#!/bin/sh\n[ "$1" = get ] && printf "username=stub\\npassword=stub-credential\\n"\nexit 0\n', { mode: 0o755 });
    const commit = label => { git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', label); return git(source, 'rev-parse', 'HEAD'); };
    // The receiver already holds an earlier release's tag, which no push moves.
    const earlier = commit('earlier'), earlierRef = 'refs/tags/repack-v4.9.0';
    git(source, 'push', '-q', remote, `${earlier}:${earlierRef}`);
    const candidate = commit('candidate'), competitor = commit('competitor');
    const objects = sha => git(source, 'rev-list', '--objects', '--no-object-names', sha).split('\n');
    const tag = 'repack-v4.10.0', ref = `refs/tags/${tag}`;
    const allowed = ['PATH', 'HOME', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT', 'GIT_NO_REPLACE_OBJECTS', 'GIT_NO_LAZY_FETCH', 'LC_ALL', 'GH_PROMPT_DISABLED', 'GH_NO_UPDATE_NOTIFIER', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
    const run = (sha, { login = 'nisavid', fresh = () => {} } = {}) => {
      const events = [], bound = [], checks = {}, failures = [];
      const exec = (file, args, options) => {
        if (file === '/usr/bin/gh') {
          events.push('provider');
          if (args[0] === 'auth') { assert.ok(args.includes('--no-refresh')); return JSON.stringify([{ active: true, login, state: 'success', gitProtocol: 'https', tokenSource: 'keyring' }]); }
          if (args[1] === 'user') return JSON.stringify({ login });
          if (args[1] === 'repos/nisavid/impeccable') return JSON.stringify({ full_name: 'nisavid/impeccable', push: true });
          throw Error('unexpected provider request');
        }
        events.push('push');
        const swaps = [['https://github.com/nisavid/impeccable.git', remote], ['credential.https://github.com.helper=!/usr/bin/gh auth git-credential', `credential.https://github.com.helper=!${stub}`]];
        // pushTag reports any push failure as an unknown outcome, so keep the
        // assertion failures for the test to read.
        try {
          assert.equal(file, '/usr/bin/git');
          const bare = args[0].slice('--git-dir='.length);
          assert.equal(bare, join(options.cwd, 'snapshot.git'));
          assert.deepEqual(args, tagPushArgs({ bare, hooks: options.cwd, tag, commit: sha }));
          assert.deepEqual(Object.keys(options.env).filter(key => !allowed.includes(key)), []);
          assert.equal(options.env.GIT_CONFIG_GLOBAL, '/dev/null');
          for (const [from] of swaps) assert.equal(args.filter(arg => arg === from).length, 1);
        } catch (error) { failures.push(error); throw error; }
        return execFileSync('/usr/bin/git', args.map(arg => swaps.find(([from]) => from === arg)?.[1] ?? arg), options);
      };
      const bindExecutable = path => { bound.push(path); checks[path] = 0; return () => { checks[path]++; }; };
      try { return { result: pushTag({ repository: 'nisavid/impeccable', objectDirectory: join(source, '.git/objects'), expectedObjects: objects(sha), tag, commit: sha, confirmFresh: () => { events.push('fresh'); fresh(); } }, { exec, bindExecutable }), events, bound, checks, failures }; }
      catch (error) { return { error, events, bound, checks, failures }; }
    };
    const refused = run(candidate, { login: 'other' });
    assert.match(refused.error.message, /tag provider unavailable or mismatched/);
    assert.deepEqual(refused.events, ['provider']);
    assert.equal(spawnSync('/usr/bin/git', ['--git-dir', remote, 'rev-parse', '--verify', '-q', ref], { env }).status, 1);
    // The check runs after the last provider read, and its refusal is not
    // reported as an unknown push outcome.
    const expired = run(candidate, { fresh: () => { throw Error('observation evidence expired'); } });
    assert.equal(expired.error?.message, 'observation evidence expired');
    assert.deepEqual(expired.events, ['provider', 'provider', 'provider', 'provider', 'provider', 'provider', 'fresh']);
    assert.equal(git(root, '--git-dir', remote, 'for-each-ref', '--format=%(refname)'), earlierRef);
    const created = run(candidate);
    assert.equal(created.error, undefined);
    assert.deepEqual(created.bound, ['/usr/bin/git', '/usr/bin/gh']);
    assert.deepEqual(created.events, ['provider', 'provider', 'provider', 'provider', 'provider', 'provider', 'fresh', 'push', 'provider', 'provider', 'provider']);
    assert.equal(created.checks['/usr/bin/git'], 2);
    assert.equal(git(root, '--git-dir', remote, 'rev-parse', ref), candidate);
    assert.equal(git(root, '--git-dir', remote, 'cat-file', '-t', ref), 'commit');
    assert.deepEqual(git(root, '--git-dir', remote, 'for-each-ref', '--format=%(refname)').split('\n'), [ref, earlierRef]);
    const competing = run(competitor);
    assert.equal(competing.error?.message, 'tag push failed or outcome unknown');
    assert.deepEqual([...created.failures, ...competing.failures], []);
    assert.ok(competing.events.includes('push'));
    assert.equal(git(root, '--git-dir', remote, 'rev-parse', ref), candidate);
    assert.equal(git(root, '--git-dir', remote, 'rev-parse', earlierRef), earlier);
  } finally { delete process.env[planted]; rmSync(root, { recursive: true, force: true }); }
});
