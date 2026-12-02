// Round-trip safety for the Docs <-> markdown converter (issues #118, #123).
//
// The property under test: what docsJsonToMarkdown emits must be valid input to
// convertMarkdownToRequests. Both bugs were the same shape — a read-then-write
// with ZERO edits corrupted the document, because the exporter emitted markdown
// the importer parses as something else:
//
//   #118  a styled run whose range includes trailing whitespace exported as
//         `**text **`, which CommonMark does not read as emphasis, so the
//         delimiters landed in the document as literal characters and the bold
//         was lost.
//   #123  a header paragraph directly after a list item exported with no blank
//         line, which CommonMark reads as a lazy continuation of that item, so
//         the header was merged into the last bullet.
//
// Asserting on the markdown string is what made #118 invisible in the first
// place: the corrupted document and the correct one export to identical
// markdown. So both sides are projected to the same structural shape instead —
// flat text, character-style spans, and which paragraphs are headings/bullets —
// and those are compared.
import { readFileSync } from 'node:fs';
import { describe, it, expect } from '@jest/globals';
import { docsJsonToMarkdown } from '../dist/markdown-transformer/docsToMarkdown.js';
import { convertMarkdownToRequests } from '../dist/markdown-transformer/markdownToDocs.js';

const STYLE_KEYS = ['bold', 'italic', 'strikethrough'];

/** Maximal runs of consecutive characters carrying `key`, as [start, end) offsets. */
function spansOf(flags, key, text) {
    const spans = [];
    let open = null;
    for (let i = 0; i <= flags.length; i += 1) {
        // A newline is a paragraph mark, never emphasizable content: the
        // importer cannot style one and the exporter never wraps one.
        const on = i < flags.length && flags[i][key] === true && text[i] !== '\n';
        if (on && open === null) open = i;
        if (!on && open !== null) {
            spans.push([open, i]);
            open = null;
        }
    }
    return spans;
}

/** Paragraph boundaries of a flat text, as [start, end) offsets excluding the newline. */
function paragraphsOf(text) {
    const bounds = [];
    let start = 0;
    for (let i = 0; i < text.length; i += 1) {
        if (text[i] === '\n') {
            bounds.push([start, i]);
            start = i + 1;
        }
    }
    if (start < text.length) bounds.push([start, text.length]);
    return bounds;
}

const overlaps = (a, b) => a[0] < b[1] && b[0] < a[1];

/** Trim whitespace off both ends of a span. The #118 normalization is exactly this. */
function trimSpan(text, [start, end]) {
    let s = start;
    let e = end;
    while (s < e && /\s/.test(text[s])) s += 1;
    while (e > s && /\s/.test(text[e - 1])) e -= 1;
    return [s, e];
}

/** Structural projection of a Docs JSON body. */
function projectDoc(docData) {
    let text = '';
    const flags = [];
    const headings = [];
    const bullets = [];
    for (const element of docData.body.content) {
        const paragraph = element.paragraph;
        if (!paragraph) continue;
        const paragraphStart = text.length;
        for (const pe of paragraph.elements ?? []) {
            const content = pe.textRun?.content ?? '';
            const style = pe.textRun?.textStyle ?? {};
            for (const character of content) {
                text += character;
                flags.push(Object.fromEntries(STYLE_KEYS.map((k) => [k, style[k] === true])));
            }
        }
        const paragraphEnd = text.endsWith('\n') ? text.length - 1 : text.length;
        const bounds = [paragraphStart, paragraphEnd];
        if (paragraph.paragraphStyle?.namedStyleType?.startsWith('HEADING_')) headings.push(bounds);
        if (paragraph.bullet) bullets.push(bounds);
    }
    return {
        text,
        spans: Object.fromEntries(STYLE_KEYS.map((key) => [
            key,
            spansOf(flags, key, text).map((span) => trimSpan(text, span)),
        ])),
        headings,
        bullets,
    };
}

