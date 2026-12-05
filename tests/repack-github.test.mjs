import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync }  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubAdapter } from '../scripts/lib/repack-github.mjs';

test('checks the candidate catalog and plugin tree against pinned Git objects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-catalog-')); const before = process.cwd();
  try {
    execFileSync('git', ['init', '-q', root]);
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    mkdirSync(join(root, '.claude-plugin'), { recursive: true }); mkdirSync(join(root, 'plugins/impeccable'), { recursive: true });
    writeFileSync(join(root, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'nisavid-impeccable', plugins: [{ name: 'impeccable', version: '4.10.0', source: './plugins/impeccable' }] }));
    writeFileSync(join(root, 'plugins/impeccable/plugin.json'), '{}');
    git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
    const target = git('rev-parse', 'HEAD');
    const request = { objectDirectory: join(root, '.git/objects'), expectedObjects: git('rev-list', '--objects', '--no-object-names', target).split('\n'), snapshotRepository: root, tag: 'repack-v4.10.0', assetName: 'asset.zip', catalogBlob: git('rev-parse', 'HEAD:.claude-plugin/marketplace.json'), pluginTree: git('rev-parse', 'HEAD:plugins/impeccable') };
    process.chdir(root);
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', request });
    assert.equal(await adapter.verifyMarketplaceCandidate(target), true);
    process.chdir(before);
    git('checkout', '--orphan', 'replacement');
    writeFileSync(join(root, '.claude-plugin/marketplace.json'), '{}');
    git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'replacement');
    const replacement = git('rev-parse', 'HEAD');
    git('replace', target, replacement);
    process.chdir(root);
    assert.equal(await adapter.verifyMarketplaceCandidate(target), true);
    request.pluginTree = 'a'.repeat(40);
    assert.equal(await adapter.verifyMarketplaceCandidate(target), false);
  } finally { process.chdir(before); rmSync(root, { recursive: true, force: true }); }
});

test('rejects a remote that does not match the release repository', () => {
  assert.throws(() => githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/other/repo.git', request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } }), /destination/);
});

test('distinguishes an absent release from an authorization failure', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-gh-')); const oldPath = process.env.PATH;
  try {
    const gh = join(dir, 'gh.cjs');
    writeFileSync(gh, '#!/bin/sh\nprintf "not found (HTTP 404)\\n" >&2\nexit 1\n', { mode: 0o755 });
    process.env.PATH = `${dir}:${oldPath}`;
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: join(dir, 'gh.cjs'), request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    assert.equal(await adapter.readDraft(), null);
    writeFileSync(gh, '#!/bin/sh\nprintf "denied (HTTP 403)\\n" >&2\nexit 1\n', { mode: 0o755 });
    await assert.rejects(adapter.readDraft(), /provider command failed/);
  } finally { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); }
});

test('reads a draft and downloads asset bytes through the GitHub adapter', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-gh-')); const oldPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'gh.cjs'), `#!/bin/sh
case "$2" in
  */releases/tags/*) printf '%s' '{"id":123,"tag_name":"repack-v4.10.0","draft":true,"prerelease":false,"assets":[{"id":456,"name":"asset.zip","size":9}]}' ;;
  *'/releases/123/assets?per_page=100&page=1') printf '%s' '[{"id":456,"name":"asset.zip","size":9}]' ;;
  *'/releases/123/assets?per_page=100&page=2') printf '[]' ;;
  */releases/assets/456) printf 'candidate' ;;
  *) exit 7 ;;
esac
`, { mode: 0o755 });
    process.env.PATH = `${dir}:${oldPath}`;
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: join(dir, 'gh.cjs'), request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    assert.deepEqual(await adapter.readDraft(), { id: 123, tag: 'repack-v4.10.0', draft: true, prerelease: false });
    assert.deepEqual(await adapter.readAssetObservation(), { releaseId: 123, assetId: 456, bytes: Buffer.from('candidate') });
  } finally { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); }
});

test('checks every asset page before accepting an inventory', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-gh-'));
  try {
    const gh = join(dir, 'gh.cjs');
    writeFileSync(gh, `#!/bin/sh
