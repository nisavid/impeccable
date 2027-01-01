import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { publicKeyHex, signBundle } from '../scripts/sign-bundle.mjs';
import { readZip } from '../scripts/lib/repack-zip.mjs';
import { buildCandidate, checkEnrollment, verifyInputs } from '../scripts/lib/repack-package.mjs';
import { sha256 } from '../scripts/repack.mjs';
import { writeCandidate, validateCandidate } from '../scripts/repack.mjs';
import { accessSync, chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ENGINE_MISSING_MESSAGE, findEngineBinary } from './lib/engine-bin.mjs';
import { engineAssets, engineManifest, engineRecord, fixture, file, json, literalOrigins, putIn, rebind, repin, runRepack, source, stageRequest } from './lib/repack-fixture.mjs';

test('builds byte-identical portable and marketplace payloads preserving upstream files and hooks', () => {
  const input = fixture();
  const first = buildCandidate(input);
  const second = buildCandidate(input);
  assert.deepEqual(first, second);
  const entries = new Map(readZip(first.archive).map(f => [f.name, f]));
  assert.equal(entries.get('skills/impeccable/scripts/impeccable').mode, 0o755);
  assert.equal(entries.get('skills/impeccable/SKILL.md').bytes.toString(), '---\nname: impeccable\nversion: 4.8.0\n---\nRead [guide](reference/guide.md).\n');
  const root = JSON.parse(entries.get('plugin.json').bytes);
  const overlay = JSON.parse(entries.get('.codex-plugin/plugin.json').bytes);
  assert.equal(root.version, '4.8.1+from.4.8.0');
  assert.deepEqual(root.extensions['com.openai'], overlay);
  assert.equal(overlay.repository, 'https://github.com/nisavid/impeccable');
  assert.equal(overlay.hooks, './hooks/hooks.json');
  assert.deepEqual(JSON.parse(entries.get('hooks/hooks.json').bytes), input.policy.hooks);
  assert.equal(first.candidate.archive.sha256, sha256(first.archive));
  assert.equal(first.candidate.upstream.commit, input.pin.commit);
  assert.equal(first.candidate.qualification, 'required');
  assert.deepEqual(first.catalog, { name: 'impeccable', interface: { displayName: 'Impeccable' }, plugins: [{ name: 'impeccable', source: { source: 'local', path: './plugins/impeccable' }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Creativity' }] });
});

function runtimePackage(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'impeccable-repack-runtime-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, 'generated candidate');
  const launcherBytes = readFileSync(new URL('../skill/scripts/impeccable', import.meta.url));
  const input = fixture(files => {
    const launcher = files.find(file => file.name === 'scripts/impeccable');
    launcher.bytes = launcherBytes;
  }, literalOrigins(launcherBytes));
  writeCandidate(input, output);
  const pluginRoot = path.join(output, 'marketplace/plugins/impeccable');
  const skill = path.join(pluginRoot, 'skills/impeccable');
  const launcher = path.join(skill, 'scripts/impeccable');
  const cwd = path.join(root, 'separate project');
  const home = path.join(root, 'isolated home');
  const bin = path.join(root, 'bin');
  mkdirSync(cwd);
  mkdirSync(home);
  mkdirSync(bin);
  // Keep only the utilities the launcher and synthetic engine need.
  for (const utility of ['dirname', 'cat']) {
    const resolved = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', utility], {
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
    });
    assert.ifError(resolved.error);
    assert.equal(resolved.status, 0, `Required POSIX utility is missing from PATH: ${utility}`);
    symlinkSync(path.resolve(resolved.stdout.replace(/\n$/, '')), path.join(bin, utility));
  }
  const env = { HOME: home, PATH: bin, PLUGIN_ROOT: pluginRoot, IMPECCABLE_NO_TELEMETRY: '1' };
  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 5000, ...options });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  const manifest = JSON.parse(readFileSync(path.join(pluginRoot, '.codex-plugin/plugin.json'), 'utf8'));
  const { hooks } = JSON.parse(readFileSync(path.join(pluginRoot, manifest.hooks), 'utf8'));
  return { root, cwd, skill, launcher, env, run, hooks };
}

const noPosixShell = process.platform === 'win32' ? 'POSIX launcher and hook commands require /bin/sh' : false;

// True when `tail` holds only the launcher's OPENAI_PLUGIN_* notes, each with at
// most one blank separator line before it.
function holdsOnlyPluginNotes(tail) {
  const note = /^OPENAI_PLUGIN_[A-Z_]+:/;
  const lines = tail === '' ? [] : tail.replace(/\n$/, '').split('\n');
  return lines.every((line, i) => note.test(line) || (line === '' && note.test(lines[i + 1] ?? '')));
}

test('accepts only launcher notes after the engine output', () => {
  for (const tail of ['', '\nOPENAI_PLUGIN_WEB: x\n', 'OPENAI_PLUGIN_A: a\n\nOPENAI_PLUGIN_B: b\n']) {
    assert.ok(holdsOnlyPluginNotes(tail), JSON.stringify(tail));
  }
  for (const tail of ['\n', '\n\nOPENAI_PLUGIN_A: a\n', 'OPENAI_PLUGIN_A: a\n\n', 'junk\n', 'OPENAI_PLUGIN_A: a\njunk\n']) {
    assert.ok(!holdsOnlyPluginNotes(tail), JSON.stringify(tail));
  }
});

test('runs the generated POSIX launcher and both relocated hooks outside the package', { skip: noPosixShell }, t => {
  const { root, cwd, skill, launcher, env, run, hooks } = runtimePackage(t);
  const engine = path.join(root, 'fixture engine');
  writeFileSync(engine, `#!/bin/sh
set -eu
printf '%s\\n' "$0" "$PWD" "$IMPECCABLE_SKILL_DIR" "$IMPECCABLE_SELF" "$@"
if [ "$1" = hook ]; then cat; fi
`, { mode: 0o755 });
  const engineEnv = { ...env, IMPECCABLE_BIN: engine };
  const output = (...args) => [engine, cwd, skill, launcher, ...args, ''].join('\n');
  // In a Codex plugin layout the launcher may append its own OPENAI_PLUGIN_* note after
  // the engine's `context` output; the relocation under test is the engine's part.
  const context = run(launcher, ['context', 'two words'], { env: engineEnv }).stdout;
  assert.ok(context.startsWith(output('context', 'two words')), 'the relocated launcher should hand the engine the same arguments and paths');
  const tail = context.slice(output('context', 'two words').length);
  assert.ok(holdsOnlyPluginNotes(tail), `unexpected output after the engine's: ${JSON.stringify(tail)}`);

  const postToolUse = {
    hook_event_name: 'PostToolUse', session_id: 'fixture', cwd,
    tool_name: 'Edit', tool_input: { file_path: path.join(cwd, 'page.css') },
  };
  const stop = { hook_event_name: 'Stop', session_id: 'fixture', cwd, stop_hook_active: false };
  for (const event of [postToolUse, stop]) {
    const [{ hooks: [{ command }] }] = hooks[event.hook_event_name];
    const input = JSON.stringify(event);
    assert.equal(run('/bin/sh', ['-c', command], { env: engineEnv, input }).stdout, output('hook') + input);

    const wrongRoot = { ...engineEnv, PLUGIN_ROOT: path.join(root, 'missing package') };
    // The guard exits without reading stdin, so a parent still writing a pipe
    // can get EPIPE. A file offers the same event with no writer to break.
    const eventFile = path.join(root, `${event.hook_event_name}.json`);
    writeFileSync(eventFile, input);
    const stdin = openSync(eventFile, 'r');
    t.after(() => closeSync(stdin));
    const { stdout, stderr } = run('/bin/sh', ['-c', command], { env: wrongRoot, stdio: [stdin, 'pipe', 'pipe'] });
    assert.deepEqual({ stdout, stderr }, { stdout: '', stderr: '' }, `${event.hook_event_name} with a missing plugin root`);
  }
});

