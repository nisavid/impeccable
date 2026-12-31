// The fork's repack workflow, compared whole, and whether its gate job fails
// for every result other than success. Read as text, because Node has no YAML
// parser and this suite runs without installed dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

const read = name => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
const workflow = read('fork-repack-tests.yml').replace(/\r\n/g, '\n');

// Supported beside the expected lines: blank lines, and whole-line comments with
// no `${{`, control character, or unusual space. live() leaves those out. A `#`
// line holding an expression counts: in a script, GitHub expands it before bash
// reads the line.
const live = text => text.replace(/\r\n/g, '\n').split('\n').filter(line => line.trim() && (!line.trim().startsWith('#') || line.includes('${{')));

// A pattern stands for a pinned action, which Dependabot moves.
const pinned = action => new RegExp(`^        uses: actions/${action}@[a-f0-9]{40} # v\\d+\\.\\d+\\.\\d+$`);

// The whole workflow. Its triggers, token, runners, environment, conditions,
// and commands all decide whether the gate means anything, so a change to any
// live line is made here too.
const expected = [
  'name: Fork repack tests',
  'on:',
  '  push:',
  '    branches: [main]',
  '  pull_request:',
  'permissions:',
  '  contents: read',
  'concurrency:',
  '  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}',
  '  cancel-in-progress: true',
  'jobs:',
  '  repack-tests:',
  '    runs-on: ubuntu-24.04',
  '    timeout-minutes: 10',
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
  '  repack-gate:',
  '    needs: [repack-tests]',
  '    if: always()',
  '    runs-on: ubuntu-24.04',
  '    timeout-minutes: 5',
  '    steps:',
  '      - name: Require every needed job to succeed',
  '        env:',
  "          RESULTS: ${{ join(needs.*.result, ' ') }}",
  '        run: |',
  '          echo "needed job results: $RESULTS"',
  '          [ -n "$RESULTS" ] || exit 1',
  '          for result in $RESULTS; do',
  '            [ "$result" = success ] || exit 1',
  '          done',
];

function assertAsExpected(text) {
  // A bare CR, NEL, or line separator can break a line for YAML and not for the
  // split in live(), and a no-break space trims here and not in bash. Each can
  // hide code in what looks like a comment, so every space but U+0020 and every
  // control character but the newline is refused. Other text is free.
  assert.doesNotMatch(text.replace(/\r\n/g, '\n'), /[^\S\n ]|[\x00-\x09\x0b-\x1f\x7f-\x9f]/, 'the workflow holds a control character or an unusual space, which can hide code');
  const lines = live(text);
  expected.forEach((line, index) => (line instanceof RegExp ? assert.match : assert.equal)(lines[index] ?? '', line));
  assert.deepEqual(lines.slice(expected.length), [], 'the workflow has more lines');
}

test('is the expected workflow, with LF or CRLF endings, script comments, or any action pin', () => {
  assertAsExpected(workflow);
  assertAsExpected(workflow.replaceAll('\n', '\r\n'));
  const bumped = workflow.replace(/(actions\/[a-z-]+)@[a-f0-9]{40} # v[\d.]+/g, `$1@${'0'.repeat(40)} # v99.0.0`);
  assert.notEqual(bumped, workflow);
  assertAsExpected(bumped);
  for (const comment of ['Every needed job, by result.', 'Each job’s résultat — no exceptions ✓']) {
    const commented = workflow.replace('        run: |\n', `        run: |\n          # ${comment}\n`);
    assert.notEqual(commented, workflow);
    assertAsExpected(commented);
  }
});

test('refuses a change that could skip, redirect, or forgive a step', () => {
  const suite = '      - name: Run repack tests\n';
  const gateStep = '      - name: Require every needed job to succeed\n';
  const run = '        run: node --test --test-timeout=180000 tests/repack*.test.mjs\n';
  const checkout = `${workflow.match(/      - name: Checkout repository\n[\s\S]*?(?=\n      - name: )/)[0]}\n`;
  const option = '          persist-credentials: false\n';
  const commit = workflow.match(/actions\/checkout@[a-f0-9]{40}/)[0];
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
    'env on the suite job': [['  repack-tests:\n', '  repack-tests:\n    env:\n      NODE_OPTIONS: --test-only\n']],
    'env on the workflow': [['jobs:\n', 'env:\n  NODE_OPTIONS: --test-only\njobs:\n']],
    'early exit in the gate': [['        run: |\n', '        run: |\n          [ "$GITHUB_EVENT_NAME" = pull_request ] && exit 0\n']],
    'if hidden behind a bare CR': [[gateStep, `${gateStep}        # x\r        if: false\n`]],
    'exit hidden behind a no-break space': [['        run: |\n', '        run: |\n          \u00a0# x || exit 0\n']],
    'if hidden behind a NEL': [[gateStep, `${gateStep}        # x\u0085        if: false\n`]],
    'expression in a script comment': [['        run: |\n', '        run: |\n          # ${{ github.head_ref }}\n']],
    'suite command commented out': [['        run: node --test', '        # run: node --test']],
    'checkout deleted': [[checkout, '']],
    'checkout after the suite step': [[checkout, ''], [run, `${run}\n${checkout}`]],
    'checkout into another directory': [[option, `${option}          path: elsewhere\n`]],
    'sparse checkout': [[option, `${option}          sparse-checkout: docs\n`]],
    'suite command continued with || true': [[run, `${run}          || true\n`]],
    'action moved from its commit to a tag': [[commit, 'actions/checkout@v7']],
    'continue-on-error after the gate script': [['          done\n', '          done\n        continue-on-error: true\n']],
  };
  for (const [name, edits] of Object.entries(mutations)) {
    const mutated = edits.reduce((text, [from, to]) => {
      assert.ok(text.includes(from), `${name}: nothing to change`);
      return text.replace(from, () => to);
    }, workflow);
    assert.throws(() => assertAsExpected(mutated), assert.AssertionError, `${name} passed`);
  }
});

test('leaves the gate name to this workflow', () => {
  for (const name of readdirSync(new URL('../.github/workflows/', import.meta.url))) {
    if (name !== 'fork-repack-tests.yml') assert.doesNotMatch(read(name), /repack-gate/, `${name} uses the gate name`);
  }
});

test('the gate passes only when every needed job succeeded', { skip: process.platform === 'win32' && 'the gate step is a bash script' }, () => {
  const lines = live(workflow);
  const start = lines.indexOf('        run: |') + 1;
  assert.ok(start > 0 && start < lines.length, 'the gate has no script');
  const script = lines.slice(start).join('\n');
  const status = results => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { env: { PATH: process.env.PATH, RESULTS: results } }).status;
  assert.equal(status('success'), 0);
  assert.equal(status('success success'), 0);
  for (const results of ['failure', 'cancelled', 'skipped', 'success failure', 'skipped success', '']) {
    assert.notEqual(status(results), 0, `the gate passed on "${results}"`);
  }
});
