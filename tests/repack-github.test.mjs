import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubAdapter } from '../scripts/lib/repack-github.mjs';

// Shell case arms for GitHub's documented release reads: get-by-tag answers
// 404 for a draft, which is found only through the paginated release list.
const draftListing = (row = '{"id":123,"tag_name":"repack-v4.10.0","name":"Impeccable 4.10.0","draft":true,"prerelease":false}') => ` */releases/tags/*) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
 *'/releases?per_page=100&page=1') printf '%s' '[${row}]' ;;
 *'/releases?per_page=100&page=2') printf '[]' ;;
`;

// The adapter binds its gh executable even where a test sends no request, so
// these tests use a fixture that answers nothing instead of the host's gh.
function silentGh() {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-silent-gh-')), gh = join(dir, 'gh.cjs');
  writeFileSync(gh, '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  return { gh, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

test('checks the candidate catalog and plugin tree against pinned Git objects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-catalog-')); const before = process.cwd(); const fixture = silentGh();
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
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: fixture.gh, request });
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
  } finally { process.chdir(before); rmSync(root, { recursive: true, force: true }); fixture.remove(); }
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
    assert.deepEqual(await adapter.readDraft(), { id: 123, tag: 'repack-v4.10.0', title: 'Impeccable 4.10.0', draft: true, prerelease: false });
    assert.deepEqual(await adapter.readRelease(), { id: 123, tag: 'repack-v4.10.0', title: 'Impeccable 4.10.0', draft: true, prerelease: false });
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

// gh api's documented request rules: -f sends a string, -F converts true,
// false, null and integers to JSON, and any field turns the default GET into
// POST unless --method or -X overrides it, as a request body from --input
// does. The fake gh and the tests' write log both use this one parser; its
// source is embedded in the fake. gh also accepts joined spellings such as
// --method=PATCH, -XPATCH and --field=k=v. This parser refuses every argument
// it does not read, so no write can pass as a GET.
function ghRequest(a) {
  const fields = {}; let method = null, input = false;
  for (let i = 2; i < a.length; i++) {
    const f = a[i];
    if (f === '--method' || f === '-X') { method = a[++i]; continue; }
    if (f === '-H') { i++; continue; }
    if (f === '--input') { input = true; i++; continue; }
    if (['-f', '--raw-field', '-F', '--field'].includes(f)) {
      const kv = a[++i], k = kv.slice(0, kv.indexOf('=')), v = kv.slice(kv.indexOf('=') + 1);
      if (f === '-F' || f === '--field') {
        if (v.startsWith('@')) throw Error('fixture does not read field files');
        fields[k] = v === 'true' ? true : v === 'false' ? false : v === 'null' ? null : /^-?\d+$/.test(v) ? Number(v) : v;
      } else fields[k] = v;
      continue;
    }
    throw Error('fixture does not read the argument ' + f);
  }
  return { fields, method: method || (input || Object.keys(fields).length ? 'POST' : 'GET') };
}
const method = args => ghRequest(args).method;

