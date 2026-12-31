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
const pinned = action => new RegExp(`^        uses: actions/${action}@[a-f0-9]{40}(?: +#.*)?$`);

// The whole workflow. Its triggers, token, runners, environment, conditions,
// and commands all decide whether the gate means anything, so a change to any
// live line is made here too. A changed line may also need the matching anchor
// in these tests.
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
  for (const tail of [' # v99.0.0', ' # v8', '  # v8', '']) {
    const bumped = workflow.replace(/(actions\/[a-z-]+)@[a-f0-9]{40}.*/g, `$1@${'0'.repeat(40)}${tail}`);
    assert.notEqual(bumped, workflow);
    assertAsExpected(bumped);
  }
  for (const comment of ['Every needed job, by result.', 'Each job’s résultat — no exceptions ✓']) {
    const commented = workflow.replace('        run: |\n', `        run: |\n          # ${comment}\n`);
    assert.notEqual(commented, workflow, 'no line is "        run: |": update the anchor in the first test of tests/repack-ci-workflow.test.mjs');
    assertAsExpected(commented);
  }
  const spaced = workflow.replace('\n    if: always()\n', '\n\n    # Report even when a needed job fails.\n    if: always()\n');
  assert.notEqual(spaced, workflow, 'no line is "    if: always()": update the anchor in the first test of tests/repack-ci-workflow.test.mjs');
  assertAsExpected(spaced);
});

test('refuses a change that could skip, redirect, or forgive a step', () => {
  // Each mutation edits the live lines, so a comment or blank line in the
  // workflow cannot come between the two lines an edit looks for.
  const base = `${live(workflow).join('\n')}\n`;
  const stale = 'update the anchor in the mutation table of tests/repack-ci-workflow.test.mjs';
  const anchor = pattern => {
    const found = base.match(pattern);
    assert.ok(found, `no live line matches ${pattern}: ${stale}`);
    return found;
  };
  const suite = '      - name: Run repack tests\n';
  const gateStep = '      - name: Require every needed job to succeed\n';
  const run = anchor(/^        run: node --test .*\n/m)[0];
  const gateScript = anchor(/^          RESULTS: .*\n        run: \|\n/m)[0];
  const checkout = `${anchor(/      - name: Checkout repository\n[\s\S]*?(?=\n      - name: )/)[0]}\n`;
  const option = '          persist-credentials: false\n';
  const [action, commit] = anchor(/(actions\/checkout@[a-f0-9]{40}).*/);
  const mutations = {
    'if on the suite step': [[suite, `${suite}        if: false\n`]],
    'if opening a step': [[suite, '      - if: false\n        name: Run repack tests\n']],
    'if on the gate step': [[gateStep, `${gateStep}        if: false\n`]],
    'gate condition changed in place': [['\n    if: always()\n', '\n    if: success()\n']],
    'if on the suite job': [['  repack-tests:\n', '  repack-tests:\n    if: false\n']],
    'quoted if': [[suite, `${suite}        "if": false\n`]],
    'if moved off the gate job': [['\n    if: always()\n', '\n'], ['  repack-tests:\n', '  repack-tests:\n    if: always()\n']],
    'shell on the suite step': [[suite, `${suite}        shell: true {0}\n`]],
    'shell on the gate step': [[gateStep, `${gateStep}        shell: true {0}\n`]],
    'working-directory on the suite step': [[suite, `${suite}        working-directory: docs\n`]],
    'workflow defaults': [['jobs:\n', 'defaults:\n  run:\n    shell: true {0}\njobs:\n']],
    'flow-style defaults': [['  repack-tests:\n', '  repack-tests:\n    defaults: { run: { working-directory: docs } }\n']],
    'continue-on-error on the suite step': [[suite, `${suite}        continue-on-error: true\n`]],
    'continue-on-error on the suite job': [['  repack-tests:\n', '  repack-tests:\n    continue-on-error: true\n']],
    'env on the suite job': [['  repack-tests:\n', '  repack-tests:\n    env:\n      NODE_OPTIONS: --test-only\n']],
    'env on the workflow': [['jobs:\n', 'env:\n  NODE_OPTIONS: --test-only\njobs:\n']],
    'early exit in the gate': [[gateScript, `${gateScript}          [ "$GITHUB_EVENT_NAME" = pull_request ] && exit 0\n`]],
    'if hidden behind a bare CR': [[gateStep, `${gateStep}        # x\r        if: false\n`]],
    'exit hidden behind a no-break space': [[gateScript, `${gateScript}          \u00a0# x || exit 0\n`]],
    'if hidden behind a NEL': [[gateStep, `${gateStep}        # x\u0085        if: false\n`]],
    'if hidden behind a line separator': [[gateStep, `${gateStep}        # x\u2028        if: false\n`]],
    'NUL in a comment': [[gateStep, `${gateStep}        # x\u0000\n`]],
    'ESC in a comment': [[gateStep, `${gateStep}        # x\u001b\n`]],
    'expression in a script comment': [[gateScript, `${gateScript}          # \${{ github.head_ref }}\n`]],
    'suite command commented out': [['        run: node --test', '        # run: node --test']],
    'checkout deleted': [[checkout, '']],
    'checkout after the suite step': [[checkout, ''], [run, `${run}\n${checkout}`]],
    'checkout into another directory': [[option, `${option}          path: elsewhere\n`]],
    'sparse checkout': [[option, `${option}          sparse-checkout: docs\n`]],
    'suite command continued with || true': [[run, `${run}          || true\n`]],
    'action moved from its commit to a tag': [[commit, 'actions/checkout@v7']],
    'action from another owner': [[commit, commit.replace('actions/', 'evil/')]],
    'another action from the same owner': [[commit, commit.replace('/checkout@', '/cache@')]],
    'commit cut to 39 digits': [[commit, commit.slice(0, -1)]],
    'forty characters that are not a commit': [[commit, `actions/checkout@${'v'.repeat(40)}`]],
    'text after the commit that is not a comment': [[action, `${commit} v7`]],
    'text glued to the commit': [[action, `${commit}#v7`]],
    'commit grown to 41 digits': [[commit, `${commit}0`]],
    'action line indented further': [[`        uses: ${action}`, `          uses: ${action}`]],
    'continue-on-error after the gate script': [['          done\n', '          done\n        continue-on-error: true\n']],
  };
  for (const [name, edits] of Object.entries(mutations)) {
    const mutated = edits.reduce((text, [from, to]) => {
      assert.ok(text.includes(from), `${name}: nothing to change: ${stale}`);
      return text.replace(from, () => to);
    }, base);
    assert.throws(() => assertAsExpected(mutated), assert.AssertionError, `${name} passed`);
  }
});

