import { describe, it, expect } from '@jest/globals';
import { checkMarkdownFidelity } from '../dist/markdown-transformer/docsToMarkdown.js';

const para = (elements) => ({ paragraph: { elements } });
const textRun = (content) => ({ textRun: { content } });

const image = (id = 'io1') => ({ inlineObjectElement: { inlineObjectId: id } });
const footnote = { footnoteReference: { footnoteId: 'fn1' } };
const nestedTable = (elements) => ({
    table: { tableRows: [{ tableCells: [{ content: [para(elements)] }] }] },
});

describe('checkMarkdownFidelity', () => {
    it.each([
        ['plain text', [para([textRun('Hello world\n')])]],
        ['a null body', null],
        ['an undefined body', undefined],
        ['an empty body', []],
        // Custom colors round-trip via rich-markdown spans.
        ['custom colors', [para([{ textRun: { content: 'red text\n', textStyle: { foregroundColor: { color: { rgbColor: { red: 1, green: 0, blue: 0 } } } } } }])]],
        // Non-default alignment round-trips via <p align> / table markers.
        ['non-default alignment', [{ paragraph: { paragraphStyle: { alignment: 'CENTER' }, elements: [textRun('centered\n')] } }]],
        // checkMarkdownFidelity is called with ONLY the body of the tab being
        // read/replaced, so a plain tab must not warn about another tab's image
        // (the image tab itself is the 'inline images' row below).
        ['a plain tab body next to an image tab (tab-scoped body)', [para([textRun('plain tab 2 content\n')])]],
        // The detector only receives body content. Even for a document that has
        // headers and footers, scanning its (clean) body yields no warning,
        // proving we never emit the inaccurate "headers will be removed".
        ['a clean body of a document with headers/footers', [para([textRun('body only\n')])]],
    ])('returns no warnings for %s', (_label, body) => {
        expect(checkMarkdownFidelity(body)).toEqual([]);
    });

    // String expectations must appear as a whole warning; regex expectations
    // must match the first warning.
    it.each([
        ['inline images embedded in the body', [para([textRun('before '), image(), textRun(' after\n')])], '1 image(s) — will be removed'],
        ['multiple images including positioned (floating) ones', [
            para([image(), textRun('x\n')]),
            { paragraph: { positionedObjectIds: ['po1', 'po2'], elements: [textRun('y\n')] } },
        ], '3 image(s) — will be removed'],
        ['footnote references that live in the body', [para([textRun('claim'), footnote, textRun('\n')])], '1 footnote(s) — will be removed'],
        ['a nested image inside a table cell', [nestedTable([image(), textRun('\n')])], '1 image(s) — will be removed'],
        ['a nested footnote inside a table cell', [nestedTable([textRun('claim'), footnote, textRun('\n')])], '1 footnote(s) — will be removed'],
        ['a generated table of contents', [
            para([textRun('Contents\n')]),
            { tableOfContents: { content: [para([textRun('Chapter 1\n')])] } },
            para([textRun('Chapter 1\n')]),
        ], /^1 table\(s\) of contents — will be removed/],
        ['each table of contents separately', [
            { tableOfContents: { content: [] } },
            para([textRun('body\n')]),
            { tableOfContents: { content: [] } },
        ], /^2 table\(s\) of contents/],
    ])('reports %s', (_label, body, expected) => {
        const warnings = checkMarkdownFidelity(body);
        if (typeof expected === 'string') expect(warnings).toContain(expected);
        else expect(warnings[0]).toMatch(expected);
    });

    it.each([
        ['autoText', [para([textRun('page '), { autoText: { type: 'PAGE_NUMBER' } }, textRun('\n')])]],
        ['pageBreak', [para([{ pageBreak: {} }])]],
        ['columnBreak', [para([{ columnBreak: {} }])]],
        ['horizontalRule', [para([{ horizontalRule: {} }])]],
        ['equation', [para([{ equation: {} }])]],
        ['person', [para([{ person: { personId: 'p1', personProperties: { email: 'a@example.com' } } }])]],
        ['richLink', [para([{ richLink: { richLinkId: 'rl1' } }])]],
        ['dateElement', [para([{ dateElement: { displayText: '2026-07-24' } }])]],
        // An unhandled variant nested inside a table cell.
        ['horizontalRule', [nestedTable([textRun('note: '), { horizontalRule: {} }])]],
    ])('warns about unsupported %s elements (%#)', (type, body) => {
        expect(checkMarkdownFidelity(body).some((warning) => warning.includes(type))).toBe(true);
    });

    it('groups multiple unhandled variants into one warning rather than one line per element', () => {
        const body = [
            para([{ pageBreak: {} }]),
            para([{ pageBreak: {} }]),
            para([{ equation: {} }]),
        ];
        const warnings = checkMarkdownFidelity(body);
        const unhandledWarnings = warnings.filter(
            (w) => w.includes('pageBreak') || w.includes('equation')
        );
        // Both variant types are reported, but folded into a single warning
        // string rather than emitted once per element.
        expect(unhandledWarnings).toHaveLength(1);
        expect(unhandledWarnings[0]).toContain('2 pageBreak');
        expect(unhandledWarnings[0]).toContain('1 equation');
    });

    it('does NOT warn about textRun, images, footnotes, or table-of-contents as "unhandled" (no false positives from the deny-by-default check)', () => {
        const body = [
            para([textRun('plain text\n')]),
            para([image(), textRun('\n')]),
            para([textRun('claim'), footnote, textRun('\n')]),
            { tableOfContents: { content: [] } },
        ];
        const warnings = checkMarkdownFidelity(body);
        expect(warnings.some((w) => w.includes('unsupported content type'))).toBe(false);
    });
});
