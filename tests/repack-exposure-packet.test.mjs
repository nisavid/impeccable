import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validateExposurePacket } from '../scripts/lib/repack-exposure-packet.mjs';
const cutoff = '2026-11-28T12:00:00Z';
const scope = { attempt: 'attempt-1', coordinator: 'operator', cutoff, sources: ['public-tags', 'private-deliveries'] };
const observedAt = '2026-11-28T12:01:00Z';
const evidence = id => Buffer.from(JSON.stringify({ attempt: 'attempt-1', coordinator: 'operator', sourceId: id, observedAt, rows: [{ version: '4.10.0' }] }));
const entry = id => ({ id, attempt: 'attempt-1', coordinator: 'operator', complete: true, observedAt, evidencePath: id, evidenceSha256: createHash('sha256').update(evidence(id)).digest('hex'), rows: [{ version: '4.10.0' }] });
const verify = (p, s, c) => validateExposurePacket(p, s, c, evidence);
const packet = () => ({ candidate: 'candidate', attempt: 'attempt-1', coordinator: 'operator', cutoff, sources: scope.sources.map(entry) });
test('requires rows and evidence from each selected source at or after cutoff', () => {
  assert.equal(verify(packet(), scope, 'candidate').length, 2);
  const missing = packet(); missing.sources.pop(); assert.throws(() => verify(missing, scope, 'candidate'), /packet/);
  const unknown = packet(); unknown.sources[1].complete = false; assert.throws(() => verify(unknown, scope, 'candidate'), /unknown/);
  const stale = packet(); stale.sources[1].observedAt = '2026-11-28T11:59:00Z'; assert.throws(() => verify(stale, scope, 'candidate'), /stale/);
  const noRows = packet(); delete noRows.sources[1].rows; assert.throws(() => verify(noRows, scope, 'candidate'), /unknown/);
});

test('rejects a packet whose rows differ from its pinned source record', () => {
  const altered = packet(); altered.sources[1].rows = [{ version: '4.9.1' }];
  assert.throws(() => verify(altered, scope, 'candidate'), /rows mismatch/);
});

test('rejects source packets mixed across coordinators or attempts', () => {
  for (const mutation of [{ attempt: 'other' }, { coordinator: 'other' }]) {
    assert.throws(() => verify({ ...packet(), ...mutation }, scope, 'candidate'), /packet mismatch/);
  }
});

test('requires a fresh custody confirmation binding exact scope and packet', async () => {
  const { validateCustody } = await import('../scripts/lib/repack-exposure-packet.mjs');
  const pins = { scopeSha256: 'b'.repeat(64), packetSha256: 'c'.repeat(64) };
  const custody = { candidate: 'candidate', operation: 'draft', custody: 'held', inventory: 'complete', attempt: scope.attempt, coordinator: scope.coordinator, cutoff, confirmedAt: '2026-11-28T12:01:00Z', ...pins };
  assert.equal(validateCustody(custody, scope, packet(), pins, 'candidate', 'draft'), custody);
  for (const bad of [{ confirmedAt: '2026-11-28T11:59:00Z' }, { confirmedAt: 'bad' }, { packetSha256: 'd'.repeat(64) }, { operation: 'tag' }, { operation: undefined }]) assert.throws(() => validateCustody({ ...custody, ...bad }, scope, packet(), pins, 'candidate', 'draft'), /confirmation mismatch/);
  for (const operation of [undefined, 'check', 'plan-marketplace']) assert.throws(() => validateCustody({ ...custody, operation }, scope, packet(), pins, 'candidate', operation), /confirmation mismatch/);
});

test('custody confirmation follows the newest source observation', async () => {
  const { validateCustody } = await import('../scripts/lib/repack-exposure-packet.mjs');
  const pins = { scopeSha256: 'b'.repeat(64), packetSha256: 'c'.repeat(64) };
  const custody = { candidate: 'candidate', operation: 'tag', custody: 'held', inventory: 'complete', attempt: scope.attempt, coordinator: scope.coordinator, cutoff, confirmedAt: '2026-11-28T12:00:30Z', ...pins };
  assert.throws(() => validateCustody(custody, scope, packet(), pins, 'candidate', 'tag'), /confirmation mismatch/);
  assert.equal(validateCustody({ ...custody, confirmedAt: '2026-11-28T12:01:00Z' }, scope, packet(), pins, 'candidate', 'tag').custody, 'held');
  assert.equal(validateCustody({ ...custody, confirmedAt: '2026-11-28T12:02:00Z' }, scope, packet(), pins, 'candidate', 'tag').custody, 'held');
});

test('rejects noncanonical and future observations with one-minute skew allowance', () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  const one = packet(); one.cutoff = '2026-11-28 12:00:00';
  assert.throws(() => validateExposurePacket(one, { ...scope, cutoff: one.cutoff }, 'candidate', evidence, now), /scope/);
  const future = { ...scope, cutoff: '2026-11-28T12:01:01Z' };
  assert.throws(() => validateExposurePacket({ ...packet(), cutoff: future.cutoff }, future, 'candidate', evidence, now), /scope/);
  assert.doesNotThrow(() => validateExposurePacket(packet(), scope, 'candidate', evidence, now));
});

test('observations expire at the maximum age, measured from the oldest one', async () => {
  const { MAX_OBSERVATION_AGE_MS, evidenceExpiry, requireFreshEvidence } = await import('../scripts/lib/repack-exposure-packet.mjs');
  assert.equal(MAX_OBSERVATION_AGE_MS, 24 * 60 * 60 * 1000);
  const two = packet(); two.sources[0].observedAt = '2026-11-28T12:00:30Z';
  const custody = { confirmedAt: '2026-11-28T12:02:00Z' };
  const limit = Date.parse('2026-11-29T12:00:30Z');
  assert.equal(evidenceExpiry(two, custody, limit), limit);
  assert.equal(requireFreshEvidence(two, custody, limit), limit);
  assert.throws(() => requireFreshEvidence(two, custody, limit + 1000), error => error.message === 'observation evidence expired');
  // The custody confirmation counts as an observation too.
  assert.throws(() => requireFreshEvidence(packet(), { confirmedAt: '2026-11-28T11:00:00Z' }, Date.parse('2026-11-29T11:00:01Z')), /observation evidence expired/);
  assert.throws(() => requireFreshEvidence(packet(), {}, limit), /observation evidence unavailable/);
});
