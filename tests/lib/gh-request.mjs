// gh api's documented request rules: -f sends a string, -F converts true,
// false, null and integers to JSON, and any field turns the default GET into
// POST unless --method or -X overrides it, as a request body from --input
// does. The fake gh executables and the tests' write logs all use this one
// parser; its source is embedded in each fake. gh also accepts joined
// spellings such as --method=PATCH, -XPATCH and --field=k=v. This parser
// refuses every argument it does not read, so no write can pass as a GET.
export function ghRequest(a) {
  const fields = {}; let method = null, input = false;
  for (let i = 2; i < a.length; i++) {
    const f = a[i];
    if (f === '--method' || f === '-X') { method = a[++i]; continue; }
    if (f === '-H') { i++; continue; }
    if (f === '--input') { input = true; i++; continue; }
    if (['-f', '--raw-field', '-F', '--field'].includes(f)) {
      const kv = a[++i], k = kv.slice(0, kv.indexOf('=')), v = kv.slice(kv.indexOf('=') + 1);
      if (f === '-F' || f === '--field') {
        if (v.startsWith('@')) throw Error('fixture does not read field files');
        fields[k] = v === 'true' ? true : v === 'false' ? false : v === 'null' ? null : /^-?\d+$/.test(v) ? Number(v) : v;
      } else fields[k] = v;
      continue;
    }
    throw Error('fixture does not read the argument ' + f);
  }
  return { fields, method: method || (input || Object.keys(fields).length ? 'POST' : 'GET') };
}
