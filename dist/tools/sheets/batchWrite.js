import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import { guardMutation, trackMutation } from '../../readTracker.js';
import { beginSheetsMutation, prepareSheetValueTargets, ResourceReadHandleParameter } from '../../resourceHandles.js';
export function register(server) {
    server.addTool({
        name: 'batchWrite',
        annotations: sheetWriteAnnotations('batchWrite', true),
        description: 'Write values to several non-overlapping ranges in one call. Every target cell must be inside a readSpreadsheet handle whose values still match. Use writeSpreadsheet for one range.',
        parameters: z.object({
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            data: z
                .array(z.object({
                range: z.string(),
                values: z
                    .array(z.array(z.any()))
                    .describe('Rows of values.'),
            }))
                .min(1),
            valueInputOption: z
                .enum(['RAW', 'USER_ENTERED'])
                .optional()
                .default('USER_ENTERED')
                .describe('RAW stores as-is; USER_ENTERED parses like typing.'),
            readHandle: ResourceReadHandleParameter,
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            const drive = await getDriveClient();
            const rangeNames = args.data.map((d) => d.range).join(', ');
            log.info("Batch writing to", `${args.data.length} range(s) in spreadsheet ${args.spreadsheetId}: ${rangeNames}`);
            try {
                const targets = await prepareSheetValueTargets(sheets, args.spreadsheetId, args.data);
                const lease = await beginSheetsMutation({
                    operation: 'batchWrite',
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle, drive, sheets, targets,
                    legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                const response = await lease.write(() => sheets.spreadsheets.values.batchUpdate({
                    spreadsheetId: args.spreadsheetId,
                    requestBody: {
                        valueInputOption: args.valueInputOption,
                        data: args.data.map((entry, index) => ({ range: targets[index].canonical, values: entry.values })),
                    },
                }));
                const totalCells = response.data.totalUpdatedCells || 0;
                const totalRows = response.data.totalUpdatedRows || 0;
                const totalColumns = response.data.totalUpdatedColumns || 0;
                const totalSheets = response.data.totalUpdatedSheets || 0;
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully batch-wrote ${totalCells} cells (${totalRows} rows, ${totalColumns} columns) across ${totalSheets} sheet(s) in ${args.data.length} range(s).`;
            }
            catch (error) {
                log.error("Error batch writing to spreadsheet", `${args.spreadsheetId}: ${error.message || error}`);
                if (error instanceof UserError)
                    throw error;
                if (error.code === 404) {
                    throw new UserError(`Spreadsheet not found (ID: ${args.spreadsheetId}). Check the ID.`, error);
                }
                if (error.code === 403) {
                    throw new UserError(`Permission denied for spreadsheet (ID: ${args.spreadsheetId}). Ensure you have write access.`, error);
                }
                throw wrapOperationError('batch write to spreadsheet', error, { status: error?.code });
            }
        },
    });
}
