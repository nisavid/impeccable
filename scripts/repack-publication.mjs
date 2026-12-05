#!/usr/bin/env node
import { strictJson } from './lib/repack-strict-json.mjs';
import { readBounded } from './lib/repack-bounded-file.mjs';
import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubAdapter } from './lib/repack-github.mjs';
import { dispatchFirstRelease } from './lib/repack-first-release-dispatch.mjs';
import { marketplacePlanRequest } from './lib/repack-marketplace-plan.mjs';
import { bindObjectInventory } from './lib/repack-object-inventory.mjs';
import { validateReleaseIdentity } from './lib/repack-release-identity.mjs';
import { validateExposurePacket, validateCustody } from './lib/repack-exposure-packet.mjs';

// The operator establishes the coordinator and inventory outside this command.
// Hash-pinned records provide traceability, not proof of their assertions.
export async function runPublicationCli(args, adapterFactory = githubAdapter) {
  const [operation, input] = args;
  if (args.length !== 2 || !['plan-marketplace', 'tag', 'draft', 'publish', 'marketplace', 'marketplace-reviewed', 'marketplace-recover', 'plan-versionkeeping'].includes(operation)) throw Error('Usage: repack-publication.mjs <plan-marketplace|tag|draft|publish|marketplace|marketplace-reviewed|marketplace-recover|plan-versionkeeping> <request.json>');
  const requestBytes = readBounded(input, 1024 * 1024);
  const req = strictJson(requestBytes);
  if (operation === 'plan-marketplace') {
    return marketplacePlanRequest(req);
  }
  if (['plan-versionkeeping', 'marketplace-reviewed', 'marketplace-recover'].includes(operation)) throw Error('Existing-ref marketplace operations disabled');
  if (!req.candidate || !/^repack-v[0-9A-Za-z.+-]+$/.test(req.tag) || !/^[a-f0-9]{40}$/.test(req.commit) || !req.assetName || basename(req.assetName) !== req.assetName) throw Error('invalid request');
  const pin = item => {
    if (!item || typeof item.path !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) throw Error('missing evidence pin');
    const data = readBounded(item.path, 8 * 1024 * 1024);
    if (createHash('sha256').update(data).digest('hex') !== item.sha256) throw Error('evidence digest mismatch');
    return strictJson(data);
  };
  validateReleaseIdentity(req, pin(req.reservation), pin(req.candidateRecord), pin(req.snapshotBinding));
  const scope = pin(req.exposureScope);
  const validateInventory = () => validateExposurePacket(pin(req.exposurePacket), scope, req.candidate);
  validateInventory();
  const evidence = pin(req.boundary);
  validateCustody(evidence, scope, pin(req.exposurePacket), { scopeSha256: req.exposureScope.sha256, packetSha256: req.exposurePacket.sha256 }, req.candidate);
  const bytes = readBounded(req.asset, 256 * 1024 * 1024);
  if (!/^[a-f0-9]{64}$/.test(req.assetSha256) || createHash('sha256').update(bytes).digest('hex') !== req.assetSha256) throw Error('asset digest mismatch');
  const needsObjects = ['tag', 'draft', 'marketplace', 'marketplace-reviewed'].includes(operation);
  const boundRequest = bindObjectInventory(operation, req, needsObjects ? pin(req.objectInventory) : undefined);
  const qualification = ['tag', 'draft'].includes(operation) ? null : pin(req.qualification);
  if (qualification && (qualification.candidate !== req.candidate || qualification.qualified !== true || qualification.snapshot !== req.commit || qualification.archiveSha256 !== req.assetSha256)) throw Error('qualification evidence unavailable');
  const adapter = adapterFactory({ repository: req.repository, remote: req.remote, request: boundRequest, boundary: () => { const custody = pin(req.boundary); const currentScope = pin(req.exposureScope); const packet = pin(req.exposurePacket); validateInventory(); return validateCustody(custody, currentScope, packet, { scopeSha256: req.exposureScope.sha256, packetSha256: req.exposurePacket.sha256 }, req.candidate); }, qualification: () => { const current = pin(req.qualification); if (current.candidate !== req.candidate || current.qualified !== true || current.snapshot !== req.commit || current.archiveSha256 !== req.assetSha256) throw Error('qualification evidence unavailable'); return current; } });
  const result = await dispatchFirstRelease({ operation, request: boundRequest, bytes, adapter });
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await runPublicationCli(process.argv.slice(2)))); }
  catch (error) { console.error(JSON.stringify({ outcome: 'failed', error: error.message })); process.exitCode = 1; }
}
