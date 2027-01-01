import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signBundle, publicKeyHex } from '../../scripts/sign-bundle.mjs';
import { writeZip } from '../../scripts/lib/repack-zip.mjs';
import { sha256 } from '../../scripts/repack.mjs';

export const json = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
// The literal origins the package guard reads from runtime bytes: every http(s)
// scheme, host, and optional port. Tests that splice the in-tree launcher into a
// fixture enroll what that launcher holds, so they exercise the repack tooling
// rather than the wording of upstream's messages. Same pattern as
// scripts/lib/repack-package.mjs; the guard's own negative tests keep it honest.
export const literalOrigins = bytes => [...new Set([...bytes.toString('utf8').matchAll(/https?:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?/g)].map(match => match[0]))].sort();
// Always copies, so that an in-place edit reaches only the entry it is made on.
export const file = (name, content, mode = 0o644) => ({ name, bytes: Buffer.from(content), mode });

// The platform assets the build requires, restated here so that a change to the
// builder's list fails a test. Each asset gets its own repeated digit.
export const engineAssets = ['impeccable-darwin-arm64', 'impeccable-darwin-x64', 'impeccable-linux-x64', 'impeccable-linux-arm64', 'impeccable-windows-x64.exe'];
export const engineRecord = (version, digit, asset = 'impeccable-linux-x64') => `${version} ${asset} ${digit.repeat(64)}\n`;
export const engineManifest = (version, digits, assets = engineAssets) => assets.map((asset, index) => engineRecord(version, digits[index], asset)).join('');

// Mirrors the shape of upstream's Claude project hooks and plugin hooks: the
// project form roots at CLAUDE_PROJECT_DIR, the plugin form at CLAUDE_PLUGIN_ROOT
// with the sh guard, the VS Code `windows` sibling, and an `env` field.
function claudeHooks(scripts, { plugin = false } = {}) {
  const launcher = `${scripts}/impeccable`;
  const command = plugin ? `[ ! -f "${launcher}" ] || sh "${launcher}" hook` : `[ ! -f "${launcher}" ] || "${launcher}" hook`;
  const windowsPath = `${scripts}/impeccable.cmd`.replaceAll('/', '\\');
  const fields = plugin ? { windows: `cmd /c if exist ${windowsPath} ${windowsPath} hook`, env: { IMPECCABLE_HOOK_HARNESS: 'vscode' } } : {};
  const handler = (timeout, statusMessage) => ({ type: 'command', command, ...fields, timeout, statusMessage });
  return {
    hooks: {
      SessionStart: [{ hooks: [handler(5, 'Preparing build session')] }],
      PostToolUse: [{ matcher: 'Edit|Write', hooks: [handler(5, 'Checking UI changes')] }],
      Stop: [{ hooks: [handler(30, 'Design deep pass')] }],
    },
  };
}

export const claudeProjectSkill = '---\nname: impeccable\nversion: 4.8.0\n---\nRun `.claude/skills/impeccable/scripts/impeccable context`. Read [guide](reference/guide.md).\n';
export const claudePluginSkill = '---\nname: impeccable\nversion: 4.8.0\n---\nRun `"${CLAUDE_SKILL_DIR}/scripts/impeccable" context`. Read [guide](reference/guide.md).\n';
export const claudeProjectAgent = '---\nname: impeccable-documenter\n---\nRun `.claude/skills/impeccable/scripts/impeccable document`.\n';
export const claudePluginAgent = '---\nname: impeccable-documenter\n---\nRun `${CLAUDE_PLUGIN_ROOT}/skills/impeccable/scripts/impeccable document`.\n';

// The reservation's input binding, restated here so that a change to the
// tool's own expression fails a test.
const inputsDigest = ({ pin, policy }) => sha256(json({ pin, policy }));

// Restated here so that a change to the builder's rule for reviewed pins fails a test.
const isPinned = path => path === 'plugin/hooks/hooks.json' || path.startsWith('plugin/agents/');
const isSkillOrAgent = path => path.startsWith('plugin/skills/impeccable/') || path.startsWith('plugin/agents/');

