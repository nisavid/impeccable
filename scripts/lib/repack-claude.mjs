import { safePath } from './repack-zip.mjs';
import { checkedFile, fail, FORK_REPOSITORY_URL, hash, inventory, isGatedFile, isRuntimeFile, jsonBytes, REQUIRED_SKILL_FILES, requireSkillIdentity, same, skillFrontmatter, validateSupportLinks } from './repack-common.mjs';
import { AGENT_SOURCE_PREFIX, HOOKS_SOURCE, needsReviewedPin, SKILL_SOURCE_PREFIX } from './repack-claude-review.mjs';
import { PROJECT_SCRIPTS, rewriteAgentMarkdown, rewriteSkillMarkdown } from './repack-claude-rewrite.mjs';

// Catalog identity for the Claude marketplace snapshot. A distinct name keeps
// the fork's catalog beside upstream's `impeccable` marketplace in one client
// configuration; the plugin itself keeps the name `impeccable`.
export const CLAUDE_MARKETPLACE_NAME = 'nisavid-impeccable';
export const CLAUDE_MARKETPLACE_OWNER = { name: 'nisavid' };
export const CLAUDE_MARKETPLACE_DIRECTORY = 'claude-marketplace';

const PLUGIN_PREFIX = 'plugins/impeccable/';
const PLUGIN_LAUNCHER = '${CLAUDE_PLUGIN_ROOT}/skills/impeccable/scripts/impeccable';
// The PowerShell half of the dual-shell hook form names the Windows launcher.
const PLUGIN_WINDOWS_LAUNCHER = '$env:CLAUDE_PLUGIN_ROOT\\skills\\impeccable\\scripts\\impeccable.cmd';
const HOOKS_SOURCE_PREFIX = 'plugin/hooks/';

const ENROLLMENT_KEYS = ['agentsPrefix', 'excludedSourcePaths', 'hooks', 'projectHooksPath', 'skillPrefix', 'sourceFiles'];

function requireEnrollment(claude) {
  if (!claude || typeof claude !== 'object' || Object.keys(claude).sort().join() !== ENROLLMENT_KEYS.join() ||
      typeof claude.skillPrefix !== 'string' || typeof claude.agentsPrefix !== 'string' || typeof claude.projectHooksPath !== 'string' ||
      !claude.hooks || typeof claude.hooks !== 'object' || !Array.isArray(claude.sourceFiles) ||
      !Array.isArray(claude.excludedSourcePaths) || claude.excludedSourcePaths.some(entry => typeof entry !== 'string')) {
    fail('Complete Claude enrollment required.');
  }
  safePath(claude.skillPrefix, true); safePath(claude.agentsPrefix, true); safePath(claude.projectHooksPath);
  if (!claude.skillPrefix.endsWith('/') || !claude.agentsPrefix.endsWith('/')) fail('Unsupported Claude layout enrollment.');
  same(claude.excludedSourcePaths, [...new Set(claude.excludedSourcePaths)].sort(), 'Claude exclusions must be sorted and unique.');
  for (const excluded of claude.excludedSourcePaths) {
    safePath(excluded);
    if (!excluded.startsWith('plugin/') || excluded.startsWith(HOOKS_SOURCE_PREFIX) || excluded.startsWith(AGENT_SOURCE_PREFIX) || excluded.startsWith(SKILL_SOURCE_PREFIX)) {
      fail(`Claude exclusion must name a plugin file outside the skill, agents, and hooks: ${excluded}`);
    }
  }
}

// The plugin paths that the signed Claude copy supplies.
export const isBuiltFromSignedCopy = path => path.startsWith(SKILL_SOURCE_PREFIX) || path.startsWith(AGENT_SOURCE_PREFIX);

// The staged listing is every file of the selected commit's plugin/ subtree.
// Each must be pinned, on the reviewed exclusion list, or copied content, which
// is compared with the built files instead. Each pinned or excluded path must be
// staged.
function requireCompleteInventory(listing, claude) {
  if (!Array.isArray(listing) || listing.some(entry => typeof entry !== 'string')) fail('A staged listing of the plugin tree is required.');
  const enrolled = new Set([...claude.sourceFiles.map(pin => pin.path), ...claude.excludedSourcePaths]);
  const staged = new Set(listing);
  const isCopiedContent = entry => isBuiltFromSignedCopy(entry) && !needsReviewedPin(entry);
  const unlisted = listing.filter(entry => !enrolled.has(entry) && !isCopiedContent(entry)).sort();
  if (unlisted.length) fail(`Staged plugin file is not enrolled: ${unlisted[0]}`);
  const missing = [...enrolled].filter(entry => !staged.has(entry)).sort();
  if (missing.length) fail(`Enrolled plugin path is missing from the staged plugin tree: ${missing[0]}`);
}

