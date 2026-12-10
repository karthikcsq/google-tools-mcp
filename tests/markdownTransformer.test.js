// Tests for the markdown transformer — docsJsonToMarkdown and convertMarkdownToRequests
import { describe, it, expect } from '@jest/globals';
import { docsJsonToMarkdown } from '../dist/markdown-transformer/docsToMarkdown.js';
import { convertMarkdownToRequests } from '../dist/markdown-transformer/markdownToDocs.js';
import { formatInsertResult } from '../dist/markdown-transformer/index.js';

const textRun = (content, textStyle) => ({ textRun: { content, textStyle } });
const paragraph = (elements, properties) => ({ paragraph: { elements, ...properties } });
const body = (...content) => ({ body: { content } });

const insertedText = (requests) => requests.filter(r => 'insertText' in r).map(r => r.insertText.text).join('');

describe('docsJsonToMarkdown', () => {
    const centered = { paragraphStyle: { alignment: 'CENTER' } };
    const underlineAndRed = {
        underline: true,
        foregroundColor: { color: { rgbColor: { red: 1, green: 0, blue: 0 } } },
    };

    it.each([
        ['a simple paragraph', body(paragraph([textRun('Hello world\n')])), undefined, 'Hello world'],
        ['TITLE to H1', body(paragraph([textRun('Doc Title\n')], { paragraphStyle: { namedStyleType: 'TITLE' } })), undefined, '# Doc Title'],
        ['a missing body', {}, undefined, ''],
        ['a body without content', { body: {} }, undefined, ''],
        ['an empty body', body(), undefined, ''],
        ['the boilerplate initial document section break (ignored)',
            body({ endIndex: 1, sectionBreak: {} }, paragraph([textRun('First paragraph\n')])), undefined, 'First paragraph'],
        ['styled text with rich markdown opted out',
            body(paragraph([textRun('Styled\n', underlineAndRed)], centered)), { plainMarkdown: true }, 'Styled'],
    ])('converts %s exactly', (_label, doc, options, expected) => {
        expect(docsJsonToMarkdown(doc, options)).toBe(expected);
    });

    const unorderedList = body(...['Item 1\n', 'Item 2\n'].map((item) => paragraph([textRun(item)], { bullet: { listId: 'list1', nestingLevel: 0 } })));
    unorderedList.lists = { list1: { listProperties: { nestingLevels: [{ glyphType: 'GLYPH_TYPE_UNSPECIFIED' }] } } };

    it.each([
        ['headings', body(
            paragraph([textRun('Title\n')], { paragraphStyle: { namedStyleType: 'HEADING_1' } }),
            paragraph([textRun('Subtitle\n')], { paragraphStyle: { namedStyleType: 'HEADING_2' } }),
        ), ['# Title', '## Subtitle']],
        ['bold text', body(paragraph([textRun('Normal '), textRun('bold', { bold: true }), textRun(' text\n')])), ['**bold**']],
        ['italic text', body(paragraph([textRun('emphasis', { italic: true }), textRun('\n')])), ['*emphasis*']],
        ['links', body(paragraph([textRun('Click here', { link: { url: 'https://example.com' } }), textRun('\n')])),
            ['[Click here](https://example.com)']],
        ['unordered lists', unorderedList, ['- Item 1', '- Item 2']],
        ['section breaks to horizontal rules', body(paragraph([textRun('Before\n')]), { sectionBreak: {} }, paragraph([textRun('After\n')])), ['---']],
        ['Docs-only text styles to rich markdown by default', body(paragraph([textRun('Styled', {
            ...underlineAndRed,
            backgroundColor: { color: { rgbColor: { red: 1, green: 1, blue: 0 } } },
            fontSize: { magnitude: 14, unit: 'PT' },
            weightedFontFamily: { fontFamily: 'Arial' },
        }), textRun('\n')], centered)), ['<p align="center">', '<u>', 'color:#ff0000', 'background-color:#ffff00', 'font-size:14pt', 'font-family:Arial']],
        ['Google Docs table cell alignment to markdown table alignment', body({ table: { tableRows: [{
            tableCells: [['Name\n', 'CENTER'], ['Value\n', 'END']].map(([label, alignment]) => ({
                content: [paragraph([textRun(label)], { paragraphStyle: { alignment } })],
            })),
        }] } }), ['| :---: | ---: |']],
    ])('converts %s', (_label, doc, fragments) => {
        const md = docsJsonToMarkdown(doc);
        for (const fragment of fragments) expect(md).toContain(fragment);
    });

    describe('ordered list nesting (#106)', () => {
        const bulletParagraph = (level, text, listId = 'L1') => ({
            paragraph: {
                bullet: { listId, nestingLevel: level },
                elements: [{ textRun: { content: `${text}\n` } }],
            },
        });
        const plainParagraph = (text) => ({ paragraph: { elements: [{ textRun: { content: `${text}\n` } }] } });
        const orderedList = (levels) => ({
            L1: { listProperties: { nestingLevels: Array.from({ length: levels }, () => ({ glyphType: 'DECIMAL' })) } },
        });
        const threeLevelContent = [
            bulletParagraph(0, 'A'),
            bulletParagraph(1, 'A1'),
            bulletParagraph(2, 'A1a'),
            bulletParagraph(1, 'A2'),
            bulletParagraph(0, 'B'),
        ];

        it.each([
            ['indents a nested ordered item past its parent marker width (3 columns for "1. ")',
                [bulletParagraph(0, 'Parent'), bulletParagraph(1, 'Child')], orderedList(2), '1. Parent\n   1. Child'],
            ['indents a three-level nested ordered list cumulatively per ancestor marker width',
                threeLevelContent, orderedList(3), '1. A\n   1. A1\n      1. A1a\n   2. A2\n2. B'],
            // A2 continues at "2." under A; B1 restarts at "1." under the new
            // parent B, even though it shares list L1 and nesting level 1 with A1/A2.
            ['normalizes ordered numbering to sequential decimals per level, resetting under each new parent',
                [bulletParagraph(0, 'A'), bulletParagraph(1, 'A1'), bulletParagraph(1, 'A2'), bulletParagraph(0, 'B'), bulletParagraph(1, 'B1')],
                orderedList(2), '1. A\n   1. A1\n   2. A2\n2. B\n   1. B1'],
            ['resumes (does not reset) ordered numbering across a paragraph that interrupts the same list',
                [bulletParagraph(0, 'Item 1'), plainParagraph('An interrupting paragraph'), bulletParagraph(0, 'Item 2')],
                orderedList(1), '1. Item 1\n\nAn interrupting paragraph\n\n2. Item 2'],
            ['preserves unordered nesting indentation unchanged (2 columns per level)',
                [bulletParagraph(0, 'Parent'), bulletParagraph(1, 'Child')],
                { L1: { listProperties: { nestingLevels: [{ glyphSymbol: '●' }, { glyphSymbol: '○' }] } } }, '- Parent\n  - Child'],
            ['handles mixed ordered/unordered nesting (ordered parent, unordered child)',
                [bulletParagraph(0, 'Parent', 'ordered-list'), bulletParagraph(1, 'Child', 'unordered-list')], {
                    'ordered-list': { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }, { glyphSymbol: '●' }] } },
                    'unordered-list': { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }, { glyphSymbol: '●' }] } },
                }, '1. Parent\n   - Child'],
            // Never a bare single-newline transition (which CommonMark treats as
            // a lazy continuation of the preceding list item).
            ['separates a list block from a following non-list paragraph with a blank line',
                [bulletParagraph(0, 'Only item'), plainParagraph('Trailing paragraph')], orderedList(1), '1. Only item\n\nTrailing paragraph'],
        ])('%s', (_label, content, lists, expected) => {
            expect(docsJsonToMarkdown({ body: { content }, lists })).toBe(expected);
        });

        it('widens indentation for a double-digit parent marker ("11. " is 4 columns)', () => {
            const items = Array.from({ length: 11 }, (_, i) => bulletParagraph(0, `Item${i + 1}`));
            items.push(bulletParagraph(1, 'Nested under 11'));
            expect(docsJsonToMarkdown({ body: { content: items }, lists: orderedList(2) })).toContain('11. Item11\n    1. Nested under 11');
        });

        it('produces markdown whose indentation the re-importer actually nests (apply-and-re-export round trip)', () => {
            const md = docsJsonToMarkdown({ body: { content: threeLevelContent }, lists: orderedList(3) });
            const { requests, warnings } = convertMarkdownToRequests(md, 1);
            expect(warnings).toEqual([]);
            // markdownToDocs.js encodes each level of nesting as a leading tab
            // character per line before applying createParagraphBullets, mirroring
            // how Docs itself represents nesting depth. Zero tabs for a level-0
            // item, one for level 1, two for level 2 — proving the CommonMark
            // parser read the indentation this converter emitted as real nesting
            // rather than flattening every item to level 0.
            expect(insertedText(requests)).toBe('A\n\tA1\n\t\tA1a\n\tA2\nB\n');
        });
    });
});

