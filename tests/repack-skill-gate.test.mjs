import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCandidate, checkEnrollment } from '../scripts/lib/repack-package.mjs';
import { isRuntimeFile } from '../scripts/lib/repack-common.mjs';
import { requireCopiedFileExtensions, requireFrontmatterKeys, requireNoLoadTimeCommands } from '../scripts/lib/repack-skill-gate.mjs';
import { claudePluginSkill, claudeProjectSkill, claudeSkillFile, file, fixture, json, rebind, repin } from './lib/repack-fixture.mjs';
import { sha256 } from '../scripts/repack.mjs';

const keys = generateKeyPairSync('ed25519');
// Applies one text change to the SKILL.md of one package and leaves the other's alone.
const packages = {
  Codex: change => fixture(skills => { skills[0] = file('SKILL.md', change(skills[0].bytes.toString())); }, [], { keys }),
  Claude: change => fixture(undefined, [], { keys, changeClaude: claudeSkillFile('SKILL.md', change(claudeProjectSkill), { staged: change(claudePluginSkill) }) }),
};
const enrollment = { Codex: policy => policy, Claude: policy => policy.claude };
const frontmatter = lines => text => text.replace(/^---\n[\s\S]*?\n---\n/, () => `---\n${lines}\n---\n`);

function rejects(input, message, label) {
  assert.throws(() => buildCandidate(input), { message }, label);
  assert.throws(() => checkEnrollment(input), { message }, label);
}

