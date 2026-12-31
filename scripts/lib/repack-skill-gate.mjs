import { fail, same } from './repack-common.mjs';

// Skill text can only ask an agent to use what the person's client already
// allows. These checks stop the two forms that do more than ask: a frontmatter
// key, which can grant tools or register hooks, and a shell command that the
// client runs when the skill loads.

// YAML also breaks lines at these characters, so a key after one of them counts.
const LINE_BREAK = /\r\n|[\n\r\u0085\u2028\u2029]/;

// The top-level frontmatter keys, in file order. This reads lines, not YAML, so
// it refuses every column-0 form that is not a plain key.
function frontmatterKeys(text, label) {
  // The two markers are found on LF and CRLF lines only. A --- after any other
  // break must not end the block and hide the keys under it.
  const lines = text.split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && line.startsWith('---'));
  if (lines[0] !== '---' || lines[end] !== '---') fail(`${label} SKILL.md needs a frontmatter block between two --- lines.`);
  // YAML indents only with spaces. A YAML parser can read a key after a leading
  // tab as a top-level one, so only a leading space marks an indented line.
  return lines.slice(1, end).flatMap(line => line.split(LINE_BREAK)).filter(line => /^[^ ]/.test(line)).map(line => {
    const key = /^([A-Za-z][A-Za-z0-9_-]*):/.exec(line)?.[1];
    if (!key) fail(`Unsupported ${label} SKILL.md frontmatter line: ${line}`);
    return key;
  });
}

export function requireFrontmatterKeys(skill, enrolled, label) {
  if (!Array.isArray(enrolled) || !enrolled.length || enrolled.some(key => typeof key !== 'string')) fail(`Enrolled ${label} skillFrontmatterKeys are required.`);
  const keys = frontmatterKeys(skill.find(file => file.name === 'SKILL.md').bytes.toString('utf8'), label).sort();
  same(keys, [...enrolled].sort(), `${label} SKILL.md frontmatter keys differ from the enrolled ones; review the change. Found: ${keys.join(', ')}`);
}

// Claude Code runs !`command` and a fence opened with ```! before the model sees
// the text. The match is broad: it ignores where in the file the form stands.
const LOAD_TIME_COMMAND = /!`|(?:`{3}|~{3})[ \t]*!/;

export function requireNoLoadTimeCommands(files, label) {
  const found = files.find(file => /\.md$/i.test(file.name) && LOAD_TIME_COMMAND.test(file.bytes.toString('utf8')));
  if (found) fail(`${label} package markdown holds a command that runs when the skill loads: ${found.name}`);
}
