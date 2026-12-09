import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { beginSheetsStructureMutation, rangeOnStructureSheet, ResourceReadHandleParameter } from '../../resourceHandles.js';
import { guardMutation } from '../../readTracker.js';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
export function register(server) {
    server.addTool({
        name: 'updateTableRange',
        annotations: sheetWriteAnnotations('updateTableRange', true),
        description: 'Resize a table to a new range that contains the old one. Needs a getSpreadsheetInfo readHandle.',
        parameters: z.object({
            readHandle: ResourceReadHandleParameter,
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            tableIdentifier: z
                .string()
                .describe('Table name or ID from listTables.'),
            range: z
                .string()
                .describe('Must contain the current range.'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Updating table range for \"", `${args.tableIdentifier}": ${args.range}`);
            let lease;
            try {
                lease = await beginSheetsStructureMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle,
                    sheets, drive: await getDriveClient(), legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                const matches = table => table.tableId === args.tableIdentifier ||
                    table.name?.toLowerCase() === args.tableIdentifier.toLowerCase();
                const sheet = lease.structure.find(sheet => sheet.tables.some(matches));
                if (!sheet) throw new UserError('The requested table was not present in the observed spreadsheet.');
                const table = sheet.tables.find(matches);
                const newRange = SheetsHelpers.parseA1ToGridRange(rangeOnStructureSheet(args.range, sheet), sheet.sheetId);
                const old = table.range;
                if (!old || (newRange.startRowIndex ?? 0) > (old.startRowIndex ?? 0) ||
                    (newRange.startColumnIndex ?? 0) > (old.startColumnIndex ?? 0) ||
                    (newRange.endRowIndex ?? sheet.rowCount) < (old.endRowIndex ?? sheet.rowCount) ||
                    (newRange.endColumnIndex ?? sheet.columnCount) < (old.endColumnIndex ?? sheet.columnCount))
                    throw new UserError('The new range must contain the entire observed table range.');
                const updatedTable = await lease.write(() => SheetsHelpers.updateTableRangeHelper(sheets, args.spreadsheetId, table.tableId, newRange));
                return JSON.stringify({
                    url: `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`,
                    tableId: updatedTable.tableId,
                    name: updatedTable.name,
                    oldRange: table.range
                        ? `${SheetsHelpers.rowColToA1(table.range.startRowIndex || 0, table.range.startColumnIndex || 0)}:${SheetsHelpers.rowColToA1((table.range.endRowIndex || 1) - 1, (table.range.endColumnIndex || 1) - 1)}`
                        : 'Unknown',
                    newRange: args.range,
                    columnCount: updatedTable.columnProperties?.length || 0,
                    message: `Table "${updatedTable.name}" range updated successfully.`,
                }, null, 2);
            }
            catch (error) {
                await lease?.abort();
                log.error("Error updating table range:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('update table range', error, { status: error?.code });
            }
        },
    });
}