for (const [label, release] of Object.entries(packages)) {
  test(`${label} SKILL.md frontmatter keys must equal the enrolled ones`, () => {
    const reviewed = release(text => text);
    const differ = found => `${label} SKILL.md frontmatter keys differ from the enrolled ones; review the change. Found: ${found}`;
    const unsupported = line => `Unsupported ${label} SKILL.md frontmatter line: ${line}`;
    for (const [name, lines, message] of [
      ['new key', 'name: impeccable\nversion: 4.8.0\nmodel: Bash', differ('model, name, version')],
      ['new key with a nested value', 'name: impeccable\nversion: 4.8.0\nmetadata:\n  Stop: []', differ('metadata, name, version')],
      ['removed key', 'name: impeccable', differ('name')],
      ['repeated key', 'name: impeccable\nversion: 4.8.0\nversion: 4.8.1', differ('name, version, version')],
      ['quoted key', 'name: impeccable\nversion: 4.8.0\n"model": Bash', unsupported('"model": Bash')],
      ['comment', 'name: impeccable\nversion: 4.8.0\n# note', unsupported('# note')],
      ['explicit key', 'name: impeccable\nversion: 4.8.0\n? model\n: Bash', unsupported('? model')],
      ['flow mapping', 'name: impeccable\nversion: 4.8.0\n{model: Bash}', unsupported('{model: Bash}')],
      ['document end marker', 'name: impeccable\nversion: 4.8.0\n...', unsupported('...')],
      ['space before the colon', 'name: impeccable\nversion: 4.8.0\nmodel : Bash', unsupported('model : Bash')],
      ['key after a tab', 'name: impeccable\nversion: 4.8.0\n\tmodel: Bash', unsupported('\tmodel: Bash')],
      ['key after a no-break space', 'name: impeccable\nversion: 4.8.0\n\u00a0model: Bash', unsupported('\u00a0model: Bash')],
      ['key after a lone carriage return', 'name: impeccable\nversion: 4.8.0\rmodel: Bash', differ('model, name, version')],
      ['key after a line separator', 'name: impeccable\nversion: 4.8.0\u2028model: Bash', differ('model, name, version')],
      // An indented line that reads as a key needs a parent key that can hold it.
      ['indented key under an inline value', 'name: impeccable\nversion: 4.8.0\n  model: Bash', unsupported('  model: Bash')],
      ['indented key without a space after the colon', 'name: impeccable\nversion: 4.8.0\n  model:Bash', unsupported('  model:Bash')],
      ['indented key with an empty value', 'name: impeccable\nversion: 4.8.0\n  model:', unsupported('  model:')],
      ['indented quoted key', 'name: impeccable\nversion: 4.8.0\n  "model": Bash', unsupported('  "model": Bash')],
      ['indented key with a space before the colon', 'name: impeccable\nversion: 4.8.0\n  model : Bash', unsupported('  model : Bash')],
      ['indented key after a blank line and a plain line', 'name: impeccable\nversion: 4.8.0\n\n  more\n  model: Bash', unsupported('  model: Bash')],
      ['indented key after a lone carriage return', 'name: impeccable\nversion: 4.8.0\r  model: Bash', unsupported('  model: Bash')],
      ['indented key under a value that only starts like a block scalar', 'name: impeccable\nversion: >4.8.0\n  model: Bash', unsupported('  model: Bash')],
      ['indented key under an inline value that follows a block scalar', 'version: >-\n  4.8.1\nname: impeccable\n  model: Bash', unsupported('  model: Bash')],
      ['indented key under a comment', 'name: impeccable\nversion: # note\n  model: Bash', unsupported('  model: Bash')],
      ['indented key under a no-break space', 'name: impeccable\nversion: \u00a0\n  model: Bash', unsupported('  model: Bash')],
      ['indented key above every other key', '  model: Bash\nname: impeccable\nversion: 4.8.0', unsupported('  model: Bash')],
      // A --- after any other break must not end the block and hide the keys under it.
      ['early marker after a lone carriage return', 'name: impeccable\nversion: 4.8.0\r---\nmodel: Bash', unsupported('---')],
      ['early marker after a next-line character', 'name: impeccable\nversion: 4.8.0\u0085---\nmodel: Bash', unsupported('---')],
      ['early marker after a line separator', 'name: impeccable\nversion: 4.8.0\u2028---\nmodel: Bash', unsupported('---')],
      ['early marker after a paragraph separator', 'name: impeccable\nversion: 4.8.0\u2029---\nmodel: Bash', unsupported('---')],
    ]) rejects(release(frontmatter(lines)), message, name);

    for (const [name, lines] of [
      ['changed version', 'name: impeccable\nversion: 4.8.1'],
      ['other order, nested lines, and blank lines', 'version: >-\n  4.8.1\n  allowed-tools\n\nname: impeccable'],
      ['nested keys under an empty value', 'name: impeccable\nversion: \n  number: 4.8.1\n\n  parts:\n    major: 4'],
      ...['|', '>', '|-', '>+', '|2', '>2-', '>-2'].map(header => [`key-like text in a ${header} block`, `name: impeccable\nversion: ${header}\n  Note: 4.8.1`]),
      ['plain text continued on an indented line', 'name: impeccable\nversion: 4.8.1\n  and later'],
    ]) {
      const input = release(frontmatter(lines));
      assert.deepEqual(json(input.policy), json(reviewed.policy), name);
      assert.doesNotThrow(() => buildCandidate(input), name);
    }
    // Prose under the block may name any key.
    assert.doesNotThrow(() => buildCandidate(release(text => `${text}\nallowed-tools: this grants tools.\n`)));
    // CRLF lines are read like LF ones.
    assert.doesNotThrow(() => buildCandidate(release(text => text.replaceAll('\n', '\r\n'))));
  });

  test(`${label} SKILL.md frontmatter may hold no line that starts with allowed-tools or hooks, whatever is enrolled`, () => {
    for (const key of ['allowed-tools', 'hooks']) {
      for (const [lines, line] of [
        ...[`${key}: x`, `${key}:x`, `${key}:`, `${key} : x`, `"${key}": x`, `'${key}' : x`, `  ${key}: x`, `\t${key}: x`, ` \t \u00a0"${key}"\t: x`, `  "${key}":x`].map(line => [`name: impeccable\nversion: 4.8.0\n${line}`, line]),
        // These stand where another indented key may.
        [`name: impeccable\nversion:\n  ${key}: x`, `  ${key}: x`],
        [`name: impeccable\nversion: |\n  ${key}: x`, `  ${key}: x`],
      ]) {
        const input = release(frontmatter(lines));
        enrollment[label](input.policy).skillFrontmatterKeys.push(key);
        rejects(rebind(input), `${label} SKILL.md frontmatter has a line that starts with allowed-tools or hooks: ${line}`, line);
      }
    }
    // Another key that only contains one of the names is not one of them.
    assert.doesNotThrow(() => buildCandidate(release(frontmatter('name: impeccable\nversion:\n  my-hooks: x\n  hooks-note: x'))));
  });

  test(`${label} SKILL.md needs a frontmatter block that ends in a plain marker`, () => {
    const block = `${label} SKILL.md needs a frontmatter block between two --- lines.`;
    // A trailing space passes the skill identity check, so this gate refuses it.
    rejects(release(text => text.replace('\n---\n', '\n--- \n')), block);
    for (const change of [text => text.replace(/^---\n[\s\S]*?\n---\n/, ''), text => text.replace('\n---\n', '\n'), text => `\ufeff${text}`]) {
      rejects(release(change), 'Unexpected upstream skill identity.');
    }
  });

  test(`${label} package needs its enrolled frontmatter keys`, () => {
    for (const value of [undefined, [], 'name', [1]]) {
      const input = release(text => text);
      enrollment[label](input.policy).skillFrontmatterKeys = value;
      assert.throws(() => buildCandidate(rebind(input)), { message: `Enrolled ${label} skillFrontmatterKeys are required.` });
    }
    const input = release(text => text);
    delete enrollment[label](input.policy).skillFrontmatterKeys;
    assert.throws(() => buildCandidate(rebind(input)), /skillFrontmatterKeys are required|Complete Claude enrollment required/);
  });

  test(`${label} package markdown may not hold a command that runs at load time`, () => {
    for (const text of ['Branch: !`git branch`', '```!\ngit status\n```', '~~~!\ngit status\n~~~', '````!\ngit status\n````', '- ``` !\n  git status\n  ```']) {
      rejects(release(skill => `${skill}\n${text}\n`), `${label} package markdown holds a command that runs when the skill loads: skills/impeccable/SKILL.md`, text);
    }
    assert.doesNotThrow(() => buildCandidate(release(skill => `${skill}\nDone! Run \`git branch\`, not \`!important\`.\n\n\`\`\`sh\n! git diff --quiet\n\`\`\`\n`)));
  });
}

