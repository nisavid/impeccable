import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBounded } from '../scripts/lib/repack-bounded-file.mjs';

test('reads bounded regular files and rejects oversized, symlink, FIFO and device inputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-bound-'));
  try {
    const file = join(root, 'file'), link = join(root, 'link'), fifo = join(root, 'fifo');
    writeFileSync(file, 'hello'); symlinkSync(file, link); execFileSync('mkfifo', [fifo]);
    assert.equal(readBounded(file, 5).toString(), 'hello');
    for (const path of [link, fifo, '/dev/null']) assert.throws(() => readBounded(path, 20), /bounded file read failed/);
    assert.throws(() => readBounded(file, 4), /bounded file read failed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('rejects a regular file that grows after its initial size check', () => {
  const root = mkdtempSync(join(tmpdir(), 'repack-grow-'));
  try { const file = join(root, 'file'); writeFileSync(file, 'old'); assert.throws(() => readBounded(file, 100, { afterStat: () => appendFileSync(file, 'new') }), /bounded file read failed/); }
  finally { rmSync(root, { recursive: true, force: true }); }
});
