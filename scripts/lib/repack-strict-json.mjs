// Reject duplicate keys before delegating JSON value decoding to the runtime.
export function strictJson(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : input;
  if (typeof text !== 'string') throw Error('invalid JSON input');
  let i = 0;
  const ws = () => { while (/[\x20\t\r\n]/.test(text[i] ?? '\0')) i++; };
  const string = () => {
    const start = i++;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i++] === '"') return JSON.parse(text.slice(start, i));
    }
    throw Error('invalid JSON');
  };
  const value = () => {
    ws();
    if (text[i] === '"') { string(); return; }
    if (text[i] === '{') {
      i++; ws(); const keys = new Set(); if (text[i] === '}') { i++; return; }
      while (true) {
        ws(); if (text[i] !== '"') throw Error('invalid JSON');
        const key = string(); if (keys.has(key)) throw Error('duplicate JSON key'); keys.add(key);
        ws(); if (text[i++] !== ':') throw Error('invalid JSON'); value(); ws();
        if (text[i] === '}') { i++; return; }
        if (text[i++] !== ',') throw Error('invalid JSON');
      }
    }
    if (text[i] === '[') {
      i++; ws(); if (text[i] === ']') { i++; return; }
      while (true) { value(); ws(); if (text[i] === ']') { i++; return; } if (text[i++] !== ',') throw Error('invalid JSON'); }
    }
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    if (!match) throw Error('invalid JSON'); i += match[0].length;
  };
  value(); ws(); if (i !== text.length) throw Error('invalid JSON');
  const result = JSON.parse(text);
  const finite = v => { if (typeof v === 'number' && !Number.isFinite(v)) throw Error('non-finite JSON number'); if (v && typeof v === 'object') Object.values(v).forEach(finite); };
  finite(result); return result;
}
