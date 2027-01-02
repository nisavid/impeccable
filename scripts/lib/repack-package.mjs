import { createPublicKey, verify } from 'node:crypto';
import { readZip, writeZip, safePath } from './repack-zip.mjs';
import { signaturePayload } from '../sign-bundle.mjs';
import { allocateVersion, parseStableVersion } from './repack-version.mjs';
import { checkedFile, digest, fail, FORK_REPOSITORY_URL, hash, inputsDigest, inventory, isGatedFile, isRuntimeFile, jsonBytes, REQUIRED_SKILL_FILES, requireSkillIdentity, same, validateSupportLinks } from './repack-common.mjs';
import { buildClaudePackage, SKILL_SOURCE_PREFIX } from './repack-claude.mjs';
import { requireCopiedFileExtensions, requireFrontmatterKeys, requireNoLoadTimeCommands } from './repack-skill-gate.mjs';

export { jsonBytes };
function commit(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value)) fail('Invalid pinned Git object.');
}

// Every source-commit file is pinned as {path, mode, sha256}: the portable
// supplemental files in the pin, and the reviewed Claude files in the policy.
export function sourcePins(pin, policy) {
  if (!Array.isArray(pin?.sourceFiles)) fail('Source-file inventory mismatch.');
  if (Object.hasOwn(policy ?? {}, 'claude') && !Array.isArray(policy.claude?.sourceFiles)) fail('Complete Claude enrollment required.');
  const pins = [...pin.sourceFiles, ...(policy?.claude?.sourceFiles ?? [])];
  for (const record of pins) {
    if (!record || typeof record !== 'object' || Object.keys(record).sort().join() !== 'mode,path,sha256' || ![0o644, 0o755].includes(record.mode)) {
      fail('Source pins need exactly path, mode (420 or 493), and sha256.');
    }
    safePath(record.path);
    digest(record.sha256);
  }
  if (new Set(pins.map(record => record.path)).size !== pins.length) fail('Duplicate source pin.');
  // An older policy pins the copied skill content. Ignoring those pins would let
  // them look enforced, so the policy must drop them.
  const copied = (policy?.claude?.sourceFiles ?? []).map(record => record.path).filter(path => path.startsWith(SKILL_SOURCE_PREFIX));
  if (copied.length) fail(`Claude enrollment must not pin copied skill content; remove these entries from policy.claude.sourceFiles: ${copied.sort().join(', ')}`);
  return pins;
}