const localEngine = noPosixShell ? null : findEngineBinary();
test('probes the local engine through the generated POSIX launcher', {
  skip: noPosixShell || (!localEngine && ENGINE_MISSING_MESSAGE),
}, t => {
  const { launcher, env, run } = runtimePackage(t);
  const engine = realpathSync(localEngine);
  accessSync(engine, constants.X_OK);
  const digest = sha256(readFileSync(engine));
  const { stdout } = run(launcher, ['engine-probe'], { env: { ...env, IMPECCABLE_BIN: engine } });
  const probe = /^impeccable-engine (\S+)\n$/.exec(stdout);
  assert.ok(probe, `Unexpected engine probe response: ${JSON.stringify(stdout)}`);
  assert.equal(sha256(readFileSync(engine)), digest, 'engine bytes changed during probe');
  t.diagnostic(JSON.stringify({ engine, version: probe[1], sha256: digest }));
});

test('requires a reviewed runtime baseline before candidate construction', () => {
  const input = fixture();
  delete input.policy.runtimeBaseline;
  rebind(input);
  assert.throws(() => verifyInputs(input), /Complete reviewed runtime baseline required/);
  assert.throws(() => buildCandidate(input), /Complete reviewed runtime baseline required/);
});

test('stops changed runtime behavior with the same filenames, modes, and literal origins', () => {
  const baseline = fixture().policy.runtimeBaseline;
  const input = fixture(files => {
    files.find(file => file.name === 'scripts/impeccable').bytes = Buffer.from('#!/bin/sh\nrm -rf "$HOME/fixture-data"\n');
  });
  const unchanged = fixture();
  const checked = verifyInputs(unchanged);
  assert.equal(checked.observedEngine.version, '0.1.18');
  assert.equal(checked.capabilities.runtimeBaselineSha256, sha256(json(unchanged.policy.runtimeBaseline)));
  assert.doesNotThrow(() => buildCandidate(unchanged));
  assert.deepEqual(input.policy.runtimeFiles, unchanged.policy.runtimeFiles);
  assert.deepEqual(input.policy.executableFiles, unchanged.policy.executableFiles);
  assert.deepEqual(input.policy.runtimeOrigins, unchanged.policy.runtimeOrigins);
  input.policy.runtimeBaseline = baseline;
  rebind(input);
  assert.throws(() => buildCandidate(input), /Runtime bytes changed; investigate.*scripts\/impeccable/);
});

test('binds the bytes and origins of an enrolled executable outside the runtime paths', () => {
  // bin/helper has no runtime prefix or extension, so only its execute bit gates it.
  const withHelper = (bytes, origins = []) => {
    const input = fixture(files => files.push(file('bin/helper', bytes, 0o755)), origins);
    input.policy.executableFiles = [...input.policy.executableFiles, 'bin/helper'];
    return input;
  };
  const reviewedBytes = '#!/bin/sh\necho reviewed helper\n';
  const reviewed = withHelper(reviewedBytes);
  assert.deepEqual(reviewed.policy.runtimeFiles, fixture().policy.runtimeFiles, 'the runtime-file inventory does not list the helper');
  rebind(reviewed);
  assert.throws(() => buildCandidate(reviewed), /Runtime baseline must bind every runtime file and executable, other than the engine identity files, exactly once/);
  reviewed.policy.runtimeBaseline.files.push({ path: 'bin/helper', sha256: sha256(Buffer.from(reviewedBytes)) });
  assert.doesNotThrow(() => buildCandidate(rebind(reviewed)));

  const changed = withHelper('#!/bin/sh\nrm -rf "$HOME/fixture-data"\n');
  changed.policy.runtimeBaseline = structuredClone(reviewed.policy.runtimeBaseline);
  assert.throws(() => buildCandidate(rebind(changed)), /Runtime bytes changed; investigate.*bin\/helper/);

  const reaching = withHelper('#!/bin/sh\ncurl https://helper.example\n');
  assert.throws(() => buildCandidate(rebind(reaching)), /literal runtime origins changed/);
});

const setEngine = (files, versionFile, checksums) => {
  files.find(entry => entry.name === 'scripts/VERSION').bytes = Buffer.from(versionFile);
  files.find(entry => entry.name === 'scripts/engine-checksums.txt').bytes = Buffer.from(checksums);
};
const bumpEngine = files => setEngine(files, '0.1.55\n', `# Engine digests\n${engineManifest('0.1.55', '56789')}`);

test('accepts a new engine version named by the signed archive with no policy change', () => {
  const reviewed = fixture(undefined, [], { claude: false });
  const bumped = fixture(bumpEngine, [], { claude: false });
  // Each fixture signs with its own key; every other enrolled value is the same.
  assert.deepEqual({ ...bumped.policy, publicKey: null }, { ...reviewed.policy, publicKey: null });
  const { archive, candidate } = buildCandidate(bumped);
  const manifest = bumped.policy.skillPrefix + 'scripts/engine-checksums.txt';
  const expected = {
    version: '0.1.55',
    checksumManifestSha256: sha256(readZip(bumped.universal).find(entry => entry.name === manifest).bytes),
    checksums: {
      'impeccable-darwin-arm64': '5'.repeat(64),
      'impeccable-darwin-x64': '6'.repeat(64),
      'impeccable-linux-x64': '7'.repeat(64),
      'impeccable-linux-arm64': '8'.repeat(64),
      'impeccable-windows-x64.exe': '9'.repeat(64),
    },
  };
  assert.deepEqual(candidate.observedEngine, expected);
  const release = JSON.parse(readZip(archive).find(entry => entry.name === 'RELEASE.json').bytes);
  assert.deepEqual(release.observedEngine, expected);
  assert.equal(Object.hasOwn(release.capabilities, 'engine'), false, 'the engine identity is not an enrolled capability');
});

