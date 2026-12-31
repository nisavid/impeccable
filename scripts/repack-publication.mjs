#!/usr/bin/env node
import { strictJson } from './lib/repack-strict-json.mjs';
import { readBounded } from './lib/repack-bounded-file.mjs';
import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubAdapter, validateReleaseTarget } from './lib/repack-github.mjs';
import { dispatchFirstRelease } from './lib/repack-first-release-dispatch.mjs';
import { withIsolatedObjects } from './lib/repack-isolate-objects.mjs';
import { marketplacePlanRequest } from './lib/repack-marketplace-plan.mjs';
import { bindObjectInventory } from './lib/repack-object-inventory.mjs';
import { validateReleaseIdentity } from './lib/repack-release-identity.mjs';
import { evidenceExpiry, requireFreshEvidence, validateExposurePacket, validateCustody } from './lib/repack-exposure-packet.mjs';
import { validateExposureRows } from './lib/repack-version.mjs';

const OPERATIONS = ['check', 'plan-marketplace', 'tag', 'draft', 'publish', 'marketplace', 'marketplace-reviewed', 'marketplace-recover', 'plan-versionkeeping'];

// The operator establishes the coordinator and inventory outside this command.
// Hash-pinned records provide traceability, not proof of their assertions.
// The request bytes must match the separately retained approved digest, and
// the boundary must name the act. `check` runs the local validations of the
// act its boundary names and returns before any provider adapter exists.
export async function runPublicationCli(args, adapterFactory = githubAdapter) {
  const [operation, input, flag, approvedSha256] = args;
  if (args.length !== 4 || !OPERATIONS.includes(operation) || flag !== '--request-sha256' || !/^[a-f0-9]{64}$/.test(approvedSha256)) throw Error(`Usage: repack-publication.mjs <${OPERATIONS.join('|')}> <request.json> --request-sha256 <hex>`);
  const requestBytes = readBounded(input, 1024 * 1024);
  const requestSha256 = createHash('sha256').update(requestBytes).digest('hex');
  if (requestSha256 !== approvedSha256) throw Error('request digest mismatch');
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
  const reservation = pin(req.reservation);
  const version = validateReleaseIdentity(req, reservation, pin(req.candidateRecord), pin(req.snapshotBinding));
  const reserved = { version, reservationSha256: req.candidate, archiveSha256: req.assetSha256, inputsSha256: reservation.binding.inputsSha256 };
  const scope = pin(req.exposureScope);
  // The boundary repeats this on the same pinned bytes, so it cannot observe a
  // new exposure; that needs a new packet, request digest, and approval.
  const validateInventory = () => validateExposureRows(validateExposurePacket(pin(req.exposurePacket), scope, req.candidate), reserved);
  validateInventory();
  const evidence = pin(req.boundary);
  const act = operation === 'check' ? evidence?.operation : operation;
  const observed = pin(req.exposurePacket);
  validateCustody(evidence, scope, observed, { scopeSha256: req.exposureScope.sha256, packetSha256: req.exposurePacket.sha256 }, req.candidate, act);
  // An act refuses expired evidence here, each time it confirms the boundary,
  // and just before it starts each write. `check` reports the expiry instead,
  // so it can audit retained evidence.
  const expiresAt = operation === 'check' ? evidenceExpiry(observed, evidence) : requireFreshEvidence(observed, evidence);
  const bytes = readBounded(req.asset, 256 * 1024 * 1024);
  if (!/^[a-f0-9]{64}$/.test(req.assetSha256) || createHash('sha256').update(bytes).digest('hex') !== req.assetSha256) throw Error('asset digest mismatch');
  const needsObjects = ['tag', 'draft', 'marketplace', 'marketplace-reviewed'].includes(act);
  const boundRequest = bindObjectInventory(act, req, needsObjects ? pin(req.objectInventory) : undefined);
  const qualifies = value => value !== null && typeof value === 'object' && value.candidate === req.candidate && value.qualified === true && value.snapshot === req.commit && value.archiveSha256 === req.assetSha256;
  if (['publish', 'marketplace'].includes(act) && !qualifies(pin(req.qualification))) throw Error('qualification evidence unavailable');
  validateReleaseTarget({ repository: req.repository, remote: req.remote, request: boundRequest });
  // The tag transport and the marketplace preflight isolate the objects
  // themselves; draft has no later isolation, so it runs check's here.
  if (needsObjects && (operation === 'check' || act === 'draft')) withIsolatedObjects({ objectDirectory: boundRequest.objectDirectory, commit: req.commit, expectedObjects: boundRequest.expectedObjects }, () => {});
  if (operation === 'check') {
    // The expiry above proved every timestamp readable, so the acts' own
    // predicate can refuse only for age here.
    let evidenceFresh = true;
    try { requireFreshEvidence(observed, evidence); } catch { evidenceFresh = false; }
    return { outcome: 'checked', operation: act, requestSha256, evidenceExpiresAt: new Date(expiresAt).toISOString().replace('.000Z', 'Z'), evidenceFresh };
  }
  // Reads can outlast the last boundary confirmation, so the adapter calls this
  // after its provider check, as the last step before it starts a write.
  const confirmFresh = () => { requireFreshEvidence(pin(req.exposurePacket), pin(req.boundary)); };
  const adapter = adapterFactory({ repository: req.repository, remote: req.remote, request: boundRequest, confirmFresh, boundary: () => { const custody = pin(req.boundary); const currentScope = pin(req.exposureScope); const packet = pin(req.exposurePacket); validateInventory(); const confirmed = validateCustody(custody, currentScope, packet, { scopeSha256: req.exposureScope.sha256, packetSha256: req.exposurePacket.sha256 }, req.candidate, act); requireFreshEvidence(packet, custody); return confirmed; }, qualification: () => { const current = pin(req.qualification); if (!qualifies(current)) throw Error('qualification evidence unavailable'); return current; } });
  const result = await dispatchFirstRelease({ operation: act, request: boundRequest, bytes, adapter });
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await runPublicationCli(process.argv.slice(2)))); }
  catch (error) { console.error(JSON.stringify({ outcome: 'failed', error: error.message })); process.exitCode = 1; }
}