export function verifyInputs({ universal, signature, sources, pin, policy, procedureRevision }) {
  if (pin?.schema !== 1 || policy?.schema !== 1 || pin.repository !== policy.repository || pin.repository !== 'pbakaus/impeccable') fail('Unsupported publisher or input schema.');
  if (typeof policy.license !== 'string' || !policy.license || !/^[a-z0-9-]{1,64}$/.test(policy.keyId)) fail('Accepted license and signing identity are required.');
  parseStableVersion(pin.version);
  // The upstream release whose text the last review read. The next review starts there.
  if (typeof policy.reviewedUpstreamVersion !== 'string') fail('The policy must name the upstream version it was reviewed at, as reviewedUpstreamVersion.');
  parseStableVersion(policy.reviewedUpstreamVersion);
  if (pin.tag !== `skill-v${pin.version}` || !Number.isSafeInteger(pin.releaseId) || pin.releaseId <= 0) fail('Pinned release tag or identity disagrees.');
  commit(pin.tagObject); commit(pin.commit); commit(procedureRevision);
  if (!Array.isArray(pin.assets) || pin.assets.length !== 2 || new Set(pin.assets.map(asset => asset.id)).size !== 2) fail('Expected exact signed asset inventory.');
  for (const [name, bytes] of [['universal.zip', universal], ['universal.zip.sig.json', signature]]) {
    const assets = pin.assets.filter(asset => asset.name === name);
    if (assets.length !== 1 || !Number.isSafeInteger(assets[0].id) || assets[0].id <= 0) fail('Missing or duplicate pinned asset.');
    digest(assets[0].sha256);
    if (!Buffer.isBuffer(bytes) || bytes.length !== assets[0].size || hash(bytes) !== assets[0].sha256) fail(`Pinned asset digest or size mismatch: ${name}`);
  }
  let envelope;
  try {
    envelope = JSON.parse(signature);
  } catch (error) {
    throw new Error('Malformed upstream signature JSON.', { cause: error });
  }
  if (envelope?.schema !== 1 || envelope.keyId !== policy.keyId || envelope.version !== pin.version || envelope.artifact !== 'universal.zip' || envelope.size !== universal.length || envelope.sha256 !== hash(universal) || !/^[0-9a-f]{128}$/.test(envelope.signature) || !/^[0-9a-f]{64}$/.test(policy.publicKey)) fail('Upstream signature identity mismatch.');
  const key = createPublicKey({ format: 'der', type: 'spki', key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(policy.publicKey, 'hex')]) });
  if (!verify(null, signaturePayload(envelope), key, Buffer.from(envelope.signature, 'hex'))) fail('Upstream signature verification failed.');
  const pins = sourcePins(pin, policy);
  if (!Array.isArray(sources) || sources.length !== pins.length || new Set(sources.map(file => file.path)).size !== sources.length) fail('Source-file inventory mismatch.');
  const given = new Map(sources.map(file => [file.path, file]));
  for (const expected of pins) {
    const file = given.get(expected.path);
    if (!file) fail('Source-file inventory mismatch.');
    if (file.mode !== expected.mode || !Buffer.isBuffer(file.bytes) || hash(file.bytes) !== expected.sha256) fail(`Source-file hash or mode mismatch: ${expected.path}`);
  }
  const sourceMap = new Map(pin.sourceFiles.map(expected => {
    if (expected.mode !== 0o644) fail(`Source-file hash or mode mismatch: ${expected.path}`);
    return [expected.path, { ...given.get(expected.path), name: expected.path }];
  }));
  if (!Array.isArray(policy.licenseFiles) || !policy.licenseFiles.some(file => file.name === 'LICENSE')) fail('Enrolled license inventory required.');
  for (const expected of policy.licenseFiles) {
    digest(expected.sha256);
    if (hash(checkedFile(sourceMap, expected.name).bytes) !== expected.sha256) fail('Upstream license or notice changed; review enrollment.');
  }
  const expectedSources = ['.claude-plugin/plugin.json', 'scripts/lib/assets/plugin-icon.png', ...policy.licenseFiles.map(file => file.name)].sort();
  same([...sourceMap.keys()].sort(), expectedSources, 'Unsupported supplemental source layout.');
  const archive = readZip(universal);
  safePath(policy.skillPrefix, true); safePath(policy.projectHooksPath); safePath(policy.projectSkillPath);
  if (!policy.skillPrefix.endsWith('/') || policy.projectSkillPath + '/' !== policy.skillPrefix) fail('Unsupported skill layout enrollment.');
  const skill = archive.filter(file => file.name.startsWith(policy.skillPrefix)).map(file => ({ ...file, name: file.name.slice(policy.skillPrefix.length) }));
  const { capabilities, observedEngine } = validateSkill(skill, policy);
  // The Claude output is built only when the reviewed policy enrolls it.
  const claudePins = Object.hasOwn(policy, 'claude')
    ? policy.claude.sourceFiles.map(expected => ({ ...expected, bytes: given.get(expected.path).bytes }))
    : null;
  return { archive, sourceMap, claudePins, skill, signature: { keyId: envelope.keyId, sha256: envelope.sha256, verified: true }, capabilities, observedEngine };
}

function transformHooks(hooks, projectSkillPath) {
  function visit(value) {
    if (typeof value === 'string') return value.replaceAll(projectSkillPath, '${PLUGIN_ROOT}/skills/impeccable').replaceAll(projectSkillPath.replaceAll('/', '\\'), '${PLUGIN_ROOT}\\skills\\impeccable');
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
    return value;
  }
  return visit(hooks);
}

// These two signed files name the upstream engine. Their content is checked as
// an identity on every build instead of being pinned in the runtime baseline.
const ENGINE_VERSION_FILE = 'scripts/VERSION';
const ENGINE_CHECKSUMS_FILE = 'scripts/engine-checksums.txt';
const ENGINE_IDENTITY_FILES = [ENGINE_VERSION_FILE, ENGINE_CHECKSUMS_FILE];
// Together these cover every platform the launchers support: Windows on ARM
// falls back to the x64 asset. A manifest may list more.
const REQUIRED_ENGINE_ASSETS = ['impeccable-darwin-arm64', 'impeccable-darwin-x64', 'impeccable-linux-x64', 'impeccable-linux-arm64', 'impeccable-windows-x64.exe'];

