/**
 * Safety of scripts/smoke-provider-hooks.mjs: it may change the target repo and
 * its own temp folder, never the plugins, marketplaces and caches of whoever
 * runs it.
 *
 * Nothing real is within reach of these runs, even when the script is wrong:
 *   - HOME is a stand-in folder, seeded with an installed Impeccable plugin.
 *   - Node's permission model denies every write outside this test's temp
 *     folder, and denies starting any program.
 *   - The preloaded fake-spawn.mjs records the programs the script would start.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'smoke-provider-hooks.mjs');
const FAKE_SPAWN = path.join(ROOT, 'tests', 'fixtures', 'smoke-provider-hooks', 'fake-spawn.mjs');

let root;
let home;
let target;
let tmp;
let callLog;
let extraEnv;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'impeccable-smoke-test-')));
  home = path.join(root, 'home');
  target = path.join(root, 'target');
  tmp = path.join(root, 'tmp');
  callLog = path.join(root, 'calls.ndjson');
  extraEnv = {};
  for (const dir of ['.claude', '.codex']) {
    write(home, `${dir}/plugins/cache/impeccable/plugin.json`, 'the user\'s plugin');
    write(home, `${dir}/plugins/data/impeccable-impeccable/state.json`, 'the user\'s data');
    write(home, `${dir}/skills/impeccable/SKILL.md`, 'the user\'s skill');
  }
  write(home, '.claude/settings.json', '{"enabledPlugins":{"impeccable@impeccable":true}}');
  write(target, '.git/info/exclude', '');
  write(target, 'README.md', 'target');
  write(root, 'bundle.zip', '');
  fs.mkdirSync(tmp);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function write(base, rel, text) {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function smoke(...args) {
  const res = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=*', `--allow-fs-write=${root}`,
    '--import', FAKE_SPAWN,
    SCRIPT, ...args,
  ], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: path.join(home, '.local', 'bin'),
      TMPDIR: tmp,
      FAKE_SPAWN_LOG: callLog,
      // Each of these would lead a child process back to the user's folders.
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      CODEX_HOME: path.join(home, '.codex'),
      IMPECCABLE_HOME: path.join(home, '.impeccable'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      npm_config_cache: path.join(home, '.npm'),
      npm_config_prefix: path.join(home, '.local'),
      ...extraEnv,
    },
  });
  const calls = fs.existsSync(callLog)
    ? fs.readFileSync(callLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    : [];
  return { ...res, calls };
}

/** Every path under `dir` with its content, so any change shows. */
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const content = entry.isFile() ? fs.readFileSync(file, 'utf8') : entry.isSymbolicLink() ? fs.readlinkSync(file) : '';
      return `${path.relative(dir, file)}: ${content}`;
    })
    .sort();
}