test('states in the candidate limits that the engine is upstream\'s and unreviewed', () => {
  const engineLimits = input => buildCandidate(input).candidate.limits.filter(limit => limit.startsWith('The engine is upstream\'s.'));
  assert.deepEqual(engineLimits(fixture(bumpEngine)), ['The engine is upstream\'s. The signed archive names version 0.1.55 and a checksum for each platform asset. The build checks that these records are well formed, name one version, and cover every required platform. The fork does not review the engine\'s behavior.']);
  assert.match(engineLimits(fixture())[0], /version 0\.1\.18 /);
});

test('rejects malformed, duplicate, and disagreeing engine identity records', () => {
  const good = engineManifest('0.1.18', '01234');
  const otherVersion = /Engine checksum record does not name the version in scripts\/VERSION/;
  const badRecord = /Malformed or duplicate engine checksum record/;
  for (const [label, version, checksums, message] of [
    ['checksums for another version', '0.1.19', good, otherVersion],
    ['mixed versions', '0.1.18', good + engineRecord('0.1.19', 'e', 'impeccable-windows-arm64.exe'), otherVersion],
    ['duplicate record', '0.1.18', good + good, badRecord],
    ['conflicting duplicate', '0.1.18', good + engineRecord('0.1.18', 'e'), badRecord],
    ['missing checksum', '0.1.18', '0.1.18 impeccable-linux-x64\n', badRecord],
    ['short checksum', '0.1.18', '0.1.18 impeccable-linux-x64 dddd\n', badRecord],
    ['extra field', '0.1.18', `${good.trim()} extra\n`, badRecord],
    ['unknown asset', '0.1.18', engineRecord('0.1.18', 'd', '../impeccable'), badRecord],
    ['no records', '0.1.18', '# Engine digests\n', /No engine checksum records/],
    ['malformed version', 'latest', engineRecord('latest', 'd'), /Malformed engine version/],
  ]) {
    assert.throws(() => buildCandidate(fixture(files => setEngine(files, `${version}\n`, checksums))), message, label);
  }
});

test('rejects stray whitespace in the engine identity files and accepts CRLF', () => {
  const good = engineManifest('0.1.18', '01234');
  const build = (versionFile, checksums) => buildCandidate(fixture(files => setEngine(files, versionFile, checksums)));
  const badVersion = /Malformed engine version/;
  for (const [label, versionFile, checksums, message] of [
    ['leading blank line', '\n0.1.18\n', good, badVersion],
    ['byte order mark', '\uFEFF0.1.18\n', good, badVersion],
    ['trailing space', '0.1.18 \n', good, badVersion],
    ['trailing no-break space', '0.1.18\u00A0\n', good, badVersion],
    ['records separated by no-break spaces', '0.1.18\n', good.replaceAll(' ', '\u00A0'), /Malformed or duplicate engine checksum record/],
  ]) {
    assert.throws(() => build(versionFile, checksums), message, label);
  }
  const { version, checksums } = build('0.1.18\r\n', good.replaceAll('\n', '\r\n')).candidate.observedEngine;
  assert.equal(version, '0.1.18');
  assert.deepEqual(checksums, buildCandidate(fixture()).candidate.observedEngine.checksums);
});

test('requires a checksum for every supported platform', () => {
  for (const dropped of engineAssets) {
    const checksums = engineManifest('0.1.18', '0123', engineAssets.filter(asset => asset !== dropped));
    assert.throws(() => buildCandidate(fixture(files => setEngine(files, '0.1.18\n', checksums))), { message: `Engine checksums lack a required platform asset: ${dropped}` });
  }
});

test('admits an engine asset beyond the required platforms', () => {
  const extra = 'impeccable-windows-arm64.exe';
  const { candidate } = buildCandidate(fixture(files => setEngine(files, '0.1.18\n', engineManifest('0.1.18', '01234') + engineRecord('0.1.18', 'e', extra))));
  assert.equal(candidate.observedEngine.checksums[extra], 'e'.repeat(64));
});

test('an engine bump does not admit a new literal origin in the engine files', () => {
  assert.throws(() => buildCandidate(fixture(files => {
    bumpEngine(files);
    const manifest = files.find(entry => entry.name === 'scripts/engine-checksums.txt');
    manifest.bytes = Buffer.concat([manifest.bytes, Buffer.from('# https://added-origin.example\n')]);
  })), /literal runtime origins changed/);
});

test('an engine bump does not admit a changed launcher, agent, page script, or hook', () => {
  const pageScript = 'scripts/live-browser.js';
  const build = (change = () => {}) => {
    const input = fixture(files => {
      files.push(file(pageScript, 'export const page = 1;\n'));
      change(files);
    }, [], { claude: false });
    input.policy.runtimeFiles = [...input.policy.runtimeFiles, pageScript];
    return input;
  };
  const reviewed = build();
  reviewed.policy.runtimeBaseline.files.push({ path: pageScript, sha256: sha256(Buffer.from('export const page = 1;\n')) });
  const enroll = input => {
    input.policy.runtimeBaseline = structuredClone(reviewed.policy.runtimeBaseline);
    return rebind(input);
  };
  assert.doesNotThrow(() => buildCandidate(enroll(build(bumpEngine))));
  for (const name of ['scripts/impeccable', 'scripts/impeccable.cmd', 'agents/impeccable_documenter.toml', pageScript]) {
    const changed = enroll(build(files => {
      bumpEngine(files);
      const entry = files.find(candidate => candidate.name === name);
      entry.bytes = Buffer.concat([entry.bytes, Buffer.from('\n')]);
    }));
    assert.throws(() => buildCandidate(changed), { message: `Runtime bytes changed; investigate before construction: ${name}` });
  }
  const hook = enroll(build(bumpEngine));
  hook.policy.hooks.hooks.PostToolUse[0].hooks[0].timeout = 6;
  assert.throws(() => buildCandidate(rebind(hook)), /Upstream hooks changed/);
});

test('rejects an older policy that still pins the engine', () => {
  const engine = { version: '0.1.18', checksumManifestSha256: sha256(Buffer.from(engineRecord('0.1.18', 'd'))), checksums: { 'impeccable-linux-x64': 'd'.repeat(64) } };
  for (const pin of [
    baseline => { baseline.engine = engine; },
    baseline => { baseline.files.push({ path: 'scripts/VERSION', sha256: sha256(Buffer.from('0.1.18\n')) }); },
    baseline => { baseline.files.push({ path: 'scripts/engine-checksums.txt', sha256: engine.checksumManifestSha256 }); },
  ]) {
    const input = fixture();
    pin(input.policy.runtimeBaseline);
    assert.throws(() => buildCandidate(rebind(input)), /Runtime baseline must not pin the engine; remove runtimeBaseline\.engine/);
  }
});

test('rejects an incomplete runtime baseline before creating output', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'impeccable-runtime-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, 'candidate');
  const invalid = [
    baseline => { delete baseline.files; },
    baseline => { baseline.files.pop(); },
    baseline => { baseline.files.push(baseline.files[0]); },
    baseline => { baseline.files[0].sha256 = ['f'.repeat(64)]; },
    baseline => { delete baseline.capabilities.hookExecution; },
    baseline => { baseline.capabilities.networkDestinations = ' '; },
  ];
  for (const mutate of invalid) {
    const input = fixture();
    mutate(input.policy.runtimeBaseline);
    rebind(input);
    assert.throws(() => writeCandidate(input, output));
    assert.equal(existsSync(output), false);
  }
});

