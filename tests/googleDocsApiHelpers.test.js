// Tests for pure/sync functions exported from dist/googleDocsApiHelpers.js
import { describe, it, expect } from '@jest/globals';
import {
    findTabById,
    getAllTabs,
    getTabTextLength,
    buildUpdateTextStyleRequest,
    buildUpdateParagraphStyleRequest,
    getDefaultTextColor,
    buildDefaultColorStyleRequest,
} from '../dist/googleDocsApiHelpers.js';

// ---------------------------------------------------------------------------
// getDefaultTextColor / buildDefaultColorStyleRequest (issue #14)
// ---------------------------------------------------------------------------
describe('getDefaultTextColor', () => {
    const docsWithStyles = (styles) => ({ documents: { get: async () => ({ data: { namedStyles: { styles } } }) } });
    const normalText = (color) => ({ namedStyleType: 'NORMAL_TEXT', textStyle: { foregroundColor: { color } } });
    const EXPLICIT_BLACK = { red: 0, green: 0, blue: 1 / 255 };

    it.each([
        ['the rgb color of the NORMAL_TEXT named style', [{ namedStyleType: 'TITLE' }, normalText({ rgbColor: { red: 0.2, green: 0.3, blue: 0.4 } })],
            { red: 0.2, green: 0.3, blue: 0.4 }],
        ['a representable explicit black when NORMAL_TEXT uses a theme color', [normalText({ themeColor: 'TEXT1' })], EXPLICIT_BLACK],
        ['a representable explicit black when NORMAL_TEXT is absent', [], EXPLICIT_BLACK],
    ])('returns %s', async (_label, styles, color) => {
        expect(await getDefaultTextColor(docsWithStyles(styles), 'doc-1')).toEqual({ color, error: null });
    });

    it('does not throw on fetch failure — returns the error for the caller to log', async () => {
        const boom = new Error('network exploded');
        const docs = { documents: { get: async () => { throw boom; } } };
        const result = await getDefaultTextColor(docs, 'doc-1');
        expect(result.color).toBeNull();
        expect(result.error).toBe(boom);
    });
});

describe('buildDefaultColorStyleRequest', () => {
    const rgb = { red: 1, green: 0, blue: 0 };

    it.each([
        [undefined, { startIndex: 5, endIndex: 10 }],
        ['tab-1', { startIndex: 5, endIndex: 10, tabId: 'tab-1' }],
    ])('builds an updateTextStyle request painting the range with the given color (tabId %p)', (tabId, range) => {
        expect(buildDefaultColorStyleRequest(5, 10, rgb, tabId)).toEqual({
            updateTextStyle: {
                range,
                textStyle: { foregroundColor: { color: { rgbColor: rgb } } },
                fields: 'foregroundColor',
            },
        });
    });

    it.each([
        ['color is null', 5, 10, null],
        ['the range is empty (endIndex == startIndex)', 5, 5, rgb],
        ['the range is backwards (endIndex < startIndex)', 10, 5, rgb],
    ])('returns null when %s', (_label, start, end, color) => {
        expect(buildDefaultColorStyleRequest(start, end, color)).toBeNull();
    });
});

// ---------------------------------------------------------------------------
// findTabById / getAllTabs
// ---------------------------------------------------------------------------
const tab = (tabId, childTabs = [], extra = {}) => ({ tabProperties: { tabId, ...extra }, childTabs });

describe('findTabById', () => {
    const docTab = (tabId, title, childTabs) => ({ ...tab(tabId, childTabs, { title }), documentTab: { body: { content: [] } } });
    const docWithTabs = {
        tabs: [docTab('tab-1', 'Tab One', [docTab('tab-1a', 'Child Tab')]), docTab('tab-2', 'Tab Two')],
    };

    it.each([
        ['a top-level tab', 'tab-1', 'Tab One'],
        ['a nested child tab', 'tab-1a', 'Child Tab'],
    ])('finds %s by ID', (_label, tabId, title) => {
        const found = findTabById(docWithTabs, tabId);
        expect(found.tabProperties).toEqual({ tabId, title });
    });

    it.each([
        ['a non-existent tab ID', docWithTabs, 'non-existent'],
        ['a doc with no tabs key', {}, 'tab-1'],
        ['a doc with an empty tab list', { tabs: [] }, 'tab-1'],
    ])('returns null for %s', (_label, doc, tabId) => {
        expect(findTabById(doc, tabId)).toBeNull();
    });
});

