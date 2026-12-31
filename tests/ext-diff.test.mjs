import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIFF_SCRIPT = path.join(REPO_ROOT, 'crates', 'wasm', 'tools', 'ext-diff.mjs');

/**
 * Stages a minimal --public checkout with a stubbed puppeteer package so
 * crates/wasm/tools/ext-diff.mjs starts its real fixture server without
 * launching Chrome, then sends raw HTTP probes to that server and records
 * the bound address and every HTTP response.
 */
function runExtDiffWithProbes(probes) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'impeccable-ext-diff-'));
  try {
    const publicDir = path.join(root, 'public');
    const fixturesDir = path.join(publicDir, 'tests', 'fixtures', 'antipatterns');
    const siblingDir = path.join(publicDir, 'tests', 'fixtures', 'antipatterns-sibling');
    const puppeteerDir = path.join(publicDir, 'node_modules', 'puppeteer');
    const secretFile = path.join(publicDir, 'tests', 'fixtures', 'secret.txt');
    const siblingSecret = path.join(siblingDir, 'secret.txt');
    const resultFile = path.join(root, 'probe-result.json');

    fs.mkdirSync(path.join(fixturesDir, 'sub'), { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.mkdirSync(puppeteerDir, { recursive: true });

    fs.writeFileSync(path.join(publicDir, 'package.json'), JSON.stringify({ name: 'ext-diff-fixture' }));
    fs.writeFileSync(secretFile, 'OUTSIDE-SECRET\n');
    fs.writeFileSync(siblingSecret, 'SIBLING-SECRET\n');
    fs.writeFileSync(path.join(fixturesDir, 'ok.html'), '<!doctype html><p>ok</p>\n');
    fs.writeFileSync(path.join(fixturesDir, 'sub', 'style.css'), 'body { color: black; }\n');
    fs.symlinkSync(secretFile, path.join(fixturesDir, 'escape.txt'));

    const resolvedProbes = probes.map((p) => p.replaceAll('__SECRET_PATH__', secretFile));
    fs.writeFileSync(path.join(puppeteerDir, 'package.json'), JSON.stringify({ name: 'puppeteer', main: 'index.cjs' }));
    fs.writeFileSync(
      path.join(puppeteerDir, 'index.cjs'),
      `const fs = require('node:fs');
const http = require('node:http');

const RESULT_FILE = ${JSON.stringify(resultFile)};
const PROBES = ${JSON.stringify(resolvedProbes)};

let bound = null;
const origListen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  this.once('listening', () => {
    bound = this.address();
  });
  const ret = origListen.apply(this, args);
  const immediate = this.address();
  if (immediate) bound = immediate;
  return ret;
};

function probe(port, rawPath) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          path: rawPath,
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', (err) => {
      resolve({ path: rawPath, error: err.code || err.message });
    });
    req.end();
  });
}

module.exports = {
  async launch() {
    return {
      async waitForTarget() {
        return {
          async worker() {
            return {
              async evaluate() {
                return { findings: [], injected: true, failed: null, firstMs: 0, totalMs: 0, stats: null };
              },
            };
          },
        };
      },
      async newPage() {
        return {
          async setViewport() {},
          on() {},
          async goto(url) {
            const port = Number(new URL(url).port);
            const responses = [];
            for (const rawPath of PROBES) {
              responses.push(await probe(port, rawPath));
              fs.writeFileSync(RESULT_FILE, JSON.stringify({ bound, responses }, null, 2));
            }
          },
          async bringToFront() {},
          async close() {},
        };
      },
      async close() {},
    };
  },
};
`,
    );

    let code = 0;
    let stdout = '';
    let stderr = '';
    try {
      stdout = execFileSync(process.execPath, [EXT_DIFF_SCRIPT, '--public', publicDir], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 15000,
      });
    } catch (err) {
      code = err.status ?? 1;
      stdout = err.stdout ?? '';
      stderr = err.stderr ?? '';
    }

    const recorded = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : null;
    return { code, stdout, stderr, recorded, secretFile };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('ext-diff.mjs fixture server', () => {
  it('binds only to 127.0.0.1 instead of all network interfaces', () => {
    const { code, stderr, recorded } = runExtDiffWithProbes(['/ok.html']);
    assert.equal(code, 0, stderr);
    assert.ok(recorded?.bound, 'expected fixture server listen address to be captured');
    assert.equal(recorded.bound.address, '127.0.0.1');
    assert.equal(recorded.bound.family, 'IPv4');
  });

  it('serves fixtures inside antipatterns/ and rejects path escapes', () => {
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
      '/escape.txt',
      '/__SECRET_PATH__',
      '/%5c..%5csecret.txt',
      '/ok.html%00.png',
    ];
    const { code, stderr, recorded, secretFile } = runExtDiffWithProbes(probes);
    assert.equal(code, 0, stderr);
    const byPath = new Map(recorded.responses.map((r) => [r.path, r]));

    assert.equal(byPath.get('/ok.html').status, 200);
    assert.equal(byPath.get('/ok.html').body, '<!doctype html><p>ok</p>\n');
    assert.match(byPath.get('/ok.html').headers['content-type'], /text\/html/);

    assert.equal(byPath.get('/ok.html?csp').status, 200);
    assert.match(byPath.get('/ok.html?csp').headers['content-security-policy'], /script-src 'self'/);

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
      '/escape.txt',
      `/${secretFile}`,
      '/%5c..%5csecret.txt',
      '/ok.html%00.png',
      '/',
    ]) {
      const res = byPath.get(blocked);
      assert.equal(res.status, 403, `${blocked} should be rejected with 403, got ${JSON.stringify(res)}`);
      assert.equal(res.body, '', `${blocked} must not return file contents`);
    }
  });

  it('rejects malformed percent-encoding without crashing the server', () => {
    const { code, stderr, recorded } = runExtDiffWithProbes(['/%E0%A4%A', '/ok.html']);
    assert.equal(code, 0, stderr);
    assert.equal(recorded.responses[0].status, 400);
    assert.equal(recorded.responses[1].status, 200);
    assert.equal(recorded.responses[1].body, '<!doctype html><p>ok</p>\n');
  });
});
