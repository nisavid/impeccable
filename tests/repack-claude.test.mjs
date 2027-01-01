import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { appendFileSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readZip } from '../scripts/lib/repack-zip.mjs';
import { buildCandidate, checkEnrollment } from '../scripts/lib/repack-package.mjs';
import { loadBuildRequest, sha256, validateCandidate, writeCandidate } from '../scripts/repack.mjs';
import { claudePluginAgent, claudePluginSkill, claudeProjectAgent, claudeProjectSkill, claudeSkillFile, engineManifest, file, fixture, json, literalOrigins, putIn, rebind, repin, runRepack, source, sourcePin, stagePluginFile, stageRequest, stageReservation, unpin } from './lib/repack-fixture.mjs';

const claudeFiles = result => new Map(result.claude.files.map(entry => [entry.name, entry]));
const plugin = 'plugins/impeccable/';

test('builds a deterministic Claude plugin tree and catalog beside the portable package', () => {
  const input = fixture();
  const first = buildCandidate(input);
  assert.deepEqual(buildCandidate(input), first);
  const files = claudeFiles(first);
  assert.deepEqual([...files.keys()].sort(), [
    '.claude-plugin/marketplace.json',
    `${plugin}.claude-plugin/plugin.json`,
    `${plugin}LICENSE`,
    `${plugin}NOTICE.md`,
    `${plugin}RELEASE.json`,
    `${plugin}agents/impeccable-documenter.md`,
    `${plugin}hooks/hooks.json`,
    `${plugin}skills/impeccable/SKILL.md`,
    `${plugin}skills/impeccable/reference/guide.md`,
    `${plugin}skills/impeccable/scripts/VERSION`,
    `${plugin}skills/impeccable/scripts/engine-checksums.txt`,
    `${plugin}skills/impeccable/scripts/impeccable`,
    `${plugin}skills/impeccable/scripts/impeccable.cmd`,
  ]);
  assert.deepEqual(JSON.parse(files.get(`${plugin}.claude-plugin/plugin.json`).bytes), {
    name: 'impeccable', version: '4.8.1+from.4.8.0', description: 'Design', author: { name: 'Upstream author' },
    homepage: 'https://impeccable.style', repository: 'https://github.com/nisavid/impeccable', skills: './skills/',
  });
  assert.equal(files.get(`${plugin}skills/impeccable/SKILL.md`).bytes.toString(), claudePluginSkill);
  assert.equal(files.get(`${plugin}agents/impeccable-documenter.md`).bytes.toString(), claudePluginAgent);
  assert.equal(files.get(`${plugin}skills/impeccable/scripts/impeccable`).mode, 0o755);
  assert.equal(files.get(`${plugin}skills/impeccable/reference/guide.md`).bytes.toString(), 'Guide\n');
  assert.deepEqual(files.get(`${plugin}hooks/hooks.json`).bytes, source(input, 'plugin/hooks/hooks.json').bytes);
  // The built skill, agents, and hooks equal the staged upstream plugin files, and only the hooks and agents are pinned.
  const built = [...files].filter(([name]) => /^plugins\/impeccable\/(skills|agents|hooks)\//.test(name)).map(([name, entry]) => [`plugin/${name.slice(plugin.length)}`, entry.mode, sha256(entry.bytes)]).sort();
  assert.deepEqual(built, [source(input, 'plugin/hooks/hooks.json'), ...input.pluginFiles].map(entry => [entry.path, entry.mode, sha256(entry.bytes)]).sort());
  assert.deepEqual(input.policy.claude.sourceFiles.map(pin => pin.path).sort(), ['plugin/agents/impeccable-documenter.md', 'plugin/hooks/hooks.json']);
  for (const [name, entry] of files) {
    if (name.endsWith('.md')) assert.doesNotMatch(entry.bytes.toString(), /\.claude\/skills\/impeccable\/scripts/, name);
  }
  const provenance = JSON.parse(files.get(`${plugin}RELEASE.json`).bytes);
  assert.equal(provenance.format, 'claude-code-plugin');
  const mapping = new Map(provenance.inputMapping.map(entry => [entry.destination, entry]));
  assert.deepEqual(mapping.get('skills/impeccable/reference/guide.md'), { origin: 'signed-archive', source: '.claude/skills/impeccable/reference/guide.md', destination: 'skills/impeccable/reference/guide.md', mode: 0o644, sha256: sha256('Guide\n') });
  assert.deepEqual(mapping.get('skills/impeccable/SKILL.md'), { origin: 'signed-archive-rewritten', source: '.claude/skills/impeccable/SKILL.md', sourceSha256: sha256(claudeProjectSkill), destination: 'skills/impeccable/SKILL.md', mode: 0o644, sha256: sha256(claudePluginSkill) });
  assert.equal(mapping.get('hooks/hooks.json').origin, 'source-commit');
  assert.deepEqual(mapping.get('agents/impeccable-documenter.md'), { origin: 'signed-archive-rewritten', source: '.claude/agents/impeccable-documenter.md', sourceSha256: sha256(claudeProjectAgent), destination: 'agents/impeccable-documenter.md', mode: 0o644, sha256: sha256(claudePluginAgent) });
  assert.deepEqual([...mapping.values()].filter(entry => entry.origin === 'source-commit').map(entry => entry.destination).sort(), ['LICENSE', 'NOTICE.md', 'hooks/hooks.json']);
  assert.deepEqual(mapping.get('skills/impeccable/scripts/impeccable'), { origin: 'signed-archive', source: '.claude/skills/impeccable/scripts/impeccable', destination: 'skills/impeccable/scripts/impeccable', mode: 0o755, sha256: sha256(files.get(`${plugin}skills/impeccable/scripts/impeccable`).bytes) });
  assert.equal(mapping.get('LICENSE').origin, 'source-commit');
  assert.deepEqual(provenance.inventory.map(entry => entry.path), [...files.keys()].filter(name => name.startsWith(plugin) && name !== `${plugin}RELEASE.json`).map(name => name.slice(plugin.length)).sort());
  assert.ok(provenance.transformations.length > 0);
  assert.deepEqual(provenance.observedEngine, first.candidate.observedEngine);
  // The release and candidate records identify the staged plugin tree and the reviewed exclusions.
  const listing = [...input.pluginListing].sort();
  assert.deepEqual(provenance.pluginTree, { listingSha256: sha256(json(listing)), files: listing.length, excludedSourcePaths: ['plugin/.claude-plugin/plugin.json', 'plugin/.grok-plugin/plugin.json'] });
  assert.deepEqual(first.candidate.claude.pluginTree, provenance.pluginTree);
});

test('Claude manifest, catalog, and candidate record agree on name and version', () => {
  const result = buildCandidate(fixture());
  const files = claudeFiles(result);
  const manifest = JSON.parse(files.get(`${plugin}.claude-plugin/plugin.json`).bytes);
  const catalog = JSON.parse(files.get('.claude-plugin/marketplace.json').bytes);
  assert.deepEqual(catalog, result.claude.catalog);
  assert.deepEqual(catalog.plugins, [{ name: 'impeccable', source: './plugins/impeccable', description: 'Design', version: '4.8.1+from.4.8.0' }]);
  assert.equal(catalog.name, result.candidate.claude.catalogName);
  assert.equal(result.candidate.claude.name, manifest.name);
  assert.equal(result.candidate.claude.version, manifest.version);
  assert.equal(result.candidate.version, manifest.version);
  assert.equal(result.candidate.claude.marketplaceCatalogSha256, sha256(files.get('.claude-plugin/marketplace.json').bytes));
  assert.deepEqual(result.candidate.claude.tree.map(entry => entry.path), [...files.keys()].sort());
});

test('carries the enrolled license only when the upstream manifest supplies one', () => {
  const input = fixture();
  repin(input, '.claude-plugin/plugin.json', { bytes: json({ ...JSON.parse(source(input, '.claude-plugin/plugin.json').bytes), license: 'Apache-2.0', keywords: ['design'] }) });
  const generated = JSON.parse(claudeFiles(buildCandidate(input)).get(`${plugin}.claude-plugin/plugin.json`).bytes);
  assert.equal(generated.license, 'Apache-2.0');
  assert.deepEqual(generated.keywords, ['design']);
  assert.deepEqual(Object.keys(generated), ['name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'skills']);
});

test('portable archive differs only in recorded input identities when Claude output is enabled', () => {
  const enabled = fixture();
  const disabled = { ...enabled, policy: structuredClone(enabled.policy), reservation: structuredClone(enabled.reservation), sources: enabled.sources.filter(entry => !entry.path.startsWith('plugin/')) };
  delete disabled.policy.claude;
  rebind(disabled);
  const withClaude = buildCandidate(enabled);
  const withoutClaude = buildCandidate(disabled);
  assert.equal(withoutClaude.claude, undefined);
  assert.equal(withoutClaude.candidate.claude, undefined);
  const a = new Map(readZip(withClaude.archive).map(entry => [entry.name, entry]));
  const b = new Map(readZip(withoutClaude.archive).map(entry => [entry.name, entry]));
  assert.deepEqual([...a.keys()], [...b.keys()]);
  for (const [name, entry] of a) {
    if (name !== 'RELEASE.json') assert.deepEqual(entry, b.get(name), name);
  }
  const left = JSON.parse(a.get('RELEASE.json').bytes);
  const right = JSON.parse(b.get('RELEASE.json').bytes);
  const differing = Object.keys(left).filter(key => JSON.stringify(left[key]) !== JSON.stringify(right[key]));
  // The policy digest and the reservation digest bind the enrolled Claude surface.
  assert.deepEqual(differing.sort(), ['policySha256', 'reservationSha256']);
  assert.deepEqual(Object.keys(left), Object.keys(right));
});

test('Claude hooks equal the enrolled policy and keep the upstream Claude event set', () => {
  const input = fixture();
  const hooks = JSON.parse(claudeFiles(buildCandidate(input)).get(`${plugin}hooks/hooks.json`).bytes);
  assert.deepEqual(hooks, input.policy.claude.hooks);
  for (const [event, groups] of Object.entries(hooks.hooks)) {
    for (const handler of groups.flatMap(group => group.hooks)) {
      assert.deepEqual(Object.keys(handler), ['type', 'command', 'windows', 'env', 'timeout', 'statusMessage'], event);
    }
  }

  const changedPolicy = fixture();
  changedPolicy.policy.claude.hooks.hooks.Stop[0].hooks[0].timeout = 31;
  assert.throws(() => buildCandidate(rebind(changedPolicy)), /Upstream Claude hooks changed/);

  const extraEvent = fixture(undefined, [], { changeClaude: ({ sources }) => {
    const entry = sources.find(candidate => candidate.name === 'plugin/hooks/hooks.json');
    const value = JSON.parse(entry.bytes);
    value.hooks.UserPromptSubmit = value.hooks.Stop;
    entry.bytes = json(value);
  } });
  assert.throws(() => buildCandidate(extraEvent), /Claude plugin hook events differ from upstream Claude events/);

  const projectRooted = fixture(undefined, [], { changeClaude: ({ sources }) => {
    const entry = sources.find(candidate => candidate.name === 'plugin/hooks/hooks.json');
    entry.bytes = Buffer.from(entry.bytes.toString().replaceAll('${CLAUDE_PLUGIN_ROOT}/skills', '${CLAUDE_PROJECT_DIR}/.claude/skills'));
  } });
  assert.throws(() => buildCandidate(projectRooted), /Claude hooks must be rooted at CLAUDE_PLUGIN_ROOT/);
});

// Edit the plugin hooks source, and enroll the edited content.
const withHooks = change => fixture(undefined, [], { changeClaude: ({ sources }) => {
  const entry = sources.find(candidate => candidate.name === 'plugin/hooks/hooks.json');
  const manifest = JSON.parse(entry.bytes);
  change(manifest.hooks);
  entry.bytes = json(manifest);
} });

test('requires each Claude hook event to be an array of groups that hold a hooks array', () => {
  for (const [name, change] of [
    ['event object', hooks => { hooks.Stop = hooks.Stop[0]; }],
    ['event string', hooks => { hooks.Stop = 'impeccable'; }],
    ['group without hooks', hooks => { hooks.Stop.push({ matcher: 'Edit' }); }],
    ['group with a hooks object', hooks => { hooks.Stop[0].hooks = hooks.Stop[0].hooks[0]; }],
    ['null group', hooks => { hooks.Stop.push(null); }],
  ]) {
    assert.throws(() => buildCandidate(withHooks(change)), { message: 'Claude hook event must be an array of groups that each hold a hooks array: Stop' }, name);
  }
});

test('requires every launcher operand of a Claude hook command to be the plugin launcher', () => {
  const launcher = '${CLAUDE_PLUGIN_ROOT}/skills/impeccable/scripts/impeccable';
  const windows = '$env:CLAUDE_PLUGIN_ROOT\\skills\\impeccable\\scripts\\impeccable.cmd';
  const direct = (guard = launcher, call = launcher) => `[ ! -f "${guard}" ] || "${call}" hook`;
  const shell = (guard = launcher, call = launcher) => `[ ! -f "${guard}" ] || sh "${call}" hook`;
  const dual = (guard = launcher, call = launcher, windowsGuard = windows, windowsCall = windows) => `echo \\' >/dev/null; ${shell(guard, call)} # \\' | Out-Null; if (Test-Path -LiteralPath "${windowsGuard}") { & "${windowsCall}" hook }`;
  const build = command => () => buildCandidate(withHooks(hooks => { hooks.Stop[0].hooks[0].command = command; }));
  for (const form of [direct, shell, dual]) {
    assert.doesNotThrow(build(form()), form.name);
    for (const operands of [[`${launcher}.old`], [launcher, `${launcher}.old`]]) {
      assert.throws(build(form(...operands)), { message: 'Claude hooks must be rooted at CLAUDE_PLUGIN_ROOT.' }, `${form.name}: ${operands}`);
    }
  }
  for (const operands of [[launcher, launcher, `${windows}.old`], [launcher, launcher, windows, `${windows}.old`]]) {
    assert.throws(build(dual(...operands)), { message: 'Claude hooks must be rooted at CLAUDE_PLUGIN_ROOT.' });
  }
  // A command of another form is refused even when it names the launcher.
  for (const command of [`echo "${launcher}"`, `${shell()}; true`, `true; ${shell()}`]) {
    assert.throws(build(command), { message: `Unsupported Claude hook command form: ${command}` });
  }
});

test('binds a Claude copy of an executable outside the runtime paths to the enrolled one', () => {
  // bin/helper has no runtime prefix or extension, so only its execute bit gates it.
  const helper = '#!/bin/sh\necho reviewed helper\n';
  const build = changeClaude => {
    const input = fixture(files => files.push(file('bin/helper', helper, 0o755)), [], { changeClaude });
    input.policy.executableFiles = [...input.policy.executableFiles, 'bin/helper'];
    input.policy.runtimeBaseline.files.push({ path: 'bin/helper', sha256: sha256(helper) });
    return () => buildCandidate(rebind(input));
  };
  assert.doesNotThrow(build());
  assert.throws(build(claudeSkillFile('bin/helper', '#!/bin/sh\necho other helper\n', { mode: 0o755 })), { message: 'Claude runtime differs from the enrolled Codex runtime: bin/helper' });
});

test('an agents folder is Codex-only in any letter case', () => {
  const message = 'Claude runtime-file inventory differs from the enrolled runtime.';
  assert.throws(() => buildCandidate(fixture(undefined, [], { changeClaude: claudeSkillFile('Agents/new.md', 'New\n') })), { message });
  // The policy enrolls this spelling for Codex. The fixture copies every Codex
  // file outside agents/ to the Claude skill, so at first the folder is in both.
  const name = 'Agents/impeccable_documenter.toml';
  const respelled = changeClaude => {
    const input = fixture(files => { files.find(entry => entry.name.startsWith('agents/')).name = name; }, [], { changeClaude });
    const { runtimeFiles, runtimeBaseline } = input.policy;
    runtimeFiles[runtimeFiles.indexOf('agents/impeccable_documenter.toml')] = name;
    runtimeBaseline.files.push({ path: name, sha256: sha256('name = "impeccable_documenter"\n') });
    return rebind(input);
  };
  assert.throws(() => buildCandidate(respelled()), { message });
  assert.doesNotThrow(() => buildCandidate(respelled(({ archive, sources }) => {
    for (const list of [archive.skill, sources]) list.splice(list.findIndex(entry => entry.name.endsWith(name)), 1);
  })));
});

const signedKeys = generateKeyPairSync('ed25519');
// A release signed by one key, so that two of them can share a policy.
const release = (...changes) => fixture(undefined, [], { keys: signedKeys, changeClaude: files => changes.forEach(change => change(files)) });

test('releases that differ only in copied skill content pass check and build under one policy', t => {
  const guide = verb => claudeSkillFile('reference/guide.md', `Run \`.claude/skills/impeccable/scripts/impeccable ${verb}\`.\n`, { staged: `Run \`"<skill-base-dir>/scripts/impeccable" ${verb}\`.\n` });
  const releases = {
    first: release(guide('audit')),
    'changed file': release(guide('polish')),
    'added file': release(guide('audit'), claudeSkillFile('reference/new.md', 'New\n')),
  };
  const built = {};
  for (const [name, input] of Object.entries(releases)) {
    assert.deepEqual(json(input.policy), json(releases.first.policy), name);
    const root = mkdtempSync(path.join(tmpdir(), 'impeccable-claude-copied-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const put = putIn(root);
    const request = stageRequest(input, put);
    const checked = runRepack(['check', put('check.json', json(request))]);
    assert.equal(checked.status, 0, `${name}: ${checked.stderr}`);
    const result = runRepack(['build', put('build.json', json({ ...request, reservation: stageReservation(input, put) })), path.join(root, 'candidate')]);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    const skill = path.join(root, 'candidate/claude-marketplace/plugins/impeccable/skills/impeccable');
    built[name] = { guide: readFileSync(path.join(skill, 'reference/guide.md'), 'utf8'), references: readdirSync(path.join(skill, 'reference')) };
  }
  assert.deepEqual(built, {
    first: { guide: 'Run `"<skill-base-dir>/scripts/impeccable" audit`.\n', references: ['guide.md'] },
    'changed file': { guide: 'Run `"<skill-base-dir>/scripts/impeccable" polish`.\n', references: ['guide.md'] },
    'added file': { guide: 'Run `"<skill-base-dir>/scripts/impeccable" audit`.\n', references: ['guide.md', 'new.md'] },
  });
});

test('a release that changes a reviewed Claude surface stops under the earlier policy', () => {
  const { policy } = release();
  const agent = (archive, text) => { archive.agents[0] = file('impeccable-documenter.md', text); };
  const stagedEntry = (sources, name) => sources.find(entry => entry.name === name);
  const stops = {
    'changed agent': [({ archive, sources }) => {
      agent(archive, claudeProjectAgent.replace('document`', 'other`'));
      stagedEntry(sources, 'plugin/agents/impeccable-documenter.md').bytes = Buffer.from(claudePluginAgent.replace('document`', 'other`'));
    }, 'Source-file hash or mode mismatch: plugin/agents/impeccable-documenter.md'],
    'agent changed only in the signed copy': [({ archive }) => agent(archive, claudeProjectAgent.replace('document`', 'other`')),
      'Staged plugin file differs from the file built from the signed Claude copy: plugin/agents/impeccable-documenter.md'],
    'added agent': [({ archive, sources }) => {
      archive.agents.push(file('extra.md', 'Extra\n'));
      sources.push(file('plugin/agents/extra.md', 'Extra\n'));
    }, 'Staged plugin file is not enrolled: plugin/agents/extra.md'],
    'changed hooks': [({ sources }) => {
      const hooks = stagedEntry(sources, 'plugin/hooks/hooks.json');
      hooks.bytes = Buffer.from(hooks.bytes.toString().replace('"timeout": 30', '"timeout": 31'));
    }, 'Source-file hash or mode mismatch: plugin/hooks/hooks.json'],
    'changed runtime file': [claudeSkillFile('scripts/impeccable', '#!/bin/sh\nexit 0\n', { mode: 0o755 }), 'Claude runtime differs from the enrolled Codex runtime: scripts/impeccable'],
    // The baseline leaves out the engine identity files, so this equality ties them to the signed Codex copies.
    'changed engine version': [claudeSkillFile('scripts/VERSION', '0.1.19\n'), 'Claude runtime differs from the enrolled Codex runtime: scripts/VERSION'],
    'changed engine checksums': [claudeSkillFile('scripts/engine-checksums.txt', engineManifest('0.1.18', '56789')), 'Claude runtime differs from the enrolled Codex runtime: scripts/engine-checksums.txt'],
    'added runtime file': [claudeSkillFile('reference/tool.py', 'pass\n'), 'Claude runtime-file inventory differs from the enrolled runtime.'],
    'added runtime file in upper case': [claudeSkillFile('reference/tool.PY', 'pass\n'), 'Claude runtime-file inventory differs from the enrolled runtime.'],
    'added image': [claudeSkillFile('assets/new.svg', '<svg/>\n'), 'Claude skill holds copied files whose extension is not enrolled; review them: assets/new.svg'],
    'added executable': [claudeSkillFile('reference/tool', '#!/bin/sh\n', { mode: 0o755 }), 'Claude executable inventory differs from the enrolled executables.'],
    'new area of plugin/': [({ sources }) => sources.push(file('plugin/commands/design.md', 'Command\n')), 'Staged plugin file is not enrolled: plugin/commands/design.md'],
  };
  for (const [name, [change, message]] of Object.entries(stops)) {
    const input = release(change);
    input.policy = structuredClone(policy);
    // The loader reads exactly the pinned sources, so an unpinned file is only staged.
    input.sources = input.sources.filter(entry => sourcePin(input, entry.path));
    rebind(input);
    assert.throws(() => buildCandidate(input), { message }, name);
    assert.throws(() => checkEnrollment(input), { message }, name);
  }
});

test('refuses a policy that pins copied skill content and names every pin to remove', () => {
  const input = fixture();
  for (const name of ['reference/guide.md', 'SKILL.md']) {
    const { path: pinned, mode, bytes } = source(input, `plugin/skills/impeccable/${name}`);
    input.policy.claude.sourceFiles.push({ path: pinned, mode, sha256: sha256(bytes) });
  }
  assert.throws(() => buildCandidate(rebind(input)), { message: 'Claude enrollment must not pin copied skill content; remove these entries from policy.claude.sourceFiles: plugin/skills/impeccable/SKILL.md, plugin/skills/impeccable/reference/guide.md' });
});

test('refuses a skill path in the pin as an unsupported source, with or without a Claude enrollment', () => {
  for (const claude of [true, false]) {
    const input = fixture(undefined, [], { claude });
    const entry = { path: 'plugin/skills/impeccable/SKILL.md', mode: 0o644, bytes: Buffer.from(claudePluginSkill) };
    input.sources = [...input.sources.filter(other => other.path !== entry.path), entry];
    input.pin.sourceFiles.push({ path: entry.path, mode: entry.mode, sha256: sha256(entry.bytes) });
    rebind(input);
    const message = 'Unsupported supplemental source layout.';
    assert.throws(() => buildCandidate(input), { message }, `claude: ${claude}`);
    assert.throws(() => checkEnrollment(input), { message }, `claude: ${claude}`);
  }
});

test('no change to the staged plugin tree changes what a build puts out', t => {
  const input = fixture();
  const clean = buildCandidate(input);
  const outcomes = {};
  const attempt = (label, change) => {
    const root = mkdtempSync(path.join(tmpdir(), 'impeccable-claude-staged-'));
    try {
      const put = putIn(root);
      const request = put('build.json', json({ ...stageRequest(input, put), reservation: stageReservation(input, put) }));
      change(path.join(root, 'source'), put);
      let result;
      try {
        result = buildCandidate(loadBuildRequest(request));
      } catch (error) {
        outcomes[label] = error.message;
        return;
      }
      assert.deepEqual(result, clean, label);
      outcomes[label] = 'same output';
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  attempt('clean', () => {});
  for (const name of input.pluginListing) {
    attempt(`changed ${name}`, root => appendFileSync(path.join(root, name), '\n'));
    attempt(`mode ${name}`, root => chmodSync(path.join(root, name), lstatSync(path.join(root, name)).mode ^ 0o100));
    attempt(`missing ${name}`, root => unlinkSync(path.join(root, name)));
  }
  for (const name of ['plugin/skills/impeccable/reference/extra.md', 'plugin/skills/impeccable/scripts/extra.sh', 'plugin/agents/extra.md', 'plugin/hooks/extra.sh', 'plugin/skills/other/SKILL.md', 'plugin/extra.md']) {
    attempt(`extra ${name}`, (root, put) => put(`source/${name}`, 'Extra\n'));
  }
  // Only the content of an excluded file, which the package never holds, leaves a build passing.
  const excluded = ['plugin/.claude-plugin/plugin.json', 'plugin/.grok-plugin/plugin.json'];
  assert.deepEqual(Object.keys(outcomes).filter(label => outcomes[label] === 'same output').sort(), ['clean', ...excluded.flatMap(name => [`changed ${name}`, `mode ${name}`])].sort());
  const skill = 'plugin/skills/impeccable/reference/guide.md';
  const differs = `Staged plugin file differs from the file built from the signed Claude copy: ${skill}`;
  assert.equal(outcomes[`changed ${skill}`], differs);
  assert.equal(outcomes[`mode ${skill}`], differs);
  assert.equal(outcomes[`missing ${skill}`], `Signed Claude file is missing from the staged plugin tree: ${skill}`);
  assert.equal(outcomes['extra plugin/skills/impeccable/reference/extra.md'], 'Staged plugin file is missing from the signed Claude copy: plugin/skills/impeccable/reference/extra.md');
  for (const name of ['plugin/agents/extra.md', 'plugin/hooks/extra.sh', 'plugin/skills/other/SKILL.md', 'plugin/extra.md']) assert.equal(outcomes[`extra ${name}`], `Staged plugin file is not enrolled: ${name}`);
});

test('fails closed on changed, missing, malformed, or unsafe Claude inputs', () => {
  const rejects = (input, pattern) => assert.throws(() => buildCandidate(input), pattern);
  const withArchive = change => fixture(undefined, [], { changeClaude: ({ archive }) => change(archive) });

  // Every pinned source must match its pin.
  const changed = fixture();
  source(changed, 'plugin/agents/impeccable-documenter.md').bytes = Buffer.from('changed\n');
  rejects(changed, /Source-file hash or mode mismatch: plugin\/agents\/impeccable-documenter\.md/);
  const executable = fixture();
  source(executable, 'plugin/agents/impeccable-documenter.md').mode = 0o755;
  rejects(executable, /Source-file hash or mode mismatch: plugin\/agents\/impeccable-documenter\.md/);
  const missingSource = fixture();
  missingSource.sources = missingSource.sources.filter(entry => entry.path !== 'plugin/hooks/hooks.json');
  rejects(missingSource, /Source-file inventory mismatch/);
  // Staged agents that were repinned to other bytes still differ from the signed copy.
  rejects(repin(fixture(), 'plugin/agents/impeccable-documenter.md', { bytes: 'Other\n' }), /Staged plugin file differs from the file built from the signed Claude copy: plugin\/agents\/impeccable-documenter\.md/);
  rejects(repin(fixture(), 'plugin/agents/impeccable-documenter.md', { mode: 0o755 }), /Claude hooks and agents must be pinned as 0644 files/);

  // An agent changed in both the signed copy and the staged tree still differs from
  // its reviewed pin, even when the pinned source bytes are supplied unchanged.
  const agentPath = 'plugin/agents/impeccable-documenter.md';
  const changeAgent = text => text.replace('document`', 'other`');
  const unreviewedAgent = withArchive(archive => { archive.agents = [file('impeccable-documenter.md', changeAgent(claudeProjectAgent))]; });
  unreviewedAgent.pluginFiles = unreviewedAgent.pluginFiles.map(entry => entry.path === agentPath ? { ...entry, bytes: Buffer.from(changeAgent(claudePluginAgent)) } : entry);
  rejects(unreviewedAgent, { message: `Built Claude file differs from its reviewed pin: ${agentPath}` });

  // The enrollment covers the staged plugin tree outside the skill: an unpinned agent,
  // an unclassified plugin entry, and a stale pin or exclusion all fail.
  for (const path of ['plugin/agents/plugin-only.md', 'plugin/commands/design.md', 'plugin/README.md']) {
    rejects(stagePluginFile(fixture(), path, 'Plugin only\n'), new RegExp(`Staged plugin file is not enrolled: ${path.replaceAll('.', '\\.')}`));
  }
  rejects(stagePluginFile(fixture(), 'plugin/agents/plugin-only.md', 'Plugin only\n', { pin: true }), /Staged plugin file is missing from the signed Claude copy: plugin\/agents\/plugin-only\.md/);
  const stalePin = fixture();
  stalePin.pluginListing = stalePin.pluginListing.filter(entry => entry !== 'plugin/agents/impeccable-documenter.md');
  rejects(stalePin, /Enrolled plugin path is missing from the staged plugin tree: plugin\/agents\/impeccable-documenter\.md/);
  const staleExclusion = fixture();
  staleExclusion.pluginListing = staleExclusion.pluginListing.filter(entry => entry !== 'plugin/.claude-plugin/plugin.json');
  rejects(staleExclusion, /Enrolled plugin path is missing from the staged plugin tree: plugin\/\.claude-plugin\/plugin\.json/);
  for (const excluded of ['plugin/hooks/hooks.json', 'plugin/hooks/helper.sh', 'plugin/agents/x.md', 'plugin/skills/impeccable/x.md', 'other/x.json']) {
    const input = fixture();
    input.policy.claude.excludedSourcePaths = [excluded, ...input.policy.claude.excludedSourcePaths].sort();
    rejects(rebind(input), /Claude exclusion must name a plugin file outside the skill, agents, and hooks/);
  }
  const unlistedTree = fixture();
  delete unlistedTree.pluginListing;
  rejects(unlistedTree, /A staged listing of the plugin tree is required/);
  const unreadTree = fixture();
  delete unreadTree.pluginFiles;
  rejects(unreadTree, /The staged Claude skill and agent files are required/);
  const partlyRead = fixture();
  partlyRead.pluginFiles.pop();
  rejects(partlyRead, /Staged Claude skill and agent files differ from the staged listing/);
  rejects(unpin(fixture(), 'plugin/hooks/hooks.json'), /Claude hooks source required/);

  // The Claude runtime and required inventories equal the enrolled ones.
  const droppedRuntime = withArchive(archive => { archive.skill = archive.skill.filter(entry => entry.name !== 'scripts/engine-checksums.txt'); });
  rejects(unpin(droppedRuntime, 'plugin/skills/impeccable/scripts/engine-checksums.txt'), /Claude runtime-file inventory differs from the enrolled runtime/);
  const droppedRequired = withArchive(archive => { archive.skill = archive.skill.filter(entry => entry.name !== 'reference/guide.md'); });
  unpin(droppedRequired, 'plugin/skills/impeccable/reference/guide.md');
  droppedRequired.policy.requiredSkillFiles.push('reference/guide.md');
  rejects(rebind(droppedRequired), /Missing support file: reference\/guide\.md/);

  rejects(withArchive(archive => { archive.agents = []; }), /Staged plugin file is missing from the signed Claude copy: plugin\/agents\/impeccable-documenter\.md/);
  rejects(withArchive(archive => { archive.agents.push(file('extra.md', 'Extra\n')); }), /Signed Claude file is missing from the staged plugin tree: plugin\/agents\/extra\.md/);
  rejects(withArchive(archive => { archive.agents.push(file('nested/extra.md', 'Extra\n')); }), /Unexpected nested Claude agent path/);
  rejects(withArchive(archive => { delete archive.settings; }), /Missing support file: \.claude\/settings\.json/);
  rejects(repin(fixture(), 'plugin/hooks/hooks.json', { bytes: '{' }), /Malformed Claude hooks manifest/);

  for (const unsafe of ['plugin/agents/../../escape.md', '/plugin/agents/x.md', 'plugin/agents/.git/x.md']) {
    const input = fixture();
    sourcePin(input, 'plugin/agents/impeccable-documenter.md').path = unsafe;
    source(input, 'plugin/agents/impeccable-documenter.md').path = unsafe;
    rejects(rebind(input), /Unsafe archive path/);
  }
  for (const unsupported of ['plugin/other.txt', 'plugin/agents/nested/x.md']) {
    // Pinning a path outside the supported shapes fails before completeness.
    const input = fixture();
    input.sources.push({ path: unsupported, bytes: Buffer.from('Extra\n'), mode: 0o644 });
    input.policy.claude.sourceFiles.push({ path: unsupported, mode: 0o644, sha256: sha256('Extra\n') });
    rejects(rebind(input), /Unsupported Claude supplemental source/);
  }

  // The scripts-path search stays as a second guard: it covers markdown that the
  // rewrite does not reach, such as a notice.
  const notice = 'See .claude/skills/impeccable/scripts\n';
  const projectPath = repin(fixture(), 'NOTICE.md', { bytes: notice });
  projectPath.policy.licenseFiles.find(entry => entry.name === 'NOTICE.md').sha256 = sha256(notice);
  rejects(rebind(projectPath), /Claude package references the project-relative skill path: NOTICE\.md/);
  const renamed = text => text.replace('name: impeccable', 'name: renamed');
  rejects(release(claudeSkillFile('SKILL.md', renamed(claudeProjectSkill), { staged: renamed(claudePluginSkill) })), /Unexpected upstream skill identity/);

  // The Claude skill's own links are checked, whatever the Codex copy links to.
  const brokenLink = text => `${text}Read [missing](reference/missing.md).\n`;
  rejects(release(claudeSkillFile('SKILL.md', brokenLink(claudeProjectSkill), { staged: brokenLink(claudePluginSkill) })), { message: 'Missing or escaping relative support reference: SKILL.md: reference/missing.md' });

  // One pin shape, and no enrollment field that carries nothing.
  const oldShape = fixture();
  oldShape.policy.claude.agents = ['impeccable-documenter.md'];
  rejects(rebind(oldShape), /Complete Claude enrollment required/);
  const namedPin = fixture();
  namedPin.pin.sourceFiles[0].name = namedPin.pin.sourceFiles[0].path;
  rejects(rebind(namedPin), /Source pins need exactly path, mode \(420 or 493\), and sha256/);
});

const noPosixShell = process.platform === 'win32' ? 'POSIX hook commands require /bin/sh' : false;

test('runs each Claude hook command against the generated plugin root', { skip: noPosixShell }, t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'impeccable-claude-runtime-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, 'generated candidate');
  const launcherBytes = readFileSync(new URL('../skill/scripts/impeccable', import.meta.url));
  writeCandidate(fixture(files => {
    files.find(entry => entry.name === 'scripts/impeccable').bytes = launcherBytes;
  }, literalOrigins(launcherBytes)), output);
  const pluginRoot = path.join(output, 'claude-marketplace/plugins/impeccable');
  const skill = path.join(pluginRoot, 'skills/impeccable');
  const launcher = path.join(skill, 'scripts/impeccable');
  const cwd = path.join(root, 'separate project');
  const home = path.join(root, 'isolated home');
  const bin = path.join(root, 'bin');
  for (const directory of [cwd, home, bin]) mkdirSync(directory);
  // The plugin hook runs the launcher through `sh`, so keep sh beside the launcher's utilities.
  for (const utility of ['sh', 'dirname', 'cat']) {
    const resolved = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', utility], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(resolved.status, 0, `Required POSIX utility is missing from PATH: ${utility}`);
    symlinkSync(path.resolve(resolved.stdout.replace(/\n$/, '')), path.join(bin, utility));
  }
  const engine = path.join(root, 'fixture engine');
  writeFileSync(engine, '#!/bin/sh\nset -eu\nprintf \'%s\\n\' "$0" "$PWD" "$IMPECCABLE_SKILL_DIR" "$IMPECCABLE_SELF" "$@"\nif [ "$1" = hook ]; then cat; fi\n', { mode: 0o755 });
  const env = { HOME: home, PATH: bin, CLAUDE_PLUGIN_ROOT: pluginRoot, IMPECCABLE_NO_TELEMETRY: '1', IMPECCABLE_BIN: engine };
  const run = (command, environment) => spawnSync('/bin/sh', ['-c', command], { cwd, env: environment, encoding: 'utf8', timeout: 5000, input: environment.input });
  const { hooks } = JSON.parse(readFileSync(path.join(pluginRoot, 'hooks/hooks.json'), 'utf8'));
  const events = {
    SessionStart: { hook_event_name: 'SessionStart', session_id: 'fixture', cwd, source: 'startup' },
    PostToolUse: { hook_event_name: 'PostToolUse', session_id: 'fixture', cwd, tool_name: 'Edit', tool_input: { file_path: path.join(cwd, 'page.css') } },
    Stop: { hook_event_name: 'Stop', session_id: 'fixture', cwd, stop_hook_active: false },
  };
  assert.deepEqual(Object.keys(hooks).sort(), Object.keys(events).sort());
  for (const [event, payload] of Object.entries(events)) {
    const [{ hooks: [{ command }] }] = hooks[event];
    const input = JSON.stringify(payload);
    const forwarded = run(command, { ...env, input });
    assert.equal(forwarded.status, 0, forwarded.stderr);
    assert.equal(forwarded.stdout, [engine, cwd, skill, launcher, 'hook', ''].join('\n') + input, event);
    const absent = run(command, { ...env, CLAUDE_PLUGIN_ROOT: path.join(root, 'missing package'), input });
    assert.deepEqual({ status: absent.status, stdout: absent.stdout, stderr: absent.stderr }, { status: 0, stdout: '', stderr: '' }, `${event} with a missing plugin root`);
  }
});

function cliFixture(t) {
  const input = fixture();
  const root = mkdtempSync(path.join(tmpdir(), 'impeccable-claude-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = putIn(root);
  const requestFile = put('build.json', json({ ...stageRequest(input, put), reservation: stageReservation(input, put) }));
  const run = (...args) => runRepack(args);
  return { input, root, put, run, requestFile };
}

function tree(directory, prefix = '') {
  return readdirSync(directory).sort().flatMap(name => {
    const filename = path.join(directory, name);
    const info = lstatSync(filename);
    return info.isDirectory() ? tree(filename, `${prefix}${name}/`) : [[`${prefix}${name}`, info.mode & 0o7777, sha256(readFileSync(filename))]];
  });
}

test('CLI builds byte-identical Claude outputs twice and validates them', t => {
  const { root, run, requestFile } = cliFixture(t);
  for (const directory of ['first', 'second']) {
    const result = run('build', requestFile, path.join(root, directory));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).candidate.claude.version, '4.8.1+from.4.8.0');
  }
  const first = tree(path.join(root, 'first'));
  assert.deepEqual(first, tree(path.join(root, 'second')));
  assert.ok(first.some(([name]) => name === 'claude-marketplace/plugins/impeccable/hooks/hooks.json'));
  const validated = run('validate', requestFile, path.join(root, 'first'));
  assert.equal(validated.status, 0, validated.stderr);
});

test('validation rejects extra entries, links, and changed bytes inside the Claude tree', t => {
  const { input, root } = cliFixture(t);
  const output = path.join(root, 'retained');
  const loaded = input;
  writeCandidate(loaded, output);
  const pluginRoot = path.join(output, 'claude-marketplace/plugins/impeccable');
  const extra = path.join(pluginRoot, 'agents/extra.md');
  writeFileSync(extra, 'unexpected');
  assert.throws(() => validateCandidate(loaded, output), /Candidate output inventory mismatch: unexpected claude-marketplace\/plugins\/impeccable\/agents\/extra\.md/);
  unlinkSync(extra);
  symlinkSync(path.join(pluginRoot, 'hooks/hooks.json'), extra);
  assert.throws(() => validateCandidate(loaded, output), /Candidate contains links or special files/);
  unlinkSync(extra);
  const hooks = path.join(pluginRoot, 'hooks/hooks.json');
  const original = readFileSync(hooks);
  writeFileSync(hooks, original.toString().replace('"timeout": 30', '"timeout": 31'));
  assert.throws(() => validateCandidate(loaded, output), /Candidate bytes or mode mismatch: claude-marketplace\/plugins\/impeccable\/hooks\/hooks\.json/);
  writeFileSync(hooks, original);
  assert.doesNotThrow(() => validateCandidate(loaded, output));
});

test('CLI rejects missing, executable, or symlinked Claude supplemental sources', t => {
  const { root, put, run, requestFile } = cliFixture(t);
  const filename = path.join(root, 'source/plugin/hooks/hooks.json');
  const bytes = readFileSync(filename);
  const output = path.join(root, 'failed');
  const rejects = pattern => {
    const failed = run('build', requestFile, output);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, pattern);
    assert.throws(() => lstatSync(output));
  };
  unlinkSync(filename);
  rejects(/Missing pinned supplemental source: plugin\/hooks\/hooks\.json/);
  put('source/plugin/hooks/hooks.json', bytes);
  spawnSync('chmod', ['755', filename]);
  rejects(/Source-file hash or mode mismatch: plugin\/hooks\/hooks\.json/);
  unlinkSync(filename);
  symlinkSync(put('hooks-target.json', bytes), filename);
  rejects(/Supplemental source links are unsupported/);
});
