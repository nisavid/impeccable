import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

// Regular files only (no FIFO or device reads) and no allocation above the
// declared limit. O_NOFOLLOW refuses a symlink only as the final path
// component; symlinked parent directories are still followed.
export function readBounded(path, limit, { afterStat = () => {} } = {}) {
  if (typeof path !== 'string' || !Number.isSafeInteger(limit) || limit < 1) throw Error('invalid bounded read');
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const before = fstatSync(fd);
    if (!before.isFile() || before.size < 0 || before.size > limit) throw Error('file type or size invalid');
    afterStat();
    const bytes = Buffer.alloc(before.size); let at = 0;
    while (at < bytes.length) { const count = readSync(fd, bytes, at, bytes.length - at, at); if (!count) throw Error('file truncated'); at += count; }
    const extra = Buffer.alloc(1);
    if (readSync(fd, extra, 0, 1, at) !== 0 || fstatSync(fd).size !== before.size) throw Error('file changed while reading');
    return bytes;
  } catch { throw Error('bounded file read failed'); }
  finally { if (fd !== undefined) closeSync(fd); }
}
