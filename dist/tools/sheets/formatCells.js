import { sheetWriteAnnotations } from './writeAnnotations.js';
import { z } from 'zod';
import { UserError, wrapOperationError } from '../../errors.js';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
import { guardMutation } from '../../readTracker.js';
import { isHandleRuntimeActive } from '../../handleRuntime.js';
import { beginSheetsCellStateMutation, prepareSheetRangeTargets, ResourceReadHandleParameter } from '../../resourceHandles.js';
export function register(server) {
    server.addTool({
        name: 'formatCells',
        annotations: sheetWriteAnnotations('formatCells', true),
        description: "Format a bounded cell range: bold, italic, size, colors, alignment, number format (type 'TEXT' clears date or number formats). Needs a readCellFormat readHandle for the exact range.",
        parameters: z
            .object({
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            range: z
                .string()
                .describe('Bounded A1 range, e.g. Sheet1!A1:D1.'),
            bold: z.boolean().optional(),
            italic: z.boolean().optional(),
            fontSize: z.number().min(1).optional(),
            foregroundColor: z.string().optional().describe('Hex text color.'),
            backgroundColor: z
                .string()
                .optional()
                .describe('Hex fill color.'),
            horizontalAlignment: z
                .enum(['LEFT', 'CENTER', 'RIGHT'])
                .optional(),
            numberFormat: z
                .object({
                type: z
                    .enum([
                    'TEXT',
                    'NUMBER',
                    'PERCENT',
                    'CURRENCY',
                    'DATE',
                    'TIME',
                    'DATE_TIME',
                    'SCIENTIFIC',
                ]),
                pattern: z
                    .string()
                    .optional()
                    .describe('e.g. 0.00, #,##0, yyyy-MM-dd.'),
            })
                .optional(),
            readHandle: ResourceReadHandleParameter,
        })
            .refine((data) => data.bold !== undefined ||
            data.italic !== undefined ||
            data.fontSize !== undefined ||
            data.foregroundColor !== undefined ||
            data.backgroundColor !== undefined ||
            data.horizontalAlignment !== undefined ||
            data.numberFormat !== undefined, {
            // Naming the accepted options matters more than it looks. This tool
            // takes FLAT options with hex-string colors, not the nested Google
            // Sheets API CellFormat shape ({format:{backgroundColor:{red,green,
            // blue},textFormat:{...}}}), which is what a caller who knows the
            // underlying API will reach for first. When they do, every key lands
            // in the unknown-key bucket, no option is set, and the old message
            // ("At least one formatting option must be provided.") read as
            // "you passed nothing" while they had in fact passed a full format
            // object. A live agent lost an attempt to exactly this.
            message: 'At least one formatting option must be provided, as a top-level argument: '
                + 'bold, italic, fontSize, foregroundColor, backgroundColor, horizontalAlignment, or numberFormat. '
                + 'Colors are hex strings such as "#D9EAD3". This tool does not take the nested Google Sheets API '
                + 'CellFormat shape, so {"format":{"backgroundColor":{"red":1}}} sets nothing; '
                + 'use {"backgroundColor":"#FF0000"} instead.',
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            const drive = await getDriveClient();
            let lease;
            log.info("Formatting cells in range \"", `${args.range}" of spreadsheet ${args.spreadsheetId}`);
            try {
                const targets = isHandleRuntimeActive()
                    ? await prepareSheetRangeTargets(sheets, args.spreadsheetId, [args.range])
                    : null;
                lease = await beginSheetsCellStateMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle, drive, sheets,
                    targets,
                    legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                // Build the format object expected by the helper
                const format = {};
                if (args.backgroundColor) {
                    const rgb = SheetsHelpers.hexToRgb(args.backgroundColor);
                    if (!rgb)
                        throw new UserError(`Invalid background color: "${args.backgroundColor}".`);
                    format.backgroundColor = rgb;
                }
                const hasTextFormat = args.bold !== undefined ||
                    args.italic !== undefined ||
                    args.fontSize !== undefined ||
                    args.foregroundColor !== undefined;
                if (hasTextFormat) {
                    format.textFormat = {};
                    if (args.bold !== undefined)
                        format.textFormat.bold = args.bold;
                    if (args.italic !== undefined)
                        format.textFormat.italic = args.italic;
                    if (args.fontSize !== undefined)
                        format.textFormat.fontSize = args.fontSize;
                    if (args.foregroundColor) {
                        const rgb = SheetsHelpers.hexToRgb(args.foregroundColor);
                        if (!rgb)
                            throw new UserError(`Invalid foreground color: "${args.foregroundColor}".`);
                        format.textFormat.foregroundColor = rgb;
                    }
                }
                if (args.horizontalAlignment) {
                    format.horizontalAlignment = args.horizontalAlignment;
                }
                if (args.numberFormat) {
                    format.numberFormat = args.numberFormat;
                }
                await lease.write(() => SheetsHelpers.formatCells(sheets, args.spreadsheetId, targets?.[0].canonical ?? args.range, format));
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully applied formatting to range "${args.range}".`;
            }
            catch (error) {
                await lease?.abort();
                log.error("Error formatting cells:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('format cells', error, { status: error?.code });
            }
        },
    });
}
