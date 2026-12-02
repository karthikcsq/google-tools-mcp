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
        description: "Applies formatting to a range of cells in a spreadsheet. Supports bold, italic, font size, text color, background color, alignment, and number format. Modern runtimes require a bounded readCellFormat handle for the exact overwritten range. Use a bounded range such as 'A1:D1' for header cells. Direct legacy callers retain whole-row and whole-column formatting through the tracker fallback. Use numberFormat to control how values are displayed (e.g. as numbers, text, dates) or to clear a format by setting type to 'TEXT'.",
        parameters: z
            .object({
            spreadsheetId: z
                .string()
                .describe('The spreadsheet ID — the long string between /d/ and /edit in a Google Sheets URL.'),
            range: z
                .string()
                .describe('Bounded A1 range to format, such as "Sheet1!A1:D1" or "B2:E10". Modern calls require a matching readCellFormat handle; unbounded rows/columns remain available only to direct legacy callers.'),
            bold: z.boolean().optional().describe('Apply bold text formatting.'),
            italic: z.boolean().optional().describe('Apply italic text formatting.'),
            fontSize: z.number().min(1).optional().describe('Font size in points.'),
            foregroundColor: z.string().optional().describe('Text color as hex (e.g., "#FF0000").'),
            backgroundColor: z
                .string()
                .optional()
                .describe('Cell background color as hex (e.g., "#D9EAD3").'),
            horizontalAlignment: z
                .enum(['LEFT', 'CENTER', 'RIGHT'])
                .optional()
                .describe('Horizontal text alignment.'),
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
                ])
                    .describe('Number format type. Use "TEXT" to treat cells as plain text (also clears any existing date/number format). Use "NUMBER" for general numeric display.'),
                pattern: z
                    .string()
                    .optional()
                    .describe('Optional custom format pattern (e.g., "0.00", "#,##0", "yyyy-MM-dd"). If omitted, the default pattern for the type is used.'),
            })
                .optional()
                .describe('Controls how cell values are displayed. Useful for clearing date formatting (set type to "TEXT") or applying a custom number pattern.'),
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