// Splits the reviewed pins into the hooks file, whose bytes the package takes
// from the source commit, and the pins that built files must match.
function classifyPins(pins) {
  const reviewed = new Map();
  let hooks;
  for (const pin of pins) {
    const isAgent = pin.path.startsWith(AGENT_SOURCE_PREFIX) && !pin.path.slice(AGENT_SOURCE_PREFIX.length).includes('/');
    if (pin.path === HOOKS_SOURCE) hooks = pin;
    else if (isAgent || pin.path.startsWith(SKILL_SOURCE_PREFIX)) reviewed.set(pin.path, pin);
    else fail(`Unsupported Claude supplemental source: ${pin.path}`);
    if ((pin === hooks || isAgent) && pin.mode !== 0o644) fail('Claude hooks and agents must be pinned as 0644 files.');
  }
  if (!hooks) fail('Claude hooks source required.');
  return { reviewed, hooks };
}

// Builds one folder of the plugin from the signed Claude copy: each markdown
// file through the rewrite, and every other file as signed.
function buildFromSignedCopy(archive, archivePrefix, pluginPrefix, rewrite) {
  return archive.filter(file => file.name.startsWith(archivePrefix)).map(({ name: source, mode, bytes }) => {
    const name = source.slice(archivePrefix.length);
    const built = { name, pluginPath: `${pluginPrefix}${name}`, mode, bytes, origin: 'signed-archive', source };
    if (!name.endsWith('.md')) return built;
    const text = bytes.toString('utf8');
    const rewritten = rewrite(text, { isEntryPoint: name === 'SKILL.md' });
    return rewritten === text ? built : { ...built, bytes: Buffer.from(rewritten), origin: 'signed-archive-rewritten', sourceSha256: hash(bytes) };
  });
}

// Nothing authenticates the staged tree, so it supplies no byte of these files.
// Comparing it with them can only stop a build.
function requireStagedEquality(built, pluginListing, pluginFiles) {
  if (!Array.isArray(pluginFiles)) fail('The staged Claude skill and agent files are required.');
  same(pluginFiles.map(file => file.path).sort(), pluginListing.filter(isBuiltFromSignedCopy).sort(), 'Staged Claude skill and agent files differ from the staged listing.');
  const staged = new Map(pluginFiles.map(file => [file.path, file]));
  for (const { pluginPath, mode, bytes } of built) {
    const file = staged.get(pluginPath);
    if (!file) fail(`Signed Claude file is missing from the staged plugin tree: ${pluginPath}`);
    if (file.mode !== mode || !bytes.equals(file.bytes)) fail(`Staged plugin file differs from the file built from the signed Claude copy: ${pluginPath}`);
    staged.delete(pluginPath);
  }
  if (staged.size) fail(`Staged plugin file is missing from the signed Claude copy: ${[...staged.keys()].sort()[0]}`);
}

function requireReviewedPins(built, pins) {
  const expected = built.filter(file => needsReviewedPin(file.pluginPath));
  same(expected.map(file => file.pluginPath).sort(), [...pins.keys()].sort(), 'Built Claude files that need a reviewed pin differ from the pinned ones.');
  for (const { pluginPath, mode, bytes } of expected) {
    const pin = pins.get(pluginPath);
    if (pin.mode !== mode || pin.sha256 !== hash(bytes)) fail(`Built Claude file differs from its reviewed pin: ${pluginPath}`);
  }
}

