import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubAdapter } from '../scripts/lib/repack-github.mjs';

// Shell case arms for GitHub's documented release reads: get-by-tag answers
// 404 for a draft, which is found only through the paginated release list.
const draftListing = (row = '{"id":123,"tag_name":"repack-v4.10.0","draft":true,"prerelease":false}') => ` */releases/tags/*) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
 *'/releases?per_page=100&page=1') printf '%s' '[${row}]' ;;
 *'/releases?per_page=100&page=2') printf '[]' ;;
`;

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

test('only a complete release listing without the tag is absence', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-gh-'));
  try {
    const adapter = (name, script) => {
      const gh = join(dir, name); writeFileSync(gh, script, { mode: 0o755 });
      return githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    };
    assert.equal(await adapter('empty.cjs', `#!/bin/sh\ncase "$2" in\n${draftListing('{"id":9,"tag_name":"repack-v4.9.0","draft":false,"prerelease":false}')} *) exit 7 ;;\nesac\n`).readDraft(), null);
    await assert.rejects(adapter('denied.cjs', '#!/bin/sh\nprintf "denied (HTTP 403)\\n" >&2\nexit 1\n').readDraft(), /provider command failed/);
    await assert.rejects(adapter('missing.cjs', '#!/bin/sh\nprintf "not found (HTTP 404)\\n" >&2\nexit 1\n').readDraft(), /GitHub object not found/);
    await assert.rejects(adapter('endless.cjs', '#!/bin/sh\nprintf \'%s\' \'[{"id":9,"tag_name":"repack-v4.9.0"}]\'\n').readDraft(), /pagination incomplete/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reads a draft and downloads asset bytes through the GitHub adapter', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-gh-')); const oldPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'gh.cjs'), `#!/bin/sh
case "$2" in
${draftListing()}  *'/releases/123/assets?per_page=100&page=1') printf '%s' '[{"id":456,"name":"asset.zip","size":9}]' ;;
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
${draftListing()} *'page=1') printf '[]' ;;
 *) exit 7 ;;
esac
`, { mode: 0o755 });
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    assert.equal(await adapter.readAssetObservation(), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Follows GitHub's documented release endpoints: get-by-tag returns only a
// published release, so drafts are visible only through the paginated list.
function releaseProvider(dir, { releases = [], tag = null } = {}) {
  writeFileSync(join(dir, 'releases.json'), JSON.stringify(releases));
  if (tag) writeFileSync(join(dir, 'tag'), tag);
  const gh = join(dir, 'gh.cjs');
  writeFileSync(gh, `#!/usr/bin/node
const fs=require('fs'), path=require('path'), a=process.argv.slice(2), d=${JSON.stringify(dir)}, p=a[1];
fs.appendFileSync(path.join(d,'calls'), JSON.stringify(a)+'\\n');
const file=path.join(d,'releases.json'), rows=()=>JSON.parse(fs.readFileSync(file,'utf8')), asset=id=>path.join(d,'asset-'+id);
const out=v=>process.stdout.write(typeof v==='string'||Buffer.isBuffer(v)?v:JSON.stringify(v)), missing=()=>{console.error('gh: Not Found (HTTP 404)');process.exit(1);};
const page=()=>Number(p.match(/[?&]page=(\\d+)$/)[1]);
if(a[0]!=='api') process.exit(9);
if(p.startsWith('https://uploads.github.com/')) { const id=p.match(/\\/releases\\/(\\d+)\\/assets\\?name=/)[1]; if(fs.existsSync(asset(id))) process.exit(8); fs.copyFileSync(a[a.indexOf('--input')+1],asset(id)); }
else if(p.includes('/git/ref/tags/')) { if(!fs.existsSync(path.join(d,'tag'))) missing(); out({ref:'refs/tags/repack-v4.10.0',object:{type:'commit',sha:fs.readFileSync(path.join(d,'tag'),'utf8')}}); }
else if(p.includes('/releases/tags/')) { const row=rows().find(r=>r.tag_name===decodeURIComponent(p.split('/releases/tags/')[1])&&r.draft===false); if(!row) missing(); out(row); }
else if(/\\/releases\\?per_page=100&page=\\d+$/.test(p)) out(page()===1?rows():[]);
else if(/\\/releases\\/\\d+\\/assets\\?per_page=100&page=\\d+$/.test(p)) { const id=p.match(/releases\\/(\\d+)\\/assets/)[1]; out(page()===1&&fs.existsSync(asset(id))?[{id:456,name:'asset.zip',size:fs.statSync(asset(id)).size}]:[]); }
else if(p.endsWith('/releases/assets/456')) { const held=rows().map(r=>asset(r.id)).filter(f=>fs.existsSync(f)); if(held.length!==1) process.exit(10); out(fs.readFileSync(held[0])); }
else if(p.endsWith('/releases') && a.includes('POST')) { const all=rows(), row={id:123+all.length,tag_name:a.find(x=>x.startsWith('tag_name=')).slice(9),draft:true,prerelease:false}; all.push(row); fs.writeFileSync(file,JSON.stringify(all)); out(row); }
else process.exit(7);
`, { mode: 0o755 });
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const posts = () => calls().filter(args => args.includes('POST'));
  return { gh, posts };
}

function draftRun(dir, gh, settled) {
  const request = { candidate: 'fixture', tag: 'repack-v4.10.0', commit: 'a'.repeat(40), assetName: 'asset.zip' };
  const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, environment: { PATH: '/usr/bin:/bin' }, verifyProvider: () => {}, request, boundary: () => ({ candidate: 'fixture', custody: 'held', inventory: 'complete', attemptSettled: settled() }), tagPush: () => assert.fail('draft never creates a tag') });
  return import('../scripts/lib/repack-first-release-dispatch.mjs').then(({ dispatchFirstRelease }) => dispatchFirstRelease({ operation: 'draft', request, bytes: Buffer.from('fixture bytes'), adapter }));
}

