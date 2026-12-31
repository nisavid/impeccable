// The fork's reviewed port of upstream's plugin rewrite
// (`rewritePluginMarkdown`, `rewritePluginAgentMarkdown`, and `quoteLauncher` in
// scripts/lib/plugin-paths.js). It turns the signed Claude provider copy's
// markdown into the plugin form. The procedure revision binds this file, so it
// must not import upstream's modules or read any file.
//
// One upstream step is left out on purpose: upstream strips `allowed-tools` from
// the SKILL.md frontmatter. Here it stays, so the builder's check of the
// frontmatter keys sees it. Enrolling it for Claude does not build: upstream's
// plugin copy lacks the key, and the built file must equal that copy.
//
// Every replacement is a function, so no `$` in it is read as a pattern.
export const PROJECT_SCRIPTS = '.claude/skills/impeccable/scripts';

const PLUGIN_AGENT_SCRIPTS = '${CLAUDE_PLUGIN_ROOT}/skills/impeccable/scripts';

const SETUP_FALLBACK_TEXT =
  'That base directory resolves every `.claude/skills/impeccable/scripts/impeccable <verb>` command in this skill and its references, ' +
  'and `.claude/skills/impeccable/scripts` is the fallback only when the runtime reports no base directory.';
const SETUP_PLUGIN_TEXT =
  'Every `"${CLAUDE_SKILL_DIR}/scripts/impeccable" <verb>` command in this skill and its references resolves against that base directory. ' +
  'In reference files, replace the skill-base-dir placeholder with this directory before running commands; it is not a shell variable.';

const AGENT_EMBED_FALLBACK =
  ' When that script path is unreachable in your environment, write the same prompt to ' +
  '`<asset>.prompt.txt` beside the asset and note it in your manifest so the parent can embed it.';

// PowerShell runs a quoted path only behind its call operator.
const quoteLauncher = (directory, windowsCmd) => windowsCmd ? `& "${directory}/scripts/impeccable.cmd"` : `"${directory}/scripts/impeccable"`;

// Claude Code substitutes ${CLAUDE_SKILL_DIR} only in SKILL.md, the entry point.
// Every other skill file is a reference and keeps the <skill-base-dir> placeholder.
export function rewriteSkillMarkdown(text, { isEntryPoint }) {
  const directory = isEntryPoint ? '${CLAUDE_SKILL_DIR}' : '<skill-base-dir>';
  return text
    .replaceAll(SETUP_FALLBACK_TEXT, () => SETUP_PLUGIN_TEXT)
    .replaceAll(PROJECT_SCRIPTS, () => `${directory}/scripts`)
    .replaceAll('<skill-base-dir>', () => directory)
    .replace(/node (\$\{CLAUDE_SKILL_DIR\}|<skill-base-dir>)\/scripts\/([^\s`"]+)/g, (_, base, script) => `node "${base}/scripts/${script}"`)
    .replace(/(?<!["\w/])(\$\{CLAUDE_SKILL_DIR\}|<skill-base-dir>)\/scripts\/impeccable(\.cmd)?(?=[\s`])/g, (_, base, cmd) => quoteLauncher(base, Boolean(cmd)));
}

// A spawned agent never loads SKILL.md, so its paths use the plugin root.
export function rewriteAgentMarkdown(text) {
  return text
    .replaceAll(PROJECT_SCRIPTS, () => PLUGIN_AGENT_SCRIPTS)
    .replace(/node \$\{CLAUDE_PLUGIN_ROOT\}\/skills\/impeccable\/scripts\/([^\s`"]+)/g, (_, script) => `node "${PLUGIN_AGENT_SCRIPTS}/${script}"`)
    .replace(/`node "\$\{CLAUDE_PLUGIN_ROOT\}\/skills\/impeccable\/scripts\/embed-prompt\.mjs"[^`]*`[^.]*\./g, sentence => `${sentence}${AGENT_EMBED_FALLBACK}`);
}
