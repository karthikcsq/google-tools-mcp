import { z } from 'zod';
// --- Helper function for hex color validation ---
export const hexColorRegex = /^#?([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/;
export const validateHexColor = (color) => hexColorRegex.test(color);
// --- Helper function for Hex to RGB conversion ---
export function hexToRgbColor(hex) {
    if (!hex)
        return null;
    let hexClean = hex.startsWith('#') ? hex.slice(1) : hex;
    if (hexClean.length === 3) {
        hexClean = hexClean[0] + hexClean[0] + hexClean[1] + hexClean[1] + hexClean[2] + hexClean[2];
    }
    if (hexClean.length !== 6)
        return null;
    const bigint = parseInt(hexClean, 16);
    if (isNaN(bigint))
        return null;
    const r = ((bigint >> 16) & 255) / 255;
    const g = ((bigint >> 8) & 255) / 255;
    const b = (bigint & 255) / 255;
    return { red: r, green: g, blue: b };
}
// --- Zod Schema Fragments for Reusability ---
export const DocumentIdParameter = z.object({
    documentId: z
        .string()
        .describe('Google Docs document ID (from its URL).'),
});
export const RangeParameters = z
    .object({
    startIndex: z
        .number()
        .int()
        .min(1)
        .describe('Inclusive, 1-based.'),
    endIndex: z.number().int().min(1).describe('Exclusive.'),
})
    .refine((data) => data.endIndex > data.startIndex, {
    message: 'endIndex must be greater than startIndex',
    path: ['endIndex'],
});
export const OptionalRangeParameters = z
    .object({
    startIndex: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Inclusive, 1-based.'),
    endIndex: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Exclusive.'),
})
    .refine((data) => !data.startIndex || !data.endIndex || data.endIndex > data.startIndex, {
    message: 'If both startIndex and endIndex are provided, endIndex must be greater than startIndex',
    path: ['endIndex'],
});
export const TextFindParameter = z.object({
    textToFind: z.string().min(1).describe('Exact text to find.'),
    matchInstance: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Which match (1-based); required when there are several.'),
});
// --- Style Parameter Schemas ---
export const TextStyleParameters = z
    .object({
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    underline: z.boolean().optional(),
    strikethrough: z.boolean().optional(),
    fontSize: z.number().min(1).optional().describe('Points.'),
    fontFamily: z
        .string()
        .optional(),
    foregroundColor: z
        .string()
        .refine(validateHexColor, { message: 'Invalid hex color format (e.g., #FF0000 or #F00)' })
        .optional()
        .describe('Hex, e.g. #FF0000.'),
    backgroundColor: z
        .string()
        .refine(validateHexColor, { message: 'Invalid hex color format (e.g., #00FF00 or #0F0)' })
        .optional()
        .describe('Hex highlight color.'),
    linkUrl: z
        .string()
        .url()
        .optional()
        .describe('Hyperlink target.'),
    // clearDirectFormatting: z.boolean().optional().describe('If true, attempts to clear all direct text formatting within the range before applying new styles.') // Harder to implement perfectly
});
export const ParagraphStyleParameters = z
    .object({
    alignment: z
        .enum(['START', 'END', 'CENTER', 'JUSTIFIED'])
        .optional()
        .describe('START=left, END=right in left-to-right text.'),
    indentStart: z.number().min(0).optional().describe('Points.'),
    indentEnd: z.number().min(0).optional().describe('Points.'),
    spaceAbove: z.number().min(0).optional().describe('Points.'),
    spaceBelow: z.number().min(0).optional().describe('Points.'),
    namedStyleType: z
        .enum([
        'NORMAL_TEXT',
        'TITLE',
        'SUBTITLE',
        'HEADING_1',
        'HEADING_2',
        'HEADING_3',
        'HEADING_4',
        'HEADING_5',
        'HEADING_6',
    ])
        .optional(),
    keepWithNext: z
        .boolean()
        .optional(),
    // Borders are more complex, might need separate objects/tools
    // clearDirectFormatting: z.boolean().optional().describe('If true, attempts to clear all direct paragraph formatting within the range before applying new styles.') // Harder to implement perfectly
});
// --- Combination Schemas for Tools ---
export const ApplyTextStyleToolParameters = DocumentIdParameter.extend({
    // Target EITHER by range OR by finding text
    target: z
        .union([RangeParameters, TextFindParameter]),
    style: TextStyleParameters.refine((styleArgs) => Object.values(styleArgs).some((v) => v !== undefined), { message: 'At least one text style option must be provided.' }),
    tabId: z
        .string()
        .optional()
        .describe('Tab ID; default first tab.'),
});
export const ApplyParagraphStyleToolParameters = DocumentIdParameter.extend({
    // Target EITHER by range OR by finding text (tool logic needs to find paragraph boundaries)
    target: z
        .union([
        RangeParameters, // User provides paragraph start/end (less likely)
        TextFindParameter, // Find text within paragraph to apply style
        z.object({
            // Target by specific index within the paragraph
            indexWithinParagraph: z
                .number()
                .int()
                .min(1),
        }),
    ])
        .describe('A range, text inside the paragraph, or any index inside it.'),
    style: ParagraphStyleParameters.refine((styleArgs) => Object.values(styleArgs).some((v) => v !== undefined), { message: 'At least one paragraph style option must be provided.' }),
    tabId: z
        .string()
        .optional()
        .describe('Tab ID; default first tab.'),
});
// --- Error Classes ---
// Use publicError()/UserError from ./errors.js for client-facing issues
// Define custom errors for internal issues if needed
export class NotImplementedError extends Error {
    constructor(message = 'This feature is not yet implemented.') {
        super(message);
        this.name = 'NotImplementedError';
    }
}
export class MarkdownConversionError extends Error {
    markdownPosition;
    tokenType;
    constructor(message, markdownPosition, tokenType) {
        super(message);
        this.markdownPosition = markdownPosition;
        this.tokenType = tokenType;
        this.name = 'MarkdownConversionError';
    }
}
