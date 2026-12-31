// Shared loopback-only fixture server for crates/wasm/tools/*.mjs.
// Serves regular files strictly inside `dir`, rejecting path traversal,
// symlink escapes, and malformed percent-encoding.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

function resolveFixturePath(fixturesRoot, fixturesPrefix, requestPath) {
  if (typeof requestPath !== 'string' || !requestPath.startsWith('/')) return { status: 400 };
  let decoded;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return { status: 400 };
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return { status: 403 };
  if (decoded.split('/').includes('..')) return { status: 403 };
  const relInput = decoded.slice(1);
  if (!relInput || path.isAbsolute(relInput)) return { status: 403 };
  const candidate = path.resolve(fixturesRoot, relInput);
  if (!candidate.startsWith(fixturesPrefix)) return { status: 403 };
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch (err) {
    return { status: err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 404 : 403 };
  }
  if (!real.startsWith(fixturesPrefix)) return { status: 403 };
  try {
    if (!fs.statSync(real).isFile()) return { status: 404 };
  } catch {
    return { status: 404 };
  }
  return { file: real };
}

export async function startFixtureServer(dir, { allowCsp = false } = {}) {
  const fixturesRoot = fs.realpathSync(dir);
  const fixturesPrefix = fixturesRoot.endsWith(path.sep) ? fixturesRoot : `${fixturesRoot}${path.sep}`;

  const server = http.createServer((req, res) => {
    const rawUrl = req.url || '';
    const qIdx = rawUrl.indexOf('?');
    const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const q = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '';
    const resolved = resolveFixturePath(fixturesRoot, fixturesPrefix, rawPath);
    if (!resolved.file || !resolved.file.startsWith(fixturesPrefix)) {
      res.statusCode = resolved.status ?? 403;
      res.end();
      return;
    }
    const f = resolved.file;
    try {
      const body = fs.readFileSync(f);
      res.setHeader(
        'Content-Type',
        f.endsWith('.css')
          ? 'text/css'
          : f.endsWith('.js')
            ? 'application/javascript'
            : f.endsWith('.svg')
              ? 'image/svg+xml'
              : f.endsWith('.png')
                ? 'image/png'
                : 'text/html; charset=utf-8',
      );
      if (allowCsp && q === 'csp') {
        res.setHeader('Content-Security-Policy', "script-src 'self'; style-src 'self' 'unsafe-inline'; img-src * data:");
      }
      res.end(body);
    } catch {
      res.statusCode = 404;
      res.end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  return { server, port: server.address().port };
}
