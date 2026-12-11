import { strictJson } from './repack-strict-json.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runBoundVersionkeeping } from './repack-versionkeeping-binding.mjs';

const oid = x => typeof x === 'string' && /^[a-f0-9]{40}$/.test(x);
const digestOf = bytes => createHash('sha256').update(bytes).digest('hex');

function runVersionkeeping(binding, repo, bytes, digest, issuedManifest) {
  throw Error('marketplace credential principal not bound to Git transport');
  const dir = mkdtempSync(join(tmpdir(), 'repack-reviewed-plan-'));
  try {
    const file = join(dir, 'plan.json'); writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    return runBoundVersionkeeping(binding, 'executor', ['--repo', repo, '--plan', file, '--reviewed-plan-sha256', `sha256:${digest}`], (python, args, options) => strictJson(execFileSync(python, args, { ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 4 * 1024 * 1024 })), issuedManifest);
  } catch { throw Error('Versionkeeping result unavailable; reconcile before retry'); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

export function reviewedMarketplaceAdapter({ repository, versionkeepingBinding, issuedManifest, repoPath, catalogBlob, pluginTree, readRemote, runExecutor = runVersionkeeping }) {
  if (repository !== 'nisavid/impeccable' || !versionkeepingBinding || !repoPath?.startsWith('/') || !oid(catalogBlob) || !oid(pluginTree) || typeof readRemote !== 'function') throw Error('invalid marketplace adapter input');
  const endpoint = 'sha256:' + digestOf(Buffer.from(`https://github.com/${repository}.git`));
  return {
    async executeReviewedPlan(bytes, digest) {
      if (!Buffer.isBuffer(bytes) || !/^[a-f0-9]{64}$/.test(digest) || digestOf(bytes) !== digest) throw Error('reviewed plan digest mismatch');
      let plan; try { plan = strictJson(bytes); } catch { throw Error('reviewed plan malformed'); }
      if (plan?.status !== 'ready' || plan?.destination?.config_profile !== 'host-compatible' || plan?.destination?.endpoint_fingerprint !== endpoint) throw Error('reviewed plan profile mismatch');
      return runExecutor(versionkeepingBinding, repoPath, bytes, digest, issuedManifest);
    },
    async readMarketplaceEvidence(target) {
      if (!oid(target)) throw Error('invalid target');
      const observation = await readRemote(target);
      return { ref: observation?.ref, sha: observation?.sha, endpoint, catalogMatches: observation?.sha === target && observation?.catalogBlob === catalogBlob && observation?.pluginTree === pluginTree };
    },
  };
}

export function planMarketplace(binding, repo, requestBytes, issuedManifest, run = execFileSync, bindRunner = runBoundVersionkeeping) {
  const dir = mkdtempSync(join(tmpdir(), 'repack-marketplace-request-'));
  try {
    const file = join(dir, 'request.json'); writeFileSync(file, requestBytes, { flag: 'wx', mode: 0o600 });
    return bindRunner(binding, 'planner', ['--repo', repo, '--request', file], (python, args, options) => strictJson(run(python, args, { ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 4 * 1024 * 1024 })), issuedManifest);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