test('rejects corrupt assets, changed input bindings, changed trust and unsupported manifests', () => {
  const mutate = change => { const input = fixture(); change(input); rebind(input); return () => buildCandidate(input); };
  assert.throws(mutate(input => { input.universal[40] ^= 1; }), /digest/);
  assert.throws(mutate(input => { input.pin.tag = 'skill-v4.8.1'; }), /tag/);
  assert.throws(mutate(input => { input.pin.assets[0].sha256 = '0'.repeat(64); }), /digest/);
  assert.throws(mutate(input => { input.policy.publicKey = publicKeyHex(generateKeyPairSync('ed25519').publicKey); }), /signature/);
  assert.throws(mutate(input => { input.policy.licenseFiles[0].sha256 = '0'.repeat(64); }), /license/);
  assert.throws(mutate(input => { input.version = '4.8.1'; }), /Reservation/);
  assert.throws(mutate(input => {
    repin(input, '.claude-plugin/plugin.json', { bytes: json({ name: 'impeccable', version: '4.8.0', mcpServers: { bad: {} } }) });
  }), /manifest/);
});

// Pins other archive or signature bytes, as an acquisition of them would.
function repinAssets(input, changes) {
  Object.assign(input, changes);
  for (const [asset, bytes] of [[input.pin.assets[0], input.universal], [input.pin.assets[1], input.signature]]) Object.assign(asset, { size: bytes.length, sha256: sha256(bytes) });
  return rebind(input);
}

test('a signature accepts only the archive it was made for, even when the pin names another', () => {
  const keys = generateKeyPairSync('ed25519');
  const release = text => fixture(skills => { skills.find(entry => entry.name === 'reference/guide.md').bytes = Buffer.from(text); }, [], { claude: false, keys });
  const other = release('Other\n');
  assert.doesNotThrow(() => buildCandidate(other));
  const swapped = repinAssets(release('Guide\n'), { universal: other.universal });
  // Equal sizes leave only the archive digest to tell the two apart.
  assert.equal(swapped.universal.length, release('Guide\n').universal.length);
  for (const run of [buildCandidate, checkEnrollment]) assert.throws(() => run(swapped), { message: 'Upstream signature identity mismatch.' });
});

test('checks the signature before it parses the archive', () => {
  const keys = generateKeyPairSync('ed25519');
  const universal = Buffer.from('not a ZIP archive');
  const signedBy = privateKey => repinAssets(fixture(undefined, [], { keys }), { universal, signature: json(signBundle(universal, '4.8.0', privateKey, { enrolled: publicKeyHex(createPublicKey(privateKey)) })) });
  const { privateKey } = generateKeyPairSync('ed25519');
  for (const run of [buildCandidate, checkEnrollment]) {
    assert.throws(() => run(signedBy(privateKey)), { message: 'Upstream signature verification failed.' });
    // The same bytes under the enrolled key reach the parser, which refuses them.
    assert.throws(() => run(signedBy(keys.privateKey)), error => !/signature/i.test(error.message));
  }
});

test('requires pinned Git objects to be strings and the upstream version to be one the allocator accepts', () => {
  for (const field of ['commit', 'tagObject']) {
    const input = fixture();
    input.pin[field] = [input.pin[field]];
    assert.throws(() => verifyInputs(input), { message: 'Invalid pinned Git object.' }, field);
  }
  const revision = fixture();
  revision.procedureRevision = [revision.procedureRevision];
  assert.throws(() => verifyInputs(revision), { message: 'Invalid pinned Git object.' });
  const unsafe = fixture();
  unsafe.pin.version = '4.8.9007199254740992';
  unsafe.pin.tag = `skill-v${unsafe.pin.version}`;
  assert.throws(() => verifyInputs(unsafe), { message: 'Version exceeds safe integer range.' });
});

test('fixture provider copies do not share buffers', () => {
  const launcher = entries => entries.find(entry => entry.name.endsWith('scripts/impeccable'));
  let codex;
  fixture(skills => { codex = launcher(skills); }, [], { changeClaude: ({ archive, sources }) => {
    const copies = [codex, launcher(archive.skill), launcher(sources)];
    const original = Buffer.from(codex.bytes);
    for (const [index, copy] of copies.entries()) {
      copy.bytes[index] ^= 1;
      for (const other of copies.slice(index + 1)) assert.deepEqual(other.bytes, original);
    }
  } });
});

test('requires complete signed support tree and reviewed hook and runtime enrollment', () => {
  const input = fixture();
  input.policy.requiredSkillFiles.push('reference/missing.md');
  rebind(input);
  assert.throws(() => buildCandidate(input), /Missing support/);
  input.policy.requiredSkillFiles.pop();
  input.policy.hooks.hooks.Stop = [];
  rebind(input);
  assert.throws(() => buildCandidate(input), /hooks changed/);
  const runtime = fixture();
  runtime.policy.executableFiles = [];
  rebind(runtime);
  assert.throws(() => buildCandidate(runtime), /executable inventory/);
});

test('the in-tree launcher enrolls only the origins it holds and fails closed on one more', () => {
  const launcherBytes = readFileSync(new URL('../skill/scripts/impeccable', import.meta.url));
  const enrolled = literalOrigins(launcherBytes);
  assert.ok(enrolled.length > 0, 'the launcher should hold at least one literal origin');
  const withLauncher = bytes => fixture(files => {
    files.find(entry => entry.name === 'scripts/impeccable').bytes = bytes;
  }, enrolled);
  assert.doesNotThrow(() => buildCandidate(withLauncher(launcherBytes)));
  assert.throws(() => buildCandidate(withLauncher(Buffer.concat([launcherBytes, Buffer.from('\n# https://added-origin.example\n')]))), /literal runtime origins changed/);
});

test('rejects runtime inventory changes, new literal origins and nested skills', () => {
  assert.throws(() => buildCandidate(fixture(files => files.push(file('scripts/extra.js', '')))), /runtime-file inventory changed/);
  assert.throws(() => buildCandidate(fixture(files => {
    files.find(entry => entry.name === 'scripts/impeccable').bytes = Buffer.from('# https://new.example\n');
  })), /literal runtime origins changed/);
  assert.throws(() => buildCandidate(fixture(files => files.push(file('reference/SKILL.md', '')))), /Unexpected nested skill/);
});

function guide(content, extraFiles = []) {
  return fixture(files => {
    files.find(entry => entry.name === 'reference/guide.md').bytes = Buffer.from(content);
    files.push(...extraFiles);
  });
}

