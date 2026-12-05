import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

// Observable drift check under host-compatible trust; it does not authenticate
// the host or rule out transient same-user replacement.
export function bindHostExecutable(path) {
  if (!isAbsolute(path) || realpathSync(path) !== path) throw Error('executable path redirected');
  const snapshot = () => {
    const entries = []; let current = path;
    while (true) {
      const stat = lstatSync(current), file = current === path;
      if ((file ? !stat.isFile() : !stat.isDirectory()) || (stat.mode & 0o022) || (file && !(stat.mode & 0o111))) throw Error('unsafe executable ancestry');
      entries.push([current, stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, ...(file ? [stat.size, stat.mtimeMs, stat.ctimeMs] : [])]);
      const next = dirname(current); if (next === current) break; current = next;
    }
    return JSON.stringify(entries);
  };
  const initial = snapshot();
  return () => { if (snapshot() !== initial) throw Error('executable identity changed'); };
}
