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
  const lines = text.split('\n').filter(line => line.trim() && !line.trim().startsWith('#'));
  const start = lines.findIndex(line => line === `${' '.repeat(indent)}${key}:`);
  assert.notEqual(start, -1, `missing ${key}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => line.search(/\S/) <= indent);
  return rest.slice(0, end === -1 ? rest.length : end);
}

// The suite job's steps, whole: an empty workspace runs no test and still
// succeeds. A pattern stands for a pinned action, which Dependabot moves.
const pinned = action => new RegExp(`^        uses: actions/${action}@[a-f0-9]{40} # v\\d+\\.\\d+\\.\\d+$`);
const suiteSteps = [
  '    steps:',
  '      - name: Checkout repository',
  pinned('checkout'),
  '        with:',
  '          persist-credentials: false',
  '      - name: Setup Node',
  pinned('setup-node'),
  '        with:',
  '          node-version: 24',
  '          package-manager-cache: false',
  '      - name: Run repack tests',
  '        run: node --test --test-timeout=180000 tests/repack*.test.mjs',
];

// A step or job can be skipped, or run other than as written, and still report
// success. The one condition allowed is the one that keeps the gate running.
function assertRunsAsWritten(text) {
  const keyed = names => text.split('\n').filter(line => !line.trim().startsWith('#') && new RegExp(`(^|[\\s{,])["']?(${names})["']?\\s*:`).test(line));
  assert.deepEqual(keyed('if'), ['    if: always()']);
  assert.ok(block(text, 'repack-gate', 2).includes('    if: always()'), 'the condition belongs to the gate job');
  assert.deepEqual(keyed('shell|working-directory|defaults|continue-on-error'), []);
  const job = block(text, 'repack-tests', 2);
  const steps = job.slice(job.indexOf('    steps:'));
  assert.equal(steps.length, suiteSteps.length, 'the suite job has other steps');
  suiteSteps.forEach((line, index) => (line instanceof RegExp ? assert.match : assert.equal)(steps[index], line));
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
  for (const [, runner] of workflow.matchAll(/runs-on: (.+)/g)) assert.equal(runner, 'ubuntu-24.04');
});

test('ends in one gate that always runs, needs every other job, and has its own name', () => {
  const others = jobNames(workflow).filter(name => name !== 'repack-gate');
  assert.ok(gate.includes(`    needs: [${others.join(', ')}]`));
  assert.ok(!gate.some(line => /^ {4}name:/.test(line)), 'the check is named by the job id');
  assert.ok(!jobNames(read('ci.yml')).includes('repack-gate'));
});

test('skips, redirects, or forgives no step', () => {
  assertRunsAsWritten(workflow);
  const suite = '      - name: Run repack tests\n';
  const gateStep = '      - name: Require every needed job to succeed\n';
  const run = '        run: node --test --test-timeout=180000 tests/repack*.test.mjs\n';
  const checkout = `${workflow.match(/      - name: Checkout repository\n[\s\S]*?(?=\n      - name: )/)[0]}\n`;
  const option = '          persist-credentials: false\n';
  const mutations = {
    'if on the suite step': [[suite, `${suite}        if: false\n`]],
    'if opening a step': [[suite, '      - if: false\n        name: Run repack tests\n']],
    'if on the gate step': [[gateStep, `${gateStep}        if: false\n`]],
    'if on the suite job': [['  repack-tests:\n', '  repack-tests:\n    if: false\n']],
    'quoted if': [[suite, `${suite}        "if": false\n`]],
    'if moved off the gate job': [['    needs: [repack-tests]\n    if: always()\n', '    needs: [repack-tests]\n'], ['  repack-tests:\n', '  repack-tests:\n    if: always()\n']],
    'shell on the suite step': [[suite, `${suite}        shell: true {0}\n`]],
    'shell on the gate step': [[gateStep, `${gateStep}        shell: true {0}\n`]],
    'working-directory on the suite step': [[suite, `${suite}        working-directory: docs\n`]],
    'workflow defaults': [['jobs:\n', 'defaults:\n  run:\n    shell: true {0}\njobs:\n']],
    'flow-style defaults': [['  repack-tests:\n', '  repack-tests:\n    defaults: { run: { working-directory: docs } }\n']],
    'continue-on-error on the suite step': [[suite, `${suite}        continue-on-error: true\n`]],
    'continue-on-error on the suite job': [['  repack-tests:\n', '  repack-tests:\n    continue-on-error: true\n']],
    'suite command commented out': [['        run: node --test', '        # run: node --test']],
    'checkout deleted': [[checkout, '']],
    'checkout after the suite step': [[checkout, ''], [run, `${run}\n${checkout}`]],
    'checkout into another directory': [[option, `${option}          path: elsewhere\n`]],
    'sparse checkout': [[option, `${option}          sparse-checkout: docs\n`]],
    'suite command continued with || true': [[run, `${run}          || true\n`]],
  };
  for (const [name, edits] of Object.entries(mutations)) {
    const mutated = edits.reduce((text, [from, to]) => {
      assert.ok(text.includes(from), `${name}: nothing to change`);
      return text.replace(from, () => to);
    }, workflow);
    assert.throws(() => assertRunsAsWritten(mutated), assert.AssertionError, `${name} passed`);
  }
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