export function fixture(changeSkill = () => {}, runtimeOrigins = [], { claude = true, changeClaude = () => {}, keys = generateKeyPairSync('ed25519') } = {}) {
  const { privateKey, publicKey } = keys;
  const skills = [file('SKILL.md', '---\nname: impeccable\nversion: 4.8.0\n---\nRead [guide](reference/guide.md).\n'), file('reference/guide.md', 'Guide\n'), file('scripts/impeccable', '#!/bin/sh\nprintf "fixture engine\\n"\n', 0o755), file('scripts/impeccable.cmd', '@echo off\r\n'), file('scripts/VERSION', '0.1.18\n'), file('scripts/engine-checksums.txt', engineManifest('0.1.18', '01234')), file('agents/impeccable_documenter.toml', 'name = "impeccable_documenter"\n')];
  const windows = 'cmd /c if exist ".codex\\skills\\impeccable\\scripts\\impeccable.cmd" ".codex\\skills\\impeccable\\scripts\\impeccable.cmd" hook';
  const nativeWindows = 'cmd /c if exist "${PLUGIN_ROOT}\\skills\\impeccable\\scripts\\impeccable.cmd" "${PLUGIN_ROOT}\\skills\\impeccable\\scripts\\impeccable.cmd" hook';
  const launcher = '".codex/skills/impeccable/scripts/impeccable"';
  const command = `[ ! -f ${launcher} ] || ${launcher} hook`;
  const projectHooks = { hooks: { PostToolUse: [{ matcher: 'Edit|Write|apply_patch', hooks: [{ type: 'command', command, commandWindows: windows, timeout: 5, statusMessage: 'Checking UI changes' }] }], Stop: [{ hooks: [{ type: 'command', command, commandWindows: windows, timeout: 30, statusMessage: 'Design deep pass' }] }] } };
  const hooks = JSON.parse(JSON.stringify(projectHooks).replaceAll('.codex/skills/impeccable', '${PLUGIN_ROOT}/skills/impeccable'));
  hooks.hooks.PostToolUse[0].hooks[0].commandWindows = nativeWindows;
  hooks.hooks.Stop[0].hooks[0].commandWindows = nativeWindows;
  const manifest = { name: 'impeccable', version: '4.8.0', description: 'Design', author: { name: 'Upstream author' }, homepage: 'https://impeccable.style', repository: 'https://github.com/pbakaus/impeccable', skills: './.claude/skills/' };
  changeSkill(skills);
  // The Claude provider copy shares the runtime bytes and differs in markdown.
  const claudeArchive = {
    skill: [file('SKILL.md', claudeProjectSkill), ...skills.filter(entry => entry.name !== 'SKILL.md' && !entry.name.startsWith('agents/')).map(entry => file(entry.name, entry.bytes, entry.mode))],
    agents: [file('impeccable-documenter.md', claudeProjectAgent)],
    settings: file('.claude/settings.json', json(claudeHooks('${CLAUDE_PROJECT_DIR}/.claude/skills/impeccable/scripts'))),
  };
  // Upstream's plugin skill, agents, and hooks: the provider copy, with the
  // markdown that upstream rewrites for its plugin, plus the plugin hooks.
  const claudeSources = [
    ...claudeArchive.skill.map(entry => file(`plugin/skills/impeccable/${entry.name}`, entry.name === 'SKILL.md' ? claudePluginSkill : entry.bytes, entry.mode)),
    file('plugin/agents/impeccable-documenter.md', claudePluginAgent),
    file('plugin/hooks/hooks.json', json(claudeHooks('${CLAUDE_PLUGIN_ROOT}/skills/impeccable/scripts', { plugin: true }))),
  ];
  changeClaude({ archive: claudeArchive, sources: claudeSources });
  const universal = writeZip([
    ...skills.map(f => ({ ...f, name: `.codex/skills/impeccable/${f.name}` })),
    file('.codex/hooks.json', json(projectHooks)),
    ...claudeArchive.skill.map(f => ({ ...f, name: `.claude/skills/impeccable/${f.name}` })),
    ...claudeArchive.agents.map(f => ({ ...f, name: `.claude/agents/${f.name}` })),
    ...(claudeArchive.settings ? [claudeArchive.settings] : []),
  ]);
  const signature = json(signBundle(universal, '4.8.0', privateKey, { enrolled: publicKeyHex(publicKey) }));
  const sources = [file('LICENSE', 'Apache fixture\n'), file('NOTICE.md', 'Attribution fixture\n'), file('.claude-plugin/plugin.json', json(manifest)), file('scripts/lib/assets/plugin-icon.png', 'icon')];
  const asset = (id, name, bytes) => ({ id, name, size: bytes.length, sha256: sha256(bytes) });
  const pin = { schema: 1, repository: 'pbakaus/impeccable', version: '4.8.0', releaseId: 101, tag: 'skill-v4.8.0', tagObject: 'a'.repeat(40), commit: 'b'.repeat(40), assets: [asset(1, 'universal.zip', universal), asset(2, 'universal.zip.sig.json', signature)], sourceFiles: sources.map(f => ({ path: f.name, mode: f.mode, sha256: sha256(f.bytes) })) };
  const policy = { schema: 1, repository: 'pbakaus/impeccable', keyId: 'enrolled', publicKey: publicKeyHex(publicKey), license: 'Apache-2.0', reviewedUpstreamVersion: '4.8.0', skillFrontmatterKeys: ['name', 'version'], copiedFileExtensions: ['.md'], skillPrefix: '.codex/skills/impeccable/', projectHooksPath: '.codex/hooks.json', projectSkillPath: '.codex/skills/impeccable', hooks, licenseFiles: sources.slice(0, 2).map(f => ({ name: f.name, sha256: sha256(f.bytes) })), requiredSkillFiles: ['SKILL.md', 'scripts/impeccable', 'scripts/impeccable.cmd', 'scripts/VERSION'], executableFiles: ['scripts/impeccable'], runtimeFiles: ['agents/impeccable_documenter.toml', 'scripts/VERSION', 'scripts/engine-checksums.txt', 'scripts/impeccable', 'scripts/impeccable.cmd'], runtimeOrigins };
  policy.runtimeBaseline = {
    capabilities: {
      hookExecution: 'Synthetic hook receives JSON stdin.',
      executableSelection: 'Synthetic launcher or explicit test-engine override.',
      engineAcquisition: 'Synthetic engine identity with no downloads.',
      cacheMutation: 'Synthetic temporary workspace only.',
      networkDestinations: 'No network operations in this fixture.',
      browserLoopback: 'No browser operations in this fixture.',
      processAndFilesystemAuthority: 'Local fixture subprocesses and temporary files.',
    },
    files: skills.filter(file => policy.runtimeFiles.includes(file.name) && !['scripts/VERSION', 'scripts/engine-checksums.txt'].includes(file.name)).map(file => ({ path: file.name, sha256: sha256(file.bytes) })),
  };
  if (claude) {
    policy.claude = {
      skillPrefix: '.claude/skills/impeccable/',
      agentsPrefix: '.claude/agents/',
      projectHooksPath: '.claude/settings.json',
      skillFrontmatterKeys: ['name', 'version'],
      copiedFileExtensions: ['.md'],
      hooks: JSON.parse(claudeSources.find(entry => entry.name === 'plugin/hooks/hooks.json').bytes),
      sourceFiles: claudeSources.filter(f => isPinned(f.name)).map(f => ({ path: f.name, mode: f.mode, sha256: sha256(f.bytes) })),
      excludedSourcePaths: ['plugin/.claude-plugin/plugin.json', 'plugin/.grok-plugin/plugin.json'],
    };
  }
  const procedureRevision = 'c'.repeat(40);
  const version = '4.8.1+from.4.8.0';
  const exposureInventory = { complete: true, records: [{ version: '4.8.0' }] };
  const reservation = { schema: 1, version, upstream: pin.version, binding: { procedureRevision, inputsSha256: inputsDigest({ pin, policy }) }, advance: false, exposureInventory, exposureInventorySha256: sha256(json(exposureInventory)) };
  const record = f => ({ path: f.name, bytes: f.bytes, mode: f.mode });
  const claudeRecords = claude ? claudeSources.map(record) : [];
  const sourceRecords = [...sources.map(record), ...claudeRecords.filter(entry => isPinned(entry.path))];
  // The staged plugin tree also holds files that no pin covers: the skill, which
  // is compared with the signed copy, and excluded files such as upstream's manifest.
  const stagedOnly = claude ? [
    ...claudeRecords.filter(entry => !isPinned(entry.path)),
    { path: 'plugin/.claude-plugin/plugin.json', bytes: json({ ...manifest, skills: './skills/' }), mode: 0o644 },
    { path: 'plugin/.grok-plugin/plugin.json', bytes: json({ name: manifest.name, version: manifest.version }), mode: 0o644 },
  ] : [];
  const pluginListing = claude ? [...sourceRecords, ...stagedOnly].map(entry => entry.path).filter(name => name.startsWith('plugin/')).sort() : undefined;
  // The same records as above, so that an edit changes the one staged file.
  const pluginFiles = claude ? claudeRecords.filter(entry => isSkillOrAgent(entry.path)) : undefined;
  return { universal, signature, sources: sourceRecords, stagedOnly, pluginListing, pluginFiles, pin, policy, version, procedureRevision, reservation };
}

