import { strictJson } from './repack-strict-json.mjs';
import { createHash } from 'node:crypto';

// Validates the reviewed plan; does not run the external executor or infer
// authorization. digest is supplied independently of the plan file.
export function prepareMarketplace(planBytes, digest, binding) {
  if (!Buffer.isBuffer(planBytes) || !/^[a-f0-9]{64}$/.test(digest) || createHash('sha256').update(planBytes).digest('hex') !== digest) throw Error('reviewed plan digest mismatch');
  const p = strictJson(planBytes);
  const ref = 'refs/heads/marketplace';
  if (p.status !== 'ready' || p.destination?.config_profile !== 'host-compatible' || p.destination?.ref !== ref || p.destination?.endpoint_fingerprint !== binding.endpoint || p.source_sha !== binding.snapshot || p.request?.source_sha !== binding.snapshot || p.target?.present !== true || p.target?.sha !== binding.previous || p.push?.source_sha !== binding.snapshot || p.push?.ref !== ref || p.push?.refspec !== `${binding.snapshot}:${ref}` || p.push?.expected_target?.present !== true || p.push?.expected_target?.sha !== binding.previous || p.push?.lease !== `--force-with-lease=${ref}:${binding.previous}`) throw Error('marketplace plan mismatch');
  if (!Array.isArray(binding.authorizedRemovals) || !Array.isArray(p.target_only_shas) || p.target_only_shas.some(sha => !binding.authorizedRemovals.includes(sha)) || JSON.stringify([...p.request.removal_authorized_commits].sort()) !== JSON.stringify([...binding.authorizedRemovals].sort())) throw Error('marketplace removal authorization mismatch');
  if (binding.qualification?.candidate !== binding.candidate || binding.qualification?.snapshot !== binding.snapshot || binding.qualification?.archiveSha256 !== binding.archiveSha256 || binding.qualification?.qualified !== true) throw Error('marketplace qualification mismatch');
  return { planSha256: digest, endpoint: binding.endpoint, previous: binding.previous, target: binding.snapshot, candidate: binding.candidate, archiveSha256: binding.archiveSha256 };
}

export function completeMarketplace(prepared, receipt, observed) {
  if (receipt?.status !== 'verified' || receipt.source_sha !== prepared.target || receipt.destination?.ref !== 'refs/heads/marketplace' || receipt.destination?.endpoint_fingerprint !== prepared.endpoint || observed?.ref !== 'refs/heads/marketplace' || observed.sha !== prepared.target || observed.endpoint !== prepared.endpoint || observed.catalogMatches !== true) throw Error('marketplace completion unverified; reconcile before retry');
  return { outcome: 'marketplace-verified', target: prepared.target };
}
