import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOOLS_DIR = path.join(REPO_ROOT, 'crates', 'wasm', 'tools');

const SYMLINK_UNAVAILABLE_CODES = new Set(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

// Static stub loaded by the tool under test via createRequire(.../package.json)('puppeteer').
// Reads its per-run configuration from probe-config.json in the same directory so no
// paths or probe lists are interpolated into generated JavaScript source.
const PUPPETEER_STUB = `const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'probe-config.json'), 'utf8'));
const RESULT_FILE = config.resultFile;
const PROBES = config.probes;
const MODE = config.mode;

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

function stubEvaluate(fn, arg) {
  if (typeof fn === 'string') return undefined;
  const src = String(fn);
  if (MODE === 'ab-diff') {
    if (src.includes('impeccableDetect')) return [];
    if (src.includes('impeccableMeasureHiddenText')) return {};
    return undefined;
  }
  if (MODE === 'snapshot-diff') {
    if (src.includes('impeccableDetectFromSnapshot')) {
      return {
        findings: [],
        ms: 0,
        stats: {
          captureMs: 0,
          coreMs: 0,
          bytes: 0,
          elements: 0,
          rounds: 1,
          unknownStyleProps: [],
        },
      };
    }
    if (src.includes('impeccableDetect(')) return { findings: [], ms: 0 };
    return undefined;
  }
  if (MODE === 'disabled-values-check') {
    if (arg && typeof arg === 'object') {
      if (arg.scanId === 'scan-dv-1') {
        return { total: 2, colors: 1, colorValues: ['rgb(1, 2, 3)'], fonts: ['Poppins'] };
      }
      if (arg.scanId === 'scan-dv-2') {
        return { total: 1, colors: 1, colorValues: ['rgb(1, 2, 3)'], fonts: [] };
      }
      if (arg.scanId === 'scan-dv-3') {
        return { total: 1, colors: 0, colorValues: [], fonts: ['Poppins'] };
      }
      if (arg.scanId === 'scan-dv-4') {
        return { total: 0, colors: 0, colorValues: [], fonts: [] };
      }
    }
    return undefined;
  }
  if (MODE === 'skip-scan-check') {
    if (arg === 'vc-skip-1') return [{ count: 1, types: ['low-contrast'] }];
    if (arg === 'vc-skip-2') return [{ count: 0, types: [] }];
    if (src.includes('querySelectorAll')) return 0;
    return undefined;
  }
  return undefined;
}

let probed = false;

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
            if (probed) return;
            probed = true;
            const port = Number(new URL(url).port);
            const responses = [];
            for (const rawPath of PROBES) {
              responses.push(await probe(port, rawPath));
              fs.writeFileSync(RESULT_FILE, JSON.stringify({ bound, responses }, null, 2));
            }
          },
          async evaluate(fn, arg) {
            return stubEvaluate(fn, arg);
          },
          async bringToFront() {},
          async close() {},
        };
      },
      async close() {},
    };
  },
};
`;

/**
 * Stages a minimal checkout with a stubbed puppeteer package so a script in
 * crates/wasm/tools/ starts its real fixture server without launching Chrome
 * or requiring a prebuilt dist/ bundle, then sends raw HTTP probes to that
 * server and records the bound address and every HTTP response.
 *
 * When `symlinkEscape` is true, creates a symlink inside antipatterns/ pointing
 * outside it; if symlinks are unavailable in the environment, returns
 * `{ symlinkUnavailable: <err.code> }` without starting the tool.
 */
export async function runWasmToolWithProbes(toolFile, probes, { symlinkEscape = false } = {}) {
  const mode = path.basename(toolFile, '.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `impeccable-${mode}-`));
  try {
    const engineDir = path.join(root, 'engine');
    const stagedToolsDir = path.join(engineDir, 'crates', 'wasm', 'tools');
    const publicDir = path.join(root, 'public');
    const fixturesDir = path.join(publicDir, 'tests', 'fixtures', 'antipatterns');
    const siblingDir = path.join(publicDir, 'tests', 'fixtures', 'antipatterns-sibling');
    const puppeteerDir = path.join(publicDir, 'node_modules', 'puppeteer');
    const secretFile = path.join(publicDir, 'tests', 'fixtures', 'secret.txt');
    const siblingSecret = path.join(siblingDir, 'secret.txt');
    const resultFile = path.join(root, 'probe-result.json');

    fs.mkdirSync(stagedToolsDir, { recursive: true });
    fs.mkdirSync(path.join(engineDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(publicDir, 'cli', 'engine'), { recursive: true });
    fs.mkdirSync(path.join(fixturesDir, 'sub'), { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.mkdirSync(puppeteerDir, { recursive: true });

    fs.copyFileSync(path.join(TOOLS_DIR, 'fixture-server.mjs'), path.join(stagedToolsDir, 'fixture-server.mjs'));
    const stagedTool = path.join(stagedToolsDir, toolFile);
    fs.copyFileSync(path.join(TOOLS_DIR, toolFile), stagedTool);
    fs.writeFileSync(path.join(engineDir, 'dist', 'detect-antipatterns-browser.js'), '/* stub bundle */\n');

    fs.writeFileSync(path.join(publicDir, 'package.json'), JSON.stringify({ name: `${mode}-fixture` }));
    fs.writeFileSync(path.join(publicDir, 'cli', 'engine', 'detect-antipatterns-browser.js'), '/* stub old bundle */\n');
    fs.writeFileSync(secretFile, 'OUTSIDE-SECRET\n');
    fs.writeFileSync(siblingSecret, 'SIBLING-SECRET\n');
    fs.writeFileSync(path.join(fixturesDir, 'ok.html'), '<!doctype html><p>ok</p>\n');
    fs.writeFileSync(path.join(fixturesDir, 'sub', 'style.css'), 'body { color: black; }\n');

    if (symlinkEscape) {
      try {
        fs.symlinkSync(secretFile, path.join(fixturesDir, 'escape.txt'), 'file');
      } catch (err) {
        if (SYMLINK_UNAVAILABLE_CODES.has(err?.code)) {
          return { symlinkUnavailable: err.code };
        }
        throw err;
      }
    }

    const secretProbe = `/${encodeURI(secretFile)}`;
    const resolvedProbes = probes.map((p) => (p === '/__SECRET_PATH__' ? secretProbe : p));
    fs.writeFileSync(path.join(puppeteerDir, 'package.json'), JSON.stringify({ name: 'puppeteer', main: 'index.cjs' }));
    fs.writeFileSync(
      path.join(puppeteerDir, 'probe-config.json'),
      JSON.stringify({ resultFile, probes: resolvedProbes, mode }),
    );
    fs.writeFileSync(path.join(puppeteerDir, 'index.cjs'), PUPPETEER_STUB);

    let code = 0;
    let stdout = '';
    let stderr = '';
    try {
      const res = await execFileAsync(process.execPath, [stagedTool, '--public', publicDir], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 30000,
      });
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err) {
      code = typeof err.code === 'number' ? err.code : 1;
      stdout = err.stdout ?? '';
      stderr = err.stderr ?? '';
    }

    const recorded = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : null;
    return { code, stdout, stderr, recorded, secretFile, secretProbe };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