// Recompute the reservation's input binding after a test edits the pin or policy.
export function rebind(input) {
  input.reservation.binding.inputsSha256 = inputsDigest(input);
  return input;
}

export const source = (input, path) => [...input.sources, ...input.stagedOnly].find(entry => entry.path === path);
export const sourcePin = (input, path) => [...input.pin.sourceFiles, ...(input.policy.claude?.sourceFiles ?? [])].find(entry => entry.path === path);

// Replace a source file's bytes or mode and repin it, as an enrollment of
// different upstream content would.
export function repin(input, path, { bytes, mode } = {}) {
  const entry = source(input, path);
  const pin = sourcePin(input, path);
  if (bytes !== undefined) entry.bytes = Buffer.from(bytes);
  if (mode !== undefined) entry.mode = mode;
  Object.assign(pin, { mode: entry.mode, sha256: sha256(entry.bytes) });
  return rebind(input);
}

// Drop a source file and any pin on it, as if upstream's plugin tree lacked it.
export function unpin(input, path) {
  for (const list of ['sources', 'stagedOnly', 'pluginFiles']) input[list] = input[list]?.filter(entry => entry.path !== path);
  if (input.pluginListing) input.pluginListing = input.pluginListing.filter(entry => entry !== path);
  for (const list of [input.pin.sourceFiles, input.policy.claude?.sourceFiles ?? []]) {
    const index = list.findIndex(entry => entry.path === path);
    if (index >= 0) list.splice(index, 1);
  }
  return rebind(input);
}

