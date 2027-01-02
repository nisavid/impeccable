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

  it('leaves a key that holds the old name after an escaped quote', () => withProject(async (tmp) => {
    writeFileSync(join(tmp, 'src/keys.js'), `({ "12\\"Label": 1, "Label": 2 });\n`);

    assert.equal(await renameKeys(tmp, 'Label', 'New'), `({ "12\\"Label": 1, "New": 2 });\n`);
  }));

  // An edit is [originalText, newText, sourceHint line], all in one source file.
  const editPage = async (tmp, source, edits) => {
    writeFileSync(join(tmp, 'src/page.jsx'), source);
    const ops = edits.map(([originalText, newText, line]) => (
      { ref: originalText, originalText, newText, sourceHint: { file: 'src/page.jsx', line } }
    ));
    const result = await applyManualEditBatchToSource({ entries: [{ id: 'entry-a', ops }] }, { tmp });
    assert.equal(result.status, 'done');
    return readFileSync(join(tmp, 'src/page.jsx'), 'utf-8');
  };

  // Renaming a line a second time would undo a swap on it.
  const keyOrders = [
    [`{ 'A1': 1, 'B1': 2 }`, `{ 'B1': 1, 'A1': 2 }`],
    [`{ 'B1': 2, 'A1': 1 }`, `{ 'A1': 2, 'B1': 1 }`],
  ];

  for (const [before, after] of keyOrders) {
    it(`swaps the keys ${before} on a line with one edit`, () => withProject(async (tmp) => {
      assert.equal(
        await editPage(tmp, `const a = <b>A1</b>, keys = ${before};\nconst b = <i>B1</i>;\n`, [['A1', 'B1', 1], ['B1', 'A1', 2]]),
        `const a = <b>B1</b>, keys = ${after};\nconst b = <i>A1</i>;\n`,
      );
    }));

    it(`swaps the keys ${before} on a line with two edits`, () => withProject(async (tmp) => {
      assert.equal(
        await editPage(tmp, `const a = <><i>B1</i><b>A1</b></>, keys = ${before};\n`, [['A1', 'B1', 1], ['B1', 'A1', 1]]),
        `const a = <><i>A1</i><b>B1</b></>, keys = ${after};\n`,
      );
    }));
  }

  // The first match is in a key, so the rename is the whole edit and the text stays.
  it('swaps keys that come before the text on an edited line', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `const keys = { 'A1': 1, 'B1': 2 }, a = <b>A1</b>;\nconst b = <i>B1</i>;\n`, [['A1', 'B1', 1], ['B1', 'A1', 2]]),
      `const keys = { 'B1': 1, 'A1': 2 }, a = <b>A1</b>;\nconst b = <i>A1</i>;\n`,
    );
  }));

  it('swaps keys on a line that both edits point to and that holds no other text', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `const keys = { 'A1': 1, 'B1': 2 };\n`, [['A1', 'B1', 1], ['B1', 'A1', 1]]),
      `const keys = { 'B1': 1, 'A1': 2 };\n`,
    );
  }));

  it('writes a new name as it is where the match only looks like a key', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `<p>"Label": desc</p>\n`, [['Label', '12" wide', 1]]),
      `<p>"12" wide": desc</p>\n`,
    );
  }));

  for (const quote of [`'`, `"`]) {
    it(`gives two ${quote}-quoted keys with one old name their own new names`, () => withProject(async (tmp) => {
      const source = (a, b) => `const a = { ${quote}${a}${quote}: 1 };\nconst b = { ${quote}${b}${quote}: 2 };\n`;

      assert.equal(
        await editPage(tmp, source('Item', 'Item'), [['Item', 'First', 1], ['Item', 'Second', 2]]),
        source('First', 'Second'),
      );
    }));
  }

  // An edit to a line renames one key of each name there, and the file-wide pass the rest.
  it('lets a later edit write into a second key of one name on the line', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `({ 'Go': 1 }, { 'Go': 1 }, { "Its": 1 });\n`, [['Its', 'B1', 1], ['Go', 'A1', 1]]),
      `({ 'A1': 1 }, { 'A1': 1 }, { "B1": 1 });\n`,
    );
  }));

  // The whole-file search must not take a colon on the next line as part of a key.
  it('swaps the sides of a wrapped ternary when an edit is found far from its line', () => withProject(async (tmp) => {
    const filler = '//\n'.repeat(8);

    assert.equal(
      await editPage(tmp, `const t = c\n  ? 'A1'\n  : 'B1';\n${filler}`, [['A1', 'B1', 9], ['B1', 'A1', 3]]),
      `const t = c\n  ? 'B1'\n  : 'A1';\n${filler}`,
    );
  }));

  it('leaves a renamed key alone when an edit names it with its quotes', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `const a = <b>A1</b>, k = { 'A1': 1 }, b = <i>'B1'</i>;\n`, [['A1', 'B1', 1], ["'B1'", "'C1'", 1]]),
      `const a = <b>B1</b>, k = { 'B1': 1 }, b = <i>'B1'</i>;\n`,
    );
  }));

  it('leaves a longer word alone when a swap\'s text is found in a key', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `const k = { 'A1': 1, 'A10': 2 };\nconst j = { 'B1': 3 };\n`, [['A1', 'B1', 1], ['B1', 'A1', 2]]),
      `const k = { 'B1': 1, 'A10': 2 };\nconst j = { 'A1': 3 };\n`,
    );
  }));

  // A hint more than three lines off leaves the search to the whole file.
  it('swaps keys when an edit is found far from its line', () => withProject(async (tmp) => {
    const filler = '//\n'.repeat(8);

    assert.equal(
      await editPage(tmp, `const k = { 'A1': 1, 'B1': 2 };\n${filler}`, [['A1', 'B1', 1], ['B1', 'A1', 9]]),
      `const k = { 'B1': 1, 'A1': 2 };\n${filler}`,
    );
  }));

  // A numeric edit renames no key, and the other one does.
  for (const [originalText, newText] of [['Go', 'Run'], ['3', '4']]) {
    it(`keeps the character it marks keys with when editing ${originalText}`, () => withProject(async (tmp) => {
      assert.equal(
        await editPage(tmp, `const a = <b>${originalText}</b>, s = 'x\u1680y';\n`, [[originalText, newText, 1]]),
        `const a = <b>${newText}</b>, s = 'x\u1680y';\n`,
      );
    }));
  }

  it('leaves a renamed key alone when a far edit\'s text is in its new name', () => withProject(async (tmp) => {
    const filler = '//\n'.repeat(8);

    assert.equal(
      await editPage(tmp, `<b>Go</b>, k = { 'Save': 1 };\n${filler}`, [['Go', 'Run', 1], ['Save', 'Save all', 9]]),
      `<b>Run</b>, k = { 'Save all': 1 };\n${filler}`,
    );
  }));

  // Text that runs into a renamed key is written as it is, and leaves no mark behind.
  const cutting = [
    ['up to its closing quote', 'See "B1"', 1, 'See C: x'],
    ['inside it', 'See "B', 1, 'See C1": x'],
    ['when found far from its line', 'See "B1"', 9, 'See C: x'],
  ];

  for (const [where, originalText, line, written] of cutting) {
    it(`writes over a renamed key ${where} without leaving its mark`, () => withProject(async (tmp) => {
      const filler = '//\n'.repeat(8);

      assert.equal(
        await editPage(tmp, `<b>A1</b><p>See "A1": x</p>\n${filler}`, [['A1', 'B1', 1], [originalText, 'See C', line]]),
        `<b>B1</b><p>${written}</p>\n${filler}`,
      );
    }));
  }

  it('finds an edit already applied to a renamed key when repairing', () => withProject(async (tmp) => {
    writeFileSync(join(tmp, 'src/page.jsx'), `<b>Go</b><p>"Go": first</p>\n`);
    const ops = [['Go', 'Run'], ['"Go": first', '"Run": first']].map(([originalText, newText]) => (
      { ref: originalText, originalText, newText, sourceHint: { file: 'src/page.jsx', line: 1 } }
    ));

    const result = await applyManualEditBatchToSource({ entries: [{ id: 'entry-a', ops }] }, { tmp, repair: {} });

    assert.equal(result.status, 'done');
    assert.equal(readFileSync(join(tmp, 'src/page.jsx'), 'utf-8'), `<b>Run</b><p>"Run": first</p>\n`);
  }));

  // A wrapped edit can cover a renamed key and a key that is still to be renamed.
  const wrapped = [
    ['above', `const k = { "Go": 1 }, a = <p>Hello\nworld <b>Go</b></p>;\n`, 2, `const k = { "Run": 1 }, a = <p>Hi <b>Run</b></p>;\n`],
    ['below', `const a = <><b>Go</b><p>Hello\nworld</p></>, k = { "Go": 1 };\n`, 1, `const a = <><b>Run</b><p>Hi</p></>, k = { "Run": 1 };\n`],
  ];

  for (const [side, before, line, after] of wrapped) {
    it(`renames a key on the line ${side} when a later edit spans it and a renamed line`, () => withProject(async (tmp) => {
      assert.equal(await editPage(tmp, before, [['Go', 'Run', line], ['Hello\nworld', 'Hi', 1]]), after);
    }));
  }

  it('edits the number beside a key that an earlier edit renamed', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `const a = <b>Apples</b>, counts = { 'Apples': 3 };\n`, [['Apples', 'Pears', 1], ['3', 'three', 1]]),
      `const a = <b>Pears</b>, counts = { 'Pears': "three" };\n`,
    );
  }));

  it('lets a later entry rename a key again', () => withProject(async (tmp) => {
    writeFileSync(join(tmp, 'src/page.jsx'), `const a = <b>A1</b>, k = { 'A1': 1 };\n`);
    const entry = (id, originalText, newText) => (
      { id, ops: [{ ref: id, originalText, newText, sourceHint: { file: 'src/page.jsx', line: 1 } }] }
    );

    await applyManualEditBatchToSource({ entries: [entry('a', 'A1', 'B1'), entry('b', 'B1', 'C1')] }, { tmp });

    assert.equal(readFileSync(join(tmp, 'src/page.jsx'), 'utf-8'), `const a = <b>C1</b>, k = { 'C1': 1 };\n`);
  }));

  it('leaves a renamed key alone when its new name holds a later edit\'s text', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `const a = <b>Go</b>, keys = { 'Save': 1 }, b = <i>Save</i>;\n`, [['Go', 'Run', 1], ['Save', 'Save all', 1]]),
      `const a = <b>Run</b>, keys = { 'Save all': 1 }, b = <i>Save</i>;\n`,
    );
  }));

  // Only a match past the opening quote is inside the key.
  it('edits text that begins with a quoted name and a colon', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `<p>"Go": first</p>\n<b>Go</b>\n`, [['"Go": first', 'Go', 1], ['Go', 'Run', 2]]),
      `<p>Go</p>\n<b>Run</b>\n`,
    );
  }));

  // The first edit on a line renames its keys, which keeps a later search out of them.
  it('edits the display text after a key that an earlier edit on the line renamed', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `const a = <b>Go</b>, keys = { 'Stop': 1 }, b = <i>Stop</i>;\n`, [['Go', 'Run', 1], ['Stop', 'End', 1]]),
      `const a = <b>Run</b>, keys = { 'End': 1 }, b = <i>End</i>;\n`,
    );
  }));

  // Marking renamed keys must leave the text searchable as it is.
  it('edits text that spans two lines after an edit to the second one', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(tmp, `<p>Hello\nworld <b>Go</b></p>\n`, [['Go', 'Run', 2], ['Hello\nworld', 'Hi', 1]]),
      `<p>Hi <b>Run</b></p>\n`,
    );
  }));

  it('keeps a swap when a later edit adds a line above the renamed line', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(
        tmp,
        `<u>Go</u>\nconst a = <b>A1</b>, keys = { 'A1': 1, 'B1': 2 };\n//\n//\nconst b = <i>B1</i>;\n`,
        [['A1', 'B1', 2], ['B1', 'A1', 5], ['Go', 'Two\nlines', 1]],
      ),
      `<u>Two\nlines</u>\nconst a = <b>B1</b>, keys = { 'B1': 1, 'A1': 2 };\n//\n//\nconst b = <i>A1</i>;\n`,
    );
  }));

  // The wrapped text runs into the renamed line, where it must still be found.
  it('keeps a swap when a later edit joins the renamed line to the one above', () => withProject(async (tmp) => {
    assert.equal(
      await editPage(
        tmp,
        `<p>Hello\nworld <b>A1</b></p>, keys = { 'A1': 1, 'B1': 2 };\nconst b = <i>B1</i>;\n`,
        [['A1', 'B1', 2], ['B1', 'A1', 3], ['Hello\nworld', 'Hi', 1]],
      ),
      `<p>Hi <b>B1</b></p>, keys = { 'B1': 1, 'A1': 2 };\nconst b = <i>A1</i>;\n`,
    );
  }));

  // The third edit's line 7 is too far from its text, which is then searched for.
  for (const [where, hint] of [['near its line', 1], ['elsewhere in the file', 7]]) {
    it(`keeps a swap when an edit found ${where} splits the renamed line`, () => withProject(async (tmp) => {
      const filler = '//\n'.repeat(5);

      assert.equal(
        await editPage(
          tmp,
          `const a = <><b>A1</b><u>Go</u></>, keys = { 'A1': 1, 'B1': 2 };\nconst b = <i>B1</i>;\n${filler}`,
          [['A1', 'B1', 1], ['B1', 'A1', 2], ['Go', 'Two\nlines', hint]],
        ),
        `const a = <><b>B1</b><u>Two\nlines</u></>, keys = { 'B1': 1, 'A1': 2 };\nconst b = <i>A1</i>;\n${filler}`,
      );
    }));
  }

  const editedLineCases = [
    ['single', 'the old name in single quotes', "See 'Label': x", `{ 'Label': 1 }`, String.raw`{ 'See \'Label\': x': 1 }`],
    ['single', 'the old name in double quotes', 'See "Label": x', `{ 'Label': 1 }`, `{ 'See "Label": x': 1 }`],
    ['single', 'a line break', 'Go\nSee "Label": x', `{ 'Label': 1 }`, String.raw`{ 'Go\nSee "Label": x': 1 }`],
    ['double', 'a quote before the old name', '12"Label', `{ "Label": 1 }`, String.raw`{ "12\"Label": 1 }`],
  ];

  for (const [style, description, name, before, after] of editedLineCases) {
    it(`renames a ${style}-quoted key once on an edited line, to a name with ${description}`, () => withProject(async (tmp) => {
      const source = await editPage(tmp, `const title = <h1>Label</h1>, keys = ${before};\n`, [['Label', name, 1]]);

      // Only the key is checked: the helper also rewrites a quoted name in the heading.
      assert.ok(source.endsWith(`keys = ${after};\n`), source);
    }));
  }
});
