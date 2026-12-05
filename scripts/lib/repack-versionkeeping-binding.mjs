import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { strictJson } from './repack-strict-json.mjs';

// No issued-build manifest has yet been adopted for this candidate.
const ISSUED_MANIFEST_SHA256 = null;

const hash = value => createHash('sha256').update(value).digest('hex');
const names = ['plan_git_publication.py', 'execute_git_publication.py'];
const profile = 'host-compatible';

// Bind both entrypoints, the complete direct Python package inventory, and the
// selected interpreter bytes. This does not prove the host or stdlib trustworthy.
export function verifyVersionkeeping(binding, issuedManifest, anchor = ISSUED_MANIFEST_SHA256) {
  if (!Buffer.isBuffer(issuedManifest) || !/^[a-f0-9]{64}$/.test(anchor ?? '') || hash(issuedManifest) !== anchor) throw Error('Versionkeeping issued identity unavailable');
  const issued = strictJson(issuedManifest);
  if (issued.version !== '0.1.0-alpha.7.snapshot.8' || JSON.stringify(Object.entries(issued.files ?? {}).sort()) !== JSON.stringify(Object.entries(binding?.files ?? {}).sort())) throw Error('Versionkeeping issued identity mismatch');
  if (binding?.profile !== profile || binding.python !== '/usr/bin/python3' || !/^[a-f0-9]{64}$/.test(binding.pythonSha256) || !binding.scripts?.startsWith('/') || !binding.files || typeof binding.files !== 'object') throw Error('Versionkeeping binding invalid');
  const python = realpathSync(binding.python);
  if (hash(readFileSync(python)) !== binding.pythonSha256) throw Error('Python runtime mismatch');
  const root = resolve(binding.scripts), pkg = join(root, 'git_publication');
  if (realpathSync(root) !== root || realpathSync(pkg) !== pkg) throw Error('Versionkeeping path redirected');
  const entries = readdirSync(pkg).filter(n => n.endsWith('.py')).sort().map(n => `git_publication/${n}`);
  const expected = [...names, ...entries].sort();
  if (JSON.stringify(Object.keys(binding.files).sort()) !== JSON.stringify(expected)) throw Error('Versionkeeping import closure mismatch');
  for (const name of expected) {
    const path = join(root, name), stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || !/^[a-f0-9]{64}$/.test(binding.files[name]) || hash(readFileSync(path)) !== binding.files[name]) throw Error('Versionkeeping source mismatch');
  }
  return { python, planner: join(root, names[0]), executor: join(root, names[1]), profile };
}

export function versionkeepingEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PYTHON') && key !== 'VERSIONKEEPING_GIT_CONFIG_PROFILE'));
  env.VERSIONKEEPING_GIT_CONFIG_PROFILE = profile;
  env.PYTHONDONTWRITEBYTECODE = '1';
  return env;
}

// Runs only after the caller's ordinary authorization and review gates. Both
// operations use the same bound installation and explicitly selected profile.
export function runBoundVersionkeeping(binding, operation, args, run, issuedManifest, anchor) {
  const verified = verifyVersionkeeping(binding, issuedManifest, anchor);
  if (!['planner', 'executor'].includes(operation) || !Array.isArray(args) || typeof run !== 'function') throw Error('invalid Versionkeeping invocation');
  const root = mkdtempSync(join(tmpdir(), 'repack-versionkeeping-source-'));
  try {
    for (const [name, expected] of Object.entries(binding.files)) {
      const data = readFileSync(join(binding.scripts, name));
      if (hash(data) !== expected) throw Error('Versionkeeping source changed');
      const path = join(root, name); mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
    }
    const entry = join(root, operation === 'planner' ? names[0] : names[1]);
    const result = run(verified.python, ['-s', '-E', '-B', entry, ...args], { env: versionkeepingEnvironment() });
    verifyVersionkeeping(binding, issuedManifest, anchor);
    if (operation === 'planner' && result?.status === 'ready' && result.destination?.config_profile !== profile) throw Error('Versionkeeping plan profile mismatch');
    return result;
  } finally { rmSync(root, { recursive: true, force: true }); }
}
