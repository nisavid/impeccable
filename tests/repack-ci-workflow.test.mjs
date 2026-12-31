// The fork's repack workflow: what triggers it, what it may do, and whether its
// gate job fails for every result other than success. Read as text, because Node
// has no YAML parser and this suite runs without installed dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const read = name => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const workflow = read('fork-repack-tests.yml');

// The lines nested under a key, up to the next line at the key's indent or less.
function block(text, key, indent = 0) {
  const lines = text.split('\n');
  const start = lines.findIndex(line => line === `${' '.repeat(indent)}${key}:`);
  assert.notEqual(start, -1, `missing ${key}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => line.trim() && line.search(/\S/) <= indent);
  return rest.slice(0, end === -1 ? rest.length : end).filter(line => line.trim() && !line.trim().startsWith('#'));
}

const jobNames = text => block(text, 'jobs').filter(line => /^ {2}\S/.test(line)).map(line => line.trim().replace(/:$/, ''));
const gate = block(workflow, 'repack-gate', 2);

test('runs on pushes to main and on every pull request', () => {
  assert.deepEqual(block(workflow, 'on'), ['  push:', '    branches: [main]', '  pull_request:']);
});

test('holds a read-only token, no secret, and only actions pinned by commit', () => {
  assert.deepEqual(block(workflow, 'permissions'), ['  contents: read']);
  assert.equal(workflow.match(/permissions:/g).length, 1, 'no job may widen the token');
  assert.doesNotMatch(workflow, /secrets\.|environment:/);
  const actions = [...workflow.matchAll(/uses: (\S+)/g)].map(match => match[1]);
  assert.ok(actions.length > 0);
  for (const action of actions) assert.match(action, /@[a-f0-9]{40}$/);
});

test('runs the repack suites on GitHub-hosted runners', () => {
  assert.match(workflow, /run: node --test --test-timeout=180000 tests\/repack\*\.test\.mjs\n/);
  for (const [, runner] of workflow.matchAll(/runs-on: (.+)/g)) assert.equal(runner, 'ubuntu-24.04');
});

test('ends in one gate that always runs, needs every other job, and has its own name', () => {
  const others = jobNames(workflow).filter(name => name !== 'repack-gate');
  assert.ok(gate.includes('    if: always()'));
  assert.ok(gate.includes(`    needs: [${others.join(', ')}]`));
  assert.ok(!gate.some(line => /^ {4}(name|continue-on-error):/.test(line)), 'the check is named by the job id');
  assert.ok(!jobNames(read('ci.yml')).includes('repack-gate'));
  assert.doesNotMatch(workflow, /continue-on-error/);
});

test('the gate passes only when every needed job succeeded', { skip: process.platform === 'win32' && 'the gate step is a bash script' }, () => {
  assert.ok(gate.includes("          RESULTS: ${{ join(needs.*.result, ' ') }}"));
  const script = gate.slice(gate.indexOf('        run: |') + 1);
  assert.ok(gate.includes('        run: |') && script.length > 0);
  const status = results => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script.join('\n')], { env: { PATH: process.env.PATH, RESULTS: results } }).status;
  assert.equal(status('success'), 0);
  assert.equal(status('success success'), 0);
  for (const results of ['failure', 'cancelled', 'skipped', 'success failure', 'skipped success', '']) {
    assert.notEqual(status(results), 0, `the gate passed on "${results}"`);
  }
});