// Follows GitHub's documented release and ref endpoints. Get-by-tag returns
// only a published release, so drafts are visible only through the paginated
// list. Create release requires tag_name and stores the typed draft and
// prerelease fields; this fake also refuses any create that is not a typed
// draft, so a published-release creation cannot pass unnoticed. Update a
// release answers 404 for an unknown ID, and draft=false publishes it. An
// update that leaves tag_name out resets the release's tag to an untagged-
// placeholder: GitHub did this to a repack draft on 2026-12-11, and the fake
// applies it to every release update. Delete a release removes it. Create ref takes a fully qualified ref and a sha and
// refuses one that exists. Each release holds at most one asset; an upload
// gets ID 456 and the name it was sent with. A `fault-download` file fails
// every asset download, and a `fault-patch` file makes a release update
// apply and then fail, as an interrupted call whose write landed. A
// `fault-patch-row` file holds JSON fields that a release update writes over
// the stored row after applying the request, as a provider whose result
// differs from what was asked.
function releaseProvider(dir, { releases = [], tag = null, assets = {}, refs = {} } = {}) {
  writeFileSync(join(dir, 'releases.json'), JSON.stringify(releases));
  writeFileSync(join(dir, 'refs.json'), JSON.stringify({ ...refs, ...(tag ? { 'refs/tags/repack-v4.10.0': tag } : {}) }));
  const meta = {};
  for (const [id, value] of Object.entries(assets)) {
    const { bytes, ...identity } = Buffer.isBuffer(value) ? { id: 456, name: 'asset.zip', bytes: value } : value;
    writeFileSync(join(dir, `asset-${id}`), bytes); meta[id] = identity;
  }
  writeFileSync(join(dir, 'assets.json'), JSON.stringify(meta));
  const gh = join(dir, 'gh.cjs');
  writeFileSync(gh, `#!${process.execPath}
const fs=require('fs'), path=require('path'), a=process.argv.slice(2), d=${JSON.stringify(dir)}, p=a[1];
fs.appendFileSync(path.join(d,'calls'), JSON.stringify(a)+'\\n');
${ghRequest.toString()}
const {fields, method}=ghRequest(a);
const file=path.join(d,'releases.json'), rows=()=>JSON.parse(fs.readFileSync(file,'utf8')), save=all=>fs.writeFileSync(file,JSON.stringify(all)), asset=id=>path.join(d,'asset-'+id);
const refsFile=path.join(d,'refs.json'), refs=()=>JSON.parse(fs.readFileSync(refsFile,'utf8'));
const metaFile=path.join(d,'assets.json'), metas=()=>JSON.parse(fs.readFileSync(metaFile,'utf8')), fault=name=>fs.existsSync(path.join(d,'fault-'+name));
const out=v=>process.stdout.write(typeof v==='string'||Buffer.isBuffer(v)?v:JSON.stringify(v)), fail=(code,msg)=>{console.error('gh: '+msg+' (HTTP '+code+')');process.exit(1);}, missing=()=>fail(404,'Not Found');
const page=()=>Number(p.match(/[?&]page=(\\d+)$/)[1]), byId=p.match(/\\/releases\\/(\\d+)$/);
if(a[0]!=='api') process.exit(9);
if(p.startsWith('https://uploads.github.com/')) { if(method!=='POST') process.exit(7); const id=p.match(/\\/releases\\/(\\d+)\\/assets\\?name=/)[1]; if(fs.existsSync(asset(id))) process.exit(8); fs.copyFileSync(a[a.indexOf('--input')+1],asset(id)); const all=metas(); all[id]={id:456,name:decodeURIComponent(p.split('?name=')[1])}; fs.writeFileSync(metaFile,JSON.stringify(all)); }
else if(p.includes('/git/ref/')) { const name='refs/'+p.split('/git/ref/')[1], sha=refs()[name]; if(method!=='GET') process.exit(7); if(!sha) missing(); out({ref:name,object:{type:'commit',sha}}); }
else if(p.endsWith('/git/refs')) { if(method!=='POST') process.exit(7); const {ref,sha}=fields, all=refs(); if(typeof ref!=='string'||!ref.startsWith('refs')||ref.split('/').length<3||typeof sha!=='string') fail(422,'Validation Failed'); if(all[ref]) fail(422,'Reference already exists'); all[ref]=sha; fs.writeFileSync(refsFile,JSON.stringify(all)); out({ref,object:{type:'commit',sha}}); }
else if(p.includes('/releases/tags/')) { const row=rows().find(r=>r.tag_name===decodeURIComponent(p.split('/releases/tags/')[1])&&r.draft===false); if(!row) missing(); out(row); }
else if(/\\/releases\\?per_page=100&page=\\d+$/.test(p)) out(page()===1?rows():[]);
else if(/\\/releases\\/\\d+\\/assets\\?per_page=100&page=\\d+$/.test(p)) { const id=p.match(/releases\\/(\\d+)\\/assets/)[1]; const m=metas()[id]; out(page()===1&&m&&fs.existsSync(asset(id))?[{id:m.id,name:m.name,size:fs.statSync(asset(id)).size}]:[]); }
else if(/\\/releases\\/assets\\/\\d+$/.test(p)) { if(fault('download')) process.exit(1); const want=Number(p.split('/').pop()), held=rows().filter(r=>metas()[r.id]?.id===want&&fs.existsSync(asset(r.id))); if(held.length!==1) process.exit(10); out(fs.readFileSync(asset(held[0].id))); }
else if(p.endsWith('/releases')) { if(method!=='POST') process.exit(7); if(typeof fields.tag_name!=='string') fail(422,'Validation Failed'); if(fields.draft!==true) fail(422,'fixture accepts only a typed draft=true create'); if(fields.prerelease!==undefined&&typeof fields.prerelease!=='boolean') fail(422,'Validation Failed');
  const all=rows(), row={id:123+all.length,tag_name:fields.tag_name,name:fields.name,draft:true,prerelease:fields.prerelease??false}; all.push(row); save(all); out(row); }
else if(byId) { const all=rows(), i=all.findIndex(r=>String(r.id)===byId[1]); if(i<0) missing();
  if(method==='PATCH') { for(const k of ['draft','prerelease']) if(k in fields&&typeof fields[k]!=='boolean') fail(422,'Validation Failed'); if('tag_name' in fields&&typeof fields.tag_name!=='string') fail(422,'Validation Failed');
    if(!('tag_name' in fields)) all[i].tag_name='untagged-'+require('crypto').createHash('sha1').update(String(all[i].id)).digest('hex').slice(0,20);
    Object.assign(all[i],fields); if(fault('patch-row')) Object.assign(all[i],JSON.parse(fs.readFileSync(path.join(d,'fault-patch-row'),'utf8'))); save(all); out(all[i]); if(fault('patch')) process.exit(1); }
  else if(method==='DELETE') { fs.rmSync(asset(all[i].id),{force:true}); all.splice(i,1); save(all); }
  else process.exit(7); }
else process.exit(7);
`, { mode: 0o755 });
  // A missing log means the fake never ran, so an empty write list would prove nothing.
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const writes = () => calls().filter(args => method(args) !== 'GET');
  const state = () => JSON.parse(readFileSync(join(dir, 'releases.json'), 'utf8'));
  const refState = () => JSON.parse(readFileSync(join(dir, 'refs.json'), 'utf8'));
  const assetState = () => JSON.parse(readFileSync(join(dir, 'assets.json'), 'utf8'));
  const fault = (name, on) => on ? writeFileSync(join(dir, `fault-${name}`), on === true ? '' : JSON.stringify(on)) : rmSync(join(dir, `fault-${name}`), { force: true });
  return { gh, writes, state, refState, assetState, fault };
}

