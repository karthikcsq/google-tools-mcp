import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
export function register(server) {
    server.addTool({
        name: 'appendRows',
        annotations: sheetWriteAnnotations('appendRows'),
        description: 'Append rows after the last row with content in a sheet range. Use appendTableRows for a table.',
        parameters: z.object({
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            range: z
                .string()
                .describe('Where to append, e.g. Sheet1!A1.'),
            values: z
                .array(z.array(z.any()))
                .describe('Rows of values.'),
            valueInputOption: z
                .enum(['RAW', 'USER_ENTERED'])
                .optional()
                .default('USER_ENTERED')
                .describe('RAW stores as-is; USER_ENTERED parses like typing.'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Appending rows to spreadsheet", `${args.spreadsheetId}, starting at: ${args.range}`);
            try {
                const response = await SheetsHelpers.appendValues(sheets, args.spreadsheetId, args.range, args.values, args.valueInputOption);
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
