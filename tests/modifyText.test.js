// Tests for buildModifyTextRequests — the pure/sync request builder in modifyText.js.
// Every case compares the WHOLE request list, so a missing, extra or reordered
// request, a wrong range or a stray/missing tabId all fail.
import { describe, it, expect } from '@jest/globals';
import { buildModifyTextRequests, normalizeEscapes } from '../dist/tools/docs/modifyText.js';
import { stripMarkdownListMarkersForSearch } from '../dist/googleDocsApiHelpers.js';

// Expected-request builders. An omitted tabId stays undefined, which toEqual
// treats as absent, so rows without a tab also prove no tabId leaked in.
const del = (startIndex, endIndex, tabId) => ({ deleteContentRange: { range: { startIndex, endIndex, tabId } } });
const ins = (index, text, tabId) => ({ insertText: { location: { index, tabId }, text } });
const textStyle = (startIndex, endIndex, style, fields, tabId) =>
    ({ updateTextStyle: { range: { startIndex, endIndex, tabId }, textStyle: style, fields } });
const paint = (startIndex, endIndex, rgbColor, tabId) =>
    textStyle(startIndex, endIndex, { foregroundColor: { color: { rgbColor } } }, 'foregroundColor', tabId);
const paraStyle = (startIndex, endIndex, paragraphStyle, fields) =>
    ({ updateParagraphStyle: { range: { startIndex, endIndex }, paragraphStyle, fields } });
const bullets = (startIndex, endIndex, bulletPreset, tabId) =>
    ({ createParagraphBullets: { range: { startIndex, endIndex, tabId }, bulletPreset } });

const expectRequests = (_name, input, expected) => {
    expect(buildModifyTextRequests(input)).toEqual(expected);
};

describe('buildModifyTextRequests', () => {
    it.each([
        ['returns empty array when nothing specified', { startIndex: 1, endIndex: 10 }, []],
        ['generates delete + insert for text replacement',
            { startIndex: 5, endIndex: 10, text: 'Hello' }, [del(5, 10), ins(5, 'Hello')]],
        ['generates insert-only when endIndex is undefined',
            { startIndex: 5, text: 'New text' }, [ins(5, 'New text')]],
        ['generates text style request for style-only operation',
            { startIndex: 1, endIndex: 10, style: { bold: true } }, [textStyle(1, 10, { bold: true }, 'bold')]],
        ['generates paragraph style request',
            { startIndex: 1, endIndex: 20, paragraphStyle: { alignment: 'CENTER' } },
            [paraStyle(1, 20, { alignment: 'CENTER' }, 'alignment')]],
        // The format range covers the newly inserted text, not the deleted range.
        ['generates delete + insert + style for replacement with formatting',
            { startIndex: 5, endIndex: 10, text: 'Bold text', style: { bold: true } },
            [del(5, 10), ins(5, 'Bold text'), textStyle(5, 5 + 'Bold text'.length, { bold: true }, 'bold')]],
        ['generates insert + paragraph style for insertion with paragraph formatting',
            { startIndex: 1, text: 'Heading\n', paragraphStyle: { namedStyleType: 'HEADING_1' } },
            [ins(1, 'Heading\n'), paraStyle(1, 9, { namedStyleType: 'HEADING_1' }, 'namedStyleType')]],
        ['includes tabId in all requests',
            { startIndex: 5, endIndex: 10, text: 'Replaced', style: { italic: true }, tabId: 'my-tab' },
            [del(5, 10, 'my-tab'), ins(5, 'Replaced', 'my-tab'), textStyle(5, 13, { italic: true }, 'italic', 'my-tab')]],
        // Edge case: style provided but no text and no endIndex means the format
        // range is 5-5 (empty), so no format request.
        ['skips formatting when formatStart equals formatEnd (insert with no text)',
            { startIndex: 5, style: { bold: true } }, []],
        // Issue #13: an empty-string replacement is a delete, with no insertText.
        ['generates delete-only when text is empty string (delete operation)',
            { startIndex: 5, endIndex: 10, text: '' }, [del(5, 10)]],
        ['handles empty string replacement with tabId',
            { startIndex: 5, endIndex: 10, text: '', tabId: 'my-tab' }, [del(5, 10, 'my-tab')]],
        // Text '' with a style: there is no new text to format, so the style is
        // skipped (formatEnd = startIndex + 0 = startIndex).
        ['handles empty string replacement with formatting applied to remaining range',
            { startIndex: 5, endIndex: 10, text: '', style: { bold: true } }, [del(5, 10)]],
    ])('%s', expectRequests);
});

