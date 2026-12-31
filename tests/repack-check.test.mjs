import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildCandidate, checkEnrollment } from '../scripts/lib/repack-package.mjs';
import { fixture, json, putIn, rebind, repin, runRepack, source, stagePluginFile, stageRequest, stageReservation, unpin } from './lib/repack-fixture.mjs';

// Each case breaks one input or enrollment check that build runs.
const cases = {
  'corrupt archive': input => { input.universal[40] ^= 1; },
  'changed Codex hooks enrollment': input => { input.policy.hooks.hooks.Stop[0].hooks[0].timeout = 31; },
  'changed runtime baseline': input => { input.policy.runtimeBaseline.files[0].sha256 = '0'.repeat(64); },
  'malformed upstream manifest': input => repin(input, '.claude-plugin/plugin.json', { bytes: json({ name: 'impeccable', mcpServers: {} }) }),
  'staged Claude skill file differing from the signed copy': input => { source(input, 'plugin/skills/impeccable/SKILL.md').bytes = Buffer.from('changed\n'); },
  'missing staged Claude skill file': input => unpin(input, 'plugin/skills/impeccable/reference/guide.md'),
  'missing Claude agent': input => unpin(input, 'plugin/agents/impeccable-documenter.md'),
  'pinned Claude skill file': input => input.policy.claude.sourceFiles.push({ path: 'plugin/skills/impeccable/SKILL.md', mode: 0o644, sha256: '0'.repeat(64) }),
  'changed Claude hooks enrollment': input => { input.policy.claude.hooks.hooks.Stop[0].hooks[0].timeout = 31; },
  'old Claude enrollment shape': input => { input.policy.claude.agents = ['impeccable-documenter.md']; },
  'plugin-only skill file': input => stagePluginFile(input, 'plugin/skills/impeccable/reference/plugin-only.md', 'Plugin only\n'),
  'file in a new area of plugin/': input => stagePluginFile(input, 'plugin/commands/design.md', 'Command\n'),
  'unclassified plugin entry': input => stagePluginFile(input, 'plugin/README.md', 'Readme\n'),
  'excluded hooks-area file': input => {
    stagePluginFile(input, 'plugin/hooks/helper.sh', '#!/bin/sh\n');
    input.policy.claude.excludedSourcePaths = [...input.policy.claude.excludedSourcePaths, 'plugin/hooks/helper.sh'].sort();
  },
  'stale exclusion': input => { input.pluginListing = input.pluginListing.filter(entry => entry !== 'plugin/.grok-plugin/plugin.json'); },
};

test('check runs the build checks without a reservation and fails wherever build fails', () => {
  const input = fixture();
  const check = checkEnrollment(input);
  assert.equal(check.inputsSha256, input.reservation.binding.inputsSha256, 'a later reservation binds the checked inputs');
  assert.equal(check.claude, true);
  assert.deepEqual(check.pluginTree, buildCandidate(input).candidate.claude.pluginTree);
  assert.deepEqual(check.upstream, { version: '4.8.0', tag: 'skill-v4.8.0', commit: input.pin.commit });
  assert.equal(check.policySha256, buildCandidate(input).candidate.policySha256);
  assert.deepEqual(check.observedEngine, buildCandidate(input).candidate.observedEngine);
  assert.equal(checkEnrollment({ ...input, reservation: undefined, version: undefined }).inputsSha256, check.inputsSha256);

  for (const [name, change] of Object.entries(cases)) {
    const broken = fixture();
    change(broken);
    rebind(broken);
    let buildError;
    assert.throws(() => buildCandidate(broken), error => { buildError = error.message; return true; }, name);
    assert.throws(() => checkEnrollment(broken), { message: buildError }, name);
  }
});

