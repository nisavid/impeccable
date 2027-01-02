import { createHash } from 'node:crypto';
import path from 'node:path';
import { inlineLinkDestinations } from './repack-markdown.mjs';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const jsonBytes = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
export const fail = message => { throw new Error(message); };

export function same(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(message);
}

export function digest(value) {
  if (!/^[0-9a-f]{64}$/.test(value)) fail('Invalid pinned SHA-256.');
}

export function checkedFile(files, name) {
  const file = files.get(name);
  if (!file) fail(`Missing support file: ${name}`);
  return file;
}

export function inventory(files) {
  return [...files].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    .map(file => ({ path: file.name, mode: file.mode, size: file.bytes.length, sha256: hash(file.bytes) }));
}

// The repository that every generated manifest names.
export const FORK_REPOSITORY_URL = 'https://github.com/nisavid/impeccable';

// Skill files that every package needs, whatever the policy enrolls.
export const REQUIRED_SKILL_FILES = ['SKILL.md', 'scripts/impeccable', 'scripts/impeccable.cmd', 'scripts/VERSION'];

// The digest a reservation carries as binding.inputsSha256.
export const inputsDigest = ({ pin, policy }) => hash(jsonBytes({ pin, policy }));

// Defines the policy's `runtimeFiles` inventory: everything under scripts/ and
// agents/ in the skill tree, plus executable extensions anywhere. Folder names
// and extensions match in any letter case.
export const isRuntimeFile = name => /^(?:scripts|agents)\/|\.(?:js|mjs|cjs|sh|cmd|bat|ps1|py|rb|pl|wasm|exe|dll|so|dylib)$/i.test(name);

// The skill files the capability gate binds: runtime files, and every other
// file with an executable bit.
export const isGatedFile = file => isRuntimeFile(file.name) || (file.mode & 0o111) !== 0;

// A SKILL.md in any folder. A filesystem that ignores letter case finds it under
// any spelling of the name.
export const isSkillEntry = file => path.posix.basename(file.name).toLowerCase() === 'skill.md';

export function requireSkillIdentity(skill) {
  const files = new Map(skill.map(file => [file.name, file]));
  const skillText = checkedFile(files, 'SKILL.md').bytes.toString('utf8');
  const frontmatter = /^---\r?\n([\s\S]*?)(?<=\n)---[ \t]*(?:\r?\n|$)/.exec(skillText)?.[1] ?? '';
  const names = [...frontmatter.matchAll(/^name:[ \t]*(.*)$/gm)];
  if (names.length !== 1 || names[0][1].trim() !== 'impeccable') fail('Unexpected upstream skill identity.');
  if (skill.some(file => file.name !== 'SKILL.md' && isSkillEntry(file))) fail('Unexpected nested skill.');
}

export function validateSupportLinks(skill, files) {
  for (const file of skill.filter(file => file.name.endsWith('.md'))) {
    for (const destination of inlineLinkDestinations(file.bytes.toString('utf8'))) {
      // The path ends at the first query or fragment delimiter. Cut there before
      // decoding, so an encoded delimiter stays part of the file name.
      const target = destination.split(/[?#]/)[0];
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.includes('{{')) continue;
      let decoded;
      try {
        decoded = decodeURIComponent(target);
      } catch {
        fail(`Invalid percent encoding in relative support reference: ${file.name}: ${target}`);
      }
      const resolved = path.posix.join(path.posix.dirname(file.name), decoded);
      const directory = resolved.replace(/\/$/, '');
      const escapesRoot = path.posix.isAbsolute(decoded) || directory === '..' || directory.startsWith('../');
      const missing = directory !== '.' && !files.has(resolved) && !skill.some(entry => entry.name.startsWith(`${directory}/`));
      if (escapesRoot || missing) {
        fail(`Missing or escaping relative support reference: ${file.name}: ${target}`);
      }
    }
  }
}