describe('getAllTabs', () => {
    it('returns flat list of all tabs with level info', () => {
        const allTabs = getAllTabs({ tabs: [tab('a', [tab('a1', [tab('a1i')])]), tab('b')] });
        expect(allTabs.map((t) => [t.tabProperties.tabId, t.level])).toEqual([['a', 0], ['a1', 1], ['a1i', 2], ['b', 0]]);
    });

    it.each([[{}], [{ tabs: [] }]])('returns empty array for doc with no tabs (%j)', (doc) => {
        expect(getAllTabs(doc)).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// getTabTextLength
// ---------------------------------------------------------------------------
describe('getTabTextLength', () => {
    const paragraph = (...texts) => ({ paragraph: { elements: texts.map((content) => ({ textRun: { content } })) } });

    it.each([
        ['text in paragraphs', { body: { content: [paragraph('Hello ', 'World')] } }, 11],
        // "Cell A" + "Cell B"
        ['text inside tables', { body: { content: [{ table: { tableRows: [{
            tableCells: [{ content: [paragraph('Cell A')] }, { content: [paragraph('Cell B')] }],
        }] } }] } }, 12],
        ['a null document tab', null, 0],
        ['an empty document tab', {}, 0],
        ['a body without content', { body: {} }, 0],
        ['an empty body', { body: { content: [] } }, 0],
    ])('counts %s', (_label, documentTab, expected) => {
        expect(getTabTextLength(documentTab)).toBe(expected);
    });
});

// ---------------------------------------------------------------------------
// buildUpdateTextStyleRequest / buildUpdateParagraphStyleRequest
// ---------------------------------------------------------------------------
/** The whole { request, fields } result a style builder returns for `style` over 1-10. */
const styleResult = (kind, styleKey, style, tabId) => ({
    request: {
        [kind]: {
            range: { startIndex: 1, endIndex: 10, ...(tabId ? { tabId } : {}) },
            [styleKey]: style,
            fields: Object.keys(style).join(','),
        },
    },
    fields: Object.keys(style),
});

describe('buildUpdateTextStyleRequest', () => {
    it.each([
        ['bold', { bold: true }, undefined, { bold: true }],
        ['multiple style fields', { bold: true, italic: true, fontSize: 14, fontFamily: 'Arial' }, undefined,
            { bold: true, italic: true, fontSize: { magnitude: 14, unit: 'PT' }, weightedFontFamily: { fontFamily: 'Arial' } }],
        ['foreground color from hex', { foregroundColor: '#FF0000' }, undefined, { foregroundColor: { color: { rgbColor: { red: 1, green: 0, blue: 0 } } } }],
        ['link URL', { linkUrl: 'https://example.com' }, undefined, { link: { url: 'https://example.com' } }],
        ['tabId in the range', { bold: true }, 'tab-42', { bold: true }],
    ])('builds %s', (_label, style, tabId, textStyle) => {
        expect(buildUpdateTextStyleRequest(1, 10, style, tabId)).toEqual(styleResult('updateTextStyle', 'textStyle', textStyle, tabId));
    });

    it('returns null when no styles are provided', () => {
        expect(buildUpdateTextStyleRequest(1, 10, {})).toBeNull();
    });

    it('throws on invalid hex color', () => {
        expect(() => buildUpdateTextStyleRequest(1, 10, { foregroundColor: 'not-hex' })).toThrow();
    });
});

describe('buildUpdateParagraphStyleRequest', () => {
    it.each([
        ['alignment', { alignment: 'CENTER' }, undefined, { alignment: 'CENTER' }],
        ['indentation with PT units', { indentStart: 36, indentEnd: 18 }, undefined,
            { indentStart: { magnitude: 36, unit: 'PT' }, indentEnd: { magnitude: 18, unit: 'PT' } }],
        ['spacing with PT units', { spaceAbove: 12, spaceBelow: 6 }, undefined,
            { spaceAbove: { magnitude: 12, unit: 'PT' }, spaceBelow: { magnitude: 6, unit: 'PT' } }],
        ['named style type', { namedStyleType: 'HEADING_1' }, undefined, { namedStyleType: 'HEADING_1' }],
        ['tabId in the range', { alignment: 'CENTER' }, 'tab-99', { alignment: 'CENTER' }],
    ])('builds %s', (_label, style, tabId, paragraphStyle) => {
        expect(buildUpdateParagraphStyleRequest(1, 10, style, tabId))
            .toEqual(styleResult('updateParagraphStyle', 'paragraphStyle', paragraphStyle, tabId));
    });

    it('returns null when no styles are provided', () => {
        expect(buildUpdateParagraphStyleRequest(1, 10, {})).toBeNull();
    });
});