// The guarded launcher call, run directly or through `sh`.
const GUARDED_COMMAND = /^\[ ! -f "([^"]*)" \] \|\| (?:sh )?"([^"]*)" hook$/;
// Upstream's wrapper that lets one string run in both a POSIX shell and
// PowerShell: the guarded call, then the same guard and call for PowerShell.
const DUAL_SHELL_COMMAND = /^echo \\' >\/dev\/null; (.*) # \\' \| Out-Null; if \(Test-Path -LiteralPath "([^"]*)"\) \{ & "([^"]*)" hook \}$/;

// Every launcher operand must be the whole launcher path, so a command that
// names another file beginning with that path is not rooted.
function runsPluginLauncher(command) {
  const [, wrapped, ...windows] = DUAL_SHELL_COMMAND.exec(command) ?? [];
  const guarded = GUARDED_COMMAND.exec(wrapped ?? command);
  if (!guarded) fail(`Unsupported Claude hook command form: ${command}`);
  return guarded.slice(1).every(operand => operand === PLUGIN_LAUNCHER) && windows.every(operand => operand === PLUGIN_WINDOWS_LAUNCHER);
}

function requireHookGroups(hooks) {
  for (const [event, groups] of Object.entries(hooks.hooks)) {
    if (!Array.isArray(groups) || groups.some(group => !Array.isArray(group?.hooks))) fail(`Claude hook event must be an array of groups that each hold a hooks array: ${event}`);
  }
}

function requirePluginRootedHooks(hooks) {
  const handlers = Object.values(hooks.hooks).flatMap(groups => groups.flatMap(group => group.hooks));
  const strings = [];
  (function collect(value) {
    if (typeof value === 'string') strings.push(value);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  })(hooks);
  if (!handlers.length || handlers.some(handler => handler?.type !== 'command' || typeof handler.command !== 'string' || !runsPluginLauncher(handler.command)) ||
      strings.some(value => value.includes('CLAUDE_PROJECT_DIR') || value.includes('.claude/skills') || value.includes('.claude\\skills'))) {
    fail('Claude hooks must be rooted at CLAUDE_PLUGIN_ROOT.');
  }
}

function claudeHooks(archiveFiles, claude, pin) {
  let hooks;
  try {
    hooks = JSON.parse(pin.bytes);
  } catch (error) {
    throw new Error('Malformed Claude hooks manifest.', { cause: error });
  }
  same(hooks, claude.hooks, 'Upstream Claude hooks changed; review integration enrollment.');
  let project;
  try {
    project = JSON.parse(checkedFile(archiveFiles, claude.projectHooksPath).bytes);
  } catch (error) {
    if (error.message.startsWith('Missing support file')) throw error;
    throw new Error('Malformed upstream Claude project hooks.', { cause: error });
  }
  if (!hooks?.hooks || typeof hooks.hooks !== 'object' || !project?.hooks || typeof project.hooks !== 'object') fail('Malformed Claude hooks manifest.');
  same(Object.keys(hooks.hooks).sort(), Object.keys(project.hooks).sort(), 'Claude plugin hook events differ from upstream Claude events.');
  requireHookGroups(hooks);
  requirePluginRootedHooks(hooks);
  return { name: 'hooks/hooks.json', mode: pin.mode, bytes: pin.bytes, origin: 'source-commit', source: pin.path };
}

const sortedNames = files => files.map(file => file.name).sort();

// A skill that declares `allowed-tools` grants tool use ahead of time, so it gets
// a review. The match is loose: any mention in the frontmatter stops the build.
function requireNoToolGrant(skill) {
  const { bytes } = skill.find(file => file.name === 'SKILL.md');
  if (/(?<!dis)allowed-tools/i.test(skillFrontmatter(bytes.toString('utf8')))) fail('Signed Claude SKILL.md declares allowed-tools; review the tool grant.');
}

// The Codex skill nests its own subagents under agents/; the Claude plugin
// ships agents at its root instead, so that folder is Codex-only. Everything
// else in the enrolled runtime, executable, and required inventories applies
// to the Claude skill exactly, byte for byte and mode for mode.
function requireEnrolledRuntime(skill, codexSkill, policy) {
  const shared = names => names.filter(name => !name.startsWith('agents/')).sort();
  const files = new Map(skill.map(file => [file.name, file]));
  for (const name of new Set([...REQUIRED_SKILL_FILES, ...shared(policy.requiredSkillFiles)])) checkedFile(files, name);
  same(sortedNames(skill.filter(file => isRuntimeFile(file.name))), shared(policy.runtimeFiles), 'Claude runtime-file inventory differs from the enrolled runtime.');
  same(sortedNames(skill.filter(file => file.mode & 0o111)), shared(policy.executableFiles), 'Claude executable inventory differs from the enrolled executables.');
  const codex = new Map(codexSkill.map(file => [file.name, file]));
  for (const file of skill.filter(isGatedFile)) {
    const expected = codex.get(file.name);
    if (!expected || expected.mode !== file.mode || !expected.bytes.equals(file.bytes)) fail(`Claude runtime differs from the enrolled Codex runtime: ${file.name}`);
  }
}

export function buildClaudePackage({ archive, codexSkill, policy, pins: pinList, pluginListing, pluginFiles, sourceMap, manifest, version, provenance }) {
  const { claude } = policy;
  requireEnrollment(claude);
  const pins = classifyPins(pinList);
  requireCompleteInventory(pluginListing, claude);
  const skill = buildFromSignedCopy(archive, claude.skillPrefix, SKILL_SOURCE_PREFIX, rewriteSkillMarkdown);
  const agents = buildFromSignedCopy(archive, claude.agentsPrefix, AGENT_SOURCE_PREFIX, rewriteAgentMarkdown);
  if (agents.some(file => file.name.includes('/'))) fail('Unexpected nested Claude agent path.');
  requireSkillIdentity(skill);
  requireNoToolGrant(skill);
  requireStagedEquality([...skill, ...agents], pluginListing, pluginFiles);
  requireReviewedPins([...skill, ...agents], pins.reviewed);
  requireEnrolledRuntime(skill, codexSkill, policy);
  validateSupportLinks(skill, new Map(skill.map(file => [file.name, file])));
  // The listing now equals the hooks file, the enrolled exclusions, and the paths
  // of the signed copy, all of which the reservation binds.
  const pluginTree = { listingSha256: hash(jsonBytes([...pluginListing].sort())), files: pluginListing.length, excludedSourcePaths: claude.excludedSourcePaths };
  const archiveFiles = new Map(archive.map(file => [file.name, file]));
  const hooks = claudeHooks(archiveFiles, claude, pins.hooks);
  const metadata = {
    name: manifest.name,
    version,
    description: manifest.description,
    author: manifest.author,
    homepage: manifest.homepage,
    repository: FORK_REPOSITORY_URL,
    ...(Object.hasOwn(manifest, 'license') && { license: policy.license }),
    ...(Object.hasOwn(manifest, 'keywords') && { keywords: manifest.keywords }),
    skills: './skills/',
  };
  const payload = [
    ...skill.map(file => ({ ...file, name: `skills/impeccable/${file.name}` })),
    ...agents.map(file => ({ ...file, name: `agents/${file.name}` })),
    hooks,
    ...policy.licenseFiles.map(license => ({ ...checkedFile(sourceMap, license.name), origin: 'source-commit', source: license.name })),
    { name: '.claude-plugin/plugin.json', mode: 0o644, bytes: jsonBytes(metadata), origin: 'generated' },
  ].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const file of payload) {
    safePath(file.name);
    if (file.name.endsWith('.md') && file.bytes.toString('utf8').includes(PROJECT_SCRIPTS)) fail(`Claude package references the project-relative skill path: ${file.name}`);
  }
  const files = payload.map(({ name, mode, bytes }) => ({ name, mode, bytes }));
  const release = {
    schema: 1,
    format: 'claude-code-plugin',
    pluginTree,
    ...provenance,
    transformations: [
      'Build every skill and agent file from the signed Claude provider copy, passing markdown through the reviewed rewrite of project-relative script paths, and require the result to equal the staged upstream plugin files.',
      'Require the skill runtime, executable, and required inventories to equal the enrolled ones apart from the Codex-only agents folder, byte for byte against the Codex runtime.',
      'Copy the pinned upstream plugin hooks, rooted at CLAUDE_PLUGIN_ROOT, from the source commit without changing any handler field.',
      'Copy source-bound license and notices; generate the Claude manifest with upstream authorship and metadata, the fork repository, and the allocated repack version.',
    ],
    inputMapping: payload.filter(file => file.origin !== 'generated')
      .map(file => ({ origin: file.origin, source: file.source, ...(file.sourceSha256 && { sourceSha256: file.sourceSha256 }), destination: file.name, mode: file.mode, sha256: hash(file.bytes) })),
    inventory: inventory(files),
  };
  files.push({ name: 'RELEASE.json', mode: 0o644, bytes: jsonBytes(release) });
  const catalog = {
    name: CLAUDE_MARKETPLACE_NAME,
    owner: CLAUDE_MARKETPLACE_OWNER,
    plugins: [{ name: metadata.name, source: './plugins/impeccable', description: metadata.description, version }],
  };
  const tree = [
    { name: '.claude-plugin/marketplace.json', mode: 0o644, bytes: jsonBytes(catalog) },
    ...files.map(file => ({ ...file, name: `${PLUGIN_PREFIX}${file.name}` })),
  ].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const record = {
    marketplace: CLAUDE_MARKETPLACE_DIRECTORY,
    catalogName: catalog.name,
    name: metadata.name,
    version,
    manifestSha256: hash(jsonBytes(metadata)),
    marketplaceCatalogSha256: hash(jsonBytes(catalog)),
    provenanceSha256: hash(jsonBytes(release)),
    agents: sortedNames(agents),
    hookEvents: Object.keys(claude.hooks.hooks).sort(),
    pluginTree,
    tree: inventory(tree),
  };
  return { files: tree, catalog, record };
}
