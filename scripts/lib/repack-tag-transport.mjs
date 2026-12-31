import { execFileSync } from 'node:child_process';
import { bindHostExecutable } from './repack-host-executable.mjs';
import { verifyTagProvider } from './repack-tag-provider.mjs';
import { withIsolatedObjects } from './repack-isolate-objects.mjs';

// The one push command line: a create-only lease on a lightweight tag, sent
// only to the fork, with gh as the sole credential helper and only for GitHub.
export function tagPushArgs({ bare, hooks, tag, commit }) {
  const ref = `refs/tags/${tag}`;
  return [`--git-dir=${bare}`, '-c', `core.hooksPath=${hooks}`, '-c', 'credential.helper=', '-c', 'credential.https://github.com.helper=!/usr/bin/gh auth git-credential', '-c', 'http.sslVerify=true', '-c', 'http.followRedirects=false', '-c', 'core.fsmonitor=false', '-c', 'push.gpgSign=false', 'push', `--force-with-lease=${ref}:`, 'https://github.com/nisavid/impeccable.git', `${commit}:${ref}`];
}

// The second argument is a test seam: it replaces the process runner shared by
// the push and the provider check, and the executable binding. Production
// callers pass only the first argument. `confirmFresh` throws once the evidence
// has expired; it runs last before the push, outside the unknown-outcome catch,
// because no push has started.
export function pushTag({ repository, objectDirectory, expectedObjects, tag, commit, confirmFresh }, { exec = execFileSync, bindExecutable = bindHostExecutable } = {}) {
  if (repository !== 'nisavid/impeccable' || !/^repack-v[0-9A-Za-z.+-]+$/.test(tag) || !/^[a-f0-9]{40}$/.test(commit) || !Array.isArray(expectedObjects) || !expectedObjects.includes(commit) || expectedObjects.some(id => !/^[a-f0-9]{40}$/.test(id)) || typeof confirmFresh !== 'function') throw Error('invalid tag transport input');
  const checks = ['/usr/bin/git', '/usr/bin/gh'].map(path => bindExecutable(path));
  const check = () => checks.forEach(checkIdentity => checkIdentity());
  const provider = () => verifyTagProvider(exec, '/usr/bin/gh', checks[1]);
  provider();
  return withIsolatedObjects({ objectDirectory, commit, expectedObjects }, ({ bare, root, env }) => {
    const transportEnv = { ...env, HOME: process.env.HOME, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}), ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
    const args = tagPushArgs({ bare, hooks: root, tag, commit });
    check(); provider(); confirmFresh();
    try { exec('/usr/bin/git', args, { cwd: root, env: transportEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 }); }
    catch { throw Error('tag push failed or outcome unknown'); }
    check(); provider();
  });
}