const releaseRequest = { candidate: 'fixture', tag: 'repack-v4.10.0', commit: 'a'.repeat(40), assetName: 'asset.zip' };
const providerAdapter = (gh, extra = {}) => githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, environment: { PATH: '/usr/bin:/bin' }, verifyProvider: () => {}, confirmFresh: () => {}, request: releaseRequest, tagPush: () => assert.fail('no tag push expected'), ...extra });
const dispatch = (operation, adapter, bytes) => import('../scripts/lib/repack-first-release-dispatch.mjs').then(({ dispatchFirstRelease }) => dispatchFirstRelease({ operation, request: releaseRequest, bytes, adapter }));

function draftRun(dir, gh, settled) {
  const adapter = providerAdapter(gh, { boundary: () => ({ candidate: 'fixture', custody: 'held', inventory: 'complete', attemptSettled: settled() }) });
  return dispatch('draft', adapter, Buffer.from('fixture bytes'));
}

test('the fixture gh refuses joined method and field spellings and reads a bare --input as POST', () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-provider-'));
  try {
    const { gh, state } = releaseProvider(dir, { releases: [draftRow()] });
    const path = 'repos/nisavid/impeccable/releases/123';
    for (const args of [['--method=DELETE'], ['-XDELETE'], ['--method', 'PATCH', '--field=draft=false'], ['--method', 'PATCH', '--raw-field=name=other'], ['--method', 'PATCH', '-Fdraft=false']]) {
      const request = ['api', path, ...args];
      assert.throws(() => method(request), /fixture does not read the argument/, args.join(' '));
      assert.throws(() => execFileSync(gh, request, { encoding: 'utf8', stdio: 'pipe' }), error => /fixture does not read the argument/.test(error.stderr), args.join(' '));
    }
    assert.deepEqual(state(), [draftRow()]);
    assert.equal(method(['api', path, '--input', 'body.json']), 'POST');
    assert.equal(method(['api', path, '--method', 'PATCH', '--input', 'body.json']), 'PATCH');
    assert.equal(method(['api', path, '-H', 'Accept: application/json']), 'GET');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('every write confirms freshness after the provider check, and a refusal sends nothing', async () => {
  const target = '0f1e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d';
  for (const [name, write] of [
    ['createDraft', adapter => adapter.createDraft()],
    ['uploadAsset', adapter => adapter.uploadAsset(123, Buffer.from('candidate'))],
    ['publishRelease', adapter => adapter.publishRelease(123)],
    ['advanceMarketplace', adapter => adapter.advanceMarketplace(null, target)],
    ['createTag', adapter => adapter.createTag(target)],
  ]) {
    const dir = mkdtempSync(join(process.cwd(), '.fixture-fresh-'));
    try {
      const { gh, state, refState, assetState } = releaseProvider(dir, { releases: [draftRow()] }), events = [];
      const unchanged = () => { assert.deepEqual([state(), refState(), assetState()], [[draftRow()], {}, {}], name); };
      const options = { verifyProvider: () => { events.push('provider'); }, tagPush: ({ confirmFresh }) => { events.push('provider'); confirmFresh(); events.push('push'); } };
      await assert.rejects(write(providerAdapter(gh, { ...options, confirmFresh: () => { events.push('fresh'); throw Error('observation evidence expired'); } })), error => error.message === 'observation evidence expired', name);
      assert.deepEqual(events, ['provider', 'fresh'], name);
      unchanged();
      // An adapter built without the check refuses the write too.
      await assert.rejects(write(providerAdapter(gh, { ...options, confirmFresh: undefined })), /evidence freshness check unavailable/, name);
      unchanged();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('draft creates one release found through the list, and a settled rerun writes nothing', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-provider-'));
  try {
    const { gh, writes, state } = releaseProvider(dir, { tag: 'a'.repeat(40) }); let settled = false;
    assert.deepEqual(await draftRun(dir, gh, () => settled), { outcome: 'draft-verified', releaseId: 123, assetId: 456 });
    assert.deepEqual(writes().filter(args => args[1].endsWith('/releases')), [['api', 'repos/nisavid/impeccable/releases', '--method', 'POST', '-f', 'tag_name=repack-v4.10.0', '-f', 'name=Impeccable 4.10.0', '-F', 'draft=true', '-F', 'prerelease=false']]);
    const uploads = writes().filter(args => args[1].startsWith('https://uploads.github.com/'));
    assert.equal(uploads.length, 1);
    const [upload] = uploads, input = upload[upload.indexOf('--input') + 1];
    assert.match(input, /\/repack-upload-[^/]+\/asset\.zip$/);
    assert.equal(existsSync(input), false, 'the upload file is removed');
    assert.deepEqual(upload, ['api', 'https://uploads.github.com/repos/nisavid/impeccable/releases/123/assets?name=asset.zip', '--method', 'POST', '-H', 'Content-Type: application/octet-stream', '--input', input]);
    assert.equal(writes().length, 2);
    assert.deepEqual(state().map(({ id, tag_name, name, draft, prerelease }) => ({ id, tag_name, name, draft, prerelease })), [{ id: 123, tag_name: 'repack-v4.10.0', name: 'Impeccable 4.10.0', draft: true, prerelease: false }]);
    settled = true;
    assert.deepEqual(await draftRun(dir, gh, () => settled), { outcome: 'draft-verified', releaseId: 123, assetId: 456 });
    assert.equal(writes().length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('two releases with the same tag stop the draft run before any write', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-provider-'));
  try {
    const row = { tag_name: 'repack-v4.10.0', draft: true, prerelease: false };
    const { gh, writes } = releaseProvider(dir, { tag: 'a'.repeat(40), releases: [{ id: 123, ...row }, { id: 124, ...row }] });
    await assert.rejects(draftRun(dir, gh, () => true), /ambiguous release/);
    assert.equal(writes().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an existing draft from an unsettled attempt stops the run before any upload', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-provider-'));
  try {
    const { gh, writes } = releaseProvider(dir, { tag: 'a'.repeat(40), releases: [{ id: 123, tag_name: 'repack-v4.10.0', draft: true, prerelease: false }] });
    await assert.rejects(draftRun(dir, gh, () => false), /not settled/);
    assert.equal(writes().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a draft whose title is not Impeccable and its version fails the draft readback before any write', async () => {
  for (const name of ['repack-v4.10.0', 'Impeccable 4.10.1', null]) {
    const dir = mkdtempSync(join(process.cwd(), '.fixture-provider-'));
    try {
      const { gh, writes } = releaseProvider(dir, { tag: 'a'.repeat(40), releases: [{ id: 123, tag_name: 'repack-v4.10.0', name, draft: true, prerelease: false }] });
      await assert.rejects(draftRun(dir, gh, () => true), /draft conflict or failed readback/, String(name));
      assert.equal(writes().length, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

const bytes = Buffer.from('qualified archive');
const qualified = (releaseId = 123) => ({ candidate: 'fixture', qualified: true, snapshot: 'a'.repeat(40), archiveSha256: createHash('sha256').update(bytes).digest('hex'), releaseId, assetId: 456 });
const heldBoundary = () => ({ candidate: 'fixture', custody: 'held', inventory: 'complete' });
const draftRow = (draft = true) => ({ id: 123, tag_name: 'repack-v4.10.0', name: 'Impeccable 4.10.0', draft, prerelease: false });

test('publish patches only the verified draft ID, once, and a published release takes no write and needs settlement', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-publish-'));
  try {
    const { gh, writes, state } = releaseProvider(dir, { tag: 'a'.repeat(40), releases: [draftRow()], assets: { 123: bytes } });
    const adapter = providerAdapter(gh, { boundary: heldBoundary, qualification: () => qualified() });
    assert.deepEqual(await dispatch('publish', adapter, bytes), { outcome: 'published-verified' });
    assert.deepEqual(writes(), [['api', 'repos/nisavid/impeccable/releases/123', '--method', 'PATCH', '-f', 'tag_name=repack-v4.10.0', '-F', 'draft=false']]);
    assert.deepEqual(state(), [draftRow(false)]);
    await assert.rejects(dispatch('publish', adapter, bytes), /custody or prior attempt not settled/);
    assert.equal(writes().length, 1);
    const settled = providerAdapter(gh, { boundary: () => ({ ...heldBoundary(), attemptSettled: true }), qualification: () => qualified() });
    assert.deepEqual(await dispatch('publish', settled, bytes), { outcome: 'published-verified' });
    assert.equal(writes().length, 1);
    assert.deepEqual(state(), [draftRow(false)]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('publish keeps the tag on a provider that resets tag_name when a PATCH leaves it out', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-publish-'));
  try {
    // The fake resets the tag of a release whose update omits tag_name.
    const probe = releaseProvider(dir, { releases: [draftRow()] });
    execFileSync(probe.gh, ['api', 'repos/nisavid/impeccable/releases/123', '--method', 'PATCH', '-f', 'name=Impeccable 4.10.0'], { stdio: 'ignore' });
    assert.match(probe.state()[0].tag_name, /^untagged-[0-9a-f]{20}$/);
    rmSync(join(dir, 'calls'), { force: true });
    const { gh, writes, state } = releaseProvider(dir, { tag: 'a'.repeat(40), releases: [draftRow()], assets: { 123: bytes } });
    const adapter = providerAdapter(gh, { boundary: heldBoundary, qualification: () => qualified() });
    assert.deepEqual(await dispatch('publish', adapter, bytes), { outcome: 'published-verified' });
    assert.deepEqual(writes().map(args => ghRequest(args).fields), [{ tag_name: 'repack-v4.10.0', draft: false }]);
    assert.deepEqual(state(), [draftRow(false)]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a wrong tag, title, or draft state in the readback after publishing fails the act', async () => {
  for (const row of [{ tag_name: 'untagged-0123456789abcdef0123' }, { tag_name: 'repack-v4.10.1' }, { name: 'repack-v4.10.0' }, { name: 'Impeccable 4.10.1' }, { draft: true }]) {
    const dir = mkdtempSync(join(process.cwd(), '.fixture-publish-'));
    try {
      const { gh, writes, fault } = releaseProvider(dir, { releases: [draftRow()] });
      fault('patch-row', row);
      await assert.rejects(providerAdapter(gh).publishRelease(123), /publish readback mismatch/, JSON.stringify(row));
      assert.equal(writes().length, 1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('publish over an already-public release writes nothing and succeeds only after settlement', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-publish-'));
  try {
    const { gh, writes, state } = releaseProvider(dir, { tag: 'a'.repeat(40), releases: [draftRow(false)], assets: { 123: bytes } });
    await assert.rejects(dispatch('publish', providerAdapter(gh, { boundary: heldBoundary, qualification: () => qualified() }), bytes), /custody or prior attempt not settled/);
    assert.equal(writes().length, 0);
    const settled = providerAdapter(gh, { boundary: () => ({ ...heldBoundary(), attemptSettled: true }), qualification: () => qualified() });
    assert.deepEqual(await dispatch('publish', settled, bytes), { outcome: 'published-verified' });
    assert.equal(writes().length, 0);
    assert.deepEqual(state(), [draftRow(false)]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('publish writes nothing when the qualified release ID differs from the found draft', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-publish-'));
  try {
    const { gh, writes, state } = releaseProvider(dir, { tag: 'a'.repeat(40), releases: [draftRow()], assets: { 123: bytes } });
    await assert.rejects(dispatch('publish', providerAdapter(gh, { boundary: heldBoundary, qualification: () => qualified(124) }), bytes), /identity unavailable or replaced/);
    assert.equal(writes().length, 0);
    assert.deepEqual(state(), [draftRow()]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('publishRelease refuses another ID or a published release before writing', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-publish-'));
  try {
    const draft = releaseProvider(dir, { releases: [draftRow()] });
    await assert.rejects(providerAdapter(draft.gh).publishRelease(124), /draft identity unavailable/);
    assert.equal(draft.writes().length, 0);
    rmSync(join(dir, 'calls'), { force: true });
    const published = releaseProvider(dir, { releases: [draftRow(false)] });
    await assert.rejects(providerAdapter(published.gh).publishRelease(123), /draft identity unavailable/);
    assert.equal(published.writes().length, 0);
    rmSync(join(dir, 'calls'), { force: true });
    const misnamed = releaseProvider(dir, { releases: [{ ...draftRow(), name: 'repack-v4.10.0' }] });
    await assert.rejects(providerAdapter(misnamed.gh).publishRelease(123), /draft identity unavailable/);
    assert.equal(misnamed.writes().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('marketplace creates only refs/heads/marketplace at the given target, once', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-marketplace-'));
  try {
    const { gh, writes } = releaseProvider(dir); const target = '0f1e2d3c4b5a69788796a5b4c3d2e1f00a1b2c3d';
    const adapter = providerAdapter(gh);
    assert.equal(await adapter.readMarketplace(), null);
    await adapter.advanceMarketplace(null, target);
    assert.deepEqual(writes(), [['api', 'repos/nisavid/impeccable/git/refs', '--method', 'POST', '-f', 'ref=refs/heads/marketplace', '-f', `sha=${target}`]]);
    assert.equal(await adapter.readMarketplace(), target);
    await assert.rejects(adapter.advanceMarketplace(null, target), /outcome unknown/);
    await assert.rejects(adapter.advanceMarketplace(target, 'd3c2b1a0f9e8d7c6b5a4938271605f4e3d2c1b0a'), /exact-lease route/);
    assert.equal(writes().length, 2);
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
    const script = `#!${process.execPath}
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
    writeFileSync(gh, `#!${process.execPath}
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
  let providers = 0; const fixture = silentGh();
  try {
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' }, verifyProvider: () => { providers++; throw Error('wrong principal'); }, ghExecutable: fixture.gh });
    await assert.rejects(adapter.createDraft(), /wrong principal/);
    assert.equal(providers, 1);
  } finally { fixture.remove(); }
});

test('marketplace preflight uses only the object inventory bound by the wrapper', async () => {
  const { bindObjectInventory } = await import('../scripts/lib/repack-object-inventory.mjs');
  const root = mkdtempSync(join(tmpdir(), 'repack-bound-preflight-')); const fixture = silentGh();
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
      const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: fixture.gh, request });
      assert.equal(await adapter.verifyMarketplaceCandidate(commit), true);
      const bad = bindObjectInventory(operation, raw, { schema: 1, candidate: raw.candidate, commit, objects: [commit] });
      const rejected = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: fixture.gh, request: bad });
      await assert.rejects(rejected.verifyMarketplaceCandidate(commit), /object count mismatch|inventory mismatch/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); fixture.remove(); }
});

test('an upload bound to a deleted release ID never targets the replacement', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-upload-'));
  try {
    const gh = join(dir, 'gh.cjs'), log = join(dir, 'calls');
    writeFileSync(gh, `#!${process.execPath}\nconst fs=require('fs'); fs.appendFileSync(${JSON.stringify(log)},process.argv.slice(2).join(' ')+'\\n'); process.exit(1);\n`, { mode: 0o755 });
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, verifyProvider: () => {}, confirmFresh: () => {}, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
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
    const gh = join(dir, 'gh.cjs'), marker = join(dir, 'started');
    // The fake starts well inside the deadline and outlives it many times over.
    writeFileSync(gh, `#!/bin/sh\n: > '${marker}'\nexec sleep 60\n`, { mode: 0o755 });
    const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, timeoutMs: 3000, verifyProvider: () => {}, confirmFresh: () => {}, request: { tag: 'repack-v4.10.0', assetName: 'asset.zip' } });
    await assert.rejects(adapter.createDraft(), /outcome unknown/);
    assert.ok(existsSync(marker));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('marketplace preflight rejects wrong Claude catalog identity, version, or source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-claude-schema-')); const fixture = silentGh();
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
      const adapter = githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: fixture.gh, request });
      assert.equal(await adapter.verifyMarketplaceCandidate(commit), i === 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); fixture.remove(); }
});

test('marketplace preflight requires a tree at the plugin path and a blob at the catalog path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-object-types-')); const fixture = silentGh();
  try {
    execFileSync('git', ['init', '-q', root]);
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    const catalog = JSON.stringify({ name: 'nisavid-impeccable', plugins: [{ name: 'impeccable', version: '4.10.0', source: './plugins/impeccable' }] });
    const commitTree = (label, files) => {
      git('rm', '-rqf', '--ignore-unmatch', '.');
      for (const [name, bytes] of Object.entries(files)) { mkdirSync(join(root, name, '..'), { recursive: true }); writeFileSync(join(root, name), bytes); }
      git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', label);
      const commit = git('rev-parse', 'HEAD');
      const request = { objectDirectory: join(root, '.git/objects'), expectedObjects: git('rev-list', '--objects', '--no-object-names', commit).split('\n'), tag: 'repack-v4.10.0', assetName: 'asset.zip', catalogBlob: git('rev-parse', `${commit}:.claude-plugin/marketplace.json`), pluginTree: git('rev-parse', `${commit}:plugins/impeccable`) };
      return { commit, adapter: githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: fixture.gh, request }) };
    };
    const valid = commitTree('valid', { '.claude-plugin/marketplace.json': catalog, 'plugins/impeccable/plugin.json': '{}' });
    assert.equal(await valid.adapter.verifyMarketplaceCandidate(valid.commit), true, 'a tree at the plugin path');
    const blob = commitTree('plugin blob', { '.claude-plugin/marketplace.json': catalog, 'plugins/impeccable': '{}' });
    assert.equal(await blob.adapter.verifyMarketplaceCandidate(blob.commit), false, 'a blob at the plugin path');
    const tree = commitTree('catalog tree', { '.claude-plugin/marketplace.json/catalog': catalog, 'plugins/impeccable/plugin.json': '{}' });
    assert.equal(await tree.adapter.verifyMarketplaceCandidate(tree.commit), false, 'a tree at the catalog path');
  } finally { rmSync(root, { recursive: true, force: true }); fixture.remove(); }
});

// Retention of the last qualified release: a candidate that fails, is
// refused, or is interrupted changes nothing published before it.
test('a failed, refused, or interrupted candidate leaves the earlier release, its asset, its tag, and marketplace unchanged', async () => {
  const { dispatchFirstRelease } = await import('../scripts/lib/repack-first-release-dispatch.mjs');
  const dir = mkdtempSync(join(process.cwd(), '.fixture-retention-'));
  const root = mkdtempSync(join(tmpdir(), 'repack-retention-snapshot-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    mkdirSync(join(root, '.claude-plugin'), { recursive: true }); mkdirSync(join(root, 'plugins/impeccable'), { recursive: true });
    writeFileSync(join(root, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'nisavid-impeccable', plugins: [{ name: 'impeccable', version: '4.10.0', source: './plugins/impeccable' }] }));
    writeFileSync(join(root, 'plugins/impeccable/plugin.json'), '{}');
    git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'snapshot');
    const commit = git('rev-parse', 'HEAD');
    const request = { candidate: 'fixture', tag: 'repack-v4.10.0', commit, assetName: 'asset.zip', objectDirectory: join(root, '.git/objects'), expectedObjects: git('rev-list', '--objects', '--no-object-names', commit).split('\n'), catalogBlob: git('rev-parse', 'HEAD:.claude-plugin/marketplace.json'), pluginTree: git('rev-parse', 'HEAD:plugins/impeccable'), previous: null, target: commit };
    const earlier = { id: 100, tag_name: 'repack-v4.9.0', name: 'repack-v4.9.0', draft: false, prerelease: false };
    const earlierAsset = { id: 789, name: 'impeccable-4.9.0.zip', bytes: Buffer.from('earlier qualified archive') };
    const earlierTag = '5e4d3c2b1a09f8e7d6c5b4a3928170615f4e3d2c', marketplace = '7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b';
    const provider = releaseProvider(dir, { releases: [earlier], assets: { 100: earlierAsset }, tag: commit, refs: { 'refs/tags/repack-v4.9.0': earlierTag, 'refs/heads/marketplace': marketplace } });
    const { gh, writes, state, refState, assetState, fault } = provider;
    const published = () => ({ release: state().find(row => row.id === earlier.id), asset: assetState()[earlier.id], bytes: readFileSync(join(dir, `asset-${earlier.id}`)), tag: refState()['refs/tags/repack-v4.9.0'], marketplace: refState()['refs/heads/marketplace'] });
    const before = published();
    assert.deepEqual(before, { release: earlier, asset: { id: 789, name: 'impeccable-4.9.0.zip' }, bytes: earlierAsset.bytes, tag: earlierTag, marketplace });
    const bytes = Buffer.from('candidate archive');
    const qualified = releaseId => ({ candidate: 'fixture', qualified: true, snapshot: commit, archiveSha256: createHash('sha256').update(bytes).digest('hex'), releaseId, assetId: 456 });
    const run = (operation, qualification) => dispatchFirstRelease({ operation, request, bytes, adapter: providerAdapter(gh, { request, boundary: heldBoundary, qualification }) });

    // The asset reaches the candidate's draft, but reading it back fails.
    fault('download', true);
    await assert.rejects(run('draft'), error => error.message === 'asset readback failed or size mismatch');
    fault('download', false);
    const candidate = state().find(row => row.tag_name === request.tag);
    assert.notEqual(candidate.id, earlier.id);
    assert.deepEqual(published(), before, 'after a failed asset readback');

    // Publication is refused for a missing or mismatched qualification,
    // including one that names the earlier release and its asset.
    for (const [qualification, refusal] of [
      [() => { throw Error('qualification evidence unavailable'); }, /^qualification evidence unavailable$/],
      [() => ({ ...qualified(candidate.id), snapshot: 'f'.repeat(40) }), /^qualification unavailable$/],
      [() => ({ ...qualified(earlier.id), assetId: earlierAsset.id }), /^release or asset identity unavailable or replaced$/],
      [() => qualified(candidate.id + 1), /^release or asset identity unavailable or replaced$/],
    ]) {
      await assert.rejects(run('publish', qualification), error => refusal.test(error.message));
      assert.deepEqual(published(), before, 'after a refused publish');
    }
    assert.equal(state().find(row => row.id === candidate.id).draft, true);

    // The publish write lands but its response is lost.
    fault('patch', true);
    await assert.rejects(run('publish', () => qualified(candidate.id)), error => error.message === 'provider command failed or outcome unknown');
    fault('patch', false);
    assert.equal(state().find(row => row.id === candidate.id).draft, false);
    assert.deepEqual(published(), before, 'after an interrupted publish');

    // The first marketplace advance does not move a branch that already exists.
    await assert.rejects(run('marketplace', () => qualified(candidate.id)), error => error.message === 'marketplace conflict');
    assert.deepEqual(published(), before, 'after a refused marketplace advance');

    // No delete was sent, and every write went to the candidate's own release.
    assert.equal(state().find(row => row.id === candidate.id).tag_name, request.tag);
    const sent = writes();
    assert.deepEqual(sent.filter(args => method(args) === 'DELETE'), []);
    const input = sent.find(args => args[1].startsWith('https://uploads.github.com/'))?.at(-1);
    assert.deepEqual(sent, [
      ['api', 'repos/nisavid/impeccable/releases', '--method', 'POST', '-f', 'tag_name=repack-v4.10.0', '-f', 'name=Impeccable 4.10.0', '-F', 'draft=true', '-F', 'prerelease=false'],
      ['api', `https://uploads.github.com/repos/nisavid/impeccable/releases/${candidate.id}/assets?name=asset.zip`, '--method', 'POST', '-H', 'Content-Type: application/octet-stream', '--input', input],
      ['api', `repos/nisavid/impeccable/releases/${candidate.id}`, '--method', 'PATCH', '-f', 'tag_name=repack-v4.10.0', '-F', 'draft=false'],
    ]);
    assert.deepEqual(state().map(row => row.id).sort(), [earlier.id, candidate.id].sort());
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
});