test('draft creates one release found through the list, and a settled rerun writes nothing', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-provider-'));
  try {
    const { gh, posts } = releaseProvider(dir, { tag: 'a'.repeat(40) }); let settled = false;
    assert.deepEqual(await draftRun(dir, gh, () => settled), { outcome: 'draft-verified', releaseId: 123, assetId: 456 });
    assert.equal(posts().filter(args => args[1].endsWith('/releases')).length, 1);
    assert.equal(posts().filter(args => args[1].startsWith('https://uploads.github.com/')).length, 1);
    const before = posts().length; settled = true;
    assert.deepEqual(await draftRun(dir, gh, () => settled), { outcome: 'draft-verified', releaseId: 123, assetId: 456 });
    assert.equal(posts().length, before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('two releases with the same tag stop the draft run before any write', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-provider-'));
  try {
    const row = { tag_name: 'repack-v4.10.0', draft: true, prerelease: false };
    const { gh, posts } = releaseProvider(dir, { tag: 'a'.repeat(40), releases: [{ id: 123, ...row }, { id: 124, ...row }] });
    await assert.rejects(draftRun(dir, gh, () => true), /ambiguous release/);
    assert.equal(posts().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an existing draft from an unsettled attempt stops the run before any upload', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-provider-'));
  try {
    const { gh, posts } = releaseProvider(dir, { tag: 'a'.repeat(40), releases: [{ id: 123, tag_name: 'repack-v4.10.0', draft: true, prerelease: false }] });
    await assert.rejects(draftRun(dir, gh, () => false), /not settled/);
    assert.equal(posts().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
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
    const script = (declared, emitted) => `#!/bin/sh\ncase "$2" in\n${draftListing()} *'/releases/123/assets?per_page=100&page=1') printf '%s' '[{"id":456,"name":"asset.zip","size":${declared}}]' ;;\n *'/releases/123/assets?per_page=100&page=2') printf '[]' ;;\n */releases/assets/456) head -c ${emitted} /dev/zero ;;\n *) exit 7 ;;\nesac\n`;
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
    const gh = join(dir, 'gh.cjs'); writeFileSync(gh, `#!/bin/sh\ncase "$2" in\n${draftListing()} *'page=1') printf '%s' '[{"id":1,"name":"other.zip","size":1}]' ;;\n *'page=2') printf '[]' ;;\n *) exit 7 ;;\nesac\n`, { mode: 0o755 });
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
if(p.includes('/releases/tags/')) { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }
else if(p.includes('/releases?')) { if(p.endsWith('page=2')) process.stdout.write('[]'); else { const n=fs.existsSync(state)?2:1; fs.writeFileSync(state,'1'); process.stdout.write(JSON.stringify([{id:n,tag_name:'repack-v4.10.0',draft:true,prerelease:false}])); } }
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
${draftListing()} *'page=1') printf '%s' '[{"id":456,"name":"asset.zip","size":9}]' ;;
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