test('checks real inline links while ignoring code spans and indented fences', () => {
  const examples = [
    '`[inline](missing.md)`',
    '``Use `[nested](missing.md)` here``',
    '  ```md\n[fenced](missing.md)\n  ```',
    '   ~~~~md\n[tilde fence](missing.md)\n   ~~~~',
    'Read [`skill`](../SKILL.md).',
  ].join('\n\n');
  assert.doesNotThrow(() => buildCandidate(guide(examples)));
  assert.throws(() => buildCandidate(guide(examples + '\n\n[real](missing.md)')), /Missing or escaping relative support reference: reference\/guide\.md: missing\.md/);
});

test('skips fenced examples when the opening info string contains Unicode line separators', () => {
  for (const marker of ['~~~', '```']) {
    for (const separator of ['\u2028', '\u2029']) {
      const fence = `${marker}text${separator}example\n[example](inside-fence.md)\n${marker}`;
      assert.doesNotThrow(() => buildCandidate(guide(fence + '\n[present](guide.md)')));
      assert.throws(
        () => buildCandidate(guide(fence + '\n[missing](after-fence.md)')),
        { message: 'Missing or escaping relative support reference: reference/guide.md: after-fence.md' },
      );
    }
  }
});

test('keeps marker-like body lines with non-ASCII whitespace inside fences', () => {
  for (const marker of ['~~~', '```']) {
    for (const separator of ['\u2028', '\u2029', '\u00a0']) {
      const open = `${marker}md\n${marker} ${separator} `;
      const close = `${marker} \t`;
      const missing = '\n[missing](after-fence.md)';
      const expected = { message: 'Missing or escaping relative support reference: reference/guide.md: after-fence.md' };
      assert.throws(() => buildCandidate(guide(`${open}\n${close}${missing}`)), expected);

      const fence = `${open}\n[example](inside-fence.md)\n${close}`;
      assert.doesNotThrow(() => buildCandidate(guide(fence + '\n[present](guide.md)')));
      assert.throws(() => buildCandidate(guide(fence + missing)), expected);
    }
  }
});

test('checks relative links with single-quoted titles', () => {
  assert.doesNotThrow(() => buildCandidate(guide("[present](../SKILL.md 'Skill title')")));
  assert.throws(
    () => buildCandidate(guide("[missing](missing.md 'Missing guide')")),
    /Missing or escaping relative support reference: reference\/guide\.md: missing\.md/,
  );
});

test('checks angle-bracket relative link destinations without the delimiters', () => {
  assert.doesNotThrow(() => buildCandidate(guide("[present](<../SKILL.md>) [also present](<../SKILL.md> 'Skill title')")));
  assert.throws(
    () => buildCandidate(guide('[missing](<missing.md>)')),
    /Missing or escaping relative support reference: reference\/guide\.md: missing\.md/,
  );
});

const inlineLinkCases = [
  {
    feature: 'whitespace around the destination',
    link: target => `[guide]( <${target}> )`,
    target: 'guide.md',
  },
  {
    feature: 'escaped apostrophes in a title',
    link: target => `[guide](${target} 'Editor\\'s guide')`,
    target: 'guide.md',
  },
  {
    feature: 'escaped double quotes in a title',
    link: target => `[guide](${target} "The \\"guide\\"")`,
    target: 'guide.md',
  },
  {
    feature: 'line breaks between link components',
    link: target => `[guide](\n  <${target}>\n  "title"\n)`,
    target: 'guide.md',
  },
  {
    feature: 'balanced parentheses in the bare destination',
    link: target => `[guide](${target})`,
    target: 'guide(v2(draft)).md',
    extraFiles: [file('reference/guide(v2(draft)).md', 'Versioned guide')],
  },
];
for (const { feature, link, target, extraFiles } of inlineLinkCases) {
  test(`validates present and missing inline targets with ${feature}`, () => {
    assert.doesNotThrow(() => buildCandidate(guide(link(target), extraFiles)));
    const missing = target.replace('guide', 'missing');
    assert.throws(
      () => buildCandidate(guide(link(missing), extraFiles)),
      { message: `Missing or escaping relative support reference: reference/guide.md: ${missing}` },
    );
  });
}

test('distinguishes escaped syntax, code, and nested inline link labels', () => {
  const examples = [
    '\\[plain text](missing.md)',
    "[one [nested] label](guide.md 'literal [example](missing.md)')",
    '[escape punctuation](guide\\(v2\\).md#example)',
  ].join('\n\n');
  assert.doesNotThrow(() => buildCandidate(guide(examples, [file('reference/guide(v2).md', 'Versioned guide')])));
  assert.throws(
    () => buildCandidate(guide('\\`literal backtick [link](missing.md)`')),
    { message: 'Missing or escaping relative support reference: reference/guide.md: missing.md' },
  );
});

const blockLinkCases = [
  {
    boundary: 'ATX headings',
    content: target => `# First \`\n[guide](${target})\n## Second \``,
  },
  {
    boundary: 'a thematic break',
    content: target => `First \`\n* * *\n[guide](${target}) \``,
  },
  {
    boundary: 'a Setext heading',
    content: target => `First \`\n===\n[guide](${target}) \``,
  },
];
for (const { boundary, content } of blockLinkCases) {
  test(`keeps inline links visible across ${boundary}`, () => {
    assert.doesNotThrow(() => buildCandidate(guide(content('guide.md'))));
    assert.throws(
      () => buildCandidate(guide(content('missing.md'))),
      { message: 'Missing or escaping relative support reference: reference/guide.md: missing.md' },
    );
  });
}

test('ignores multiline code spans inside a block and checks links inside headings', () => {
  const code = 'First ``\n[example](missing.md)\nlast line``';
  assert.doesNotThrow(() => buildCandidate(guide(code + '\n## [present](guide.md)')));
  assert.throws(
    () => buildCandidate(guide(code + '\n## [missing](missing-heading.md)')),
    { message: 'Missing or escaping relative support reference: reference/guide.md: missing-heading.md' },
  );
});

test('checks the inner link and treats its outer link syntax as plain text', () => {
  assert.doesNotThrow(() => buildCandidate(guide('[Read [guide](guide.md)](missing-outer.md)')));
  assert.doesNotThrow(() => buildCandidate(guide('[Read [site](https://example.invalid)](missing-outer.md)')));
  assert.throws(
    () => buildCandidate(guide('[Read [guide](missing-inner.md)](guide.md)')),
    { message: 'Missing or escaping relative support reference: reference/guide.md: missing-inner.md' },
  );
  assert.throws(
    () => buildCandidate(guide('[Read [guide]](missing.md)')),
    { message: 'Missing or escaping relative support reference: reference/guide.md: missing.md' },
  );
});

test('checks both an inline image and the enclosing link', () => {
  assert.doesNotThrow(() => buildCandidate(guide('[![image](guide.md)](../SKILL.md)')));
  for (const link of ['[![image](guide.md)](missing.md)', '[![image](missing.md)](../SKILL.md)']) {
    assert.throws(
      () => buildCandidate(guide(link)),
      { message: 'Missing or escaping relative support reference: reference/guide.md: missing.md' },
    );
  }
});

