import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pushTag } from '../scripts/lib/repack-tag-transport.mjs';

test('stops before invoking Git when object inventory is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tag-transport-test-')); let calls = 0;
  try {
    assert.throws(() => pushTag({ repository: 'nisavid/impeccable', objectDirectory: dir, tag: 'repack-v4.10.0', commit: 'a'.repeat(40) }, () => { calls++; }), /invalid/);
    assert.equal(calls, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rejects a noncanonical destination before invoking Git', () => {
  let calls = 0;
  assert.throws(() => pushTag({ repository: '../other', objectDirectory: '/tmp', tag: 'repack-v4.10.0', commit: 'a'.repeat(40) }, () => { calls++; }), /invalid/);
  assert.equal(calls, 0);
});
