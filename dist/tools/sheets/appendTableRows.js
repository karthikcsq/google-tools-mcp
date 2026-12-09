import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
export function register(server) {
    server.addTool({
        name: 'appendTableRows',
        annotations: sheetWriteAnnotations('appendTableRows'),
        description: 'Append rows to a table, before its footer if any. Use appendRows for a plain range.',
        parameters: z.object({
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            tableIdentifier: z
                .string()
                .describe('Table name or ID from listTables.'),
            values: z
                .array(z.array(z.any()))
                .min(1)
                .describe('Rows of values.'),
            valueInputOption: z
                .enum(['RAW', 'USER_ENTERED'])
                .optional()
                .default('USER_ENTERED')
                .describe('RAW stores as-is; USER_ENTERED parses like typing.'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Appending", `${args.values.length} rows to table "${args.tableIdentifier}"`);
            try {
                // Resolve the table to get its ID
                const { table } = await SheetsHelpers.resolveTableIdentifier(sheets, args.spreadsheetId, args.tableIdentifier);
                // Append rows to the table
                const result = await SheetsHelpers.appendToTableHelper(sheets, args.spreadsheetId, table.tableId || '', args.values);
                return JSON.stringify({
                    url: `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`,
                    tableId: table.tableId,
                    name: table.name,
                    rowsAppended: result.rowsAppended,
                    updatedRange: result.updatedRange,
                    message: `Successfully appended ${result.rowsAppended} row(s) to table "${table.name}".`,
                }, null, 2);
            }
            catch (error) {
                log.error("Error appending table rows:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('append table rows', error, { status: error?.code });
            }
        },
    });
}