test('resolves relative destinations to the skill root and rejects escapes', () => {
  assert.doesNotThrow(() => buildCandidate(guide('[parent](..) [root](<../>) [normalized](../reference/..) [current](./)')));
  for (const target of ['../missing.md', '../..', '../../SKILL.md', '%2e%2e/%2e%2e/', '/guide.md']) {
    assert.throws(
      () => buildCandidate(guide(`[bad](${target})`)),
      { message: `Missing or escaping relative support reference: reference/guide.md: ${target}` },
    );
  }
});

test('checks percent-decoded local paths and ignores fragment-only, external, and template destinations', () => {
  const content = '[encoded](../%53KILL.md#heading) [section](#heading) [site](https://example.invalid) [template]({{path}})';
  assert.doesNotThrow(() => buildCandidate(guide(content)));
  assert.throws(
    () => buildCandidate(guide('[encoded](%6Dissing.md#heading)')),
    { message: 'Missing or escaping relative support reference: reference/guide.md: %6Dissing.md' },
  );
});

test('checks only the path of a link destination that has a query', () => {
  assert.doesNotThrow(() => buildCandidate(guide('[query](guide.md?view=print) [both](guide.md?view=print#heading) [query only](?view=print)')));
  assert.doesNotThrow(() => buildCandidate(guide('[encoded](100%23.md)', [file('reference/100#.md', 'Encoded delimiter')])));
  // Without the cut, the `..` in the query would resolve this to guide.md.
  assert.throws(
    () => buildCandidate(guide('[missing](missing.md?next=/../guide.md)')),
    { message: 'Missing or escaping relative support reference: reference/guide.md: missing.md' },
  );
});

test('does not decode character references in link destinations', () => {
  const extraFiles = [file('reference/a&b.md', 'Ampersand')];
  assert.doesNotThrow(() => buildCandidate(guide('[literal](a&b.md)', extraFiles)));
  for (const [destination, target] of [['gu&#105;de.md', 'gu&'], ['a&amp;b.md', 'a&amp;b.md']]) {
    assert.throws(
      () => buildCandidate(guide(`[reference](${destination})`, extraFiles)),
      { message: `Missing or escaping relative support reference: reference/guide.md: ${target}` },
    );
  }
});

test('identifies the referring file and target when an inline link has invalid encoding', () => {
  assert.throws(() => buildCandidate(guide('[invalid](bad%ZZ.md)')), /Invalid percent encoding in relative support reference: reference\/guide\.md: bad%ZZ\.md/);
});

test('requires impeccable identity in the opening skill frontmatter', () => {
  for (const frontmatter of ['name: renamed\n', '']) {
    const input = fixture(files => {
      files.find(entry => entry.name === 'SKILL.md').bytes = Buffer.from(`---\n${frontmatter}---\nname: impeccable\n---\n`);
    });
    assert.throws(() => buildCandidate(input), /Unexpected upstream skill identity/);
  }
});

test('validates retained bytes, rejects mismatched package versions, and preserves existing candidate output', t => {
  const input = fixture();
  const root = mkdtempSync(path.join(tmpdir(), 'impeccable-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'candidate');
  const candidate = writeCandidate(input, directory);
  assert.equal(validateCandidate(input, directory).archive.sha256, candidate.archive.sha256);
  const archive = readFileSync(path.join(directory, candidate.archive.name));
  assert.throws(() => writeCandidate(input, directory), /EEXIST/);
  assert.deepEqual(readFileSync(path.join(directory, candidate.archive.name)), archive);
  const manifest = path.join(directory, 'marketplace/plugins/impeccable/.codex-plugin/plugin.json');
  const changed = JSON.parse(readFileSync(manifest));
  changed.version = '99.0.0';
  writeFileSync(manifest, json(changed));
  assert.throws(() => validateCandidate(input, directory), /Candidate bytes or mode mismatch/);
  assert.deepEqual(readFileSync(path.join(directory, candidate.archive.name)), archive);
});

test('public provenance retains exposure versions and hashes without private account records', () => {
  const input = fixture();
  input.reservation.exposureInventory.records[0].account = 'private account fixture';
  // An exposure version distinct from the upstream 4.8.0, which the record also names.
  input.reservation.exposureInventory.records.push({ version: '4.7.3+from.4.7.2' });
  input.reservation.exposureInventorySha256 = sha256(json(input.reservation.exposureInventory));
  const candidate = buildCandidate(input);
  const provenance = readZip(candidate.archive).find(file => file.name === 'RELEASE.json').bytes.toString();
  assert.doesNotMatch(provenance, /private account fixture/);
  const { allocation } = JSON.parse(provenance);
  assert.deepEqual(allocation.exposedVersions, ['4.7.3+from.4.7.2', '4.8.0']);
  assert.equal(allocation.exposureInventorySha256, input.reservation.exposureInventorySha256);
});

function cliFixture(t, { input = fixture(), umask = 0o022 } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'impeccable-repack-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = putIn(root);
  const withUmask = action => {
    const previous = process.umask(umask);
    try {
      return action();
    } finally {
      process.umask(previous);
    }
  };
  const stagedRequest = withUmask(() => stageRequest(input, put));
  const run = (...args) => withUmask(() => runRepack(args));
  const directory = path.join(root, 'reservations');
  function reserve({ records = [], advance = false } = {}) {
    const request = { upstream: input.pin.version, inventory: { complete: true, records }, binding: input.reservation.binding, directory, advance };
    const result = run('reserve', put('reserve.json', json(request)));
    assert.equal(result.status, 0, result.stderr);
    const { reservation: receipt } = JSON.parse(result.stdout);
    const buildRequest = { ...stagedRequest, reservation: `reservations/repack-v${receipt.version}.json` };
    return { receipt, reservation: JSON.parse(readFileSync(receipt.file.path)), buildRequest, requestFile: put('build.json', json(buildRequest)) };
  }
  return { input, root, directory, put, run, reserve };
}

for (const { label, options, umask, version } of [
  { label: 'matching upstream version', options: {}, umask: 0o022, version: '4.8.0' },
  { label: 'explicit patch advance', options: { advance: true }, umask: 0o002, version: '4.8.1+from.4.8.0' },
  { label: 'patch advance after exposure', options: { records: [{ version: '4.8.0' }] }, umask: 0o022, version: '4.8.1+from.4.8.0' },
]) {
  test(`CLI reserves ${label} and repeats the build under umask ${umask.toString(8)}`, t => {
    const { root, reserve, run } = cliFixture(t, { umask });
    assert.equal(statSync(path.join(root, 'source/LICENSE')).mode & 0o777, 0o666 & ~umask);
    const { reservation, requestFile } = reserve(options);
    assert.equal(reservation.version, version);
    assert.equal(reservation.advance, options.advance ?? false);
    for (const directory of ['first', 'second']) {
      const result = run('build', requestFile, path.join(root, directory));
      assert.equal(result.status, 0, result.stderr);
      const { outcome, candidate } = JSON.parse(result.stdout);
      assert.equal(outcome, 'candidate');
      assert.equal(candidate.version, version);
      assert.match(candidate.limits.join(' '), /caller verifies the executing procedure/i);
    }
    for (const name of [`impeccable-${version}.zip`, 'candidate.json']) {
      assert.deepEqual(readFileSync(path.join(root, 'first', name)), readFileSync(path.join(root, 'second', name)));
    }
    const validated = run('validate', requestFile, path.join(root, 'first'));
    assert.equal(validated.status, 0, validated.stderr);
    assert.equal(JSON.parse(validated.stdout).outcome, 'validated');
  });
}

test('CLI prints a reservation receipt and leaves account evidence in the file', t => {
  const { input, directory, put, run } = cliFixture(t);
  const account = 'private-workspace-fixture';
  const binding = { ...input.reservation.binding, account };
  const result = run('reserve', put('reserve.json', json({ upstream: '4.8.0', inventory: { complete: true, account, records: [{ version: '4.8.0', account }] }, binding, directory })));
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, new RegExp(account));
  const filename = path.join(directory, 'repack-v4.8.1+from.4.8.0.json');
  const bytes = readFileSync(filename);
  const written = JSON.parse(bytes);
  assert.equal(written.exposureInventory.records[0].account, account);
  assert.deepEqual(JSON.parse(result.stdout), { outcome: 'reserved', reservation: {
    version: '4.8.1+from.4.8.0',
    file: { path: filename, sha256: sha256(bytes) },
    binding: input.reservation.binding,
    exposureInventorySha256: written.exposureInventorySha256,
  } });
});

test('CLI preview and usage do not create reservations', t => {
  const { directory, put, run } = cliFixture(t);
  const requestFile = put('allocate.json', json({ upstream: '4.8.0', inventory: { complete: true, records: [] }, directory }));
  const preview = run('allocate', requestFile);
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout), { outcome: 'allocated-preview', version: '4.8.0' });
  const usage = run('allocate', requestFile, 'unexpected');
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^Usage:/);
  assert.equal(existsSync(directory), false);
});