function inputs(t) {
  const input = fixture();
  const root = mkdtempSync(path.join(tmpdir(), 'impeccable-repack-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = putIn(root);
  const request = stageRequest(input, put);
  const checkFile = put('check.json', json(request));
  const run = (...args) => runRepack(args, { cwd: root });
  return { input, root, put, run, request, checkFile };
}

// Modes are recorded because chmod changes ctime, not mtime.
function snapshot(directory, prefix = '') {
  return readdirSync(directory).sort().flatMap(name => {
    const filename = path.join(directory, name);
    const info = statSync(filename);
    const mode = (info.mode & 0o7777).toString(8);
    return info.isDirectory() ? [`${prefix}${name}/ ${mode}`, ...snapshot(filename, `${prefix}${name}/`)] : [`${prefix}${name} ${mode} ${info.size} ${info.mtimeMs}`];
  });
}

test('CLI check makes no reservation, writes no candidate, and fails where build fails', t => {
  const { input, root, put, run, request, checkFile } = inputs(t);
  const before = snapshot(root);
  const checked = run('check', checkFile);
  assert.equal(checked.status, 0, checked.stderr);
  const { outcome, check } = JSON.parse(checked.stdout);
  assert.equal(outcome, 'checked');
  assert.equal(check.inputsSha256, input.reservation.binding.inputsSha256);
  assert.deepEqual(check.observedEngine, buildCandidate(input).candidate.observedEngine);
  assert.deepEqual(snapshot(root), before, 'check writes nothing');

  put('source/plugin/hooks/hooks.json', '{}\n');
  const failedCheck = run('check', checkFile);
  assert.equal(failedCheck.status, 1);
  const checkError = JSON.parse(failedCheck.stderr).error;
  assert.match(checkError, /Source-file hash or mode mismatch: plugin\/hooks\/hooks\.json/);
  const buildFile = put('build.json', json({ ...request, reservation: stageReservation(input, put) }));
  const failedBuild = run('build', buildFile, path.join(root, 'candidate'));
  assert.equal(failedBuild.status, 1);
  assert.equal(JSON.parse(failedBuild.stderr).error, checkError);
  assert.deepEqual(readdirSync(path.join(root, 'reservations')), [`repack-v${input.version}.json`]);
  assert.equal(readdirSync(root).includes('candidate'), false);
});

test('CLI check requires a procedure revision', t => {
  const { put, run, request } = inputs(t);
  const missing = run('check', put('missing.json', json({ ...request, procedureRevision: undefined })));
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stderr).error, /Procedure revision must be supplied/);
});

test('CLI check and build both refuse a staged plugin file the enrollment omits', t => {
  const { input, root, put, run, request, checkFile } = inputs(t);
  put('source/plugin/agents/plugin-only.md', 'Plugin only\n');
  const failedCheck = run('check', checkFile);
  assert.equal(failedCheck.status, 1);
  const checkError = JSON.parse(failedCheck.stderr).error;
  assert.equal(checkError, 'Staged plugin file is not enrolled: plugin/agents/plugin-only.md');
  const failedBuild = run('build', put('build.json', json({ ...request, reservation: stageReservation(input, put) })), path.join(root, 'candidate'));
  assert.equal(failedBuild.status, 1);
  assert.equal(JSON.parse(failedBuild.stderr).error, checkError);
  assert.equal(readdirSync(root).includes('candidate'), false);
});

const noSpecialFiles = process.platform === 'win32' ? 'links and FIFOs need a POSIX filesystem' : false;

test('CLI check and build refuse an unpinned link or special file in the staged plugin tree', { skip: noSpecialFiles }, t => {
  for (const [label, plant, message] of [
    ['link', root => symlinkSync(path.join(root, 'source/plugin/hooks/hooks.json'), path.join(root, 'source/plugin/agents/linked.md')), 'Supplemental source links are unsupported.'],
    ['FIFO', root => {
      const made = spawnSync('mkfifo', [path.join(root, 'source/plugin/agents/fifo.md')]);
      if (made.error || made.status !== 0) return false;
    }, 'Supplemental source must be a regular file.'],
  ]) {
    const { input, root, put, run, request, checkFile } = inputs(t);
    if (plant(root) === false) {
      t.diagnostic(`mkfifo unavailable; ${label} case skipped`);
      continue;
    }
    const failedCheck = run('check', checkFile);
    assert.equal(failedCheck.status, 1, label);
    assert.equal(JSON.parse(failedCheck.stderr).error, message, label);
    const failedBuild = run('build', put('build.json', json({ ...request, reservation: stageReservation(input, put) })), path.join(root, 'candidate'));
    assert.equal(failedBuild.status, 1, label);
    assert.equal(JSON.parse(failedBuild.stderr).error, message, label);
    assert.equal(readdirSync(root).includes('candidate'), false, label);
  }
});
