import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { beginSheetsStructureMutation, ResourceReadHandleParameter } from '../../resourceHandles.js';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
export function register(server) {
    server.addTool({
        name: 'appendRows',
        annotations: sheetWriteAnnotations('appendRows'),
        description: "Append rows to a sheet by range. " +
            "On modern transports, pass a structure handle from getSpreadsheetInfo. " +
            "Use appendTableRows for a named or identified table. " +
            "Data is added after the last row with content in the specified range.",
        parameters: z.object({
            readHandle: ResourceReadHandleParameter,
            spreadsheetId: z
                .string()
                .describe('The spreadsheet ID — the long string between /d/ and /edit in a Google Sheets URL.'),
            range: z
                .string()
                .describe('A1 notation range indicating where to append (e.g., "A1" or "Sheet1!A1"). Data will be appended starting from this range.'),
            values: z
                .array(z.array(z.any()))
                .describe('2D array of values to append. Each inner array represents a row.'),
            valueInputOption: z
                .enum(['RAW', 'USER_ENTERED'])
                .optional()
                .default('USER_ENTERED')
                .describe('How input data should be interpreted. RAW: values are stored as-is. USER_ENTERED: values are parsed as if typed by a user.'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Appending rows to spreadsheet", `${args.spreadsheetId}, starting at: ${args.range}`);
            try {
                const lease = await beginSheetsStructureMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle, sheets, drive: await getDriveClient(),
                });
                const response = await lease.write(() => SheetsHelpers.appendValues(sheets, args.spreadsheetId, args.range, args.values, args.valueInputOption));
                const updatedCells = response.updates?.updatedCells || 0;
                const updatedRows = response.updates?.updatedRows || 0;
                const updatedRange = response.updates?.updatedRange || args.range;
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully appended ${updatedRows} row(s) (${updatedCells} cells) to spreadsheet. Updated range: ${updatedRange}`;
            }
            catch (error) {
                log.error("Error appending to spreadsheet", `${args.spreadsheetId}: ${error.message || error}`);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('append to spreadsheet', error, { status: error?.code });
            }
        },
    });
}
