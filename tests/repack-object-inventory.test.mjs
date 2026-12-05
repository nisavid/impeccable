import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindObjectInventory } from '../scripts/lib/repack-object-inventory.mjs';

test('binds only the pinned candidate objects for each promotion preflight', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repack-inventory-'));
  try {
    const commit = 'a'.repeat(40), inventory = { schema: 1, candidate: 'candidate', commit, objects: [commit, 'b'.repeat(40)] };
    for (const operation of ['draft', 'marketplace', 'marketplace-reviewed']) {
      const request = { candidate: 'candidate', commit, objectDirectory: dir, expectedObjects: ['f'.repeat(40)] };
      assert.deepEqual(bindObjectInventory(operation, request, inventory).expectedObjects, inventory.objects);
      assert.throws(() => bindObjectInventory(operation, request, { ...inventory, candidate: 'other' }), /identity mismatch/);
      assert.throws(() => bindObjectInventory(operation, { ...request, objectDirectory: 'relative' }, inventory), /object directory/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('publish and recovery do not require an object inventory', () => {
  for (const operation of ['publish', 'marketplace-recover']) assert.deepEqual(bindObjectInventory(operation, { candidate: 'candidate' }), { candidate: 'candidate' });
});
