import { describe, it, expect } from '@jest/globals';
import { checkMarkdownFidelity } from '../dist/markdown-transformer/docsToMarkdown.js';

const para = (elements) => ({ paragraph: { elements } });
const textRun = (content) => ({ textRun: { content } });

describe('checkMarkdownFidelity', () => {
    it('returns no warnings for plain text', () => {
        const body = [para([textRun('Hello world\n')])];
        expect(checkMarkdownFidelity(body)).toEqual([]);
    });

    it('handles null/undefined body without throwing', () => {
        expect(checkMarkdownFidelity(null)).toEqual([]);
        expect(checkMarkdownFidelity(undefined)).toEqual([]);
        expect(checkMarkdownFidelity([])).toEqual([]);
    });

    it('reports inline images embedded in the body', () => {
        const body = [para([textRun('before '), { inlineObjectElement: { inlineObjectId: 'io1' } }, textRun(' after\n')])];
        const w = checkMarkdownFidelity(body);
        expect(w).toContain('1 image(s) — will be removed');
    });

    it('counts multiple images including positioned (floating) ones', () => {
        const body = [
            para([{ inlineObjectElement: { inlineObjectId: 'io1' } }, textRun('x\n')]),
            { paragraph: { positionedObjectIds: ['po1', 'po2'], elements: [textRun('y\n')] } },
        ];
        expect(checkMarkdownFidelity(body)).toContain('3 image(s) — will be removed');
    });

    it('reports footnote references that live in the body', () => {
        const body = [para([textRun('claim'), { footnoteReference: { footnoteId: 'fn1' } }, textRun('\n')])];
        expect(checkMarkdownFidelity(body)).toContain('1 footnote(s) — will be removed');
    });

    it('reports a generated table of contents', () => {
        const body = [
            para([textRun('Contents\n')]),
            { tableOfContents: { content: [para([textRun('Chapter 1\n')])] } },
            para([textRun('Chapter 1\n')]),
        ];
        expect(checkMarkdownFidelity(body)[0]).toMatch(/^1 table\(s\) of contents — will be removed/);
    });

    it('counts each table of contents separately', () => {
        const body = [
            { tableOfContents: { content: [] } },
            para([textRun('body\n')]),
            { tableOfContents: { content: [] } },
        ];
        expect(checkMarkdownFidelity(body)[0]).toMatch(/^2 table\(s\) of contents/);
    });

    it('does NOT flag custom colors — they round-trip via rich-markdown spans', () => {
        const body = [para([{ textRun: { content: 'red text\n', textStyle: { foregroundColor: { color: { rgbColor: { red: 1, green: 0, blue: 0 } } } } } }])];
        expect(checkMarkdownFidelity(body)).toEqual([]);
    });

    it('does NOT flag non-default alignment — it round-trips via <p align> / table markers', () => {
        const body = [{ paragraph: { paragraphStyle: { alignment: 'CENTER' }, elements: [textRun('centered\n')] } }];
        expect(checkMarkdownFidelity(body)).toEqual([]);
    });

    const nestedTable = (elements) => ({
        table: { tableRows: [{ tableCells: [{ content: [para(elements)] }] }] },
    });

    it.each([
        ['image', [{ inlineObjectElement: { inlineObjectId: 'io1' } }, textRun('\n')]],
        ['footnote', [textRun('claim'), { footnoteReference: { footnoteId: 'fn1' } }, textRun('\n')]],
    ])('finds a nested %s inside a table cell', (type, elements) => {
        expect(checkMarkdownFidelity([nestedTable(elements)])).toContain('1 ' + type + '(s) — will be removed');
    });

    it('does NOT over-report images from a different tab (tab-scoped body)', () => {
        // Simulate two tabs. checkMarkdownFidelity is called with ONLY the body
        // of the tab being read/replaced. Tab 2 has no image, so reading tab 2
        // must not warn about tab 1's image.
        const tab1Body = [para([{ inlineObjectElement: { inlineObjectId: 'io1' } }, textRun('\n')])];
        const tab2Body = [para([textRun('plain tab 2 content\n')])];
        expect(checkMarkdownFidelity(tab1Body)).toContain('1 image(s) — will be removed');
        expect(checkMarkdownFidelity(tab2Body)).toEqual([]);
    });

    it('does NOT report headers/footers — a body replacement never deletes them', () => {
        // The detector only receives body content. Even for a document that has
        // headers and footers, scanning its (clean) body yields no warning,
        // proving we never emit the inaccurate "headers will be removed".
        const cleanBody = [para([textRun('body only\n')])];
        expect(checkMarkdownFidelity(cleanBody)).toEqual([]);
    });

    it.each([
        ['autoText', [textRun('page '), { autoText: { type: 'PAGE_NUMBER' } }, textRun('\n')]],
        ['pageBreak', [{ pageBreak: {} }]],
        ['columnBreak', [{ columnBreak: {} }]],
        ['horizontalRule', [{ horizontalRule: {} }]],
        ['equation', [{ equation: {} }]],
        ['person', [{ person: { personId: 'p1', personProperties: { email: 'a@example.com' } } }]],
        ['richLink', [{ richLink: { richLinkId: 'rl1' } }]],
        ['dateElement', [{ dateElement: { displayText: '2026-07-24' } }]],
    ])('warns about unsupported %s elements', (type, elements) => {
        expect(checkMarkdownFidelity([para(elements)]).some((warning) => warning.includes(type))).toBe(true);
    });

    it('warns about an unhandled variant nested inside a table cell', () => {
        const warnings = checkMarkdownFidelity([nestedTable([textRun('note: '), { horizontalRule: {} }])]);
        expect(warnings.some((warning) => warning.includes('horizontalRule'))).toBe(true);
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
            para([{ inlineObjectElement: { inlineObjectId: 'io1' } }, textRun('\n')]),
            para([textRun('claim'), { footnoteReference: { footnoteId: 'fn1' } }, textRun('\n')]),
            { tableOfContents: { content: [] } },
        ];
        const warnings = checkMarkdownFidelity(body);
        expect(warnings.some((w) => w.includes('unsupported content type'))).toBe(false);
    });
});