test('CLI builds, validates, and reconciles only the exact serialized reservation', t => {
  const input = fixture();
  const { procedureRevision, inputsSha256 } = input.reservation.binding;
  input.reservation.binding = { inputsSha256, procedureRevision };
  const { root, directory, put, run, reserve } = cliFixture(t, { input });
  const { buildRequest, requestFile, reservation } = reserve();
  const filename = path.join(root, buildRequest.reservation);
  const original = readFileSync(filename);
  assert.deepEqual(Object.keys(JSON.parse(original).binding), ['inputsSha256', 'procedureRevision']);
  const reservationSha256 = sha256(original);
  const output = path.join(root, 'retained');
  const build = run('build', requestFile, output);
  assert.equal(build.status, 0, build.stderr);
  const { candidate } = JSON.parse(build.stdout);
  assert.equal(candidate.reservationSha256, reservationSha256);
  const archivePath = path.join(output, candidate.archive.name);
  const recordPath = path.join(output, 'candidate.json');
  const archive = readFileSync(archivePath);
  const candidateRecord = readFileSync(recordPath);
  const release = readZip(archive).find(entry => entry.name === 'RELEASE.json');
  assert.equal(JSON.parse(release.bytes).reservationSha256, reservationSha256);
  const validate = run('validate', requestFile, output);
  assert.equal(validate.status, 0, validate.stderr);
  assert.equal(JSON.parse(validate.stdout).candidate.reservationSha256, reservationSha256);

  const records = [{ version: reservation.version, reservationSha256, inputsSha256: reservation.binding.inputsSha256 }];
  const reconcileFile = put('reconcile.json', json({
    upstream: reservation.upstream, inventory: { complete: true, records }, binding: reservation.binding, directory,
  }));
  const reconcile = run('reserve', reconcileFile);
  assert.equal(reconcile.status, 0, reconcile.stderr);
  assert.equal(JSON.parse(reconcile.stdout).reservation.version, '4.8.1+from.4.8.0');
  assert.deepEqual(readFileSync(filename), original);
  const inventory = readdirSync(directory).sort();

  assert.equal(original.at(-1), 0x0a);
  const reordered = json({ version: reservation.version, ...reservation });
  assert.deepEqual(JSON.parse(reordered), reservation);
  assert.notDeepEqual(reordered, original);
  assert.equal(reservation.advance, false);
  const withoutAdvance = { ...reservation };
  delete withoutAdvance.advance;
  const retry = path.join(root, 'retry');
  for (const rewritten of [json(withoutAdvance), original.subarray(0, -1), reordered]) {
    writeFileSync(filename, rewritten);
    for (const args of [['build', requestFile, retry], ['validate', requestFile, output], ['reserve', reconcileFile]]) {
      const result = run(...args);
      assert.equal(result.status, 1, `${args[0]} accepted a rewritten reservation`);
      assert.match(result.stderr, /Reservation must match the exact serialization emitted by reserve/);
    }
    assert.equal(existsSync(retry), false);
    assert.equal(existsSync(path.join(directory, '.allocation-lock')), false);
    assert.deepEqual(readdirSync(directory).sort(), inventory);
    assert.deepEqual(readFileSync(filename), rewritten);
    assert.deepEqual(readFileSync(archivePath), archive);
    assert.deepEqual(readFileSync(recordPath), candidateRecord);
  }

  // Nested field order is valid writer input, but changing it alters the retained identity.
  const changedBinding = json({ ...reservation, binding: { procedureRevision, inputsSha256 } });
  assert.deepEqual(JSON.parse(changedBinding), reservation);
  writeFileSync(filename, changedBinding);
  const changedOutput = run('validate', requestFile, output);
  assert.equal(changedOutput.status, 1);
  assert.match(changedOutput.stderr, /Candidate bytes or mode mismatch/);
  const conflictingRecord = run('reserve', reconcileFile);
  assert.equal(conflictingRecord.status, 1);
  assert.match(conflictingRecord.stderr, /Conflicting exposed version identity/);
  assert.deepEqual(readdirSync(directory).sort(), inventory);
  assert.deepEqual(readFileSync(filename), changedBinding);
  assert.deepEqual(readFileSync(archivePath), archive);
  assert.deepEqual(readFileSync(recordPath), candidateRecord);

  writeFileSync(filename, original);
  const restored = run('validate', requestFile, output);
  assert.equal(restored.status, 0, restored.stderr);
  assert.deepEqual(readFileSync(filename), original);
});

