import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { beginSheetsStructureMutation, resolveStructureSheet, ResourceReadHandleParameter } from '../../resourceHandles.js';
import { guardMutation } from '../../readTracker.js';
import { getDriveClient, getSheetsClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'groupRows',
        annotations: sheetWriteAnnotations('groupRows'),
        description: 'Creates collapsible row groups in a Google Sheet using the Sheets API addDimensionGroup request. Each group specifies a range of rows (1-based, inclusive) to collapse.',
        parameters: z.object({
            readHandle: ResourceReadHandleParameter,
            spreadsheetId: z
                .string()
                .describe('The spreadsheet ID — the long string between /d/ and /edit in a Google Sheets URL.'),
            sheetName: z
                .string()
                .optional()
                .describe('Name of the sheet/tab. Defaults to the first sheet if not provided.'),
            groups: z
                .array(z.object({
                startRowIndex: z
                    .number()
                    .int()
                    .describe('1-based row number of the first row in the group (inclusive).'),
                endRowIndex: z
                    .number()
                    .int()
                    .describe('1-based row number of the last row in the group (inclusive).'),
            }))
                .min(1)
                .describe('Array of row ranges to group. Each entry is {startRowIndex, endRowIndex} using 1-based row numbers.'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Grouping rows in spreadsheet", args.spreadsheetId);
            let lease;
            try {
                lease = await beginSheetsStructureMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle,
                    sheets, drive: await getDriveClient(), legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                const sheetId = resolveStructureSheet(lease.structure, args).sheetId;
                // Convert 1-based inclusive row numbers to 0-based exclusive indices
                // required by the Sheets API DimensionRange
                const requests = args.groups.map(({ startRowIndex, endRowIndex }) => ({
                    addDimensionGroup: {
                        range: {
                            sheetId,
                            dimension: 'ROWS',
                            startIndex: startRowIndex - 1, // 0-based, inclusive
                            endIndex: endRowIndex, // 0-based, exclusive (= 1-based inclusive)
                        },
                    },
                }));
                await lease.write(() => sheets.spreadsheets.batchUpdate({
                    spreadsheetId: args.spreadsheetId,
                    requestBody: { requests },
                }));
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully created ${args.groups.length} row group(s).`;
            }
            catch (error) {
                await lease?.abort();
                log.error("Error grouping rows:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('group rows', error, { status: error?.code });
            }
        },
    });
}
