import path from 'node:path';
import { fail, isGatedFile, isSkillEntry, same } from './repack-common.mjs';

// Skill text can only ask an agent to use what the person's client already
// allows. Two checks stop the forms that do more than ask: a frontmatter key,
// which can grant tools or register hooks, and a shell command that the client
// runs when the skill loads. A third stops a copied file of a kind that no
// review has enrolled.

// Every skill file that the capability gate does not bind is a copied one, and
// its extension must be enrolled exactly as written.
export function requireCopiedFileExtensions(skill, enrolled, label) {
  if (!Array.isArray(enrolled) || !enrolled.length || enrolled.some(extension => typeof extension !== 'string' || !/^\.[a-z0-9]+$/.test(extension)) || new Set(enrolled).size !== enrolled.length) {
    fail(`Enrolled ${label} copiedFileExtensions are required, each once, as a dot and lower-case letters or digits.`);
  }
  const others = skill.filter(file => !isGatedFile(file) && !enrolled.includes(path.posix.extname(file.name))).map(file => file.name).sort();
  if (others.length) fail(`${label} skill holds copied files whose extension is not enrolled; review them: ${others.join(', ')}`);
}

// YAML also breaks lines at these characters, so a key after one of them counts.
const LINE_BREAK = /\r\n|[\n\r\u0085\u2028\u2029]/;

// An indented line that reads as a key: any text before a colon that ends the
// line or stands before white space, as in YAML, or a plain key before any
// colon, as the top-level reader takes it. The lookahead keeps a long run of
// spaces from being tried at each length.
const INDENTED_KEY = /^ +(?! )(?:[A-Za-z][A-Za-z0-9_-]*:|.*:(?:\s|$))/;
// What may follow a key that holds such lines: nothing, or a block scalar header.
// Only spaces and tabs are blank, as in YAML, and a trailing comment counts as a value.
const HOLDS_INDENTED_KEYS = /^[ \t]*(?:[|>](?:[1-9][+-]?|[+-][1-9]?)?[ \t]*)?$/;

// A line that starts with one of these keys, at any indentation, quoted or not.
// One grants tools and the other registers hooks, so no enrollment admits them.
const REFUSED_KEY = /^\s*["']?(?:allowed-tools|hooks)["']?\s*:/;

// The top-level frontmatter keys, in file order. This reads lines, not YAML, so
// it refuses every column-0 form that is not a plain key, and an indented key
// under a key that cannot hold one.
function frontmatterKeys(text, label) {
  // The two markers are found on LF and CRLF lines only. A --- after any other
  // break must not end the block and hide the keys under it.
  const lines = text.split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && line.startsWith('---'));
  if (lines[0] !== '---' || lines[end] !== '---') fail(`${label} SKILL.md needs a frontmatter block between two --- lines.`);
  const keys = [];
  let holdsIndentedKeys = false;
  for (const line of lines.slice(1, end).flatMap(line => line.split(LINE_BREAK))) {
    if (REFUSED_KEY.test(line)) fail(`${label} SKILL.md frontmatter has a line that starts with allowed-tools or hooks: ${line}`);
    // YAML indents only with spaces. A YAML parser can read a key after a leading
    // tab as a top-level one, so only a leading space marks an indented line.
    const [, key, value] = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/.exec(line) ?? [];
    if (key) {
      keys.push(key);
      holdsIndentedKeys = HOLDS_INDENTED_KEYS.test(value);
    } else if (/^[^ ]/.test(line) || (!holdsIndentedKeys && INDENTED_KEY.test(line))) {
      fail(`Unsupported ${label} SKILL.md frontmatter line: ${line}`);
    }
  }
  return keys;
}

export function requireFrontmatterKeys(skill, enrolled, label) {
  if (!Array.isArray(enrolled) || !enrolled.length || enrolled.some(key => typeof key !== 'string')) fail(`Enrolled ${label} skillFrontmatterKeys are required.`);
  const entries = skill.filter(isSkillEntry);
  if (!entries.length) fail(`${label} skill needs a SKILL.md.`);
  for (const entry of entries) {
    const keys = frontmatterKeys(entry.bytes.toString('utf8'), label).sort();
    same(keys, [...enrolled].sort(), `${label} SKILL.md frontmatter keys differ from the enrolled ones; review the change. Found: ${keys.join(', ')}`);
  }
}

// Claude Code runs !`command` and a fence opened with ```! before the model sees
// the text. The match is broad: it ignores where in the file the form stands.
const LOAD_TIME_COMMAND = /!`|(?:`{3}|~{3})[ \t]*!/;

export function requireNoLoadTimeCommands(files, label) {
  const found = files.find(file => /\.md$/i.test(file.name) && LOAD_TIME_COMMAND.test(file.bytes.toString('utf8')));
  if (found) fail(`${label} package markdown holds a command that runs when the skill loads: ${found.name}`);
}