/**
 * The same projection, rebuilt by applying the importer's requests. The importer
 * emits inserts first, in document order and at final absolute indices, then
 * formatting over those indices — so replaying is a concatenation plus range
 * marking. Doc indices are 1-based and text offsets are 0-based, hence the -1.
 */
function projectRequests(requests) {
    let text = '';
    for (const request of requests) {
        if (request.insertText) text += request.insertText.text;
    }
    const flags = Array.from({ length: text.length }, () => (
        Object.fromEntries(STYLE_KEYS.map((k) => [k, false]))
    ));
    const bulletRanges = [];
    for (const request of requests) {
        const style = request.updateTextStyle;
        if (style) {
            for (let i = style.range.startIndex - 1; i < style.range.endIndex - 1; i += 1) {
                for (const key of STYLE_KEYS) {
                    if (style.textStyle[key] === true) flags[i][key] = true;
                }
            }
        }
        if (request.createParagraphBullets) {
            const { startIndex, endIndex } = request.createParagraphBullets.range;
            bulletRanges.push([startIndex - 1, endIndex - 1]);
        }
    }
    const headingRanges = requests
        .filter((r) => r.updateParagraphStyle?.paragraphStyle?.namedStyleType?.startsWith('HEADING_'))
        .map((r) => [r.updateParagraphStyle.range.startIndex - 1, r.updateParagraphStyle.range.endIndex - 1]);
    const paragraphs = paragraphsOf(text);
    return {
        text,
        spans: Object.fromEntries(STYLE_KEYS.map((key) => [key, spansOf(flags, key, text)])),
        headings: paragraphs.filter((p) => headingRanges.some((r) => overlaps(p, r))),
        bullets: paragraphs.filter((p) => bulletRanges.some((r) => overlaps(p, r))),
    };
}

function expectRoundTripStable(docData) {
    const markdown = docsJsonToMarkdown(docData);
    const { requests, warnings } = convertMarkdownToRequests(markdown, 1);
    expect(warnings).toEqual([]);
    const source = projectDoc(docData);
    const imported = projectRequests(requests);
    // No emphasis delimiter or list marker survived as literal document text.
    expect(imported.text).not.toMatch(/\*\*|~~|^\s*[-*] /m);
    expect(imported.text).toBe(source.text);
    for (const key of STYLE_KEYS) {
        expect({ [key]: imported.spans[key] }).toEqual({ [key]: source.spans[key] });
    }
    expect(imported.headings).toEqual(source.headings);
    expect(imported.bullets).toEqual(source.bullets);
    return markdown;
}

const run = (content, textStyle) => ({ textRun: { content, ...(textStyle ? { textStyle } : {}) } });
const para = (elements, extra = {}) => ({ paragraph: { elements, ...extra } });
const BULLETS = { L1: { listProperties: { nestingLevels: [{ glyphSymbol: '●' }] } } };
const NUMBERS = { L1: { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }] } } };

