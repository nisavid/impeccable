import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  applyManualEditBatchToSource,
  htmlToJsx,
  isExpectedGenerationCancellation,
  normalizeVariantOutput,
} from './live-e2e/agent.mjs';

describe('live-e2e agent output translation', () => {
  it('treats a fenced late generation as expected cancellation only', () => {
    assert.equal(isExpectedGenerationCancellation(new Error('Source publication prepare failed: stale_generation_epoch')), true);
    assert.equal(isExpectedGenerationCancellation(new Error('Source publication failed: stale_source_revision')), false);
    assert.equal(isExpectedGenerationCancellation(new Error('provider unavailable')), false);
  });

  it('converts HTML class and inline style attributes to JSX syntax', () => {
    const jsx = htmlToJsx(
      '<h1 class="hero-title" style="--p-scale:1; font-size:2.25rem; font-weight:700">Title</h1>',
    );

    assert.equal(
      jsx,
      '<h1 className="hero-title" style={{ "--p-scale": "1", fontSize: "2.25rem", fontWeight: "700" }}>Title</h1>',
    );
  });

  it('camel-cases vendor-prefixed style properties', () => {
    const jsx = htmlToJsx(
      '<h1 class="hero-title" style="-webkit-background-clip:text; background-clip:text; color:transparent">Title</h1>',
    );

    assert.equal(
      jsx,
      '<h1 className="hero-title" style={{ WebkitBackgroundClip: "text", backgroundClip: "text", color: "transparent" }}>Title</h1>',
    );
  });

  it('keeps semicolons inside quoted and parenthesized style values', () => {
    const jsx = htmlToJsx(
      `<h1 class="hero-title" style='content:"a;b"; background-image:url("foo;bar"); font-size:1rem'>Title</h1>`,
    );

    assert.equal(
      jsx,
      `<h1 className="hero-title" style={{ content: "\\"a;b\\"", backgroundImage: "url(\\"foo;bar\\")", fontSize: "1rem" }}>Title</h1>`,
    );
  });

  it('does not rewrite class inside data-class attributes', () => {
    const jsx = htmlToJsx('<h1 data-class="hero" class="hero-title">Title</h1>');

    assert.equal(jsx, '<h1 data-class="hero" className="hero-title">Title</h1>');
  });

  it('hoists model inline styles into variant-scoped CSS', () => {
    const output = normalizeVariantOutput(
      {
        scopedCss: '',
        variants: [
          {
            innerHtml: '<h1 class="hero-title" style="color:red; font-weight:700">Title</h1>',
          },
          {
            innerHtml: `<h1 class="hero-title" style='content:"a;b"; background-image:url("foo;bar")'>Title</h1>`,
          },
        ],
      },
      { styleMode: 'scoped' },
    );

    assert.equal(
      output.variants[0].innerHtml,
      '<h1 data-impeccable-hoist-id="1" class="hero-title">Title</h1>',
    );
    assert.equal(
      output.variants[1].innerHtml,
      '<h1 data-impeccable-hoist-id="1" class="hero-title">Title</h1>',
    );
    assert.match(output.scopedCss, /@scope \(\[data-impeccable-variant="1"\]\)/);
    assert.match(output.scopedCss, /:scope \[data-impeccable-hoist-id="1"\]\s*\{/);
    assert.match(output.scopedCss, /color: red;/);
    assert.match(output.scopedCss, /font-weight: 700;/);
    assert.match(output.scopedCss, /content: "a;b";/);
    assert.match(output.scopedCss, /background-image: url\("foo;bar"\);/);
  });

  it('hoists styles split across multiple lines', () => {
    const output = normalizeVariantOutput(
      {
        scopedCss: '',
        variants: [
          {
            innerHtml: '<h1 class="hero-title" style="\n  color: red;\n  font-size: 2rem;\n">Title</h1>',
          },
        ],
      },
      { styleMode: 'scoped' },
    );

    assert.equal(
      output.variants[0].innerHtml,
      '<h1 data-impeccable-hoist-id="1" class="hero-title">Title</h1>',
    );
    assert.match(output.scopedCss, /color: red;/);
    assert.match(output.scopedCss, /font-size: 2rem;/);
  });

  it('binds hoisted rules to the element the style was on, not the variant root', () => {
    const output = normalizeVariantOutput(
      {
        scopedCss: '',
        variants: [
          {
            innerHtml: '<h1 class="hero-title"><span style="color:red; transform:scale(1.1)">Title</span></h1>',
          },
        ],
      },
      { styleMode: 'scoped' },
    );

    assert.equal(
      output.variants[0].innerHtml,
      '<h1 class="hero-title"><span data-impeccable-hoist-id="1">Title</span></h1>',
    );
    assert.match(output.scopedCss, /:scope \[data-impeccable-hoist-id="1"\]\s*\{/);
    assert.match(output.scopedCss, /color: red;/);
    assert.match(output.scopedCss, /transform: scale\(1\.1\);/);
  });

  it('emits a separate rule per styled element inside one variant', () => {
    const output = normalizeVariantOutput(
      {
        scopedCss: '',
        variants: [
          {
            innerHtml: '<h1 style="color:red"><span style="font-weight:700">Title</span></h1>',
          },
        ],
      },
      { styleMode: 'scoped' },
    );

    assert.match(output.scopedCss, /:scope \[data-impeccable-hoist-id="1"\]\s*\{[^}]*color: red;/);
    assert.match(output.scopedCss, /:scope \[data-impeccable-hoist-id="2"\]\s*\{[^}]*font-weight: 700;/);
  });

  it('targets only the styled element when same-tag siblings are present', () => {
    const output = normalizeVariantOutput(
      {
        scopedCss: '',
        variants: [
          {
            innerHtml: '<div><span>plain</span><span style="color:red">styled</span></div>',
          },
        ],
      },
      { styleMode: 'scoped' },
    );

    const hoistMatches = output.variants[0].innerHtml.match(/data-impeccable-hoist-id=/g) || [];
    assert.equal(hoistMatches.length, 1, 'only the styled span should carry the hoist attribute');
    assert.match(
      output.variants[0].innerHtml,
      /<span data-impeccable-hoist-id="1">styled<\/span>/,
    );
    assert.match(output.variants[0].innerHtml, /<span>plain<\/span>/);
    assert.match(output.scopedCss, /:scope \[data-impeccable-hoist-id="1"\]\s*\{[^}]*color: red;/);
  });

  it('handles > inside a quoted attribute value without losing the style', () => {
    const output = normalizeVariantOutput(
      {
        scopedCss: '',
        variants: [
          {
            innerHtml: '<h1 aria-label="x > y" style="color:red">Title</h1>',
          },
        ],
      },
      { styleMode: 'scoped' },
    );

    assert.match(output.variants[0].innerHtml, /aria-label="x > y"/);
    assert.match(output.variants[0].innerHtml, /data-impeccable-hoist-id="1"/);
    assert.doesNotMatch(output.variants[0].innerHtml, /style=/);
    assert.match(output.scopedCss, /color: red;/);
  });

  it('emits the astro-global-prefixed selector shape when styleMode requests it', () => {
    const output = normalizeVariantOutput(
      {
        scopedCss: '',
        variants: [
          { innerHtml: '<h1 style="color:red">Title</h1>' },
        ],
      },
      { styleMode: 'astro-global-prefixed' },
    );

    assert.match(
      output.scopedCss,
      /\[data-impeccable-variant="1"\] \[data-impeccable-hoist-id="1"\] \{/,
    );
    assert.doesNotMatch(output.scopedCss, /@scope/);
  });

  it('fills missing base variant rules when a model emits only param-conditioned CSS', () => {
    const output = normalizeVariantOutput(
      {
        scopedCss: [
          '@scope ([data-impeccable-variant="1"]) { :scope > h1 { color: blue; } }',
          '@scope ([data-impeccable-variant="2"][data-p-uppercase]) { :scope > h1 { text-transform: uppercase; } }',
        ].join('\n'),
        variants: [
          { innerHtml: '<h1 class="hero-title">One</h1>' },
          { innerHtml: '<h1 class="hero-title">Two</h1>' },
        ],
      },
      { styleMode: 'scoped' },
    );

    assert.match(output.scopedCss, /@scope \(\[data-impeccable-variant="2"\]\)/);
    assert.match(output.scopedCss, /--impeccable-variant-ready: 1;/);
    assert.match(output.scopedCss, /@scope \(\[data-impeccable-variant="2"\]\[data-p-uppercase\]\)/);
  });

  it('returns the original output untouched when no inline styles are present', () => {
    const original = {
      scopedCss: '@scope ([data-impeccable-variant="1"]) { :scope > h1 { color: blue; } }',
      variants: [{ innerHtml: '<h1 class="hero-title">Title</h1>' }],
    };
    const result = normalizeVariantOutput(original, { styleMode: 'scoped' });
    assert.equal(result, original);
  });
});

// Exercises applyCoupledSourceKeyRenames via applyManualEditBatchToSource.
// Each case gives the key literal expected in single and in double quotes.
describe('live-e2e agent source-key renames', () => {
  const cases = [
    ['a trailing backslash', 'Label\\', String.raw`'Label\\'`, String.raw`"Label\\"`],
    ['quotes', 'The "Pro" plan\'s price', String.raw`'The "Pro" plan\'s price'`, String.raw`"The \"Pro\" plan's price"`],
    ['a replacement pattern', 'Save $& more', `'Save $& more'`, `"Save $& more"`],
    ['a line break', 'Two\nlines', String.raw`'Two\nlines'`, String.raw`"Two\nlines"`],
    ['a quote followed by the old name', '12"Label', `'12"Label'`, String.raw`"12\"Label"`],
    ['the old name in single quotes and a colon', "See 'Label': x", String.raw`'See \'Label\': x'`, `"See 'Label': x"`],
    ['the old name in double quotes and a colon', 'See "Label": x', `'See "Label": x'`, String.raw`"See \"Label\": x"`],
  ];

  const renameKeys = async (tmp, originalText, newText) => {
    writeFileSync(join(tmp, 'src/page.html'), `<h1>${originalText}</h1>\n`);
    const result = await applyManualEditBatchToSource({
      entries: [{
        id: 'entry-a',
        ops: [{ ref: 'title', originalText, newText, sourceHint: { file: 'src/page.html', line: 1 } }],
      }],
      candidates: [{ entryId: 'entry-a', ref: 'title', objectKeyMatches: [{ file: 'src/keys.js' }] }],
    }, { tmp });
    assert.equal(result.status, 'done');
    return readFileSync(join(tmp, 'src/keys.js'), 'utf-8');
  };

  const withProject = async (run) => {
    const tmp = mkdtempSync(join(tmpdir(), 'impeccable-key-rename-'));
    try {
      mkdirSync(join(tmp, 'src'));
      await run(tmp);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  for (const [description, name, single, double] of cases) {
    it(`renames keys to a name with ${description}, and back`, () => withProject(async (tmp) => {
      const before = `({ 'Label': 1 });\n({ "Label": 2 });\n`;
      writeFileSync(join(tmp, 'src/keys.js'), before);

      assert.equal(await renameKeys(tmp, 'Label', name), `({ ${single}: 1 });\n({ ${double}: 2 });\n`);
      assert.equal(await renameKeys(tmp, name, 'Label'), before);
    }));
  }

  it('renames every key on a line', () => withProject(async (tmp) => {
    writeFileSync(join(tmp, 'src/keys.js'), `[{ 'Label': 1 }, { "Label": 2 }, { 'Label': 3 }, { "Label": 4 }];\n`);

    assert.equal(
      await renameKeys(tmp, 'Label', 'New'),
      `[{ 'New': 1 }, { "New": 2 }, { 'New': 3 }, { "New": 4 }];\n`,
    );
  }));

  // A numeric label is not renamed as a key, so its edit has no renames.
  it('edits a line with a colon when there is no key to rename', () => withProject(async (tmp) => {
    writeFileSync(join(tmp, 'src/rows.js'), 'const row = { count: 7 };\n');

    const result = await applyManualEditBatchToSource({
      entries: [{
        id: 'entry-a',
        ops: [{ ref: 'count', originalText: '7', newText: '8', sourceHint: { file: 'src/rows.js', line: 1 } }],
      }],
    }, { tmp });

    assert.equal(result.status, 'done');
    assert.equal(readFileSync(join(tmp, 'src/rows.js'), 'utf-8'), 'const row = { count: 8 };\n');
  }));

  it('renames keys that swap names on one line', () => withProject(async (tmp) => {
    writeFileSync(join(tmp, 'src/page.html'), '<h1>A1</h1>\n<h2>B1</h2>\n');
    writeFileSync(join(tmp, 'src/keys.js'), `({ 'A1': 1, "B1": 2 });\n`);
    const swap = (originalText, newText, line) => ({ ref: originalText, originalText, newText, sourceHint: { file: 'src/page.html', line } });

    const result = await applyManualEditBatchToSource({
      entries: [{ id: 'entry-a', ops: [swap('A1', 'B1', 1), swap('B1', 'A1', 2)] }],
      candidates: [{ entryId: 'entry-a', ref: 'A1', objectKeyMatches: [{ file: 'src/keys.js' }] }],
    }, { tmp });

    assert.equal(result.status, 'done');
    assert.equal(readFileSync(join(tmp, 'src/keys.js'), 'utf-8'), `({ 'B1': 1, "A1": 2 });\n`);
  }));

  // A key on the edited line is processed twice: with the edit, then file-wide.
  const editedLineCases = [
    ['single', "See 'Label': x", `{ 'Label': 1 }`, String.raw`{ 'See \'Label\': x': 1 }`],
    ['double', '12"Label', `{ "Label": 1 }`, String.raw`{ "12\"Label": 1 }`],
  ];

  for (const [style, name, before, after] of editedLineCases) {
    it(`leaves a renamed ${style}-quoted key intact when its line is processed again`, () => withProject(async (tmp) => {
      writeFileSync(join(tmp, 'src/page.jsx'), `const title = <h1>Label</h1>, keys = ${before};\n`);

      const result = await applyManualEditBatchToSource({
        entries: [{
          id: 'entry-a',
          ops: [{ ref: 'title', originalText: 'Label', newText: name, sourceHint: { file: 'src/page.jsx', line: 1 } }],
        }],
      }, { tmp });

      assert.equal(result.status, 'done');
      // Only the key is checked: the helper also rewrites a quoted name in the heading.
      const source = readFileSync(join(tmp, 'src/page.jsx'), 'utf-8');
      assert.ok(source.endsWith(`keys = ${after};\n`), source);
    }));
  }
});
