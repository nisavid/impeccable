import { strictJson } from './repack-strict-json.mjs';
import { execFileSync } from 'node:child_process';

// Metadata only. Never invoke the Git credential helper or return token values.
export function verifyTagProvider(run = execFileSync, executable = '/usr/bin/gh', check = () => {}) {
  const env = { PATH: '/usr/bin:/bin', HOME: process.env.HOME, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}), ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
  const call = args => { check(); try { return strictJson(run(executable, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 })); } finally { check(); } };
  try {
    const accounts = call(['auth', 'status', '--active', '--no-refresh', '--hostname', 'github.com', '--json', 'hosts', '--jq', '[.hosts[] | .[] | {active,login,state,gitProtocol,tokenSource}]']);
    if (!Array.isArray(accounts) || accounts.length !== 1) throw Error();
    const account = accounts[0];
    if (account.active !== true || account.login !== 'nisavid' || account.state !== 'success' || account.gitProtocol !== 'https' || account.tokenSource !== 'keyring') throw Error();
    if (call(['api', 'user', '--jq', '{login}'])?.login !== 'nisavid') throw Error();
    const repo = call(['api', 'repos/nisavid/impeccable', '--jq', '{full_name, push: .permissions.push}']);
    if (repo?.full_name !== 'nisavid/impeccable' || repo.push !== true) throw Error();
    return { principal: 'nisavid', host: 'github.com', provider: 'keyring', repository: 'nisavid/impeccable', push: true };
  } catch { throw Error('tag provider unavailable or mismatched'); }
}
