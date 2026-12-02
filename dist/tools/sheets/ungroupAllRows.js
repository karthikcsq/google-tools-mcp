import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { beginSheetsStructureMutation, resolveStructureSheet, ResourceReadHandleParameter } from '../../resourceHandles.js';
import { guardMutation } from '../../readTracker.js';
import { getDriveClient, getSheetsClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'ungroupAllRows',
        annotations: sheetWriteAnnotations('ungroupAllRows'),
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
                .positive()
                .optional()
                .describe('Number of rows to clear groups from (defaults to the entire sheet).'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Removing all row groups from spreadsheet", args.spreadsheetId);
            let lease;
            try {
                lease = await beginSheetsStructureMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle,
                    sheets, drive: await getDriveClient(), legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                const sheet = resolveStructureSheet(lease.structure, args);
                const totalRows = args.totalRows ?? sheet.rowCount;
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
                let remaining = lease.observedSheets?.find(s => s.sheetId === sheet.sheetId)?.rowGroups;
                if (!lease.active) {
                    try {
                        const { data } = await sheets.spreadsheets.get({ spreadsheetId: args.spreadsheetId,
                            fields: 'sheets(properties(sheetId),rowGroups(range,depth))' });
                        const observed = data.sheets.find(s => s.properties.sheetId === sheet.sheetId);
                        if (observed) remaining = observed.rowGroups ?? [];
                    } catch {
                        // The batch succeeded even if its result cannot be observed.
                    }
                }
                if (!remaining) return `${sheetUrl}\nUngrouping submitted; the resulting group count is unavailable.`;
                const key = group => JSON.stringify([group.depth, group.range.startIndex ?? 0, group.range.endIndex ?? sheet.rowCount]);
                const retained = new Set(remaining.map(key));
                const changed = sheet.rowGroups.filter(group => !retained.has(key(group))).length;
                return `${sheetUrl}\n${changed} original group range(s) changed; ${remaining.length} group(s) remain.`;
            }
            catch (error) {
                await lease?.abort();
                log.error("Error removing row groups:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('remove row groups', error, { status: error?.code });
            }
        },
    });
}