case "$2" in
 */releases/tags/*) printf '%s' '{"id":123}' ;;
 *'page=1') printf '[]' ;;
 *) exit 7 ;;
esac
`, { mode: 0o755 });
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    assert.equal(await adapter.readAssetObservation(), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reconciles tag, draft and asset through provider commands on retry', async () => {
  const { gate3 } = await import('../scripts/lib/repack-gate3.mjs');
  const dir = mkdtempSync(join(process.cwd(), '.fixture-provider-')); const oldPath = process.env.PATH; const oldFixture = process.env.REPACK_TEST_STATE;
  try {
    const script = `#!/usr/bin/node
const fs = require('fs'); const path = require('path'); const a = process.argv.slice(2); const d = process.env.REPACK_TEST_STATE;
const tag = path.join(d,'tag'), rel = path.join(d,'release'), asset = path.join(d,'asset');
if (path.basename(process.argv[1]) === 'git') {
 if (a[0] === 'ls-remote') { if (fs.existsSync(tag)) process.stdout.write(fs.readFileSync(tag,'utf8')+'\\trefs/tags/repack-v4.10.0\\n'); }
 else if (a[0] === 'push') { if (fs.existsSync(tag)) process.exit(4); fs.writeFileSync(tag,a[3].split(':')[0]); }
 else process.exit(5);
} else if (a[0] === 'api') {
 if (a[1].startsWith('https://uploads.github.com/')) { if (fs.existsSync(asset) || !a[1].includes('/releases/123/assets?')) process.exit(8); fs.copyFileSync(a[a.indexOf('--input')+1],asset); }
 else if (a[1].includes('/git/ref/tags/')) { if (!fs.existsSync(tag)) { console.error('not found (HTTP 404)'); process.exit(1); } process.stdout.write(JSON.stringify({ref:'refs/tags/repack-v4.10.0',object:{type:'commit',sha:fs.readFileSync(tag,'utf8')}})); }
 else if (a[1].endsWith('/git/refs')) { if (fs.existsSync(tag)) process.exit(4); fs.writeFileSync(tag,'a'.repeat(40)); }
 else if (a[1].includes('/releases/tags/')) { if (!fs.existsSync(rel)) { console.error('not found (HTTP 404)'); process.exit(1); } process.stdout.write(JSON.stringify({id:123,tag_name:'repack-v4.10.0',draft:true,prerelease:false,assets:fs.existsSync(asset)?[{id:456,name:'asset.zip',size:fs.statSync(asset).size}]:[]})); }
 else if (a[1].includes('/releases/123/assets?')) process.stdout.write(JSON.stringify(a[1].endsWith('page=1') && fs.existsSync(asset)?[{id:456,name:'asset.zip',size:fs.statSync(asset).size}]:[]));
 else if (a[1].endsWith('/releases/assets/456')) process.stdout.write(fs.readFileSync(asset));
 else if (a[1].endsWith('/releases')) { if (fs.existsSync(rel)) process.exit(6); fs.writeFileSync(rel,'draft'); }
 else process.exit(7);
} else if (a[0] === 'api' && a[1].startsWith('https://uploads.github.com/')) { if (fs.existsSync(asset) || !a[1].includes('/releases/123/assets?')) process.exit(8); fs.copyFileSync(a[a.indexOf('--input')+1],asset); }
else process.exit(9);
`;
    writeFileSync(join(dir, 'gh.cjs'), script, { mode: 0o755 }); writeFileSync(join(dir, 'git'), script, { mode: 0o755 });
    process.env.PATH = `${dir}:${oldPath}`; process.env.REPACK_TEST_STATE = dir;
    const request = { candidate: 'fixture', tag: 'repack-v4.10.0', commit: 'a'.repeat(40), assetName: 'asset.zip' };
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: join(dir, 'gh.cjs'), environment: { ...process.env }, verifyProvider: () => {}, request, boundary: () => ({ candidate: 'fixture', custody: 'held', inventory: 'complete' }), tagPush: ({ commit }) => writeFileSync(join(dir, 'tag'), commit, { flag: 'wx' }) });
    assert.equal((await gate3(adapter, request, Buffer.from('fixture bytes'))).outcome, 'draft-verified');
    assert.equal((await gate3(adapter, request, Buffer.from('fixture bytes'))).outcome, 'draft-verified');
  } finally { process.env.PATH = oldPath; if (oldFixture === undefined) delete process.env.REPACK_TEST_STATE; else process.env.REPACK_TEST_STATE = oldFixture; rmSync(dir, { recursive: true, force: true }); }
});

test('rejects an annotated tag even if its peeled commit might match', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-gh-tag-')); const oldPath = process.env.PATH;
  try {
    const body = JSON.stringify({ ref: 'refs/tags/repack-v4.10.0', object: { type: 'tag', sha: 'a'.repeat(40) } });
    writeFileSync(join(dir, 'gh.cjs'), `#!/bin/sh\nprintf '%s' '${body}'\n`, { mode: 0o755 });
    process.env.PATH = `${dir}:${oldPath}`;
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: join(dir, 'gh.cjs'), request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    await assert.rejects(adapter.readTag('repack-v4.10.0'), /invalid tag readback/);
  } finally { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); }
});

test('reads a full multi-megabyte asset and rejects truncation and oversize', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-large-')); const size = 2380215;
  try {
    const gh = join(dir, 'gh.cjs');
    const script = (declared, emitted) => `#!/bin/sh\ncase "$2" in\n */releases/tags/*) printf '%s' '{"id":123,"assets":[{"id":456,"name":"asset.zip","size":${declared}}]}' ;;\n *'/releases/123/assets?per_page=100&page=1') printf '%s' '[{"id":456,"name":"asset.zip","size":${declared}}]' ;;\n *'/releases/123/assets?per_page=100&page=2') printf '[]' ;;\n */releases/assets/456) head -c ${emitted} /dev/zero ;;\n *) exit 7 ;;\nesac\n`;
    writeFileSync(gh, script(size, size), { mode: 0o755 });
    const makeAdapter = () => githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    assert.equal((await makeAdapter().readAssetObservation()).bytes.length, size);
    writeFileSync(gh, script(size, size - 1));
    await assert.rejects(makeAdapter().readAssetObservation(), /size mismatch/);
    writeFileSync(gh, script(268435457, 1));
    await assert.rejects(makeAdapter().readAssetObservation(), /size unavailable/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects unexpected assets before reading or uploading', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-extra-'));
  try {
    const gh = join(dir, 'gh.cjs'); writeFileSync(gh, `#!/bin/sh\ncase "$2" in\n */releases/tags/*) printf '%s' '{"id":123}' ;;\n *'page=1') printf '%s' '[{"id":1,"name":"other.zip","size":1}]' ;;\n *'page=2') printf '[]' ;;\n *) exit 7 ;;\nesac\n`, { mode: 0o755 });
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    await assert.rejects(adapter.readAssetObservation(), /unexpected/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reads marketplace tree identities from remote and checks ref again', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-tree-'));
  try {
    const sha = c => c.repeat(40), gh = join(dir, 'gh.cjs');
    const script = `#!/usr/bin/node
const a=process.argv.slice(2), p=a[1], sha=c=>c.repeat(40);
let row;
if(p.endsWith('/git/ref/heads/marketplace')) row={ref:'refs/heads/marketplace',object:{type:'commit',sha:sha('a')}};
else if(p.endsWith('/git/trees/'+sha('a'))) row={truncated:false,tree:[{path:'.claude-plugin',type:'tree',sha:sha('b')},{path:'plugins',type:'tree',sha:sha('c')}]};
else if(p.endsWith('/git/trees/'+sha('b'))) row={truncated:false,tree:[{path:'marketplace.json',type:'blob',sha:sha('e')}]};
else if(p.endsWith('/git/trees/'+sha('c'))) row={truncated:false,tree:[{path:'impeccable',type:'tree',sha:sha('f')}]};
else process.exit(1);
process.stdout.write(JSON.stringify(row));`;
    writeFileSync(gh, script, { mode: 0o755 });
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    assert.deepEqual(await adapter.readRemoteMarketplaceTree(sha('a')), { ref: 'refs/heads/marketplace', sha: sha('a'), catalogBlob: sha('e'), pluginTree: sha('f') });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects release replacement during the asset download', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-race-'));
  try {
    const gh = join(dir, 'gh.cjs');
    writeFileSync(gh, `#!/usr/bin/node
const fs=require('fs'), p=process.argv[3], state=${JSON.stringify(join(dir, 'state'))};
if(p.includes('/releases/tags/')) { const n=fs.existsSync(state)?2:1; fs.writeFileSync(state,'1'); process.stdout.write(JSON.stringify({id:n,assets:[{id:456,name:'asset.zip',size:9}]})); }
else if(p.includes('/releases/1/assets?')) process.stdout.write(p.endsWith('page=1')?'[{\"id\":456,\"name\":\"asset.zip\",\"size\":9}]':'[]');
else if(p.endsWith('/releases/assets/456')) process.stdout.write('candidate'); else process.exit(2);
`, { mode: 0o755 });
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    await assert.rejects(adapter.readAssetObservation(), /release changed during asset inventory/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects wrong repository and provider before a release mutation', async () => {
  assert.throws(() => githubAdapter({ repository: 'other/repo', remote: 'https://github.com/other/repo.git', request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } }), /destination/);
  let providers = 0;
  const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' }, verifyProvider: () => { providers++; throw Error('wrong principal'); }, ghExecutable: '/usr/bin/gh' });
  await assert.rejects(adapter.createDraft(), /wrong principal/);
  assert.equal(providers, 1);
});