// Derives the engine identity from the verified archive's own files, which must
// be well formed and name one version throughout. VERSION may end in one line
// ending, and records use only spaces and tabs. The result is an observation.
function readEngineIdentity(files) {
  const version = checkedFile(files, ENGINE_VERSION_FILE).bytes.toString('utf8').replace(/\r?\n$/, '');
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) fail(`Malformed engine version: ${ENGINE_VERSION_FILE}`);
  const manifest = checkedFile(files, ENGINE_CHECKSUMS_FILE).bytes;
  const rows = manifest.toString('utf8').split('\n').map(line => line.replace(/^[ \t\r]+|[ \t\r]+$/g, '')).filter(line => line && !line.startsWith('#'));
  if (!rows.length) fail(`No engine checksum records: ${ENGINE_CHECKSUMS_FILE}`);
  const checksums = {};
  for (const row of rows) {
    const [rowVersion, asset, checksum, extra] = row.split(/[ \t]+/);
    if (extra !== undefined || !/^impeccable-[a-z0-9-]+(?:\.exe)?$/.test(asset) || !/^[0-9a-f]{64}$/.test(checksum) || Object.hasOwn(checksums, asset)) {
      fail('Malformed or duplicate engine checksum record.');
    }
    if (rowVersion !== version) fail(`Engine checksum record does not name the version in ${ENGINE_VERSION_FILE}: ${asset}`);
    checksums[asset] = checksum;
  }
  const missing = REQUIRED_ENGINE_ASSETS.filter(asset => !Object.hasOwn(checksums, asset));
  if (missing.length) fail(`Engine checksums lack a required platform asset: ${missing.join(', ')}`);
  return { version, checksumManifestSha256: hash(manifest), checksums };
}

function validateRuntimeBaseline(gated, files, baseline) {
  const areas = ['hookExecution', 'executableSelection', 'engineAcquisition', 'cacheMutation', 'networkDestinations', 'browserLoopback', 'processAndFilesystemAuthority'];
  if (!baseline || !Array.isArray(baseline.files) || !areas.every(area => typeof baseline.capabilities?.[area] === 'string' && baseline.capabilities[area].trim())) {
    fail('Complete reviewed runtime baseline required.');
  }
  // An older policy pins the engine. Ignoring that pin would let it look
  // enforced, so the policy must drop it.
  if (Object.hasOwn(baseline, 'engine') || baseline.files.some(file => ENGINE_IDENTITY_FILES.includes(file?.path))) {
    fail(`Runtime baseline must not pin the engine; remove runtimeBaseline.engine and the ${ENGINE_IDENTITY_FILES.join(' and ')} hashes.`);
  }
  const bound = gated.filter(file => !ENGINE_IDENTITY_FILES.includes(file.name));
  same(baseline.files.map(file => file?.path).sort(), bound.map(file => file.name).sort(), 'Runtime baseline must bind every runtime file and executable, other than the engine identity files, exactly once.');
  for (const expected of baseline.files) {
    if (typeof expected.sha256 !== 'string') fail('Invalid runtime baseline digest.');
    digest(expected.sha256);
    if (hash(files.get(expected.path).bytes) !== expected.sha256) fail(`Runtime bytes changed; investigate before construction: ${expected.path}`);
  }
  return hash(jsonBytes(baseline));
}

function validateSkill(skill, policy) {
  const files = new Map(skill.map(file => [file.name, file]));
  if (![policy.requiredSkillFiles, policy.executableFiles, policy.runtimeFiles, policy.runtimeOrigins].every(Array.isArray)) fail('Complete upstream capability enrollment required.');
  for (const name of [...REQUIRED_SKILL_FILES, ...policy.requiredSkillFiles]) checkedFile(files, safePath(name));
  requireSkillIdentity(skill);
  requireFrontmatterKeys(skill, policy.skillFrontmatterKeys, 'Codex');
  const executables = skill.filter(file => file.mode & 0o111).map(file => file.name).sort();
  same(executables, [...policy.executableFiles].sort(), 'Upstream executable inventory changed; review capabilities.');
  const runtime = skill.filter(file => isRuntimeFile(file.name));
  same(runtime.map(file => file.name).sort(), [...policy.runtimeFiles].sort(), 'Upstream runtime-file inventory changed; review capabilities.');
  requireCopiedFileExtensions(skill, policy.copiedFileExtensions, 'Codex');
  // The origin scan covers runtime files plus every executable, and the
  // content baseline covers the same files except the engine identity files,
  // so an enrolled executable outside the runtime paths cannot change bytes
  // unnoticed. The runtimeFiles inventory itself is unchanged.
  const gated = skill.filter(isGatedFile);
  const origins = [...new Set(gated.flatMap(file => [...file.bytes.toString('utf8').matchAll(/https?:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?/g)].map(match => match[0])))].sort();
  same(origins, [...policy.runtimeOrigins].sort(), 'Upstream literal runtime origins changed; review capabilities.');
  const runtimeBaselineSha256 = validateRuntimeBaseline(gated, files, policy.runtimeBaseline);
  const observedEngine = readEngineIdentity(files);
  validateSupportLinks(skill, files);
  return { capabilities: { executables, runtimeFiles: runtime.map(file => file.name).sort(), literalRuntimeOrigins: origins, runtimeBaselineSha256 }, observedEngine };
}

