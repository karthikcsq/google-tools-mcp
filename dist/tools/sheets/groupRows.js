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
        description: 'Create collapsible row groups. Needs a getSpreadsheetInfo readHandle.',
        parameters: z.object({
            readHandle: ResourceReadHandleParameter,
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            sheetName: z
                .string()
                .optional()
                .describe('Default first sheet.'),
            groups: z
                .array(z.object({
                startRowIndex: z
                    .number()
                    .int()
                    .describe('1-based, inclusive.'),
                endRowIndex: z
                    .number()
                    .int()
                    .describe('1-based, inclusive.'),
            }))
                .min(1),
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
