// Tests for dist/types.js — pure utility functions and Zod schemas
import { describe, it, expect } from '@jest/globals';
import {
    hexToRgbColor,
    validateHexColor,
    hexColorRegex,
    DocumentIdParameter,
    RangeParameters,
    TextFindParameter,
    TextStyleParameters,
    ParagraphStyleParameters,
    NotImplementedError,
    MarkdownConversionError,
} from '../dist/types.js';

// ---------------------------------------------------------------------------
// hexToRgbColor
// ---------------------------------------------------------------------------
describe('hexToRgbColor', () => {
    it.each([
        ['6-digit hex with hash', '#FF0000', { red: 1, green: 0, blue: 0 }],
        ['6-digit hex without hash', '00FF00', { red: 0, green: 1, blue: 0 }],
        ['3-digit shorthand hex', '#F00', { red: 1, green: 0, blue: 0 }],
        ['3-digit shorthand without hash', '0F0', { red: 0, green: 1, blue: 0 }],
        ['mixed case', '#aaBBcc', { red: 0xaa / 255, green: 0xbb / 255, blue: 0xcc / 255 }],
        // Mid-grey lands inside the [0, 1] range, not on 0-255 channels.
        ['mid-grey', '#7F7F7F', { red: 127 / 255, green: 127 / 255, blue: 127 / 255 }],
        ['black', '#000000', { red: 0, green: 0, blue: 0 }],
        ['white', '#FFFFFF', { red: 1, green: 1, blue: 1 }],
    ])('converts %s', (_label, hex, expected) => {
        expect(hexToRgbColor(hex)).toEqual(expected);
    });

    it.each([null, undefined, '#GG0000', '#12345', ''])('returns null for invalid input %p', (input) => {
        expect(hexToRgbColor(input)).toBeNull();
    });
});

// ---------------------------------------------------------------------------
// validateHexColor / hexColorRegex
// ---------------------------------------------------------------------------
describe('validateHexColor', () => {
    it.each([
        ['#FF0000', true],
        ['FF0000', true],
        ['#F00', true],
        ['F00', true],
        ['#GGGGGG', false],
        ['#12345', false],
        ['notacolor', false],
        ['', false],
    ])('validates %p as %p', (input, expected) => {
        expect(validateHexColor(input)).toBe(expected);
    });
});

// ---------------------------------------------------------------------------
// Zod Schemas
// ---------------------------------------------------------------------------
describe.each([
    ['DocumentIdParameter', DocumentIdParameter, [
        ['a valid document ID', { documentId: 'abc123_def-456' }, true],
        ['a missing documentId', {}, false],
        ['a non-string documentId', { documentId: 123 }, false],
    ]],
    ['RangeParameters', RangeParameters, [
        ['a valid range', { startIndex: 1, endIndex: 10 }, true],
        ['endIndex < startIndex', { startIndex: 10, endIndex: 5 }, false],
        ['equal start and end', { startIndex: 5, endIndex: 5 }, false],
        ['startIndex < 1', { startIndex: 0, endIndex: 5 }, false],
        ['non-integer indices', { startIndex: 1.5, endIndex: 10 }, false],
    ]],
    ['TextFindParameter', TextFindParameter, [
        ['text to find', { textToFind: 'hello' }, true],
        ['text with matchInstance', { textToFind: 'hello', matchInstance: 2 }, true],
        ['empty textToFind', { textToFind: '' }, false],
        ['matchInstance < 1', { textToFind: 'hello', matchInstance: 0 }, false],
    ]],
    ['TextStyleParameters', TextStyleParameters, [
        ['bold only', { bold: true }, true],
        ['multiple styles', { bold: true, italic: true, fontSize: 14, fontFamily: 'Arial' }, true],
        ['a hex foregroundColor', { foregroundColor: '#FF0000' }, true],
        ['a non-hex foregroundColor', { foregroundColor: 'not-a-color' }, false],
        ['a URL linkUrl', { linkUrl: 'https://example.com' }, true],
        ['a non-URL linkUrl', { linkUrl: 'not-a-url' }, false],
        ['fontSize < 1', { fontSize: 0 }, false],
    ]],
    ['ParagraphStyleParameters', ParagraphStyleParameters, [
        ['alignment', { alignment: 'CENTER' }, true],
        ['an invalid alignment', { alignment: 'MIDDLE' }, false],
        ['namedStyleType', { namedStyleType: 'HEADING_1' }, true],
        ['indentation and spacing', { indentStart: 36, indentEnd: 18, spaceAbove: 12, spaceBelow: 6 }, true],
        ['negative indentation', { indentStart: -1 }, false],
    ]],
])('%s', (_name, schema, cases) => {
    it.each(cases)('parses %s (valid: %p)', (_label, input, success) => {
        expect(schema.safeParse(input).success).toBe(success);
    });
});

// ---------------------------------------------------------------------------
// Custom Error Classes
// ---------------------------------------------------------------------------
describe('NotImplementedError', () => {
    it.each([
        [undefined, 'This feature is not yet implemented.'],
        ['Custom msg', 'Custom msg'],
    ])('has the correct name and message for %p', (message, expected) => {
        const err = new NotImplementedError(message);
        expect(err.name).toBe('NotImplementedError');
        expect(err.message).toBe(expected);
        expect(err instanceof Error).toBe(true);
    });
});

describe('MarkdownConversionError', () => {
    it('has correct name and properties', () => {
        const err = new MarkdownConversionError('Bad token', 42, 'heading_open');
        expect(err.name).toBe('MarkdownConversionError');
        expect(err.message).toBe('Bad token');
        expect(err.markdownPosition).toBe(42);
        expect(err.tokenType).toBe('heading_open');
        expect(err instanceof Error).toBe(true);
    });
});