export function buildCandidate(input) {
  const { pin, policy, version, procedureRevision, reservation } = input;
  if (reservation?.schema !== 1 || reservation.upstream !== pin.version || reservation.version !== version || reservation.binding?.procedureRevision !== procedureRevision || reservation.binding.inputsSha256 !== inputsDigest({ pin, policy }) || reservation.exposureInventorySha256 !== hash(jsonBytes(reservation.exposureInventory)) || allocateVersion(pin.version, reservation.exposureInventory, { advance: reservation.advance }) !== version) fail('Reservation does not bind this allocation, procedure, and input identity.');
  return assembleCandidate(input);
}

// Runs every input and enrollment check that build runs, on the same code
// path, before any reservation exists. Outputs are assembled in memory under
// the upstream version as a placeholder and discarded.
export function checkEnrollment(input) {
  const { pin, policy, procedureRevision } = input;
  const result = assembleCandidate({ ...input, version: pin?.version, reservation: null });
  return {
    schema: 1, upstream: { version: pin.version, tag: pin.tag, commit: pin.commit }, procedureRevision,
    inputsSha256: inputsDigest({ pin, policy }), policySha256: result.candidate.policySha256,
    claude: Boolean(result.claude), ...(result.claude && { pluginTree: result.candidate.claude.pluginTree }), observedEngine: result.candidate.observedEngine, checks: result.candidate.checks,
  };
}