describe('markdown export round-trips through the importer', () => {
    it('survives a bold run whose range includes the trailing space (#118)', () => {
        const markdown = expectRoundTripStable({
            body: {
                content: [
                    para([
                        run('Owner: Andres. ', { bold: true }),
                        run('The kickoff is Monday.\n'),
                    ]),
                ],
            },
        });
        // The normalization itself: the space moved out from between the text
        // and its closing delimiter, where CommonMark refuses to read one.
        expect(markdown).toBe('**Owner: Andres.** The kickoff is Monday.');
        expect(markdown).not.toContain('. **');
    });

    it('survives italic and strikethrough runs with edge whitespace (#118)', () => {
        const markdown = expectRoundTripStable({
            body: {
                content: [
                    para([run('draft note ', { italic: true }), run('follows.\n')]),
                    para([run('dropped text ', { strikethrough: true }), run('stays.\n')]),
                    para([run('leading'), run(' emphasised', { bold: true }), run(' tail.\n')]),
                ],
            },
        });
        expect(markdown).toContain('*draft note* follows.');
        expect(markdown).toContain('~~dropped text~~ stays.');
        expect(markdown).toContain('leading **emphasised** tail.');
    });

    it('emits no delimiters for a run that is nothing but whitespace (#118)', () => {
        const markdown = docsJsonToMarkdown({
            body: { content: [para([run('before'), run(' ', { bold: true }), run('after\n')])] },
        });
        expect(markdown).toBe('before after');
    });

    it('survives a bold-text header immediately following a bulleted list (#123)', () => {
        const markdown = expectRoundTripStable({
            body: {
                content: [
                    para([run('We hand you your sticker sheet at setup.\n')], { bullet: { listId: 'L1', nestingLevel: 0 } }),
                    para([run('Nobody misses you.\n')], { bullet: { listId: 'L1', nestingLevel: 0 } }),
                    para([run('Free Social Media Content\n', { bold: true })]),
                    para([run('Body copy under the header.\n')]),
                ],
            },
            lists: BULLETS,
        });
        // A blank line, not a bare newline: without it CommonMark reads the
        // header as a lazy continuation of the last bullet and merges them.
        expect(markdown).toContain('misses you.\n\n**Free Social Media Content**');
        expect(markdown).not.toMatch(/misses you\.\n\*\*/);
    });

    it('survives a real heading immediately following a numbered list (#123)', () => {
        const markdown = expectRoundTripStable({
            body: {
                content: [
                    para([run('First step.\n')], { bullet: { listId: 'L1', nestingLevel: 0 } }),
                    para([run('Second step.\n')], { bullet: { listId: 'L1', nestingLevel: 0 } }),
                    para([run('Risks\n')], { paragraphStyle: { namedStyleType: 'HEADING_2' } }),
                    para([run('None at all.\n')]),
                ],
            },
            lists: NUMBERS,
        });
        expect(markdown).toContain('2. Second step.\n\n## Risks');
    });

    it.each(['https://example.test/?q=50%25', 'tel:+18005551234', 'mailto:a@example.com?body=hello%0Aworld'])('retains valid URL %s', (url) => {
        const { requests, warnings } = convertMarkdownToRequests(`[link](${url})`, 1);
        expect(warnings).toEqual([]);
        expect(requests.flatMap(r => r.updateTextStyle?.textStyle?.link?.url ?? [])).toEqual([url]);
    });

    it.each(['commonmark', 'preserve'])('keeps repeated and edge soft returns in one paragraph in %s', (lineBreakMode) => {
        for (const value of ['\v', '\v\v', 'a\vb', 'a\v\vb', '\va', 'a\v', '\va\v\vb\v']) {
            const markdown = docsJsonToMarkdown({body: {content: [para([run(value + '\n')])]}});
            const {requests} = convertMarkdownToRequests(markdown, 1, undefined, {lineBreakMode});
            expect(requests.map(r => r.insertText?.text ?? '').join('')).toBe(value + '\n');
        }
    });

    it.each(['commonmark', 'preserve'])('preserves a soft return inside a table cell in %s', (lineBreakMode) => {
        const cell = value => ({content: [para([run(value + '\n')])]});
        const tableRows = [{tableCells: [cell('A'), cell('B')]}, {tableCells: [cell('first\u000bsecond'), cell('other')]}];
        const markdown = docsJsonToMarkdown({body: {content: [{table: {rows: 2, columns: 2, tableRows}}]}});
        expect(markdown).toContain('first<br>second');
        const {requests} = convertMarkdownToRequests(markdown, 1, undefined, {lineBreakMode});
        expect(requests.some(r => r.insertText?.text === 'first\u000bsecond')).toBe(true);
    });

    it.each(['commonmark', 'preserve'])('preserves heading and monospace soft returns in %s', (lineBreakMode) => {
        for (const paragraph of [
            para([run('first\u000bsecond\n')], { paragraphStyle: { namedStyleType: 'HEADING_1' } }),
            para([run('first\u000bsecond\n', { weightedFontFamily: { fontFamily: 'Courier New' } })]),
        ]) {
            const markdown = docsJsonToMarkdown({body: {content: [paragraph]}});
            const { requests } = convertMarkdownToRequests(markdown, 1, undefined, {lineBreakMode});
            expect(requests.map(r => r.insertText?.text ?? '').join('')).toContain('first\u000bsecond');
        }
    });

    it('reports dropped comments and placeholder links, retaining legitimate encoded links', () => {
        const source = '<!-- draft note -->\n\n[signup](%%SIGNUP%%) [good](https://example.test/a%20b)';
        const { requests, warnings } = convertMarkdownToRequests(source, 1);
        expect(warnings.join('\n')).toMatch(/draft note/);
        expect(warnings.join('\n')).toMatch(/SIGNUP/);
        const links = requests.flatMap((r) => r.updateTextStyle?.textStyle?.link?.url ?? []);
        expect(links).toEqual(['https://example.test/a%20b']);
        expect(requests.some((r) => r.insertText?.text.includes('signup'))).toBe(true);
    });

    it('round-trips a Docs soft return through an explicit Markdown hard break in either mode', () => {
        const markdown = docsJsonToMarkdown({ body: { content: [para([run('first\u000bsecond\n')])] } });
        expect(markdown).toBe('first  \nsecond');
        for (const lineBreakMode of ['preserve', 'commonmark']) {
            const { requests } = convertMarkdownToRequests(markdown, 1, undefined, { lineBreakMode });
            expect(requests.map((r) => r.insertText?.text ?? '').join('')).toContain('first\u000bsecond');
        }
    });

    it('round-trips repeated ordered parents with bullet children through the submitted batches (#185)', async () => {
        const { insertMarkdown } = await import('../dist/markdown-transformer/index.js');
        let body = '';
        const assignments = new Map();
        const lists = {};
        const docs = { documents: {
            get: async () => ({ data: {} }),
            batchUpdate: async ({ requestBody }) => {
                for (const { insertText, createParagraphBullets } of requestBody.requests) {
                    if (insertText) {
                        const at = insertText.location.index - 1;
                        body = body.slice(0, at) + insertText.text + body.slice(at);
                    }
                    if (!createParagraphBullets) continue;
                    const { range, bulletPreset } = createParagraphBullets;
                    const listId = String(Object.keys(lists).length + 1);
                    const glyph = bulletPreset.startsWith('NUMBERED') ? { glyphType: 'DECIMAL' } : { glyphSymbol: '*' };
                    lists[listId] = { listProperties: { nestingLevels: [glyph, glyph] } };
                    let start = 1;
                    body = body.split('\n').map((line, index) => {
                        const end = start + line.length;
                        const selected = start < range.endIndex && end >= range.startIndex;
                        start = end + 1;
                        if (!selected) return line;
                        const nestingLevel = line.match(/^\t*/)[0].length;
                        assignments.set(index, { listId, nestingLevel });
                        return line.slice(nestingLevel);
                    }).join('\n');
                }
                return { data: {} };
            },
        } };
        const markdown = Array.from({ length: 7 }, (_, i) => `${i + 1}. Question ${i + 1}\n   - Probe ${i + 1}`).join('\n');
        for (const source of [markdown, '- Parent\n  1. First\n  2. Second']) {
        body = '';
        assignments.clear();
        await insertMarkdown(docs, 'mixed-list', source);
        const content = body.trimEnd().split('\n').map((line, i) =>
            para([run(line + '\n')], { bullet: assignments.get(i) }));
        expect(docsJsonToMarkdown({ body: { content }, lists })).toBe(source);
        }
    });

    it('detaches mixed-preset children from their shared list before changing their glyph (#185, #217)', () => {
        // Reduced real Docs response after the old writer restyled the entire
        // list. The reader correctly rendered the stored parent glyphs.
        const captured = JSON.parse(readFileSync(new URL('./fixtures/mixed-list-before-detach.json', import.meta.url), 'utf8'));
        expect(docsJsonToMarkdown(captured)).toBe('- Question 1\n  - Probe 1\n- Question 2\n  - Probe 2');
        const markdown = '1. Question 1\n   - Probe 1\n2. Question 2\n   - Probe 2';
        const { requests } = convertMarkdownToRequests(markdown, 1, 'tab');
        const presets = requests.filter(r => r.createParagraphBullets);
        expect(presets.map(r => r.createParagraphBullets.bulletPreset)).toEqual([
            'NUMBERED_DECIMAL_ALPHA_ROMAN', 'BULLET_DISC_CIRCLE_SQUARE', 'BULLET_DISC_CIRCLE_SQUARE',
        ]);
        for (const child of presets.slice(1)) {
            const { startIndex, endIndex } = child.createParagraphBullets.range;
            const index = requests.indexOf(child);
            // Detach just the child, then restore the one tab Docs consumed.
            expect(requests.slice(index - 3, index)).toEqual([
                { deleteParagraphBullets: { range: { startIndex, endIndex: endIndex - 1, tabId: 'tab' } } },
                { updateParagraphStyle: { range: { startIndex, endIndex: endIndex - 1, tabId: 'tab' }, paragraphStyle: {}, fields: 'indentStart,indentFirstLine' } },
                { insertText: { location: { index: startIndex, tabId: 'tab' }, text: '\t' } },
            ]);
        }
    });

    const mixedSamples = JSON.parse(readFileSync(new URL('./fixtures/mixed-list-after-detach.json', import.meta.url), 'utf8'));
    it.each(mixedSamples)('reads back the native mixed list $markdown', ({markdown, doc}) => {
        // Docs exports checkbox children as ordinary Markdown bullet items.
        expect(docsJsonToMarkdown(doc)).toBe(markdown.replace('[ ] ', ''));
        const { requests } = convertMarkdownToRequests(markdown, 1);
        const presets = requests.flatMap(r => r.createParagraphBullets?.bulletPreset ?? []);
        const expectedChild = markdown.includes('[ ]') ? 'BULLET_CHECKBOX'
            : markdown.startsWith('-') ? 'NUMBERED_DECIMAL_ALPHA_ROMAN' : 'BULLET_DISC_CIRCLE_SQUARE';
        expect(presets.at(-1)).toBe(expectedChild);
        const styles = doc.body.content.map(e => e.paragraph.paragraphStyle);
        expect(styles.map(s => [s.indentStart.magnitude, s.indentFirstLine.magnitude]))
            .toEqual([[36, 18], [72, 54], [108, 90]].slice(0, styles.length));
    });

    it('creates an ordered parent before its nested bullet child (#106)', () => {
        const doc = {
            body: {
                content: [
                    para([run('Plan the room\n')], { bullet: { listId: 'L1', nestingLevel: 0 } }),
                    para([run('Follow up on the table count and space capacity.\n')], { bullet: { listId: 'L1', nestingLevel: 1 } }),
                ],
            },
            lists: {
                L1: {
                    listProperties: {
                        nestingLevels: [{ glyphType: 'DECIMAL' }, { glyphSymbol: 'â—' }],
                    },
                },
            },
        };
        const markdown = docsJsonToMarkdown(doc);
        expect(markdown).toMatch(/^1\. Plan the room\n\s+[-*+] Follow up on the table count and space capacity\.$/);

        const { requests, warnings } = convertMarkdownToRequests(markdown, 1);
        expect(warnings).toEqual([]);
        const bulletRequests = requests.filter((request) => request.createParagraphBullets);
        expect(bulletRequests).toHaveLength(2);
        // Parent first is required by the real Docs API: only then does its
        // child range's leading tab become a nesting instruction rather than
        // a tab Docs removes from a new top-level list.
        expect(bulletRequests.map((request) => request.createParagraphBullets.bulletPreset)).toEqual([
            'NUMBERED_DECIMAL_ALPHA_ROMAN',
            'BULLET_DISC_CIRCLE_SQUARE',
        ]);
        expect(requests.some((request) => request.insertText?.text === '\t')).toBe(true);

        const indentOnlyMarkdown = docsJsonToMarkdown({
            body: {
                content: [
                    para([run('Plan the room\n')], {
                        paragraphStyle: { indentStart: { magnitude: 36, unit: 'PT' } },
                        bullet: { listId: 'parent-list' },
                    }),
                    para([run('Follow up on the table count and space capacity.\n')], {
                        paragraphStyle: { indentStart: { magnitude: 72, unit: 'PT' } },
                        bullet: { listId: 'child-list' },
                    }),
                ],
            },
            lists: {
                'parent-list': { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }] } },
                'child-list': { listProperties: { nestingLevels: [{ glyphSymbol: '•' }] } },
            },
        });
        expect(indentOnlyMarkdown).toBe(
            '1. Plan the room\n' +
            '   - Follow up on the table count and space capacity.'
        );
    });

    it('survives both defects in one document (a styled label inside a list, then a header)', () => {
        expectRoundTripStable({
            body: {
                content: [
                    para([run('Plan\n')], { paragraphStyle: { namedStyleType: 'HEADING_1' } }),
                    para([run('Owner: Andres. ', { bold: true }), run('Ships Monday.\n')], { bullet: { listId: 'L1', nestingLevel: 0 } }),
                    para([run('Reviewer: Sam. ', { bold: true }), run('Reads Tuesday.\n')], { bullet: { listId: 'L1', nestingLevel: 0 } }),
                    para([run('Free Social Media Content\n', { bold: true })]),
                    para([run('Body copy.\n')]),
                ],
            },
            lists: BULLETS,
        });
    });
});

