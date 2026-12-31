import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runWasmToolWithProbes } from './lib/wasm-tool-fixture-harness.mjs';

const TOOLS = [
  'ab-diff.mjs',
  'disabled-values-check.mjs',
  'skip-scan-check.mjs',
  'snapshot-diff.mjs',
];

for (const tool of TOOLS) {
  describe(`${tool} fixture server`, { concurrency: true }, () => {
    it('binds only to 127.0.0.1 instead of all network interfaces', async () => {
      const { code, stderr, recorded } = await runWasmToolWithProbes(tool, ['/ok.html']);
      assert.equal(code, 0, stderr);
      assert.ok(recorded?.bound, 'expected fixture server listen address to be captured');
      assert.equal(recorded.bound.address, '127.0.0.1');
      assert.equal(recorded.bound.family, 'IPv4');
    });

    it('serves fixtures inside antipatterns/ and rejects path escapes', async () => {
      const probes = [
        '/ok.html',
        '/ok.html?csp',
        '/sub/style.css',
        '/missing.html',
        '/sub',
        '/',
        '/../secret.txt',
        '/%2e%2e/secret.txt',
        '/sub/../../secret.txt',
        '/../antipatterns-sibling/secret.txt',
        '/../antipatterns/ok.html',
        '/__SECRET_PATH__',
        '/%5c..%5csecret.txt',
        '/ok.html%00.png',
      ];
      const { code, stderr, recorded, secretProbe } = await runWasmToolWithProbes(tool, probes);
      assert.equal(code, 0, stderr);
      const byPath = new Map(recorded.responses.map((r) => [r.path, r]));

      assert.equal(byPath.get('/ok.html').status, 200);
      assert.equal(byPath.get('/ok.html').body, '<!doctype html><p>ok</p>\n');
      assert.match(byPath.get('/ok.html').headers['content-type'], /text\/html/);

      assert.equal(byPath.get('/ok.html?csp').status, 200);
      assert.equal(byPath.get('/ok.html?csp').headers['content-security-policy'], undefined);

      assert.equal(byPath.get('/sub/style.css').status, 200);
      assert.equal(byPath.get('/sub/style.css').body, 'body { color: black; }\n');
      assert.equal(byPath.get('/sub/style.css').headers['content-type'], 'text/css');

      assert.equal(byPath.get('/missing.html').status, 404);
      assert.equal(byPath.get('/sub').status, 404);

      for (const blocked of [
        '/../secret.txt',
        '/%2e%2e/secret.txt',
        '/sub/../../secret.txt',
        '/../antipatterns-sibling/secret.txt',
        '/../antipatterns/ok.html',
        secretProbe,
        '/%5c..%5csecret.txt',
        '/ok.html%00.png',
        '/',
      ]) {
        const res = byPath.get(blocked);
        assert.equal(res.status, 403, `${blocked} should be rejected with 403, got ${JSON.stringify(res)}`);
        assert.equal(res.body, '', `${blocked} must not return file contents`);
      }
    });

    it('rejects symlinks pointing outside antipatterns/', async (t) => {
      const result = await runWasmToolWithProbes(tool, ['/escape.txt', '/ok.html'], { symlinkEscape: true });
      if (result.symlinkUnavailable) {
        t.skip(`symlinks unavailable (${result.symlinkUnavailable})`);
        return;
      }
      const { code, stderr, recorded } = result;
      assert.equal(code, 0, stderr);
      const byPath = new Map(recorded.responses.map((r) => [r.path, r]));

      const escaped = byPath.get('/escape.txt');
      assert.equal(escaped.status, 403, `/escape.txt should be rejected with 403, got ${JSON.stringify(escaped)}`);
      assert.equal(escaped.body, '', '/escape.txt must not return file contents');
      assert.equal(byPath.get('/ok.html').status, 200);
      assert.equal(byPath.get('/ok.html').body, '<!doctype html><p>ok</p>\n');
    });

    it('rejects malformed percent-encoding without crashing the server', async () => {
      const { code, stderr, recorded } = await runWasmToolWithProbes(tool, ['/%E0%A4%A', '/ok.html']);
      assert.equal(code, 0, stderr);
      assert.equal(recorded.responses[0].status, 400);
      assert.equal(recorded.responses[1].status, 200);
      assert.equal(recorded.responses[1].body, '<!doctype html><p>ok</p>\n');
    });
  });
}