function assembleCandidate(input) {
  const { pin, policy, version, procedureRevision, reservation } = input;
  const { archive, sourceMap, claudePins, skill, signature, capabilities, observedEngine } = verifyInputs(input);
  const projectHooks = JSON.parse(checkedFile(new Map(archive.map(file => [file.name, file])), policy.projectHooksPath).bytes);
  const hooks = transformHooks(projectHooks, policy.projectSkillPath);
  same(hooks, policy.hooks, 'Upstream hooks changed; review integration enrollment.');
  same(Object.keys(hooks.hooks).sort(), ['PostToolUse', 'Stop'], 'Unsupported hook events.');
  const manifest = JSON.parse(checkedFile(sourceMap, '.claude-plugin/plugin.json').bytes);
  const allowed = ['name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'skills'];
  const invalidLicense = Object.hasOwn(manifest, 'license') && manifest.license !== policy.license;
  const invalidKeywords = Object.hasOwn(manifest, 'keywords') &&
    (!Array.isArray(manifest.keywords) || manifest.keywords.some(value => typeof value !== 'string'));
  if (Object.keys(manifest).some(key => !allowed.includes(key)) || manifest.name !== 'impeccable' || manifest.version !== pin.version || typeof manifest.description !== 'string' || !manifest.description || typeof manifest.author?.name !== 'string' || Object.entries(manifest.author).some(([key, value]) => !['name', 'email', 'url'].includes(key) || typeof value !== 'string') || typeof manifest.homepage !== 'string' || !manifest.homepage.startsWith('https://') || manifest.repository !== 'https://github.com/pbakaus/impeccable' || invalidLicense || invalidKeywords) fail('Malformed or unsupported upstream manifest.');
  const metadata = Object.fromEntries(['name', 'description', 'author', 'homepage', 'keywords'].filter(key => key in manifest).map(key => [key, manifest[key]]));
  metadata.version = version;
  metadata.repository = FORK_REPOSITORY_URL;
  metadata.license = policy.license;
  const overlay = { ...metadata, skills: './skills/', hooks: './hooks/hooks.json', interface: { displayName: 'Impeccable', shortDescription: 'Design and refine interfaces', developerName: manifest.author.name, websiteURL: manifest.homepage, composerIcon: './assets/icon.png', logo: './assets/icon.png' } };
  const root = { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', ...metadata, extensions: { 'com.openai': overlay } };
  const payload = skill.map(file => ({ ...file, name: `skills/impeccable/${file.name}` }));
  payload.push({ name: 'assets/icon.png', mode: 0o644, bytes: checkedFile(sourceMap, 'scripts/lib/assets/plugin-icon.png').bytes });
  for (const license of policy.licenseFiles) payload.push({ ...checkedFile(sourceMap, license.name) });
  for (const [name, value] of [['plugin.json', root], ['.codex-plugin/plugin.json', overlay], ['hooks/hooks.json', hooks]]) payload.push({ name, mode: 0o644, bytes: jsonBytes(value) });
  requireNoLoadTimeCommands(payload, 'Codex');
  const allocation = reservation && { version, upstream: pin.version, advance: reservation.advance ?? false, exposureInventorySha256: reservation.exposureInventorySha256, exposedVersions: [...new Set(reservation.exposureInventory.records.map(record => record.version))].sort() };
  const reservationSha256 = reservation && hash(jsonBytes(reservation));
  const provenance = { schema: 1, upstream: pin, procedureRevision, reservationSha256, allocation, policySha256: hash(jsonBytes(policy)), signature, capabilities, observedEngine, transformations: [
    'Copy complete signed Codex skill subtree verbatim to skills/impeccable, retaining Unix modes.',
    'Copy source-bound license, notices, and icon; preserve upstream manifest authorship and metadata.',
    'Set wrapper repository and allocated repack version; add portable manifest and full OpenAI overlay.',
    'Relocate upstream hook launcher paths to PLUGIN_ROOT; retain events, commands, and all other hook fields.',
  ], inputMapping: skill.map(file => ({ source: `${policy.skillPrefix}${file.name}`, destination: `skills/impeccable/${file.name}`, mode: file.mode, sha256: hash(file.bytes) })), inventory: inventory(payload) };
  payload.push({ name: 'RELEASE.json', mode: 0o644, bytes: jsonBytes(provenance) });
  const claude = claudePins && buildClaudePackage({
    archive, codexSkill: skill, policy, pins: claudePins, pluginListing: input.pluginListing, pluginFiles: input.pluginFiles, sourceMap, manifest, version,
    provenance: { upstream: pin, procedureRevision, reservationSha256, allocation, policySha256: provenance.policySha256, signature, capabilities, observedEngine },
  });
  const bytes = writeZip(payload);
  const catalog = { name: 'impeccable', interface: { displayName: 'Impeccable' }, plugins: [{ name: 'impeccable', source: { source: 'local', path: './plugins/impeccable' }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Creativity' }] };
  const candidate = { schema: 1, version, tag: `repack-v${version}`, qualification: 'required', upstream: pin, procedureRevision, reservationSha256, policySha256: provenance.policySha256, observedEngine, archive: { name: `impeccable-${version}.zip`, size: bytes.length, sha256: hash(bytes) }, inventory: inventory(payload), marketplaceCatalogSha256: hash(jsonBytes(catalog)), checks: { signature, payloadFidelity: true, archiveStructure: true }, limits: ['The caller verifies the executing procedure revision. The repacker compares the supplied revision with the reservation.', 'Source supplemental hashes identify inputs but do not independently authenticate their publisher.', 'Runtime-origin inventory recognizes literal http(s) origins only; dynamic behavior requires reviewed enrollment and runtime qualification.', 'Relative-link validation checks inline angle-bracket destinations and bare destinations with balanced parentheses. It allows surrounding whitespace and optional quoted titles and skips code spans and line-leading fences. Client discovery, hook delivery, engine execution, and synchronization require separate observations.', `The engine is upstream's. The signed archive names version ${observedEngine.version} and a checksum for each platform asset. The build checks that these records are well formed, name one version, and cover every required platform. The fork does not review the engine's behavior.`] };
  if (claude) {
    candidate.claude = claude.record;
    candidate.limits.push('No Claude skill or agent byte comes from the source commit: each file is the signed copy, rewritten for the plugin where it is markdown that names a script path. The Claude hooks file comes from the source commit, whose hashes identify inputs and do not authenticate their publisher. Client loading, hook delivery, and the local commit require separate observations.');
  }
  return { archive: bytes, payload: readZip(bytes), catalog, candidate, ...(claude && { claude: { files: claude.files, catalog: claude.catalog } }) };
}