// ---------------------------------------------------------------------------
// The explicit-default-black sentinel (#14 fallout, found by the live agent loop)
// ---------------------------------------------------------------------------
//
// Issue #14 requires every run this server writes to carry an explicit
// foregroundColor. Google's Color endpoint drops an all-zero RGB value, so
// `getDefaultTextColor` falls back to the nearest representable explicit black,
// (0, 0, 1/255) => `#000001`. That lands on every run of every document created
// from markdown.
//
// Echoing it back made read-back verification impossible: a document created
// from `## Next steps` read back as
// `## <span style="color:#000001">Next steps</span>`. A live agent compared the
// read-back against its own source, concluded the write had eaten the heading,
// and burned three documents and seven calls chasing a data-loss bug that was
// not happening. No unit test covered it because none asserted on the exported
// string for a coloured run.
describe('rich markdown export and the default-black sentinel', () => {
    const SENTINEL = { color: { rgbColor: { red: 0, green: 0, blue: 1 / 255 } } };

    it('does not wrap runs carrying the #000001 default-black sentinel', () => {
        const markdown = docsJsonToMarkdown({
            body: {
                content: [
                    para([run('Next steps\n', { foregroundColor: SENTINEL })], {
                        paragraphStyle: { namedStyleType: 'HEADING_2' },
                    }),
                    para([run('Some body text.\n', { foregroundColor: SENTINEL })]),
                ],
            },
        }, { richMarkdown: true });

        expect(markdown).not.toContain('<span');
        expect(markdown).not.toContain('#000001');
        expect(markdown).toContain('## Next steps');
        expect(markdown).toContain('Some body text.');
    });

    it('still exports a colour the author actually chose', () => {
        const markdown = docsJsonToMarkdown({
            body: {
                content: [
                    para([run('danger\n', {
                        foregroundColor: { color: { rgbColor: { red: 1, green: 0, blue: 0 } } },
                    })]),
                ],
            },
        }, { richMarkdown: true });

        expect(markdown).toContain('color:#ff0000');
    });

    it('suppresses the sentinel without dropping other styling on the same run', () => {
        const markdown = docsJsonToMarkdown({
            body: {
                content: [
                    para([run('highlighted\n', {
                        foregroundColor: SENTINEL,
                        backgroundColor: { color: { rgbColor: { red: 1, green: 1, blue: 0 } } },
                    })]),
                ],
            },
        }, { richMarkdown: true });

        expect(markdown).toContain('background-color:#ffff00');
        expect(markdown).not.toContain('color:#000001');
    });
});
