import { strictJson } from './repack-strict-json.mjs';
import { createHash } from 'node:crypto';
import { readBounded } from './repack-bounded-file.mjs';
const MAX_CLOCK_SKEW_MS = 60000;
// A hosted act refuses an observation older than this. Refreshing one changes
// the pinned packet, so the request digest and the approval that carries it.
export const MAX_OBSERVATION_AGE_MS = 24 * 60 * 60 * 1000;
function utc(value, now) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value.replace('Z', '.000Z') || time > now + MAX_CLOCK_SKEW_MS) return NaN;
  return time;
}
// Validates an operator-bound packet; sources and observations are collected
// outside this command. A valid packet is not proof of source truth.
export function validateExposurePacket(packet, scope, candidate, readEvidence = path => readBounded(path, 8 * 1024 * 1024), now = Date.now()) {
  const cutoff = utc(scope?.cutoff, now);
  if (!candidate || !scope || !scope.attempt || !scope.coordinator || !Number.isFinite(cutoff) || !Array.isArray(scope.sources) || !scope.sources.length || new Set(scope.sources).size !== scope.sources.length || scope.sources.some(x => typeof x !== 'string' || !x)) throw Error('invalid exposure scope');
  if (packet?.candidate !== candidate || packet.attempt !== scope.attempt || packet.coordinator !== scope.coordinator || packet.cutoff !== scope.cutoff || !Array.isArray(packet.sources) || packet.sources.length !== scope.sources.length) throw Error('exposure packet mismatch');
  const seen = new Set();
  for (const source of packet.sources) {
    const observed = utc(source?.observedAt, now);
    if (source?.attempt !== scope.attempt || source?.coordinator !== scope.coordinator || !scope.sources.includes(source?.id) || seen.has(source.id) || source.complete !== true || !Array.isArray(source.rows) || !/^[a-f0-9]{64}$/.test(source.evidenceSha256) || typeof source.evidencePath !== 'string' || !source.evidencePath || !Number.isFinite(observed) || observed < cutoff || source.rows.some(row => !row || typeof row.version !== 'string' || !row.version)) throw Error('exposure source unknown or stale');
    let evidence;
    try { evidence = readEvidence(source.evidencePath); } catch { throw Error('exposure evidence unavailable'); }
    if (!Buffer.isBuffer(evidence) || createHash('sha256').update(evidence).digest('hex') !== source.evidenceSha256) throw Error('exposure evidence mismatch');
    let extracted;
    try { extracted = strictJson(evidence); } catch { throw Error('exposure evidence malformed'); }
    if (extracted?.attempt !== scope.attempt || extracted?.coordinator !== scope.coordinator || extracted?.sourceId !== source.id || extracted.observedAt !== source.observedAt || JSON.stringify(extracted.rows) !== JSON.stringify(source.rows)) throw Error('exposure evidence rows mismatch');
    seen.add(source.id);
  }
  return packet.sources.flatMap(source => source.rows);
}

// The confirmation names the one first-release act it was issued for.
export function validateCustody(custody, scope, packet, pins, candidate, operation, now = Date.now()) {
  const cutoff = utc(scope?.cutoff, now), confirmed = utc(custody?.confirmedAt, now);
  const observations = Array.isArray(packet?.sources) ? packet.sources.map(source => utc(source?.observedAt, now)) : [];
  if (!['tag', 'draft', 'publish', 'marketplace'].includes(operation) || custody?.operation !== operation || !observations.length || observations.some(value => !Number.isFinite(value)) || !Number.isFinite(cutoff) || !Number.isFinite(confirmed) || confirmed < Math.max(cutoff, ...observations) || custody?.candidate !== candidate || custody?.custody !== 'held' || custody?.inventory !== 'complete' || custody?.attempt !== scope.attempt || custody?.coordinator !== scope.coordinator || packet?.attempt !== scope.attempt || packet?.coordinator !== scope.coordinator || custody?.cutoff !== scope.cutoff || custody?.scopeSha256 !== pins.scopeSha256 || custody?.packetSha256 !== pins.packetSha256 || !/^[a-f0-9]{64}$/.test(pins.scopeSha256) || !/^[a-f0-9]{64}$/.test(pins.packetSha256)) throw Error('custody confirmation mismatch');
  return custody;
}

// When the oldest observation, a source's `observedAt` or the custody
// `confirmedAt`, passes the maximum age. The scope's cutoff, the reservation,
// the bindings and the qualification are facts and do not expire.
export function evidenceExpiry(packet, custody, now = Date.now()) {
  const times = [...(Array.isArray(packet?.sources) ? packet.sources : []).map(source => source?.observedAt), custody?.confirmedAt].map(value => utc(value, now));
  if (times.some(time => !Number.isFinite(time))) throw Error('observation evidence unavailable');
  return Math.min(...times) + MAX_OBSERVATION_AGE_MS;
}

export function requireFreshEvidence(packet, custody, now = Date.now()) {
  const expiresAt = evidenceExpiry(packet, custody, now);
  if (now > expiresAt) throw Error('observation evidence expired');
  return expiresAt;
}