test('marketplace preflight uses only the object inventory bound by the wrapper', async () => {
  const { bindObjectInventory } = await import('../scripts/lib/repack-object-inventory.mjs');
  const root = mkdtempSync(join(tmpdir(), 'repack-bound-preflight-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    mkdirSync(join(root, '.claude-plugin'), { recursive: true }); mkdirSync(join(root, 'plugins/impeccable'), { recursive: true });
    writeFileSync(join(root, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'nisavid-impeccable', plugins: [{ name: 'impeccable', version: '4.10.0', source: './plugins/impeccable' }] }));
    writeFileSync(join(root, 'plugins/impeccable/plugin.json'), '{}'); git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
    const commit = git('rev-parse', 'HEAD'), objects = git('rev-list', '--objects', '--no-object-names', commit).split('\n');
    const raw = { candidate: 'candidate', commit, objectDirectory: join(root, '.git/objects'), expectedObjects: ['f'.repeat(40)], tag: 'repack-v4.10.0', assetName: 'asset.zip', catalogBlob: git('rev-parse', 'HEAD:.claude-plugin/marketplace.json'), pluginTree: git('rev-parse', 'HEAD:plugins/impeccable') };
    for (const operation of ['marketplace', 'marketplace-reviewed']) {
      const request = bindObjectInventory(operation, raw, { schema: 1, candidate: raw.candidate, commit, objects });
      const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', request });
      assert.equal(await adapter.verifyMarketplaceCandidate(commit), true);
      const bad = bindObjectInventory(operation, raw, { schema: 1, candidate: raw.candidate, commit, objects: [commit] });
      const rejected = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', request: bad });
      await assert.rejects(rejected.verifyMarketplaceCandidate(commit), /object count mismatch|inventory mismatch/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an upload bound to a deleted release ID never targets the replacement', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-upload-'));
  try {
    const gh = join(dir, 'gh.cjs'), log = join(dir, 'calls');
    writeFileSync(gh, `#!/usr/bin/node\nconst fs=require('fs'); fs.appendFileSync(${JSON.stringify(log)},process.argv.slice(2).join(' ')+'\\n'); process.exit(1);\n`, { mode: 0o755 });
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, verifyProvider: () => {}, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    await assert.rejects(adapter.uploadAsset(123, Buffer.from('candidate')), /outcome unknown/);
    const output = (await import('node:fs')).readFileSync(log, 'utf8');
    assert.match(output, /releases\/123\/assets\?/); assert.doesNotMatch(output, /releases\/124\/assets\?/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('inspects later pages and rejects unexpected assets', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-pages-'));
  try {
    const gh = join(dir, 'gh.cjs');
    writeFileSync(gh, `#!/bin/sh
case "$2" in
 */releases/tags/*) printf '%s' '{"id":123}' ;;
 *'page=1') printf '%s' '[{"id":456,"name":"asset.zip","size":9}]' ;;
 *'page=2') printf '%s' '[{"id":457,"name":"extra.zip","size":1}]' ;;
 *'page=3') printf '[]' ;;
 *) exit 7 ;;
esac
`, { mode: 0o755 });
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    await assert.rejects(adapter.readAssetObservation(), /unexpected/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a timed-out mutation is an unknown outcome', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-timeout-'));
  try {
    const gh = join(dir, 'gh.cjs');
    writeFileSync(gh, '#!/usr/bin/node\nsetTimeout(() => {}, 2000);\n', { mode: 0o755 });
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, timeoutMs: 40, verifyProvider: () => {}, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    await assert.rejects(adapter.createDraft(), /outcome unknown/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('marketplace preflight rejects wrong Claude catalog identity, version, or source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-claude-schema-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    mkdirSync(join(root, '.claude-plugin'), { recursive: true }); mkdirSync(join(root, 'plugins/impeccable'), { recursive: true });
    writeFileSync(join(root, 'plugins/impeccable/plugin.json'), '{}');
    const valid = { name: 'nisavid-impeccable', plugins: [{ name: 'impeccable', version: '4.10.0', source: './plugins/impeccable' }] };
    const cases = [valid, { ...valid, name: 'impeccable' }, { ...valid, plugins: [{ ...valid.plugins[0], version: '4.9.0' }] }, { ...valid, plugins: [{ ...valid.plugins[0], source: { source: 'local', path: './plugins/impeccable' } }] }];
    for (let i = 0; i < cases.length; i++) {
      writeFileSync(join(root, '.claude-plugin/marketplace.json'), JSON.stringify(cases[i])); git('add', '.');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', `fixture ${i}`);
      const commit = git('rev-parse', 'HEAD');
      const request = { objectDirectory: join(root, '.git/objects'), expectedObjects: git('rev-list', '--objects', '--no-object-names', commit).split('\n'), tag: 'repack-v4.10.0', assetName: 'asset.zip', catalogBlob: git('rev-parse', 'HEAD:.claude-plugin/marketplace.json'), pluginTree: git('rev-parse', 'HEAD:plugins/impeccable') };
      const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', request });
      assert.equal(await adapter.verifyMarketplaceCandidate(commit), i === 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
