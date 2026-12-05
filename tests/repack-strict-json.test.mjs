import { test } from 'node:test';
import assert from 'node:assert/strict';
import { strictJson } from '../scripts/lib/repack-strict-json.mjs';
test('rejects duplicates including escaped and nested keys and nonfinite numbers', () => {
  for (const text of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"x":[{"a":1,"a":2}]}', '{"n":1e999}']) assert.throws(() => strictJson(text));
  assert.deepEqual(strictJson('{"a":[1,{"b":"x\\\"y"}]}'), { a: [1, { b: 'x"y' }] });
});