for (const [label, add] of Object.entries({
  Codex: name => fixture(skills => { skills.push(file(name, 'New\n')); }, [], { keys, claude: false }),
  Claude: name => fixture(undefined, [], { keys, changeClaude: claudeSkillFile(name, 'New\n') }),
})) {
  test(`${label} copied skill files must have an enrolled extension`, () => {
    for (const name of ['reference/new.md', 'new.md', 'reference/new.js.md']) assert.doesNotThrow(() => buildCandidate(add(name)), name);
    for (const name of ['assets/new.svg', 'page.html', 'data.json', 'reference/new.ts', 'reference/new.node', 'reference/new.MD', 'reference/new.md.txt', 'reference/new', 'reference/.md', 'reference.md/new', 'LICENSE']) {
      rejects(add(name), `${label} skill holds copied files whose extension is not enrolled; review them: ${name}`, name);
    }
  });

  test(`${label} runtime files are recognized in any letter case`, () => {
    const message = label === 'Codex' ? 'Upstream runtime-file inventory changed; review capabilities.' : 'Claude runtime-file inventory differs from the enrolled runtime.';
    for (const name of ['reference/new.JS', 'reference/new.Mjs', 'reference/new.PS1']) rejects(add(name), message, name);
  });

  test(`${label} skill may not hold a second SKILL.md in any letter case`, () => {
    for (const name of ['reference/SKILL.md', 'reference/skill.md', 'reference/Skill.MD']) rejects(add(name), 'Unexpected nested skill.', name);
  });

  test(`${label} package needs its enrolled copied-file extensions`, () => {
    for (const value of [undefined, [], '.md', [1], ['md'], ['.MD'], ['.'], [''], ['.md', '.md']]) {
      const input = add('reference/new.md');
      enrollment[label](input.policy).copiedFileExtensions = value;
      assert.throws(() => buildCandidate(rebind(input)), { message: `Enrolled ${label} copiedFileExtensions are required, each once, as a dot and lower-case letters or digits.` });
    }
    const input = add('reference/new.md');
    delete enrollment[label](input.policy).copiedFileExtensions;
    assert.throws(() => buildCandidate(rebind(input)), /copiedFileExtensions are required|Complete Claude enrollment required/);
  });
}

// The archive reader refuses a second spelling of a folder that exists, so the rule is called directly.
test('runtime folders are recognized in any letter case', () => {
  for (const name of ['Scripts/new.md', 'AGENTS/new.md']) assert.equal(isRuntimeFile(name), true, name);
  for (const name of ['reference/scripts/new.md', 'scripts.md']) assert.equal(isRuntimeFile(name), false, name);
});

test('a policy may enroll another copied-file extension, and the message names every other file', () => {
  const skill = ['SKILL.md', 'b.svg', 'a.html', 'scripts/new.html'].map(name => file(name, ''));
  // An executable is bound by its own inventory, whatever its extension.
  skill.push(file('bin/helper', '', 0o755));
  assert.doesNotThrow(() => requireCopiedFileExtensions(skill, ['.html', '.md', '.svg'], 'Codex'));
  assert.throws(() => requireCopiedFileExtensions(skill, ['.md'], 'Codex'), { message: 'Codex skill holds copied files whose extension is not enrolled; review them: a.html, b.svg' });
});