const assertLeavesGateName = (name, text) => assert.doesNotMatch(live(text).join('\n'), /repack-gate(?![\w-])/, `${name} uses the gate name`);

test('leaves the gate name to this workflow', () => {
  for (const name of readdirSync(new URL('../.github/workflows/', import.meta.url))) {
    if (name !== 'fork-repack-tests.yml') assertLeavesGateName(name, read(name));
  }
  assert.throws(() => assertLeavesGateName('another.yml', 'jobs:\n  repack-gate:\n'), assert.AssertionError);
  assertLeavesGateName('another.yml', '# Unlike repack-gate, this reports nothing.\njobs:\n');
  assertLeavesGateName('another.yml', '        run: node --test tests/repack-gate3.test.mjs\n');
});

// The lines from `from` on, up to the first one indented less than `indent`.
const block = (lines, from, indent) => {
  const rest = lines.slice(from);
  const end = rest.findIndex(line => !line.startsWith(indent));
  return end < 0 ? rest : rest.slice(0, end);
};

test('the gate passes only when every needed job succeeded', { skip: process.platform === 'win32' && 'the gate step is a bash script' }, () => {
  // Only the gate job's own lines, so that no other job's script runs here.
  const lines = live(workflow);
  const key = line => line.replace(/\s+#.*$/, '');
  const gate = lines.findIndex(line => key(line) === '  repack-gate:');
  assert.ok(gate >= 0, 'no job key "  repack-gate:" was found');
  const job = block(lines, gate + 1, '    ');
  // A job the gate does not need can fail while the gate passes.
  const jobs = lines.slice(lines.indexOf('jobs:') + 1).filter(line => /^  \S/.test(line)).map(line => key(line).trim().replace(/:$/, ''));
  const needs = job.find(line => line.startsWith('    needs:'))?.match(/^    needs: +\[(.*)\]/)?.[1];
  assert.ok(needs !== undefined, "write the gate's needs on one line: needs: [a, b]");
  assert.deepEqual(needs.split(',').map(name => name.trim()).sort(), jobs.filter(name => name !== 'repack-gate').sort(), "the gate's needs and the other jobs differ");
  assert.deepEqual(job.filter(line => /^ {6}(?:- |  )run:/.test(line)), ['        run: |'], 'this test reads one gate script, written as "        run: |": update it for another form or a second script');
  const run = job.indexOf('        run: |');
  const script = run < 0 ? '' : block(job, run + 1, '          ').join('\n');
  assert.ok(script, 'the gate has no script');
  // GitHub runs a step with no `shell:` as `bash -e`, without pipefail.
  const status = results => spawnSync('bash', ['-e', '-c', script], { env: { PATH: process.env.PATH, RESULTS: results } }).status;
  assert.equal(status('success'), 0);
  assert.equal(status('success success'), 0);
  for (const results of ['failure', 'cancelled', 'skipped', 'success failure', 'skipped success', '']) {
    assert.notEqual(status(results), 0, `the gate passed on "${results}"`);
  }
});
