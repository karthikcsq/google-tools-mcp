import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
const ONE_VALUE_CONDITIONS = [
    'NUMBER_GREATER',
    'NUMBER_GREATER_THAN_EQ',
    'NUMBER_LESS',
    'NUMBER_LESS_THAN_EQ',
    'NUMBER_EQ',
    'NUMBER_NOT_EQ',
    'CUSTOM_FORMULA',
];
const TWO_VALUE_CONDITIONS = ['NUMBER_BETWEEN', 'NUMBER_NOT_BETWEEN'];
const NO_VALUE_CONDITIONS = ['BLANK', 'NOT_BLANK'];
const ALL_CONDITION_TYPES = [
    ...ONE_VALUE_CONDITIONS,
    ...TWO_VALUE_CONDITIONS,
    ...NO_VALUE_CONDITIONS,
];
export function register(server) {
    server.addTool({
        name: 'addConditionalFormatting',
        annotations: sheetWriteAnnotations('addConditionalFormatting'),
        description: 'Add a conditional formatting rule to ranges. Each call appends a rule.',
        parameters: z
            .object({
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            sheetName: z
                .string()
                .optional()
                .describe('Default first sheet.'),
            ranges: z
                .array(z.string())
                .min(1),
            conditionType: z
                .enum(ALL_CONDITION_TYPES)
                .describe('CUSTOM_FORMULA takes a formula such as =$A1>10.'),
            conditionValues: z
                .array(z.string())
                .optional()
                .describe('None for BLANK/NOT_BLANK, two for *_BETWEEN (low first), else one.'),
            backgroundColor: z
                .string()
                .optional()
                .describe('Hex fill color.'),
            bold: z.boolean().optional(),
            italic: z.boolean().optional(),
            strikethrough: z.boolean().optional(),
            underline: z.boolean().optional(),
            foregroundColor: z
                .string()
                .optional()
                .describe('Hex text color.'),
            fontSize: z.number().min(1).optional(),
        })
            .refine((data) => data.backgroundColor !== undefined ||
            data.bold !== undefined ||
            data.italic !== undefined ||
            data.strikethrough !== undefined ||
            data.underline !== undefined ||
            data.foregroundColor !== undefined ||
            data.fontSize !== undefined, { message: 'At least one formatting option must be provided.' })
            .refine((data) => {
            const values = data.conditionValues ?? [];
            if (NO_VALUE_CONDITIONS.includes(data.conditionType)) {
                return values.length === 0;
            }
            if (TWO_VALUE_CONDITIONS.includes(data.conditionType)) {
                return values.length === 2;
            }
            return values.length === 1;
        }, (data) => {
            if (NO_VALUE_CONDITIONS.includes(data.conditionType)) {
                return { message: `${data.conditionType} does not accept condition values.` };
            }
            if (TWO_VALUE_CONDITIONS.includes(data.conditionType)) {
                return { message: `${data.conditionType} requires exactly two condition values.` };
            }
            return { message: `${data.conditionType} requires exactly one condition value.` };
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Adding conditional format rule to spreadsheet", args.spreadsheetId);
            try {
                const sheetId = await SheetsHelpers.resolveSheetId(sheets, args.spreadsheetId, args.sheetName);
                const gridRanges = args.ranges.map((r) => SheetsHelpers.parseA1ToGridRange(r, sheetId));
                const conditionValues = (args.conditionValues ?? []).map((v) => ({
                    userEnteredValue: v,
                }));
                const format = {};
                if (args.backgroundColor) {
                    const rgb = SheetsHelpers.hexToRgb(args.backgroundColor);
                    if (!rgb)
                        throw new UserError(`Invalid background color: "${args.backgroundColor}".`);
                    format.backgroundColor = rgb;
                }
                const hasTextFormat = args.bold !== undefined ||
                    args.italic !== undefined ||
                    args.strikethrough !== undefined ||
                    args.underline !== undefined ||
                    args.fontSize !== undefined ||
                    args.foregroundColor !== undefined;
                if (hasTextFormat) {
                    const textFormat = {};
                    if (args.bold !== undefined)
                        textFormat.bold = args.bold;
                    if (args.italic !== undefined)
                        textFormat.italic = args.italic;
                    if (args.strikethrough !== undefined)
                        textFormat.strikethrough = args.strikethrough;
                    if (args.underline !== undefined)
                        textFormat.underline = args.underline;
                    if (args.fontSize !== undefined)
                        textFormat.fontSize = args.fontSize;
                    if (args.foregroundColor) {
                        const rgb = SheetsHelpers.hexToRgb(args.foregroundColor);
                        if (!rgb)
                            throw new UserError(`Invalid foreground color: "${args.foregroundColor}".`);
                        textFormat.foregroundColor = rgb;
                    }
                    format.textFormat = textFormat;
                }
                await SheetsHelpers.addConditionalFormatRule(sheets, args.spreadsheetId, gridRanges, args.conditionType, conditionValues, format);
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully added conditional formatting rule to ${args.ranges.join(', ')}.`;
            }
            catch (error) {
                log.error("Error adding conditional format rule:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('add conditional formatting', error, { status: error?.code });
            }
        },
    });
}