// ---------------------------------------------------------------------------
// convertMarkdownToRequests — markdown to Docs API requests
// ---------------------------------------------------------------------------
describe('convertMarkdownToRequests', () => {
    it.each(['', '   ', null])('returns empty requests and warnings for %p', (markdown) => {
        expect(convertMarkdownToRequests(markdown)).toEqual({ requests: [], warnings: [] });
    });

    it.each([
        ['plain text', 'Hello world', ['Hello world']],
        ['multiple paragraphs', 'Paragraph one\n\nParagraph two', ['Paragraph one', 'Paragraph two']],
        ['bullet lists', '- Item 1\n- Item 2\n- Item 3', ['Item 1', 'Item 2', 'Item 3']],
    ])('inserts the text of %s', (_label, markdown, fragments) => {
        const text = insertedText(convertMarkdownToRequests(markdown, 1).requests);
        for (const fragment of fragments) expect(text).toContain(fragment);
    });

    it.each([
        // At least one paragraph style sets HEADING_1 or TITLE.
        ['heading style for # heading', '# My Heading', r => ['HEADING_1', 'TITLE'].includes(r.updateParagraphStyle?.paragraphStyle?.namedStyleType)],
        ['bold formatting for **text**', '**bold text**', r => r.updateTextStyle?.textStyle?.bold === true],
        ['paragraph alignment wrappers', '<p align="center">Centered text</p>', r => r.updateParagraphStyle?.paragraphStyle?.alignment === 'CENTER'],
        // Markdown blockquotes are styled instead of dropped.
        ['blockquote styling', '> Quoted text', r => r.updateParagraphStyle?.paragraphStyle?.indentStart?.magnitude === 36
            && r.updateParagraphStyle?.paragraphStyle?.borderLeft],
        ['table alignment on table cell paragraphs', '| Left | Right |\n| --- | ---: |\n| a | b |', r => r.updateParagraphStyle?.paragraphStyle?.alignment === 'END'],
    ])('generates %s', (_label, markdown, matches) => {
        expect(convertMarkdownToRequests(markdown, 1).requests.find(matches)).toBeDefined();
    });

    it.each([[42, undefined], [1, 'tab-99']])('starts the first insertion at index %p with tabId %p', (startIndex, tabId) => {
        const inserts = convertMarkdownToRequests('Text', startIndex, tabId).requests.filter(r => 'insertText' in r);
        expect(inserts[0].insertText.location.index).toBe(startIndex);
        expect(inserts[0].insertText.location.tabId).toBe(tabId);
    });

    it('parses rich inline HTML formatting into text style requests', () => {
        const { requests, warnings } = convertMarkdownToRequests('<u><span style="color:#ff0000; background-color:#ffff00; font-size:14pt; font-family:Arial">Styled</span></u>', 1);
        const richRequest = requests.find(r =>
            r.updateTextStyle?.textStyle?.underline === true &&
            r.updateTextStyle?.textStyle?.foregroundColor?.color?.rgbColor?.red === 1 &&
            r.updateTextStyle?.textStyle?.backgroundColor?.color?.rgbColor?.red === 1 &&
            r.updateTextStyle?.textStyle?.fontSize?.magnitude === 14 &&
            r.updateTextStyle?.textStyle?.weightedFontFamily?.fontFamily === 'Arial'
        );
        expect(richRequest).toBeDefined();
        // All four declarations are in a supported format, so nothing should warn.
        expect(warnings).toEqual([]);
    });

    // --- Issue #14: default foreground color ---
    const colorRequests = (requests) => requests.filter(r => r.updateTextStyle?.fields === 'foregroundColor');

    it.each([
        // Pure black is nudged to 1/255 blue so Docs treats it as explicit.
        ['black', 'Hello world', 1, undefined, { red: 0, green: 0, blue: 0 }, { red: 0, green: 0, blue: 1 / 255 }],
        ['black at an offset', 'Hello world', 5, undefined, { red: 0, green: 0, blue: 0 }, { red: 0, green: 0, blue: 1 / 255 }],
        ['black in a tab', 'Hello', 1, 'tab-42', { red: 0, green: 0, blue: 0 }, { red: 0, green: 0, blue: 1 / 255 }],
        // Non-black default colors (e.g. document with dark theme).
        ['white', 'Hello', 1, undefined, { red: 1, green: 1, blue: 1 }, { red: 1, green: 1, blue: 1 }],
    ])('adds one base foreground color request covering the inserted range (%s)', (_label, markdown, startIndex, tabId, color, rgbColor) => {
        const colors = colorRequests(convertMarkdownToRequests(markdown, startIndex, tabId, { defaultForegroundColor: color }).requests);
        expect(colors).toHaveLength(1);
        expect(colors[0].updateTextStyle.textStyle.foregroundColor.color).toEqual({ rgbColor });
        expect(colors[0].updateTextStyle.range.startIndex).toBe(startIndex);
        expect(colors[0].updateTextStyle.range.endIndex).toBeGreaterThan(startIndex);
        expect(colors[0].updateTextStyle.range.tabId).toBe(tabId);
    });

    it('applies the base foreground color after the heading paragraph style', () => {
        const { requests } = convertMarkdownToRequests('# Font Color Probe', 1, undefined, {
            defaultForegroundColor: { red: 0, green: 0, blue: 1 / 255 },
        });
        const colorIndex = requests.findIndex((request) => request.updateTextStyle?.fields === 'foregroundColor');
        const headingStyleIndex = requests.findIndex((request) =>
            request.updateParagraphStyle?.paragraphStyle?.namedStyleType === 'HEADING_1'
        );
        expect(colorIndex).toBeGreaterThan(headingStyleIndex);
    });

    it('does not add foreground color when option is not provided', () => {
        expect(colorRequests(convertMarkdownToRequests('Hello world', 1).requests)).toHaveLength(0);
    });

    it('warns when a markdown image is dropped', () => {
        const { requests, warnings } = convertMarkdownToRequests('Before ![architecture diagram](https://example.com/diagram.png) after');
        // Surrounding text still converts; the image is the only thing dropped.
        expect(requests.some(r => 'insertText' in r)).toBe(true);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('architecture diagram');
        expect(warnings[0]).toContain('https://example.com/diagram.png');
    });

    it('collapses repeated identical drops into one warning with an occurrence count', () => {
        const md = '![logo](https://example.com/logo.png)\n\n![logo](https://example.com/logo.png)\n\n![logo](https://example.com/logo.png)';
        const { warnings } = convertMarkdownToRequests(md);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('(3 occurrences)');
    });

    it('preserves warnings across array transformations (explicit object contract)', () => {
        // The warnings live on a sibling field, not a hidden array property, so
        // spreading/cloning the requests array cannot silently drop them.
        const result = convertMarkdownToRequests('![diagram](https://example.com/d.png)');
        const spreadRequests = [...result.requests];
        const clonedResult = JSON.parse(JSON.stringify(result));
        expect(spreadRequests).toEqual(result.requests);
        expect(clonedResult.warnings).toEqual(result.warnings);
        expect(result.warnings).toHaveLength(1);
    });

    it.each([
        ['supported markdown constructs', '# Heading\n\n- item\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n---\n\n```js\nconst ok = true;\n```'],
        // text-align is applied on a <p>, so it is handled.
        ['text-align on a <p>', '<p style="text-align:center">Centered</p>'],
        // markdown-it derives a `style="text-align:..."` attribute on th/td
        // tokens straight from the `:---:`/`---:` separator syntax; that value
        // must never trigger a false "unsupported CSS" warning.
        ['markdown-generated table cell alignment styles', '| Left | Center | Right |\n| :--- | :---: | ---: |\n| a | b | c |'],
    ])('returns zero warnings for %s', (_label, markdown) => {
        expect(convertMarkdownToRequests(markdown, 1).warnings).toEqual([]);
    });

    // -----------------------------------------------------------------------
    // Dropped-content and recognized-tag style fidelity warnings (PR #61
    // review thread): <span>/<p>/<div> and table cells were silently
    // discarding CSS declarations they didn't understand instead of warning
    // like unsupported tags do. Each row lists the exact warnings (one array
    // of required fragments per warning, in order), the text that must still
    // be inserted, and a text-style key that must never be generated.
    // -----------------------------------------------------------------------
    it.each([
        ['unsupported HTML block content', '<details><summary>Notes</summary>Hidden details</details>', [['<details>', 'Hidden details']]],
        ['a self-closing unsupported inline HTML tag', 'Look <img src="x.png"/> there', [['<img>']]],
        // Text content between the tags is preserved even though the tags are ignored.
        ['an unsupported inline HTML opening tag', '<kbd>Ctrl</kbd>', [['<kbd>'], ['</kbd>']], { preservedText: 'Ctrl' }],
        ['an unparseable inline HTML fragment (e.g. a comment)', 'Weird <!-- a comment --> tag', [['Dropped unsupported inline HTML']]],
        // Text is preserved even though the formatting is dropped.
        ['an unsupported CSS property inside a recognized <span>', '<span style="font-weight:bold">important</span>',
            [['font-weight: bold', '<span>']], { preservedText: 'important', absentStyle: 'bold' }],
        ['an unsupported declaration in a nested span',
            '<span style="color:#ff0000">before <span style="font-weight:bold">inner</span> after</span>', [['font-weight: bold', '<span>']]],
        ['a recognized CSS property in an unsupported format inside <span>', '<span style="color:red">important</span>',
            [['color: red', 'expected a 6-digit hex value']], { absentStyle: 'foregroundColor' }],
        ['font-size in an unsupported unit inside <span>', '<span style="font-size:12px">important</span>',
            [['font-size: 12px']], { absentStyle: 'fontSize' }],
        ['multiple unhandled declarations on the same span, separately', '<span style="font-weight:bold;text-decoration:underline">x</span>',
            [['font-weight: bold'], ['text-decoration: underline']]],
        // The color IS in a supported format, but <p>/<div> wrappers never apply
        // run-level formatting to their contained text (only <span> does), so
        // this must still warn instead of being treated as "handled".
        ['a validly formatted CSS property on a recognized <p>', '<p style="color:#ff0000">Colored paragraph</p>',
            [['color: #ff0000', '<p>', 'only applied on inline elements like <span>']], { absentStyle: 'foregroundColor' }],
        ['an unsupported CSS property on a recognized <div> HTML block', '<div style="font-weight:bold">Block content</div>', [['font-weight: bold', '<div>']]],
        ['text-align on an inline <span> where it cannot be applied', '<span style="text-align:center">x</span>', [['text-align: center', 'not <span>']]],
        // Table cells route inline content (including HTML spans) through the
        // same span handler, so the same fidelity warning must surface there too.
        ['a span with unsupported formatting inside a table cell', '| <span style="font-weight:bold">A</span> |\n| --- |\n| 1 |', [['font-weight: bold']]],
    ])('warns when dropping %s', (_label, markdown, expectedWarnings, { preservedText, absentStyle } = {}) => {
        const { requests, warnings } = convertMarkdownToRequests(markdown, 1);
        expect(warnings).toHaveLength(expectedWarnings.length);
        expectedWarnings.forEach((fragments, index) => {
            for (const fragment of fragments) expect(warnings[index]).toContain(fragment);
        });
        if (preservedText) expect(insertedText(requests)).toContain(preservedText);
        if (absentStyle) expect(requests.some(r => r.updateTextStyle?.textStyle?.[absentStyle])).toBe(false);
    });

    it.each([
        ['an unsupported nested span closes', 'font-weight:bold', [
            { range: { startIndex: 1, endIndex: 8 }, color: { red: 1, green: 0, blue: 0 } },
            { range: { startIndex: 8, endIndex: 13 }, color: { red: 1, green: 0, blue: 0 } },
            { range: { startIndex: 13, endIndex: 19 }, color: { red: 1, green: 0, blue: 0 } },
        ]],
        ['a supported nested span closes', 'color:#00ff00', [
            { range: { startIndex: 1, endIndex: 8 }, color: { red: 1, green: 0, blue: 0 } },
            { range: { startIndex: 8, endIndex: 13 }, color: { red: 0, green: 1, blue: 0 } },
            { range: { startIndex: 13, endIndex: 19 }, color: { red: 1, green: 0, blue: 0 } },
        ]],
    ])('preserves outer span formatting after %s', (_label, innerStyle, expected) => {
        const { requests } = convertMarkdownToRequests(
            `<span style="color:#ff0000">before <span style="${innerStyle}">inner</span> after</span>`,
            1
        );
        const colorRanges = requests
            .filter(r => r.updateTextStyle?.textStyle?.foregroundColor)
            .map(r => ({
                range: r.updateTextStyle.range,
                color: r.updateTextStyle.textStyle.foregroundColor.color.rgbColor,
            }));
        expect(colorRanges).toEqual(expected);
    });

    // --- PR #30: horizontal rule border matches Google's native line ---
    // Guards the visual constant (#878787 / rgb 135/255 ≈ 0.5294, 1pt) so a
    // later formatter refactor can't silently revert it back to the lighter
    // 0.75 grey. See finalizeFormatting() in markdownToDocs.js.
    it.each([undefined, 'tab-7'])('styles horizontal rules with the native rule color and 1pt width (tabId %p)', (tabId) => {
        const { requests } = convertMarkdownToRequests('Above\n\n---\n\nBelow', 1, tabId);
        const hrRequest = requests.find(r =>
            r.updateParagraphStyle?.fields === 'borderBottom' &&
            r.updateParagraphStyle?.paragraphStyle?.borderBottom
        );
        expect(hrRequest).toBeDefined();
        const border = hrRequest.updateParagraphStyle.paragraphStyle.borderBottom;
        expect(border.color.color.rgbColor).toEqual({
            red: 0.5294117647, green: 0.5294117647, blue: 0.5294117647,
        });
        expect(border.width).toEqual({ magnitude: 1, unit: 'PT' });
        expect(border.dashStyle).toBe('SOLID');
        expect(hrRequest.updateParagraphStyle.range.tabId).toBe(tabId);
    });
});