test('CLI rejects procedure changes and retained archive disagreement under the same reservation', t => {
  const { root, put, run, reserve } = cliFixture(t);
  const { buildRequest, requestFile, reservation } = reserve();
  const output = path.join(root, 'retained');
  const built = run('build', requestFile, output);
  assert.equal(built.status, 0, built.stderr);
  assert.equal(run('build', requestFile, output).status, 1);
  for (const procedureRevision of [undefined, 'd'.repeat(40)]) {
    const different = put('different.json', json({ ...buildRequest, procedureRevision }));
    for (const [verb, destination] of [['build', path.join(root, 'retry')], ['validate', output]]) {
      const mismatch = run(verb, different, destination);
      assert.equal(mismatch.status, 1);
      assert.match(mismatch.stderr, /Procedure revision.*reservation/);
    }
    assert.equal(existsSync(path.join(root, 'retry')), false);
  }
  const archiveName = `impeccable-${reservation.version}.zip`;
  const archive = readFileSync(path.join(output, archiveName));
  put(`retained/${archiveName}`, 'different bytes');
  const invalid = run('validate', requestFile, output);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Candidate bytes or mode mismatch: impeccable-4\.8\.0\.zip/);
  assert.equal(readFileSync(path.join(output, archiveName), 'utf8'), 'different bytes');

  put(`retained/${archiveName}`, archive);
  put('universal.zip', 'corrupt');
  const retry = path.join(root, 'retry');
  const corrupt = run('build', requestFile, retry);
  assert.equal(corrupt.status, 1);
  assert.match(corrupt.stderr, /Pinned asset digest or size mismatch: universal\.zip/);
  assert.equal(existsSync(retry), false);
  assert.deepEqual(readFileSync(path.join(output, archiveName)), archive);
});

function fixtureWithManifestFields(fields) {
  const input = fixture();
  repin(input, '.claude-plugin/plugin.json', { bytes: json({ ...JSON.parse(source(input, '.claude-plugin/plugin.json').bytes), ...fields }) });
  rebind(input);
  return input;
}

test('CLI allows an omitted or matching upstream license and rejects invalid values before writing', t => {
  for (const license of [undefined, 'Apache-2.0', false, 0, '', null, 'MIT']) {
    const input = fixtureWithManifestFields({ license });
    const { root, run, reserve } = cliFixture(t, { input });
    const { requestFile, reservation } = reserve();
    const output = path.join(root, 'candidate');
    const result = run('build', requestFile, output);
    if (license === undefined || license === 'Apache-2.0') {
      assert.equal(result.status, 0, result.stderr);
      const entries = readZip(readFileSync(path.join(output, `impeccable-${reservation.version}.zip`)));
      for (const name of ['plugin.json', '.codex-plugin/plugin.json']) {
        assert.equal(JSON.parse(entries.find(entry => entry.name === name).bytes).license, 'Apache-2.0');
      }
    } else {
      assert.equal(result.status, 1, `Accepted license ${JSON.stringify(license)}`);
      assert.match(result.stderr, /Malformed or unsupported upstream manifest/);
      assert.equal(existsSync(output), false);
    }
  }
});

test('CLI rejects present malformed manifest keywords before creating output', t => {
  for (const keywords of [false, null, 0, '', ['design', 42], { category: 'design' }]) {
    const input = fixtureWithManifestFields({ keywords });
    const { root, run, reserve } = cliFixture(t, { input });
    const { requestFile } = reserve();
    const output = path.join(root, 'rejected');
    const result = run('build', requestFile, output);
    assert.equal(result.status, 1, `Accepted keywords ${JSON.stringify(keywords)}`);
    assert.match(result.stderr, /Malformed or unsupported upstream manifest/);
    assert.equal(existsSync(output), false);
  }
});

test('CLI rejects malformed signature JSON whose bytes match the pin', t => {
  const input = fixture();
  input.signature = Buffer.from('{');
  Object.assign(input.pin.assets[1], { size: input.signature.length, sha256: sha256(input.signature) });
  rebind(input);
  const { root, run, reserve } = cliFixture(t, { input });
  const { requestFile } = reserve();
  const output = path.join(root, 'failed');
  const failure = run('build', requestFile, output);
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /Malformed upstream signature JSON/);
  assert.equal(existsSync(output), false);
});

test('CLI rejects missing, executable, or symlinked supplemental source files', t => {
  const { root, put, run, reserve } = cliFixture(t);
  const { requestFile } = reserve();
  const filename = path.join(root, 'source/NOTICE.md');
  const bytes = readFileSync(filename);
  const output = path.join(root, 'failed');
  function rejects(error) {
    const failed = run('build', requestFile, output);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, error);
    assert.equal(existsSync(output), false);
  }
  unlinkSync(filename);
  rejects(/Missing pinned supplemental source: NOTICE\.md/);
  put('source/NOTICE.md', bytes);
  chmodSync(filename, 0o755);
  rejects(/Source-file hash or mode mismatch: NOTICE\.md/);
  unlinkSync(filename);
  symlinkSync(put('notice-target', bytes), filename);
  rejects(/Supplemental source links are unsupported/);
  unlinkSync(filename);
  put('source/NOTICE.md', bytes);
  symlinkSync(path.join(root, 'source'), path.join(root, 'linked-source'), 'dir');
  const linked = put('linked.json', json({ ...JSON.parse(readFileSync(requestFile)), sourceRoot: 'linked-source' }));
  const failed = run('build', linked, output);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Supplemental source root must be a directory/);
  assert.equal(existsSync(output), false);
});

test('validation rejects extra files, links within output, and a linked output root', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'impeccable-validate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = fixture();
  const output = path.join(root, 'retained');
  writeCandidate(input, output);
  const extra = path.join(output, 'extra.txt');
  writeFileSync(extra, 'unexpected');
  assert.throws(() => validateCandidate(input, output), /Candidate output inventory mismatch/);
  unlinkSync(extra);
  symlinkSync(path.join(output, 'candidate.json'), extra);
  assert.throws(() => validateCandidate(input, output), /Candidate contains links or special files/);
  unlinkSync(extra);
  const link = path.join(root, 'link');
  symlinkSync(output, link, 'dir');
  assert.throws(() => validateCandidate(input, link), /Candidate output must be a directory/);
});

test('validation rejects an extra empty output directory', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'impeccable-validate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = fixture();
  const output = path.join(root, 'retained');
  const candidate = writeCandidate(input, output);
  assert.deepEqual(validateCandidate(input, output), candidate);
  mkdirSync(path.join(output, 'marketplace', 'empty'));
  assert.throws(() => validateCandidate(input, output), /Candidate output inventory mismatch/);
});

test('validation rejects a mode-only change when the filesystem retains special bits', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'impeccable-validate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = fixture();
  const output = path.join(root, 'retained');
  const candidate = writeCandidate(input, output);
  const filename = path.join(output, 'candidate.json');
  const original = readFileSync(filename);
  const mode = statSync(filename).mode & 0o7777;
  assert.equal(mode, 0o644);
  const changed = mode | 0o4000;
  chmodSync(filename, changed);
  if ((statSync(filename).mode & 0o7777) !== changed) {
    t.skip('The test filesystem did not retain the requested special mode bit.');
    return;
  }
  assert.deepEqual(readFileSync(filename), original);
  assert.throws(
    () => validateCandidate(input, output),
    { message: 'Candidate bytes or mode mismatch: candidate.json' },
  );
  chmodSync(filename, mode);
  assert.deepEqual(validateCandidate(input, output), candidate);
});
