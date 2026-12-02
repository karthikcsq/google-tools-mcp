import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import { beginSheetsCellStateMutation, resizeDimensions, ResourceReadHandleParameter } from '../../resourceHandles.js';
import { guardMutation } from '../../readTracker.js';
export function register(server) {
    server.addTool({
        name: 'setColumnWidths',
        annotations: sheetWriteAnnotations('setColumnWidths', true),
        description: 'Sets the width (in pixels) of one or more columns in a spreadsheet. First read the pixel widths of every target column with readCellFormat and pass its readHandle. Accepts multiple column specs in a single call, each targeting a single column or a contiguous range (e.g., "A", "B:D").',
        parameters: z.object({
            readHandle: ResourceReadHandleParameter,
            spreadsheetId: z
                .string()
                .describe('The spreadsheet ID — the long string between /d/ and /edit in a Google Sheets URL.'),
            sheetName: z
                .string()
                .optional()
                .describe('Name of the sheet/tab. Defaults to the first sheet if not provided.'),
            columnWidths: z
                .array(z.object({
                column: z
                    .string()
                    .describe('Column or column range in A1 notation (e.g., "A", "B:D").'),
                width: z.number().int().min(0).describe('Width in pixels. Use 0 to hide the column.'),
            }))
                .min(1)
                .describe('List of column width specifications to apply.'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Setting column widths in spreadsheet", args.spreadsheetId);
            let lease;
            try {
                const targets = args.columnWidths.map(({ column }) => {
                    if (!column.trim()) throw new UserError('Specify a column or column range.');
                    return { sheetName: args.sheetName, columns: column };
                });
                lease = await beginSheetsCellStateMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle,
                    drive: await getDriveClient(), sheets, columnResize: targets,
                    legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                const dimensions = lease.dimensions ?? targets.map(target => resizeDimensions(lease.sheets, target));
                const requests = dimensions.map((range, i) => ({ updateDimensionProperties: {
                    range, properties: { pixelSize: args.columnWidths[i].width }, fields: 'pixelSize',
                } }));
                await lease.write(() => sheets.spreadsheets.batchUpdate({ spreadsheetId: args.spreadsheetId, requestBody: { requests } }));
                const summary = args.columnWidths.map((cw) => `${cw.column}=${cw.width}px`).join(', ');
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully set column widths: ${summary}.`;
            }
            catch (error) {
                await lease?.abort();
                log.error("Error setting column widths:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('set column widths', error, { status: error?.code });
            }
        },
    });
}