// --- Issue #14: explicit default text color on freshly inserted text ---
describe('buildModifyTextRequests — default text color (issue #14)', () => {
    const rgb = { red: 0.1, green: 0.2, blue: 0.3 };

    it.each([
        ['paints the newly inserted range with defaultColor right after insertText',
            { startIndex: 5, text: 'hi', defaultColor: rgb }, [ins(5, 'hi'), paint(5, 7, rgb)]],
        ['emits no color request when defaultColor is absent', { startIndex: 5, text: 'hi' }, [ins(5, 'hi')]],
        ['emits no color request for a style-only call (no new text)',
            { startIndex: 1, endIndex: 10, style: { bold: true }, defaultColor: rgb },
            [textStyle(1, 10, { bold: true }, 'bold')]],
        ['emits no color request for a delete-only call (empty string text)',
            { startIndex: 5, endIndex: 10, text: '', defaultColor: rgb }, [del(5, 10)]],
        // insertText, default-color paint, then the caller's style request last.
        ['caller-supplied foregroundColor still wins: its request is emitted after the default-color paint',
            { startIndex: 5, text: 'hi', style: { foregroundColor: '#ff0000' }, defaultColor: rgb },
            [ins(5, 'hi'), paint(5, 7, rgb), paint(5, 7, { red: 1, green: 0, blue: 0 })]],
        ['includes tabId on the default-color request when provided',
            { startIndex: 5, text: 'hi', tabId: 'tab-1', defaultColor: rgb },
            [ins(5, 'hi', 'tab-1'), paint(5, 7, rgb, 'tab-1')]],
        ['paints the replaced range too (delete + insert + default color)',
            { startIndex: 5, endIndex: 8, text: 'longer text', defaultColor: rgb },
            [del(5, 8), ins(5, 'longer text'), paint(5, 5 + 'longer text'.length, rgb)]],
    ])('%s', expectRequests);
});

// --- Issue #120: bulletPreset list control on paragraphStyle ---
describe('buildModifyTextRequests — bulletPreset (issue #120)', () => {
    const DISC = 'BULLET_DISC_CIRCLE_SQUARE';
    const NUMBERED = 'NUMBERED_DECIMAL_ALPHA_ROMAN';

    it.each([
        ['emits createParagraphBullets over the inserted range for a pure insertion (and only that)',
            { startIndex: 5, text: 'New item\n', paragraphStyle: { bulletPreset: DISC } },
            [ins(5, 'New item\n'), bullets(5, 5 + 'New item\n'.length, DISC)]],
        ['emits createParagraphBullets with a numbered preset',
            { startIndex: 1, text: 'First step\n', paragraphStyle: { bulletPreset: NUMBERED } },
            [ins(1, 'First step\n'), bullets(1, 12, NUMBERED)]],
        ['emits deleteParagraphBullets when bulletPreset is explicitly null',
            { startIndex: 10, endIndex: 25, paragraphStyle: { bulletPreset: null } },
            [{ deleteParagraphBullets: { range: { startIndex: 10, endIndex: 25 } } }]],
        ['carries tabId on the bullet request',
            { startIndex: 5, text: 'Item\n', paragraphStyle: { bulletPreset: DISC }, tabId: 'tab-9' },
            [ins(5, 'Item\n', 'tab-9'), bullets(5, 10, DISC, 'tab-9')]],
        ['emits both the ordinary paragraph style and the bullet request, style first',
            { startIndex: 1, text: 'Centered bullet\n', paragraphStyle: { alignment: 'CENTER', bulletPreset: DISC } },
            [ins(1, 'Centered bullet\n'), paraStyle(1, 17, { alignment: 'CENTER' }, 'alignment'), bullets(1, 17, DISC)]],
        ['applies over the existing range for a style-only (no text) call',
            { startIndex: 50, endIndex: 80, paragraphStyle: { bulletPreset: NUMBERED } }, [bullets(50, 80, NUMBERED)]],
        ['skips the bullet request when the format range is empty (insert with no endIndex/text)',
            { startIndex: 5, paragraphStyle: { bulletPreset: DISC } }, []],
    ])('%s', expectRequests);
});

describe('normalizeEscapes (issue #9)', () => {
    it.each([
        ['escaped newlines', 'one\\ntwo\\nthree', 'one\ntwo\nthree'],
        ['escaped tabs', 'one\\ttwo\\tthree', 'one\ttwo\tthree'],
        ['mixed escapes', 'row1\\tcol2\\nrow2\\tcol2', 'row1\tcol2\nrow2\tcol2'],
        ['existing newlines', 'already\nreal', 'already\nreal'],
        ['omitted text', undefined, undefined],
    ])('normalizes %s', (_name, input, expected) => {
        expect(normalizeEscapes(input)).toBe(expected);
    });
});

describe('stripMarkdownListMarkersForSearch', () => {
    it.each([
        ['unordered', '- Existing Google Docs bullet text', 'Existing Google Docs bullet text'],
        ['ordered', '1. Existing Google Docs numbered item', 'Existing Google Docs numbered item'],
        ['nested', '  - Nested item', '  Nested item'],
    ])('strips the %s marker and preserves the text indentation', (_name, input, expected) => {
        expect(stripMarkdownListMarkersForSearch(input)).toBe(expected);
    });
});
