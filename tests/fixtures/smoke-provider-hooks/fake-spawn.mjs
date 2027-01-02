// Preloaded into scripts/smoke-provider-hooks.mjs by its test. Replaces
// spawnSync, the only way that script starts a program, with a stand-in that
// records each call and answers with whatever lets the script carry on. Nothing
// is started. The answers follow the script's own checks, not the output of the
// current installer and engine, so a run that passes here shows what the script
// touches, not that the smoke would pass for real.
import childProcess from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';

const callLog = process.env.FAKE_SPAWN_LOG;

childProcess.spawnSync = (cmd, args, { cwd, env, input }) => {
  const config = Object.fromEntries(['.codex/config.toml', '.cursor/sandbox.json', '.cursor/cli-config.json']
    .map((rel) => join(env.HOME, rel))
    .filter((file) => existsSync(file))
    .map((file) => [basename(file), readFileSync(file, 'utf8')]));
  appendFileSync(callLog, `${JSON.stringify({ cmd, args, cwd, env, config })}\n`);
  return { status: 0, signal: null, stdout: reply(cmd, args, { cwd, env, input }) ?? '', stderr: '' };
};
syncBuiltinESMExports();

function reply(cmd, args, { cwd, env, input }) {
  const write = (rel, text) => {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  };
  const ignoreRoboto = () => write('.impeccable/config.json', JSON.stringify({
    hook: { ignoreValues: [{ rule: 'overused-font', value: 'roboto' }] },
  }));

  if (cmd === 'npm') {
    writeFileSync(join(args[args.indexOf('--pack-destination') + 1], 'impeccable.tgz'), '');
    return 'impeccable.tgz\n';
  }
  if (cmd === 'npx' && args.includes('install')) {
    for (const [dir, manifest] of [
      ['.claude', '.claude/settings.local.json'],
      ['.agents', '.codex/hooks.json'],
      ['.cursor', '.cursor/hooks.json'],
    ]) {
      const launcher = `${dir}/skills/impeccable/scripts/impeccable`;
      write(launcher, '');
      write(`${dir}/skills/impeccable/scripts/VERSION`, '0.0.0');
      write(manifest, process.env.FAKE_BROKEN_INSTALL ? '{}' : `"${launcher}" hook`);
    }
    return '';
  }
  if (cmd.endsWith('/scripts/impeccable')) {
    if (args[0] === 'hooks') return ignoreRoboto();
    const file = JSON.parse(input).tool_input.file_path;
    const rule = readFileSync(file, 'utf8').includes('Roboto') ? 'overused-font' : 'side-tab';
    let ignored = false;
    try { ignored = readFileSync(join(cwd, '.impeccable/config.json'), 'utf8').includes('roboto'); } catch { /* none yet */ }
    appendFileSync(env.IMPECCABLE_HOOK_LOG, `${JSON.stringify({ file, rule, findings: 1, freshFindings: ignored ? 0 : 1 })}\n`);
    return ignored ? '' : JSON.stringify({ additional_context: `finding: ${rule}` });
  }
  const prompt = args.at(-1);
  if (prompt.includes('persist a confirmed hook exception')) return ignoreRoboto();
  const fixture = prompt.match(/[Cc]reate (\S+) as an intentionally bad/)?.[1];
  if (fixture) {
    write(fixture, 'bad');
    appendFileSync(env.IMPECCABLE_HOOK_LOG, `${JSON.stringify({ harness: cmd === 'agent' ? 'cursor' : cmd, emitted: true })}\n`);
    return 'PostToolUse finding: side-tab';
  }
  return '';
}
