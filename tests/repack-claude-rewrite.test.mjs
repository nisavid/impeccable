import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rewriteAgentMarkdown, rewriteSkillMarkdown } from '../scripts/lib/repack-claude-rewrite.mjs';

const project = '.claude/skills/impeccable/scripts';
const entry = text => rewriteSkillMarkdown(text, { isEntryPoint: true });
const reference = text => rewriteSkillMarkdown(text, { isEntryPoint: false });

test('rewrites skill markdown by rule', () => {
  for (const [name, text, inEntry, inReference] of [
    ['launcher', `Run \`${project}/impeccable audit\`.`, 'Run `"${CLAUDE_SKILL_DIR}/scripts/impeccable" audit`.', 'Run `"<skill-base-dir>/scripts/impeccable" audit`.'],
    ['launcher without a verb', `\`${project}/impeccable\``, '`"${CLAUDE_SKILL_DIR}/scripts/impeccable"`', '`"<skill-base-dir>/scripts/impeccable"`'],
    ['Windows launcher', `\`${project}/impeccable.cmd audit\``, '`& "${CLAUDE_SKILL_DIR}/scripts/impeccable.cmd" audit`', '`& "<skill-base-dir>/scripts/impeccable.cmd" audit`'],
    ['node script', `\`node ${project}/palette.mjs --json\``, '`node "${CLAUDE_SKILL_DIR}/scripts/palette.mjs" --json`', '`node "<skill-base-dir>/scripts/palette.mjs" --json`'],
    ['quoted node script', '`node "<skill-base-dir>/scripts/palette.mjs"`', '`node "${CLAUDE_SKILL_DIR}/scripts/palette.mjs"`', '`node "<skill-base-dir>/scripts/palette.mjs"`'],
    ['quoted launcher', '`"<skill-base-dir>/scripts/impeccable" audit`', '`"${CLAUDE_SKILL_DIR}/scripts/impeccable" audit`', '`"<skill-base-dir>/scripts/impeccable" audit`'],
    ['host variable', '`${CLAUDE_SKILL_DIR}/scripts/impeccable audit`', '`"${CLAUDE_SKILL_DIR}/scripts/impeccable" audit`', '`"${CLAUDE_SKILL_DIR}/scripts/impeccable" audit`'],
    ['directory', `The \`${project}\` folder and \`${project}/impeccable-notes\`.`, 'The `${CLAUDE_SKILL_DIR}/scripts` folder and `${CLAUDE_SKILL_DIR}/scripts/impeccable-notes`.', 'The `<skill-base-dir>/scripts` folder and `<skill-base-dir>/scripts/impeccable-notes`.'],
    ['placeholder', 'Resolve <skill-base-dir> first.', 'Resolve ${CLAUDE_SKILL_DIR} first.', 'Resolve <skill-base-dir> first.'],
    ['replacement patterns in the text', `\`node ${project}/a$&$1.mjs\` $$ $&`, '`node "${CLAUDE_SKILL_DIR}/scripts/a$&$1.mjs"` $$ $&', '`node "<skill-base-dir>/scripts/a$&$1.mjs"` $$ $&'],
  ]) {
    assert.equal(entry(text), inEntry, `${name} in SKILL.md`);
    assert.equal(reference(text), inReference, `${name} in a reference`);
  }
});

test('replaces the setup sentence that offers the project path as a fallback', () => {
  const sentence = `That base directory resolves every \`${project}/impeccable <verb>\` command in this skill and its references, and \`${project}\` is the fallback only when the runtime reports no base directory.`;
  assert.equal(entry(`1. Setup. ${sentence} Next.`), '1. Setup. Every `"${CLAUDE_SKILL_DIR}/scripts/impeccable" <verb>` command in this skill and its references resolves against that base directory. In reference files, replace the skill-base-dir placeholder with this directory before running commands; it is not a shell variable. Next.');
});

test('rewrites agent markdown by rule', () => {
  const root = '${CLAUDE_PLUGIN_ROOT}/skills/impeccable/scripts';
  const fallback = ' When that script path is unreachable in your environment, write the same prompt to `<asset>.prompt.txt` beside the asset and note it in your manifest so the parent can embed it.';
  assert.equal(rewriteAgentMarkdown(`See \`${project}/notes.txt\`.`), `See \`${root}/notes.txt\`.`);
  assert.equal(rewriteAgentMarkdown(`Run \`node ${project}/palette.mjs --json\`.`), `Run \`node "${root}/palette.mjs" --json\`.`);
  assert.equal(rewriteAgentMarkdown(`Run \`node ${project}/embed-prompt.mjs <asset>\` for each one. Next.`), `Run \`node "${root}/embed-prompt.mjs" <asset>\` for each one.${fallback} Next.`);
});

test('leaves text without a script path unchanged, tool grants included', () => {
  const text = '---\nname: impeccable\nallowed-tools:\n  - Read\n---\nRead [guide](reference/guide.md). It costs $1, $& and `$$`.\n';
  for (const rewrite of [entry, reference, rewriteAgentMarkdown]) assert.equal(rewrite(text), text);
});

// Fails at a source sync, before any release, when upstream changes its rewrite.
test('reproduces this repository\'s own plugin markdown from its Claude copy', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const markdown = directory => readdirSync(path.join(root, directory), { recursive: true }).map(String).filter(name => name.endsWith('.md')).sort();
  for (const [claude, plugin, rewrite] of [
    ['.claude/skills/impeccable', 'plugin/skills/impeccable', (text, name) => rewriteSkillMarkdown(text, { isEntryPoint: name === 'SKILL.md' })],
    ['.claude/agents', 'plugin/agents', rewriteAgentMarkdown],
  ]) {
    const names = markdown(claude);
    assert.ok(names.length > 0, claude);
    assert.deepEqual(names, markdown(plugin), claude);
    for (const name of names) {
      assert.equal(rewrite(readFileSync(path.join(root, claude, name), 'utf8'), name), readFileSync(path.join(root, plugin, name), 'utf8'), `${claude}/${name}`);
    }
  }
});
