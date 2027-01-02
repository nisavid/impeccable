import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubTransport } from '../scripts/lib/repack-acquisition.mjs';
import { dispatchFirstRelease } from '../scripts/lib/repack-first-release-dispatch.mjs';
import { commitSnapshot } from '../scripts/lib/repack-git-commit.mjs';
import { githubAdapter } from '../scripts/lib/repack-github.mjs';
import { buildCandidate } from '../scripts/lib/repack-package.mjs';
import { refresh } from '../scripts/repack-refresh.mjs';
import { fixture as releaseFixture } from './lib/repack-fixture.mjs';
import { ghRequest } from './lib/gh-request.mjs';

const REF = 'refs/heads/marketplace';
const bytes = Buffer.from('candidate archive');
const gitEnv = root => ({ PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' });
const gitIn = root => (args, input) => execFileSync('/usr/bin/git', args, { cwd: root, env: gitEnv(root), input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

// The author and committer differ in name, email, date and offset.
const AUTHOR = 'Fixture Repack <repack@example.invalid> 1795524038 -0530', COMMITTER = 'Fixture Committer <committer@example.invalid> 1795531445 +0200';
const identities = {
  author: { name: 'Fixture Repack', email: 'repack@example.invalid', date: '2026-11-24T07:10:38-05:30' },
  committer: { name: 'Fixture Committer', email: 'committer@example.invalid', date: '2026-11-24T16:44:05+02:00' },
};
const commitObject = (git, repository, tree, parents, message, headers = '') => git([`--git-dir=${repository}`, 'hash-object', '-t', 'commit', '-w', '--stdin'],
  `tree ${tree}\n${parents.map(parent => `parent ${parent}\n`).join('')}author ${AUTHOR}\ncommitter ${COMMITTER}\n${headers}\n${message}`);
// The shape of a signature header. Nothing here verifies it.
const SIGNATURE = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n fixture\n -----END PGP SIGNATURE-----\n';

const UPSTREAM = { repository: 'pbakaus/impeccable', releaseId: 1, tag: 'skill-v4.10.0', tagObject: 'a'.repeat(40), assets: [] };

// Writes a root snapshot commit with a marketplace catalog, a release record and
// a plugin manifest.
function snapshot(git, repository, version, { name = 'nisavid-impeccable', plugin = version, plugins = [{ name: 'impeccable', version, source: './plugins/impeccable' }] } = {}) {
  const inRepository = (args, input) => git([`--git-dir=${repository}`, ...args], input);
  const blob = text => inRepository(['hash-object', '-w', '--stdin'], text);
  const tree = entries => inRepository(['mktree'], entries.map(([type, id, path]) => `${type === 'tree' ? '040000' : '100644'} ${type} ${id}\t${path}\n`).join(''));
  const catalogBlob = blob(JSON.stringify({ name, plugins }));
  // The record that the refresh check reads. A `+from` version repacks the
  // upstream release it names.
  const record = { allocation: { version }, upstream: { ...UPSTREAM, version: version.split('+from.').at(-1) } };
  const pluginTree = tree([['blob', blob(JSON.stringify(record)), 'RELEASE.json'], ['blob', blob(JSON.stringify({ version: plugin })), 'plugin.json']]);
  const root = tree([['tree', tree([['blob', catalogBlob, 'marketplace.json']]), '.claude-plugin'], ['tree', tree([['tree', pluginTree, 'impeccable']]), 'plugins']]);
  const commit = commitObject(git, repository, root, [], `Snapshot for impeccable ${version}`);
  return { version, commit, tree: root, catalogBlob, pluginTree, objects: inRepository(['rev-list', '--objects', '--no-object-names', commit]).split('\n') };
}

// Local Git only. It shows which branch moves Git accepts between snapshots,
// not how GitHub or a plugin client behaves.
test('a branch cannot move to the next root snapshot, and fast-forwards to a commit that joins them', () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-advance-graph-'));
  try {
    const git = gitIn(root), source = join(root, 'source.git'), remote = join(root, 'remote.git'), clone = join(root, 'clone');
    git(['init', '--bare', '-q', source]); git(['init', '--bare', '-q', remote]);
    const first = snapshot(git, source, '4.10.0'), next = snapshot(git, source, '4.10.1+from.4.10.0');
    const push = commit => spawnSync('/usr/bin/git', [`--git-dir=${source}`, 'push', remote, `${commit}:${REF}`], { env: gitEnv(root), encoding: 'utf8' });
    const head = () => git([`--git-dir=${remote}`, 'rev-parse', REF]);
    assert.equal(push(first.commit).status, 0);
    git(['clone', '-q', '--branch', 'marketplace', remote, clone]);
    const bare = push(next.commit);
    assert.notEqual(bare.status, 0); assert.match(bare.stderr, /rejected/);
    assert.equal(head(), first.commit);
    const advance = commitObject(git, source, next.tree, [first.commit], 'advance');
    assert.equal(push(advance).status, 0);
    assert.equal(head(), advance);
    git(['-C', clone, 'pull', '-q', '--ff-only']);
    assert.equal(git(['-C', clone, 'rev-parse', 'HEAD']), advance);
    assert.equal(JSON.parse(readFileSync(join(clone, '.claude-plugin/marketplace.json'), 'utf8')).plugins[0].version, next.version);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A fake gh over a real bare repository. Commits, trees, blobs and refs are
// Git's own, and an update without force is refused unless it is a
// fast-forward. Releases, rules and faults come from state.json. The log holds
// each call's arguments, its standard input, and the names of its environment
// variables. Faults: `refuse` answers the ref update with 422, `lose` applies
// it and then fails, `created` replaces fields of the commit it is asked to
// create, `commits` replaces fields of a commit it reads, `trees` answers a
// tree read with another tree's entries, `truncated` marks one tree's read as
// truncated, `blobs` replaces fields of a blob it reads, `race` and `overtake` move the
// branch just before and just after the ref update, and `during` moves it while
// the tree of a commit is read, between the two ref reads of that readback.
const fakeGh = dir => `#!${process.execPath}
const fs=require('fs'), path=require('path'), {spawnSync}=require('child_process');
const a=process.argv.slice(2), d=${JSON.stringify(dir)}, p=a[1]??'', piped=a[a.indexOf('--input')+1]==='-'&&a.includes('--input');
const body=piped?fs.readFileSync(0,'utf8'):null;
fs.appendFileSync(path.join(d,'calls'), JSON.stringify({args:a,body,env:Object.keys(process.env)})+'\\n');
const stateFile=path.join(d,'state.json'), state=JSON.parse(fs.readFileSync(stateFile,'utf8')), fault=state.faults;
const out=v=>process.stdout.write(typeof v==='string'||Buffer.isBuffer(v)?v:JSON.stringify(v)), fail=(code,msg)=>{console.error('gh: '+msg+' (HTTP '+code+')');process.exit(1);};
const git=(args,input)=>{const r=spawnSync('/usr/bin/git',['--git-dir='+path.join(d,'hosted.git'),...args],{input,env:{PATH:'/usr/bin:/bin',HOME:d,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});return {ok:r.status===0,raw:r.stdout,text:r.stdout.toString('utf8').trim()};};
if(a[0]==='auth') { out([{active:true,login:'nisavid',state:'success',gitProtocol:'https',tokenSource:'keyring'}]); process.exit(0); }
if(a[0]!=='api') process.exit(9);
if(p==='user') { out({login:'nisavid'}); process.exit(0); }
if(p==='repos/nisavid/impeccable') { out({full_name:'nisavid/impeccable',push:true}); process.exit(0); }
${ghRequest.toString()}
const {fields,method}=ghRequest(a), at=p.replace('repos/nisavid/impeccable/',''), rest=prefix=>decodeURIComponent(at.slice(prefix.length));
const paged=rows=>{const m=at.match(/\\?per_page=100&page=(\\d+)$/);if(!m||method!=='GET')process.exit(7);out(m[1]==='1'?rows:[]);};
const type=id=>/^[a-f0-9]{40}$/.test(id)?git(['cat-file','-t',id]).text:'';
if(at.startsWith('git/ref/')&&method==='GET') { const name='refs/'+rest('git/ref/'), r=git(['rev-parse','--verify','-q',name]); if(!r.ok) fail(404,'Not Found'); out({ref:name,object:{type:type(r.text),sha:r.text}}); }
else if(at.startsWith('git/commits/')&&method==='GET') { const id=rest('git/commits/'); if(type(id)!=='commit') fail(404,'Not Found'); const [tree,...parents]=git(['show','-s','--format=%T %P',id]).text.split(' '); out({sha:id,tree:{sha:tree},parents:parents.map(sha=>({sha})),...fault.commits?.[id]}); }
else if(at==='git/commits'&&method==='POST') { const c={...JSON.parse(body),...fault.created}; if(type(c.tree)!=='tree'||c.parents.some(id=>type(id)!=='commit')) fail(422,'Validation Failed');
  const who=({name,email,date})=>{const zone=date.endsWith('Z')?'+0000':date.slice(-6).replace(':','');return name+' <'+email+'> '+Date.parse(date)/1000+' '+zone;};
  const r=git(['hash-object','-t','commit','-w','--stdin'],'tree '+c.tree+'\\n'+c.parents.map(id=>'parent '+id+'\\n').join('')+'author '+who(c.author)+'\\ncommitter '+who(c.committer)+'\\n\\n'+c.message); if(!r.ok) fail(422,'Validation Failed'); out({sha:r.text}); }
else if(at.startsWith('git/refs/')&&method==='PATCH') { const name='refs/'+rest('git/refs/'); if(fault.race) git(['update-ref',name,fault.race]); if(fault.refuse) fail(422,'Reference update refused');
  if(type(fields.sha)!=='commit'||('force' in fields&&typeof fields.force!=='boolean')) fail(422,'Validation Failed');
  const head=git(['rev-parse','--verify','-q',name]); if(!head.ok) fail(422,'Reference does not exist'); if(fields.force!==true&&!git(['merge-base','--is-ancestor',head.text,fields.sha]).ok) fail(422,'Update is not a fast forward');
  git(['update-ref',name,fields.sha]); if(fault.overtake) git(['update-ref',name,fault.overtake]); if(fault.lose) process.exit(1); out({ref:name,object:{type:'commit',sha:fields.sha}}); }
else if(at.startsWith('git/trees/')&&method==='GET') { const id=rest('git/trees/'); if(fault.during&&type(id)==='commit') git(['update-ref','refs/heads/marketplace',fault.during]); const r=git(['ls-tree',fault.trees?.[id]??id]); if(!r.ok) fail(404,'Not Found'); out({truncated:fault.truncated===id,tree:r.text.split('\\n').map(line=>{const [meta,name]=line.split('\\t'),[,kind,sha]=meta.split(' ');return {path:name,type:kind,sha};})}); }
else if(at.startsWith('git/blobs/')&&method==='GET') { const id=rest('git/blobs/'), r=git(['cat-file','blob',id]); if(!r.ok) fail(404,'Not Found'); out({sha:id,encoding:'base64',content:r.raw.toString('base64').replace(/.{60}/g,'$&\\n'),...fault.blobs?.[id]}); }
else if(at.startsWith('rules/branches/marketplace?')) paged(state.rules.map(type=>({type,ruleset_id:1})));
else if(at.startsWith('releases?')) paged(state.releases);
else if(at.startsWith('releases/123/assets?')) paged([{id:456,name:'asset.zip',size:${bytes.length}}]);
else if(at==='releases/assets/456'&&method==='GET') out(${JSON.stringify(bytes.toString())});
else process.exit(7);
`;

const releaseRow = (id, version) => ({ id, tag_name: `repack-v${version}`, name: `Impeccable ${version}`, draft: false, prerelease: false });

// A fork whose marketplace holds one published release, and a second release
// that is tagged, published and qualified but not yet on the branch.
function fork({ held = '4.10.0', next = '4.10.1+from.4.10.0', current: holds = {}, candidate = {} } = {}) {
  const dir = mkdtempSync(join(process.cwd(), '.fixture-advance-'));
  const git = gitIn(dir), local = join(dir, 'local.git'), hosted = join(dir, 'hosted.git');
  const hostedGit = (args, input) => git([`--git-dir=${hosted}`, ...args], input);
  git(['init', '--bare', '-q', local]); git(['init', '--bare', '-q', hosted]);
  const upload = (commit, ref) => git([`--git-dir=${local}`, 'push', '-q', hosted, `${commit}:${ref}`]);
  const current = snapshot(git, local, held, holds), target = snapshot(git, local, next, candidate);
  upload(current.commit, `refs/tags/repack-v${held}`); upload(target.commit, `refs/tags/repack-v${next}`); upload(current.commit, REF);
  const state = { releases: [releaseRow(100, held), releaseRow(123, next)], rules: ['deletion', 'non_fast_forward'], faults: {} };
  const save = () => writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  save(); writeFileSync(join(dir, 'calls'), '');
  const gh = join(dir, 'gh.cjs');
  writeFileSync(gh, fakeGh(dir), { mode: 0o755 });
  const requestFor = (item, previous) => ({ candidate: 'fixture', tag: `repack-v${item.version}`, commit: item.commit, assetName: 'asset.zip', objectDirectory: join(local, 'objects'), expectedObjects: item.objects, catalogBlob: item.catalogBlob, pluginTree: item.pluginTree, previous, target: item.commit });
  const request = requestFor(target, current.commit);
  const qualified = commit => ({ candidate: 'fixture', qualified: true, snapshot: commit, archiveSha256: createHash('sha256').update(bytes).digest('hex'), releaseId: 123, assetId: 456 });
  const boundary = settled => () => ({ candidate: 'fixture', custody: 'held', inventory: 'complete', ...(settled ? { attemptSettled: true } : {}) });
  const adapter = (options = {}) => githubAdapter({ repository: 'nisavid/impeccable', remote: 'https://github.com/nisavid/impeccable.git', ghExecutable: gh, verifyProvider: () => {}, confirmFresh: () => {}, request, boundary: boundary(false), qualification: () => qualified(request.commit), tagPush: () => assert.fail('no tag push expected'), ...options });
  // The candidate's asset is downloaded four times in a run, each with its own
  // inventories. A test that is not about those reads takes them as given.
  const heldAsset = value => Object.assign(value, { readAssetObservation: async () => ({ releaseId: 123, assetId: 456, bytes }) });
  const run = (options = {}, wrap = heldAsset) => {
    const used = options.request ?? request;
    return dispatchFirstRelease({ operation: 'marketplace', request: used, bytes, adapter: wrap(adapter({ qualification: () => qualified(used.commit), ...options })) });
  };
  const calls = () => readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const reads = ['auth', 'user', 'repos/nisavid/impeccable'];
  const isProvider = ({ args }) => reads.includes(args[0] === 'auth' ? 'auth' : args[1]);
  const writes = () => calls().filter(call => !isProvider(call) && ghRequest(call.args).method !== 'GET');
  const refUpdates = () => writes().filter(({ args }) => args[1].includes('/git/refs'));
  return { dir, git, hostedGit, gh, adapter, state, save, current, target, request, requestFor, qualified, boundary, run, calls, writes, refUpdates, isProvider, upload,
    snapshot: (version, options) => snapshot(git, local, version, options),
    commit: (tree, parents) => commitObject(git, hosted, tree, parents, 'other'),
    // Another commit with the target's tree, a root commit by default, in the
    // local objects that the candidate check reads.
    otherTarget: (parents = [], headers = '') => {
      const commit = commitObject(git, local, target.tree, parents, 'other', headers);
      return { target: commit, expectedObjects: git([`--git-dir=${local}`, 'rev-list', '--objects', '--no-object-names', commit]).split('\n') };
    },
    head: () => { const refs = hostedGit(['for-each-ref', '--format=%(objectname)', REF]); return refs || null; },
    setHead: commit => hostedGit(commit === null ? ['update-ref', '-d', REF] : ['update-ref', REF, commit]),
    // A fault that lists the held release's entries for one directory of the
    // target's tree.
    otherEntries: path => ({ trees: { [hostedGit(['rev-parse', `${target.commit}:${path}`])]: hostedGit(['rev-parse', `${current.commit}:${path}`]) } }),
    fault: value => { state.faults = value; save(); },
    remove: () => rmSync(dir, { recursive: true, force: true }) };
}

test('an advance adds one commit with the snapshot tree on the old head, and the next release advances from it', async () => {
  const f = fork();
  try {
    const result = await f.run();
    assert.deepEqual(result, { outcome: 'marketplace-verified', head: f.head(), snapshot: f.target.commit, previous: f.current.commit });
    assert.notEqual(result.head, f.target.commit);
    assert.equal(f.hostedGit(['show', '-s', '--format=%T %P', result.head]), `${f.target.tree} ${f.current.commit}`);
    // The commit differs from the snapshot only in its parent.
    const raw = commit => execFileSync('/usr/bin/git', [`--git-dir=${join(f.dir, 'hosted.git')}`, 'cat-file', 'commit', commit], { env: gitEnv(f.dir), encoding: 'utf8' });
    assert.equal(raw(result.head).replace(`parent ${f.current.commit}\n`, ''), raw(f.target.commit));
    // The tag still names the snapshot.
    assert.equal(f.hostedGit(['rev-parse', `refs/tags/${f.request.tag}`]), f.target.commit);

    const third = f.snapshot('4.11.0');
    f.upload(third.commit, 'refs/tags/repack-v4.11.0');
    f.state.releases = [releaseRow(100, '4.10.0'), releaseRow(122, f.target.version), releaseRow(123, '4.11.0')]; f.save();
    const after = await f.run({ request: f.requestFor(third, result.head) });
    assert.deepEqual(after, { outcome: 'marketplace-verified', head: f.head(), snapshot: third.commit, previous: result.head });
    assert.equal(f.hostedGit(['rev-list', REF]), [after.head, result.head, f.current.commit].join('\n'));
  } finally { f.remove(); }
});

test('every precondition read comes before the first write, and the branch moves only after the new commit is read back', async () => {
  const f = fork();
  try {
    const log = [];
    const record = adapter => new Proxy(adapter, { get: (target, name) => async (...args) => { log.push([name, ...args]); return target[name](...args); } });
    const { head } = await f.run({}, record);
    const { tag, commit } = f.request, held = `repack-v${f.current.version}`, previous = f.current.commit;
    const release = [['verifyBoundary', f.request], ['verifyQualification', f.request], ['readTag', tag], ['readRelease', tag], ['readAssetObservation', 'asset.zip']];
    assert.deepEqual(log, [
      ...release, ['readMarketplaceCandidate', commit],
      ['readMarketplace'],
      ['readCommit', previous], ['readCatalogVersion', f.current.tree], ['readTag', held], ['readCommit', previous], ['readRelease', held],
      ['readCommit', commit],
      ['readMarketplaceRules'],
      ...release, ['createAdvanceCommit', { tree: f.target.tree, ...identities, message: `Snapshot for impeccable ${f.target.version}` }, previous],
      ['readCommit', head],
      ...release, ['fastForwardMarketplace', head],
      ['readMarketplace'], ['verifyMarketplace', head], ...release,
    ]);
  } finally { f.remove(); }
});

test('the candidate read parses the commit that the snapshot writer writes', async () => {
  const f = fork();
  try {
    const { files } = buildCandidate(releaseFixture()).claude;
    const version = JSON.parse(files.find(file => file.name === '.claude-plugin/marketplace.json').bytes).plugins[0].version;
    const author = { name: 'Snapshot Author', email: 'author@example.invalid', date: '1700000000 -0330' };
    const committer = { name: 'Snapshot Committer', email: 'committer@example.invalid', date: '1700000100 +0000' };
    const message = `Claude marketplace snapshot ${version}\n`;
    const repository = join(f.dir, 'written.git'), hooksDirectory = join(f.dir, 'hooks');
    mkdirSync(hooksDirectory);
    const { commit, tree } = commitSnapshot({ git: '/usr/bin/git', repository, hooksDirectory, objectFormat: 'sha1', ref: 'refs/heads/snapshot', createRepository: true, files, author, committer, message });
    const read = (...args) => f.git([`--git-dir=${repository}`, ...args]);
    const request = { ...f.request, tag: `repack-v${version}`, commit, target: commit, objectDirectory: join(repository, 'objects'), expectedObjects: read('rev-list', '--objects', '--no-object-names', commit).split('\n'), catalogBlob: read('rev-parse', `${commit}:.claude-plugin/marketplace.json`), pluginTree: read('rev-parse', `${commit}:plugins/impeccable`) };
    assert.deepEqual(await f.adapter({ request }).readMarketplaceCandidate(commit), {
      tree, message,
      author: { name: author.name, email: author.email, date: '2023-11-14T18:43:20-03:30' },
      committer: { name: committer.name, email: committer.email, date: '2023-11-14T22:15:00Z' },
    });
  } finally { f.remove(); }
});

test('a refused advance sends no ref update and leaves the branch where it was', async () => {
  const expired = after => { let checks = 0; return () => { if (++checks > after) throw Error('observation evidence expired'); }; };
  const otherTree = f => f.commit(f.current.tree, []);
  // Makes another commit the tagged and qualified snapshot.
  const retarget = (f, parents, headers) => {
    const other = f.otherTarget(parents, headers);
    f.upload(other.target, 'refs/heads/other');
    f.hostedGit(['update-ref', `refs/tags/${f.request.tag}`, other.target]);
    Object.assign(f.request, other, { commit: other.target });
  };
  for (const [name, { world, arrange = () => {}, options = () => ({}), commits = 0 }, stop] of [
    ['qualification missing', { options: () => ({ qualification: () => { throw Error('qualification evidence unavailable'); } }) }, 'qualification evidence unavailable'],
    ['target is another commit with the snapshot tree', { arrange: f => { const other = f.otherTarget(); f.upload(other.target, 'refs/heads/other'); Object.assign(f.request, other); } }, 'marketplace target differs from qualified snapshot'],
    ['qualification false', { options: f => ({ qualification: () => ({ ...f.qualified(f.request.commit), qualified: false }) }) }, 'qualification unavailable'],
    ['candidate catalog invalid', { world: { candidate: { name: 'impeccable' } } }, 'marketplace candidate verification unavailable'],
    ['snapshot commit has a parent', { arrange: f => retarget(f, [f.current.commit]) }, 'snapshot commit unreadable'],
    ['snapshot commit has a signature header', { arrange: f => retarget(f, [], SIGNATURE) }, 'snapshot commit unreadable'],
    ['reserved version below the held one', { world: { held: '4.11.0' } }, 'reserved version is not above the marketplace version'],
    ['reserved version at the held number', { world: { held: '4.10.1' } }, 'reserved version is not above the marketplace version'],
    ['head tree differs from its tag', { arrange: f => { const other = f.snapshot('4.10.0', { plugin: 'changed' }); f.upload(other.commit, 'refs/heads/other'); f.setHead(other.commit); f.request.previous = other.commit; } }, 'marketplace head differs from its tagged release'],
    ['held catalog offers another plugin', { world: { current: { plugins: [{ name: 'other', version: '4.10.0', source: './plugins/impeccable' }] } } }, 'marketplace catalog unrecognized'],
    ['held catalog offers a second plugin', { world: { current: { plugins: ['impeccable', 'other'].map(name => ({ name, version: '4.10.0', source: './plugins/impeccable' })) } } }, 'marketplace catalog unrecognized'],
    ['held release has no tag', { arrange: f => f.hostedGit(['update-ref', '-d', 'refs/tags/repack-v4.10.0']) }, 'marketplace head differs from its tagged release'],
    ['held release is a draft', { arrange: f => { f.state.releases[0].draft = true; f.save(); } }, 'marketplace head has no published release'],
    ['held release is absent', { arrange: f => { f.state.releases.shift(); f.save(); } }, 'marketplace head has no published release'],
    ['held release has another title', { arrange: f => { f.state.releases[0].name = 'repack-v4.10.0'; f.save(); } }, 'marketplace head has no published release'],
    ['held release is a prerelease', { arrange: f => { f.state.releases[0].prerelease = true; f.save(); } }, 'marketplace head has no published release'],
    ['held release is listed twice', { arrange: f => { f.state.releases.push(releaseRow(101, '4.10.0')); f.save(); } }, 'ambiguous release tag'],
    ['head is another commit', { arrange: f => f.setHead(otherTree(f)) }, 'marketplace conflict'],
    ['head is the bare snapshot', { arrange: f => f.setHead(f.target.commit) }, 'marketplace conflict'],
    ['head has the tree on another parent', { arrange: f => f.setHead(f.commit(f.target.tree, [otherTree(f)])) }, 'marketplace conflict'],
    ['head has the tree and a second parent', { arrange: f => f.setHead(f.commit(f.target.tree, [f.current.commit, f.target.commit])) }, 'marketplace conflict'],
    ['branch is absent', { arrange: f => f.setHead(null) }, 'marketplace conflict'],
    ['hosted snapshot has another tree', { arrange: f => f.fault({ commits: { [f.target.commit]: { tree: { sha: f.current.tree } } } }) }, 'hosted snapshot tree differs from the qualified snapshot'],
    ['held commit reads back as another commit', { arrange: f => f.fault({ commits: { [f.current.commit]: { sha: f.target.commit } } }) }, 'invalid commit readback'],
    ['held catalog reads back as another blob', { arrange: f => f.fault({ blobs: { [f.current.catalogBlob]: { sha: f.target.catalogBlob } } }) }, 'invalid catalog readback'],
    ['held tree read is truncated', { arrange: f => f.fault({ truncated: f.current.tree }) }, 'marketplace tree incomplete'],
    ['no branch rules', { arrange: f => { f.state.rules = []; f.save(); } }, 'marketplace branch rules missing'],
    ['no rule against deletion', { arrange: f => { f.state.rules = ['non_fast_forward', 'pull_request']; f.save(); } }, 'marketplace branch rules missing'],
    ['no rule against force-push', { arrange: f => { f.state.rules = ['deletion']; f.save(); } }, 'marketplace branch rules missing'],
    ['evidence expired before the first write', { options: () => ({ confirmFresh: expired(0) }) }, 'observation evidence expired'],
    ['evidence expired after the commit', { options: () => ({ confirmFresh: expired(1) }), commits: 1 }, 'observation evidence expired'],
    ['created commit has another tree', { arrange: f => f.fault({ created: { tree: f.current.tree } }), commits: 1 }, 'advance commit readback failed'],
    ['created commit has a second parent', { arrange: f => f.fault({ created: { parents: [f.current.commit, f.target.commit] } }), commits: 1 }, 'advance commit readback failed'],
    ['created commit has no parent', { arrange: f => f.fault({ created: { parents: [] } }), commits: 1 }, 'advance commit readback failed'],
  ]) {
    const f = fork(world);
    try {
      arrange(f);
      // Settled custody would admit a matching head, so it hides no refusal.
      const before = f.head();
      await assert.rejects(f.run({ boundary: f.boundary(true), ...options(f) }), error => { assert.equal(error.message, stop, name); return true; }, name);
      assert.deepEqual(f.refUpdates(), [], name);
      assert.equal(f.writes().length, commits, name);
      assert.equal(f.head(), before, name);
    } finally { f.remove(); }
  }
});

test('a refused branch update leaves the head at the previous commit', async () => {
  const f = fork();
  try {
    f.fault({ refuse: true });
    await assert.rejects(f.run(), /outcome unknown/);
    assert.equal(f.refUpdates().length, 1);
    assert.equal(f.head(), f.current.commit);
  } finally { f.remove(); }
});

test('a branch that another writer moves during the act is not overwritten', async () => {
  const f = fork();
  try {
    const other = f.commit(f.current.tree, [f.current.commit]);
    f.fault({ race: other });
    await assert.rejects(f.run(), /outcome unknown/);
    assert.equal(f.refUpdates().length, 1);
    assert.equal(f.head(), other);
  } finally { f.remove(); }
});

test('an update that lands and loses its response is accepted only once settled, and writes nothing more', async () => {
  const f = fork();
  try {
    f.fault({ lose: true });
    await assert.rejects(f.run(), /outcome unknown/);
    const head = f.head();
    assert.equal(f.hostedGit(['show', '-s', '--format=%T %P', head]), `${f.target.tree} ${f.current.commit}`);
    f.fault({});
    const sent = f.writes().length;
    assert.equal(sent, 2);
    await assert.rejects(f.run(), /^Error: custody or prior attempt not settled$/);
    assert.deepEqual(await f.run({ boundary: f.boundary(true) }), { outcome: 'marketplace-verified', head, snapshot: f.target.commit, previous: f.current.commit });
    assert.equal(f.writes().length, sent);
    assert.equal(f.head(), head);
    // A settled retry still runs the reads against the previous commit, and
    // the final checks, and writes nothing when one of them stops it.
    const refused = async stop => {
      await assert.rejects(f.run({ boundary: f.boundary(true) }), error => { assert.equal(error.message, stop); return true; });
      assert.equal(f.writes().length, sent, stop);
      assert.equal(f.head(), head, stop);
    };
    f.fault({ commits: { [f.target.commit]: { tree: { sha: f.current.tree } } } });
    await refused('hosted snapshot tree differs from the qualified snapshot');
    f.fault(f.otherEntries('plugins'));
    await refused('marketplace catalog readback failed');
    f.fault({});
    f.state.releases[0].draft = true; f.save();
    await refused('marketplace head has no published release');
    f.state.releases[0].draft = false; f.state.rules = []; f.save();
    await refused('marketplace branch rules missing');
  } finally { f.remove(); }
});

test('after the branch moves, a head or hosted tree that differs from the advance stops the act', async () => {
  for (const [name, fault, stop] of [
    ['the head reads back as another commit', f => ({ overtake: f.commit(f.current.tree, [f.current.commit]) }), 'marketplace readback failed'],
    ['the head moves while its tree is read', f => ({ during: f.commit(f.current.tree, [f.current.commit]) }), 'marketplace changed during readback'],
    ['the hosted tree has another catalog blob', f => f.otherEntries('.claude-plugin'), 'marketplace catalog readback failed'],
    ['the hosted tree has another plugin tree', f => f.otherEntries('plugins'), 'marketplace catalog readback failed'],
  ]) {
    const f = fork();
    try {
      f.fault(fault(f));
      await assert.rejects(f.run(), error => { assert.equal(error.message, stop, name); return true; });
      // The advance landed, so only the readback stopped the act.
      const [, update, ...others] = f.writes();
      assert.deepEqual(others, [], name);
      const { sha } = ghRequest(update.args).fields;
      assert.equal(f.hostedGit(['show', '-s', '--format=%T %P', sha]), `${f.target.tree} ${f.current.commit}`, name);
      assert.equal(f.head(), f.state.faults.overtake ?? f.state.faults.during ?? sha, name);
    } finally { f.remove(); }
  }
});

test('the refresh check matches an advanced branch to the published release by tree', async () => {
  const f = fork();
  try {
    f.state.releases = f.state.releases.map(row => ({ ...row, published_at: '2026-12-11T00:00:00Z' })); f.save();
    // Answers the check's reads from the fixture's repository and releases, with
    // an upstream that still serves the release both snapshots repack.
    const fetchImpl = async url => {
      const { pathname, searchParams } = new URL(url);
      const hosted = (...args) => f.hostedGit(args);
      const fork = pathname.replace('/repos/nisavid/impeccable/', '');
      if (pathname === '/repos/pbakaus/impeccable/releases') return Response.json([{ id: UPSTREAM.releaseId, tag_name: UPSTREAM.tag, draft: false, prerelease: false, assets: [] }]);
      if (pathname === `/repos/pbakaus/impeccable/git/ref/tags/${UPSTREAM.tag}`) return Response.json({ ref: `refs/tags/${UPSTREAM.tag}`, object: { sha: UPSTREAM.tagObject, type: 'tag' } });
      if (fork === 'git/matching-refs/tags/repack-v') return Response.json(hosted('for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags').split('\n').map(line => { const [ref, sha] = line.split(' '); return { ref, object: { sha, type: 'commit' } }; }));
      if (fork === 'releases') return Response.json(f.state.releases);
      if (fork === 'git/ref/heads/marketplace') return Response.json({ ref: REF, object: { sha: f.head(), type: 'commit' } });
      if (fork.startsWith('git/commits/')) { const sha = fork.slice('git/commits/'.length); return Response.json({ sha, tree: { sha: hosted('rev-parse', `${sha}^{tree}`) } }); }
      if (fork === 'contents/plugins/impeccable/RELEASE.json') return new Response(hosted('cat-file', 'blob', `${searchParams.get('ref')}:plugins/impeccable/RELEASE.json`));
      throw new Error(`Unexpected request: ${url}`);
    };
    // Neither outcome here reads the enrollment or writes to the directory.
    const check = () => refresh({ transport: githubTransport({ token: 'fixture-token', fetchImpl }), directory: join(f.dir, 'unused'), enrollment: join(f.dir, 'unused'), procedureRevision: 'c'.repeat(40) });

    const before = await check();
    assert.deepEqual([before.outcome, before.reason, before.lastPublication?.version], ['held', 'marketplace-behind', f.current.version], before.error);
    const { head } = await f.run();
    const after = await check();
    assert.equal(after.outcome, 'no-change', after.error ?? after.reason);
    assert.deepEqual(after.lastPublication, { version: f.target.version, releaseId: 123, commit: f.target.commit, marketplaceCommit: head, publishedAt: '2026-12-11T00:00:00Z', upstreamTag: UPSTREAM.tag });
  } finally { f.remove(); }
});

test('the two writes have their exact form, sit between provider checks, and carry no token variable', async () => {
  const f = fork(), tokens = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'];
  const saved = tokens.map(name => process.env[name]);
  try {
    for (const name of tokens) process.env[name] = 'fixture';
    // No replacement provider check: the real one runs against the fake.
    const { head } = await f.run({ verifyProvider: undefined }, adapter => adapter);
    const [create, update, ...others] = f.writes();
    assert.deepEqual(others, []);
    assert.deepEqual(create.args, ['api', 'repos/nisavid/impeccable/git/commits', '--method', 'POST', '-H', 'Content-Type: application/json', '--input', '-']);
    assert.deepEqual(JSON.parse(create.body), { message: `Snapshot for impeccable ${f.target.version}`, tree: f.target.tree, parents: [f.current.commit], ...identities });
    assert.deepEqual(update.args, ['api', 'repos/nisavid/impeccable/git/refs/heads/marketplace', '--method', 'PATCH', '-f', `sha=${head}`, '-F', 'force=false']);
    assert.deepEqual(ghRequest(update.args), { method: 'PATCH', fields: { sha: head, force: false } });
    const calls = f.calls();
    for (const call of calls) {
      assert.doesNotMatch(JSON.stringify([call.args, call.body]), /force\W{1,5}true/);
      assert.deepEqual(call.env.filter(name => /TOKEN/.test(name)), []);
    }
    const provider = [['auth', 'status'], ['api', 'user'], ['api', 'repos/nisavid/impeccable']];
    const heads = items => items.map(({ args }) => args.slice(0, 2));
    for (const write of ['repos/nisavid/impeccable/git/commits', 'repos/nisavid/impeccable/git/refs/heads/marketplace']) {
      const at = calls.findIndex(({ args }) => args[1] === write && ghRequest(args).method !== 'GET');
      assert.deepEqual(heads(calls.slice(at - 3, at)), provider, `before ${write}`);
      assert.deepEqual(heads(calls.slice(at + 1, at + 4)), provider, `after ${write}`);
    }
    assert.equal(calls.filter(f.isProvider).length, 12);
  } finally {
    tokens.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; });
    f.remove();
  }
});

test('an executable that changes around either write stops the act', async () => {
  // The provider check runs before and after each write, in this order.
  for (const [check, sent] of [[1, []], [2, ['POST']], [3, ['POST']], [4, ['POST', 'PATCH']]]) {
    const f = fork();
    try {
      let checks = 0;
      const verifyProvider = () => { if (++checks === check) utimesSync(f.gh, new Date(0), new Date(0)); };
      await assert.rejects(f.run({ verifyProvider }), /executable identity changed|outcome unknown/, `check ${check}`);
      assert.deepEqual(f.writes().map(({ args }) => ghRequest(args).method), sent, `check ${check}`);
      assert.equal(f.head() === f.current.commit, check < 4, `check ${check}`);
    } finally { f.remove(); }
  }
});

test('no repack script names Versionkeeping or hands a child the whole environment', () => {
  const scripts = [...readdirSync('scripts').filter(name => /^repack.*\.mjs$/.test(name)).map(name => join('scripts', name)), ...readdirSync('scripts/lib').filter(name => /^repack-.*\.mjs$/.test(name)).map(name => join('scripts/lib', name))];
  assert.ok(scripts.includes('scripts/repack-publication.mjs') && scripts.includes('scripts/lib/repack-github.mjs'));
  let children = 0;
  for (const file of scripts) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /versionkeeping/i, file);
    // Only single named variables are read from the environment.
    assert.doesNotMatch(source, /process\.env(?!\.[A-Z])/, file);
    // A child started without an env option would inherit the environment.
    for (const [call] of source.matchAll(/(?<![.\w])(?:execFileSync|spawnSync|execFile|spawn|exec|execSync|fork)\([^;]*;/g)) {
      children++; assert.match(call, /\benv\b/, `${file}: ${call.slice(0, 80)}`);
    }
  }
  assert.ok(children >= 5, `${children} child processes found`);
});