// Stage every source file under root/<prefix>. Only the owner execute bit
// carries meaning, so other permission bits follow the caller's umask.
export function stageSources(input, put, prefix = 'source') {
  for (const entry of [...input.sources, ...(input.stagedOnly ?? [])]) {
    const filename = put(`${prefix}/${entry.path}`, entry.bytes);
    if (entry.mode & 0o100) chmodSync(filename, 0o755);
  }
}

// A writer of files under root that creates their parent directories.
export const putIn = root => (name, bytes) => {
  const filename = path.join(root, name);
  mkdirSync(path.dirname(filename), { recursive: true });
  writeFileSync(filename, bytes);
  return filename;
};

// Stage a CLI request's inputs through `put` and return the check request that
// names them. A build request adds `reservation`.
export function stageRequest(input, put) {
  put('universal.zip', input.universal);
  put('signature.json', input.signature);
  put('pin.json', json(input.pin));
  put('policy.json', json(input.policy));
  stageSources(input, put);
  return { universal: 'universal.zip', signature: 'signature.json', pin: 'pin.json', policy: 'policy.json', sourceRoot: 'source', procedureRevision: input.procedureRevision };
}

// Stage the fixture's own reservation beside those inputs and return its path
// relative to them.
export function stageReservation(input, put) {
  const name = `reservations/repack-v${input.version}.json`;
  put(name, json(input.reservation));
  return name;
}

// Run the CLI. Bounded, so a regression that blocks the child fails the test
// instead of hanging it.
export function runRepack(args, options = {}) {
  const command = fileURLToPath(new URL('../../scripts/repack.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [command, ...args], { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', ...options });
  if (result.error) throw new Error(`repack ${args[0]} did not complete: ${result.error.message}`);
  return result;
}

// A `changeClaude` change that adds or replaces one skill file in both the signed
// Claude copy and the staged plugin tree, as an upstream release would.
export const claudeSkillFile = (name, signed, { staged = signed, mode = 0o644 } = {}) => ({ archive, sources }) => {
  const put = (list, entry) => {
    const index = list.findIndex(other => other.name === entry.name);
    list.splice(index < 0 ? list.length : index, index < 0 ? 0 : 1, entry);
  };
  put(archive.skill, file(name, signed, mode));
  put(sources, file(`plugin/skills/impeccable/${name}`, staged, mode));
};

// Add a file to the staged plugin tree, pinned or not.
export function stagePluginFile(input, path, bytes, { pin = false } = {}) {
  const entry = { path, bytes: Buffer.from(bytes), mode: 0o644 };
  if (pin) {
    input.sources.push(entry);
    input.policy.claude.sourceFiles.push({ path, mode: 0o644, sha256: sha256(entry.bytes) });
  } else {
    input.stagedOnly.push(entry);
  }
  input.pluginListing = [...input.pluginListing, path].sort();
  if (isSkillOrAgent(path)) input.pluginFiles.push(entry);
  return rebind(input);
}
