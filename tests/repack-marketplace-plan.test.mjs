import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marketplacePlanRequest } from '../scripts/lib/repack-marketplace-plan.mjs';

const sha = c => c.repeat(40);

test('prepares the Versionkeeping request with only explicitly supplied removals', () => {
  const request = marketplacePlanRequest({ remote: 'origin', snapshot: sha('a'), taskOwned: [sha('a')], removals: [sha('b')] });
  assert.deepEqual(request, { schema_version: 2, start_head: sha('a'), source_sha: sha('a'), task_owned_commits: [sha('a')], adopted_commits: [], removal_authorized_commits: [sha('b')], explicit_destination: { remote: 'origin', ref: 'refs/heads/marketplace' }, default_branch_policy: null, allow_create: false, creation_base_ref: null });
});

test('defaults to no removal authorization and rejects ambiguous identities', () => {
  assert.deepEqual(marketplacePlanRequest({ remote: 'origin', snapshot: sha('a'), taskOwned: [sha('a')] }).removal_authorized_commits, []);
  assert.throws(() => marketplacePlanRequest({ remote: '-bad', snapshot: sha('a'), taskOwned: [sha('a')] }), /remote/);
  assert.throws(() => marketplacePlanRequest({ remote: 'origin', snapshot: sha('a'), taskOwned: [sha('a')], removals: [sha('b'), sha('b')] }), /removal/);
});

test('requires the snapshot to be explicitly identified as task-owned', () => {
  assert.throws(() => marketplacePlanRequest({ remote: 'origin', snapshot: sha('a') }), /ownership/);
  assert.throws(() => marketplacePlanRequest({ remote: 'origin', snapshot: sha('a'), taskOwned: [sha('b')] }), /ownership/);
});

test('does not accept fabricated or duplicate removal identities', () => {
  for (const removals of [['short'], [sha('b'), sha('b')]]) {
    assert.throws(() => marketplacePlanRequest({ remote: 'origin', snapshot: sha('a'), taskOwned: [sha('a')], removals }), /removal/);
  }
});
