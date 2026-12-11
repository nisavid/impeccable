import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyTagProvider } from '../scripts/lib/repack-tag-provider.mjs';

function fixture(status = { active: true, login: 'nisavid', state: 'success', gitProtocol: 'https', tokenSource: 'keyring' }, user = 'nisavid', push = true) {
  const calls = [];
  return { calls, run(exe, args, opts) {
    calls.push({ exe, args, opts });
    if (args[0] === 'auth') return JSON.stringify([status]);
    if (args[1] === 'user') return JSON.stringify({ login: user });
    if (args[1] === 'repos/nisavid/impeccable') return JSON.stringify({ full_name: 'nisavid/impeccable', push });
    throw Error('unexpected request');
  } };
}

test('accepts only the selected active keyring account with repository push access', () => {
  const f = fixture();
  assert.equal(verifyTagProvider(f.run).principal, 'nisavid');
  assert.equal(f.calls.length, 3);
  // Metadata only: --no-refresh keeps gh from refreshing a stored token.
  assert.deepEqual(f.calls[0].args, ['auth', 'status', '--active', '--no-refresh', '--hostname', 'github.com', '--json', 'hosts', '--jq', '[.hosts[] | .[] | {active,login,state,gitProtocol,tokenSource}]']);
  for (const c of f.calls) {
    assert.equal(c.exe, '/usr/bin/gh');
    assert.equal(c.opts.env.GH_TOKEN, undefined);
    assert.equal(c.opts.env.GITHUB_TOKEN, undefined);
    assert.equal(c.opts.env.GH_PROMPT_DISABLED, '1');
  }
});

test('stops on account, provider, access, or metadata mismatch', () => {
  for (const f of [fixture({ active: true, login: 'other', state: 'success', gitProtocol: 'https', tokenSource: 'keyring' }), fixture({ active: true, login: 'nisavid', state: 'success', gitProtocol: 'https', tokenSource: 'env' }), fixture(undefined, 'other'), fixture(undefined, 'nisavid', false), { run() { throw Error('unavailable'); } }]) {
    assert.throws(() => verifyTagProvider(f.run), /provider unavailable/);
  }
});

test('fails closed without exposing provider diagnostics', () => {
  assert.throws(() => verifyTagProvider(() => { throw Error('sensitive-provider-output'); }), error => error.message === 'tag provider unavailable or mismatched');
  assert.throws(() => verifyTagProvider(() => 'not-json'), /provider unavailable/);
});