// ---------------------------------------------------------------------------
// formatInsertResult
// ---------------------------------------------------------------------------
describe('formatInsertResult', () => {
    it('puts content-drop warnings before the success summary', () => {
        const output = formatInsertResult({
            warnings: ['Dropped image "diagram" (https://example.com/image.png).'],
            totalElapsedMs: 1,
            parseElapsedMs: 1,
            totalRequests: 0,
            requestsByType: {},
            batchUpdate: { totalApiCalls: 0, totalElapsedMs: 0 },
        });
        expect(output).toMatch(/^WARNINGS \(content dropped\):/);
        expect(output).toContain('Dropped image "diagram"');
    });

    const result = (totalElapsedMs, totalRequests, requestsByType, [deleteCount, insertCount, formatCount]) => ({
        totalElapsedMs,
        parseElapsedMs: 5,
        totalRequests,
        requestsByType,
        batchUpdate: {
            totalApiCalls: 2,
            totalElapsedMs: totalElapsedMs - 10,
            phases: {
                delete: { requests: deleteCount, apiCalls: deleteCount ? 1 : 0, elapsedMs: deleteCount ? 30 : 0 },
                insert: { requests: insertCount, apiCalls: 1, elapsedMs: 80 },
                format: { requests: formatCount, apiCalls: formatCount ? 1 : 0, elapsedMs: formatCount ? 60 : 0 },
            },
        },
    });

    it('formats a complete result', () => {
        const output = formatInsertResult(result(150, 10, { insertText: 5, updateTextStyle: 3, updateParagraphStyle: 2 }, [0, 5, 5]));
        expect(output).toContain('150ms');
        expect(output).toContain('10 total');
        expect(output).toContain('5 insertText');
        expect(output).toContain('Insert phase');
        expect(output).toContain('Format phase');
        // Delete phase should not appear (0 requests)
        expect(output).not.toContain('Delete phase');
    });

    it('shows delete phase when present', () => {
        const output = formatInsertResult(result(100, 3, { deleteContentRange: 1, insertText: 2 }, [1, 2, 0]));
        expect(output).toContain('Delete phase');
    });
});
