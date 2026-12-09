import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import { beginSheetsCellStateMutation, resizeDimensions, ResourceReadHandleParameter } from '../../resourceHandles.js';
import { guardMutation } from '../../readTracker.js';
export function register(server) {
    server.addTool({
        name: 'autoResizeColumns',
        annotations: sheetWriteAnnotations('autoResizeColumns', true),
        description: 'Fit columns to their content. Needs a readCellFormat readHandle on a row spanning every target column.',
        parameters: z.object({
            readHandle: ResourceReadHandleParameter,
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            sheetName: z
                .string()
                .optional()
                .describe('Default first sheet.'),
            columns: z
                .string()
                .optional()
                .describe('e.g. A:S; default all columns.'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Auto-resizing columns in spreadsheet", args.spreadsheetId);
            let lease;
            try {
                lease = await beginSheetsCellStateMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle,
                    sheets, drive: await getDriveClient(), columnResize: [args],
                    legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                const dimensionRange = lease.dimensions?.[0] ?? resizeDimensions(lease.sheets, args);
                await lease.write(() => sheets.spreadsheets.batchUpdate({
                    spreadsheetId: args.spreadsheetId,
                    requestBody: {
                        requests: [
                            {
                                autoResizeDimensions: {
                                    dimensions: dimensionRange,
                                },
                            },
                        ],
                    },
                }));
                const rangeDesc = args.columns?.trim() ? `columns ${args.columns}` : 'all columns';
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully auto-resized ${rangeDesc} to fit content.`;
            }
            catch (error) {
                await lease?.abort();
                log.error("Error auto-resizing columns:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('auto-resize columns', error, { status: error?.code });
            }
        },
    });
}
