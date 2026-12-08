import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Copies the reachable graph into a disposable bare repository. The caller
// supplies a previously verified complete object inventory, not a live guess.
export function withIsolatedObjects({ objectDirectory, commit, expectedObjects }, use) {
  if (!/^[a-f0-9]{40}$/.test(commit) || !Array.isArray(expectedObjects) || !expectedObjects.includes(commit) || expectedObjects.some(id => !/^[a-f0-9]{40}$/.test(id)) || new Set(expectedObjects).size !== expectedObjects.length) throw Error('invalid object inventory');
  const objects = realpathSync(objectDirectory);
  if (/[\r\n]/.test(objects)) throw Error('invalid object directory');
  const root = mkdtempSync(join(tmpdir(), 'repack-objects-')), bare = join(root, 'snapshot.git');
  const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' };
  // Git's own message carries local paths and stderr; report only the
  // subcommand, which is always a literal in this module.
  const git = (args, opts = {}) => {
    try { return execFileSync('/usr/bin/git', args, { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], ...opts }); }
    catch { throw Error(`local Git ${args.find(arg => !arg.startsWith('-'))} failed`); }
  };
  try {
    git(['init', '--bare', '--template=', bare]);
    const alt = join(bare, 'objects/info/alternates');
    writeFileSync(alt, `${objects}\n`, { flag: 'wx', mode: 0o600 });
    if (git([`--git-dir=${bare}`, 'cat-file', '-t', commit], { encoding: 'utf8' }).trim() !== 'commit') throw Error('snapshot object is not a commit');
    const pack = git([`--git-dir=${bare}`, 'pack-objects', '--stdout', '--revs'], { input: `${commit}\n`, maxBuffer: 256 * 1024 * 1024 });
    git([`--git-dir=${bare}`, 'index-pack', '--stdin'], { input: pack, maxBuffer: 1024 * 1024 });
    unlinkSync(alt);
    git([`--git-dir=${bare}`, 'fsck', '--full', '--strict', '--no-reflogs', commit], { maxBuffer: 1024 * 1024 });
    const counts = git([`--git-dir=${bare}`, 'count-objects', '-v'], { encoding: 'utf8' });
    const packed = counts.match(/^in-pack: (\d+)$/m);
    const loose = counts.match(/^count: (\d+)$/m);
    if (!packed || !loose || Number(packed[1]) !== expectedObjects.length || Number(loose[1]) !== 0) throw Error('packed object count mismatch');
    const actual = git([`--git-dir=${bare}`, 'rev-list', '--objects', '--no-object-names', commit], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim().split('\n').sort();
    const expected = [...expectedObjects].sort();
    if (actual.length !== expected.length || actual.some((id, i) => id !== expected[i])) throw Error('object inventory mismatch');
    return use({ bare, root, env });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
