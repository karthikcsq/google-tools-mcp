import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
import { guardMutation, trackMutation } from '../../readTracker.js';
import { beginSheetsMutation, prepareSheetValueTargets, ResourceReadHandleParameter } from '../../resourceHandles.js';
export function register(server) {
    server.addTool({
        name: 'writeSpreadsheet',
        annotations: sheetWriteAnnotations('writeSpreadsheet', true),
        description: "Write values to one spreadsheet range. All destination cells must be covered by a read handle whose captured values and formulas still match. " +
            "Use batchWrite for several ranges. " +
            "Use appendRows to add data without overwriting.",
        parameters: z.object({
            spreadsheetId: z
                .string()
                .describe('The spreadsheet ID — the long string between /d/ and /edit in a Google Sheets URL.'),
            range: z
                .string()
                .describe('A1 notation range to write to (e.g., "A1:B2" or "Sheet1!A1:B2").'),
            values: z
                .array(z.array(z.any()))
                .describe('2D array of values to write. Each inner array represents a row.'),
            valueInputOption: z
                .enum(['RAW', 'USER_ENTERED'])
                .optional()
                .default('USER_ENTERED')
                .describe('How input data should be interpreted. RAW: values are stored as-is. USER_ENTERED: values are parsed as if typed by a user.'),
            readHandle: ResourceReadHandleParameter,
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            const drive = await getDriveClient();
            log.info("Writing to spreadsheet", `${args.spreadsheetId}, range: ${args.range}`);
            try {
                const targets = await prepareSheetValueTargets(sheets, args.spreadsheetId, [{ range: args.range, values: args.values }]);
                const lease = await beginSheetsMutation({
                    operation: 'writeSpreadsheet',
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle, drive, sheets, targets,
                    legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                const response = await lease.write(() => SheetsHelpers.writeRange(
                    sheets, args.spreadsheetId, targets[0].canonical, args.values, args.valueInputOption,
                ));
                const updatedCells = response.updatedCells || 0;
                const updatedRows = response.updatedRows || 0;
                const updatedColumns = response.updatedColumns || 0;
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully wrote ${updatedCells} cells (${updatedRows} rows, ${updatedColumns} columns) to range ${args.range}.`;
            }
            catch (error) {
                log.error("Error writing to spreadsheet", `${args.spreadsheetId}: ${error.message || error}`);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('write to spreadsheet', error, { status: error?.code });
            }
        },
    });
}