describe('provider hook smoke', () => {
  it('reaches every check without touching the home folder', () => {
    // Links that stay inside the target are fine, a cycle included.
    fs.symlinkSync('README.md', path.join(target, 'readme-link'));
    fs.symlinkSync('.', path.join(target, 'cycle'));
    const before = snapshot(home);
    const res = smoke('--repo', target, '--bundle', path.join(root, 'bundle.zip'));
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /Provider smoke passed/);
    for (const provider of ['claude', 'codex', 'cursor']) assert.match(res.stdout, new RegExp(`PASS ${provider} provider`));

    assert.deepEqual(snapshot(home), before);
    assert.deepEqual(fs.readdirSync(tmp), [], 'the temp folder is removed');

    for (const { cmd, args, cwd, env } of res.calls) {
      const call = `${cmd} ${args.join(' ')}`;
      if (cmd === 'npx') assert.ok(args.includes('--project'), call);
      for (const arg of ['uninstall', 'remove', '--user', '--scope']) assert.ok(!args.includes(arg), call);
      for (const name of ['HOME', 'USERPROFILE', 'TMPDIR', 'CLAUDE_CODE_TMPDIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'npm_config_cache']) {
        assert.ok(env[name]?.startsWith(tmp + path.sep), `${call}: ${name}=${env[name]}`);
      }
      const { PATH, ...rest } = env;
      for (const [name, value] of Object.entries(rest)) assert.ok(!value.includes(home), `${call}: ${name}=${value}`);
      if (cwd !== target) {
        assert.equal(cmd, 'npm', `${call} runs in ${cwd}`);
        assert.ok(args.includes('--ignore-scripts'), 'the pack scripts rewrite README.md in this checkout');
      }
    }

    // The provider agents run models, so each needs its client's own boundary.
    const agentRuns = (client, flag) => res.calls.filter(({ cmd, args }) => cmd === client && args.includes(flag));
    assert.equal(agentRuns('claude', '-p').length, 2);
    for (const { args } of agentRuns('claude', '-p')) {
      assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), {
        sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false },
        permissions: { blockWritesOutsideWorkingDirectories: true },
      });
      assert.doesNotMatch(args[args.indexOf('--allowedTools') + 1], /Write|Edit/);
    }
    assert.equal(agentRuns('codex', 'exec').length, 2);
    for (const { args, config } of agentRuns('codex', 'exec')) {
      assert.equal(config['config.toml'], `[projects.${JSON.stringify(target)}]\ntrust_level = "trusted"\n`);
      assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write');
      assert.ok(args.includes('sandbox_workspace_write.exclude_slash_tmp=true'));
      assert.ok(args.includes('sandbox_workspace_write.writable_roots=[]'));
      assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
    }
    assert.equal(agentRuns('agent', '-p').length, 2);
    for (const { args, config } of agentRuns('agent', '-p')) {
      assert.deepEqual(JSON.parse(config['sandbox.json']), { disableTmpWrite: true });
      assert.deepEqual(JSON.parse(config['cli-config.json']).permissions, {
        allow: ['Read(**)', 'Write(src/**)', 'Shell(.cursor/skills/impeccable/scripts/impeccable)'],
        deny: [],
      });
      assert.equal(args[args.indexOf('--sandbox') + 1], 'enabled');
      assert.ok(!args.includes('--force'));
    }
    assert.deepEqual(
      new Set(res.calls.map(({ cmd }) => path.basename(cmd))),
      new Set(['npm', 'npx', 'impeccable', 'claude', 'codex', 'agent']),
    );
  });

  it('starts no provider client on a broken install, and still cleans up', () => {
    extraEnv = { FAKE_BROKEN_INSTALL: '1' };
    const before = snapshot(home);
    const res = smoke('--repo', target, '--bundle', path.join(root, 'bundle.zip'));
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stdout, /FAIL install shape/);
    assert.deepEqual(new Set(res.calls.map(({ cmd }) => cmd)), new Set(['npm', 'npx']));
    assert.deepEqual(snapshot(home), before);
    assert.deepEqual(fs.readdirSync(tmp), [], 'the temp folder is removed');
  });

  const refusals = {
    'the home folder': () => {
      write(home, '.git/HEAD', '');
      return [home, /overlaps your home folder/];
    },
    'a repo that holds the home folder': () => {
      write(root, '.git/HEAD', '');
      return [root, /overlaps your home folder/];
    },
    'a repo inside the plugin folder': () => {
      write(home, '.claude/plugins/marketplaces/impeccable/.git/HEAD', '');
      return [path.join(home, '.claude/plugins/marketplaces/impeccable'), /overlaps your home folder/];
    },
    'a marketplace that Codex cloned': () => {
      write(home, '.codex/.tmp/marketplaces/impeccable/.git/HEAD', '');
      return [path.join(home, '.codex/.tmp/marketplaces/impeccable'), /overlaps your home folder/];
    },
    'a repo that the user\'s settings file links to': () => {
      write(target, '.claude/settings.json', '{}');
      fs.rmSync(path.join(home, '.claude', 'settings.json'));
      fs.symlinkSync(path.join(target, '.claude', 'settings.json'), path.join(home, '.claude', 'settings.json'));
      return [target, /overlaps your home folder/];
    },
    'a repo that the user\'s plugins folder links to': () => {
      write(target, '.agents/plugins/marketplace.json', '{}');
      fs.mkdirSync(path.join(home, '.agents'));
      fs.symlinkSync(path.join(target, '.agents', 'plugins'), path.join(home, '.agents', 'plugins'));
      return [target, /overlaps your home folder/];
    },
    'a repo that a file in one of the user\'s skills links to': () => {
      write(target, 'SKILL.md', 'the user\'s skill');
      fs.mkdirSync(path.join(home, '.claude', 'skills', 'mine'));
      fs.symlinkSync(path.join(target, 'SKILL.md'), path.join(home, '.claude', 'skills', 'mine', 'SKILL.md'));
      return [target, /overlaps your home folder/];
    },
    'a repo that the user\'s skills folder links to': () => {
      fs.mkdirSync(path.join(target, 'skills'));
      fs.mkdirSync(path.join(home, '.agents'));
      fs.symlinkSync(path.join(target, 'skills'), path.join(home, '.agents', 'skills'));
      return [target, /overlaps your home folder/];
    },
    'a repo that one of the user\'s skills links to': () => {
      fs.mkdirSync(path.join(target, 'skill'));
      fs.symlinkSync(path.join(target, 'skill'), path.join(home, '.claude', 'skills', 'mine'));
      return [target, /overlaps your home folder/];
    },
    'a folder inside another repo, where the installer would write to that repo': () => {
      write(target, 'packages/app/index.html', '');
      return [path.join(target, 'packages/app'), /not the root of a git repository/];
    },
    'a repo whose agents folder links to an empty folder outside it': () => {
      fs.mkdirSync(path.join(home, 'agents'));
      fs.mkdirSync(path.join(target, '.claude'));
      fs.symlinkSync(path.join(home, 'agents'), path.join(target, '.claude', 'agents'));
      return [target, /symbolic link that is broken or leads outside/];
    },
    'a repo whose hook manifest links to the home folder': () => {
      fs.mkdirSync(path.join(target, '.claude'));
      fs.symlinkSync(path.join(home, '.claude', 'settings.json'), path.join(target, '.claude', 'settings.json'));
      return [target, /symbolic link that is broken or leads outside/];
    },
    'a repo with a broken link, which a write could follow outside': () => {
      fs.symlinkSync(path.join(home, 'missing'), path.join(target, 'broken'));
      return [target, /symbolic link that is broken or leads outside/];
    },
    'a linked worktree, where the hook would write to the main checkout': () => {
      fs.rmSync(path.join(target, '.git'), { recursive: true });
      write(target, '.git', `gitdir: ${path.join(root, 'main', '.git', 'worktrees', 'target')}`);
      return [target, /linked worktree or submodule/];
    },
    'a target that does not exist': () => [path.join(root, 'missing'), /does not exist/],
  };
  for (const [name, arrange] of Object.entries(refusals)) {
    it(`refuses ${name}, and changes nothing`, () => {
      const [repo, message] = arrange();
      const before = snapshot(root);
      const res = smoke('--repo', repo, '--bundle', path.join(root, 'bundle.zip'));
      assert.equal(res.status, 1, res.stdout);
      assert.match(res.stderr, message);
      assert.deepEqual(res.calls, []);
      assert.deepEqual(snapshot(root), before);
    });
  }

  it('prints its usage for --help, and as an error without a target', () => {
    for (const flag of ['--help', '-h']) {
      const help = smoke(flag);
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /^Usage: bun run smoke:hooks -- --repo <target-repo>/);
    }
    for (const args of [[], ['--repo'], ['--unknown']]) {
      const res = smoke(...args);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /Usage: bun run smoke:hooks/);
    }
  });
});
