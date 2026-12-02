import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { beginSheetsStructureMutation, resolveStructureSheet, ResourceReadHandleParameter } from '../../resourceHandles.js';
import { guardMutation } from '../../readTracker.js';
import { getDriveClient, getSheetsClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'ungroupAllRows',
        description: 'Removes all row groupings from a sheet by deleting the entire row dimension group. Use before re-running groupRows to prevent duplicate collapse widgets from accumulating across report refreshes.',
        parameters: z.object({
            readHandle: ResourceReadHandleParameter,
            spreadsheetId: z
                .string()
                .describe('The spreadsheet ID — the long string between /d/ and /edit in a Google Sheets URL.'),
            sheetName: z
                .string()
                .optional()
                .describe('Name of the sheet/tab. Defaults to the first sheet if not provided.'),
            totalRows: z
                .number()
                .int()
                .optional()
                .default(500)
                .describe('Number of rows to clear groups from (default: 500). Set higher if the sheet has more rows.'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info(`Removing all row groups from spreadsheet ${args.spreadsheetId}`);
            let lease;
            try {
                lease = await beginSheetsStructureMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle,
                    sheets, drive: await getDriveClient(), legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                const sheet = resolveStructureSheet(lease.structure, args);
                const totalRows = args.totalRows ?? 500;
                const requests = [...sheet.rowGroups].sort((a, b) => b.depth - a.depth)
                    .filter(({ range }) => (range.startIndex ?? 0) < totalRows)
                    .map(({ range }) => ({
                        deleteDimensionGroup: { range: { ...range, sheetId: sheet.sheetId,
                            endIndex: Math.min(range.endIndex ?? sheet.rowCount, totalRows) } },
                    }));
                await lease.write(async () => {
                    if (requests.length) await sheets.spreadsheets.batchUpdate({
                        spreadsheetId: args.spreadsheetId, requestBody: { requests },
                    });
                });
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully removed all row groups (${requests.length} group(s) cleared).`;
            }
            catch (error) {
                await lease?.abort();
                log.error(`Error removing row groups: ${error.message || error}`);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('remove row groups', error, { status: error?.code });
            }
        },
    });
}