// In a build, the skill identity check stops a second one first, so the gate is called directly.
test('the frontmatter check reads every SKILL.md, in any letter case', () => {
  const good = file('SKILL.md', '---\nname: impeccable\n---\n');
  const other = file('reference/skill.md', '---\nname: impeccable\nmodel: x\n---\n');
  assert.doesNotThrow(() => requireFrontmatterKeys([good], ['name'], 'Codex'));
  for (const skill of [[good, other], [other, good]]) assert.throws(() => requireFrontmatterKeys(skill, ['name'], 'Codex'), /frontmatter keys differ/);
  assert.throws(() => requireFrontmatterKeys([file('reference/a.md', '')], ['name'], 'Codex'), { message: 'Codex skill needs a SKILL.md.' });
});

// In a build, the skill identity check stops most of these first, so the gate is called directly.
test('the frontmatter gate itself refuses a missing or unclosed block', () => {
  const gate = text => () => requireFrontmatterKeys([file('SKILL.md', text)], ['name'], 'Codex');
  assert.doesNotThrow(gate('---\nname: impeccable\n---\n'));
  for (const [name, text] of [
    ['empty file', ''],
    ['no block', '# Impeccable\n'],
    ['text above the block', '# Impeccable\n---\nname: impeccable\n---\n'],
    ['unclosed block', '---\nname: impeccable\n'],
    ['longer closing marker', '---\nname: impeccable\n----\n'],
  ]) assert.throws(gate(text), { message: 'Codex SKILL.md needs a frontmatter block between two --- lines.' }, name);
});

test('the load-time command check covers every packaged markdown file', () => {
  const command = 'Now !`date`\n';
  const message = (label, name) => ({ message: `${label} package markdown holds a command that runs when the skill loads: ${name}` });
  const claudeOnly = fixture(undefined, [], { changeClaude: claudeSkillFile('reference/guide.md', command) });
  assert.throws(() => buildCandidate(claudeOnly), message('Claude', 'skills/impeccable/reference/guide.md'));
  const agent = fixture(undefined, [], { changeClaude: ({ archive, sources }) => {
    archive.agents[0].bytes = Buffer.from(command);
    sources.find(entry => entry.name === 'plugin/agents/impeccable-documenter.md').bytes = Buffer.from(command);
  } });
  assert.throws(() => buildCandidate(agent), message('Claude', 'agents/impeccable-documenter.md'));
  const reference = fixture(skills => { skills.find(entry => entry.name === 'reference/guide.md').bytes = Buffer.from(command); }, [], { claude: false });
  assert.throws(() => buildCandidate(reference), message('Codex', 'skills/impeccable/reference/guide.md'));
  const notice = repin(fixture(), 'NOTICE.md', { bytes: command });
  notice.policy.licenseFiles.find(entry => entry.name === 'NOTICE.md').sha256 = sha256(command);
  assert.throws(() => buildCandidate(rebind(notice)), message('Codex', 'NOTICE.md'));
});

test('the policy names the upstream release it was reviewed at', () => {
  const missing = fixture();
  delete missing.policy.reviewedUpstreamVersion;
  assert.throws(() => buildCandidate(rebind(missing)), /reviewedUpstreamVersion/);
  const malformed = fixture();
  malformed.policy.reviewedUpstreamVersion = 'skill-v4.8.0';
  assert.throws(() => buildCandidate(rebind(malformed)));
  // A policy reviewed at an earlier release still builds a later one.
  const earlier = fixture();
  earlier.policy.reviewedUpstreamVersion = '4.7.9';
  assert.doesNotThrow(() => buildCandidate(rebind(earlier)));
});

// Fails at a source sync if upstream starts to use a load-time command.
test('this repository\'s own packaged markdown holds no load-time command', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const directory of ['.claude/skills/impeccable', '.claude/agents', 'plugin/skills/impeccable', 'plugin/agents']) {
    const files = readdirSync(path.join(root, directory), { recursive: true }).map(String).filter(name => name.endsWith('.md')).map(name => ({ name: `${directory}/${name}`, bytes: readFileSync(path.join(root, directory, name)) }));
    assert.ok(files.length > 0, directory);
    requireNoLoadTimeCommands(files, 'Source');
  }
});
