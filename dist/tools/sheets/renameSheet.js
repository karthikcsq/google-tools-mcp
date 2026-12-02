import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { beginSheetsStructureMutation, resolveStructureSheet, ResourceReadHandleParameter } from '../../resourceHandles.js';
import { guardMutation } from '../../readTracker.js';
import { getDriveClient, getSheetsClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'renameSheet',
        annotations: sheetWriteAnnotations('renameSheet', true),
        description: 'Renames a sheet (tab) in a spreadsheet. Use getSpreadsheetInfo to find the numeric sheet ID.',
        parameters: z.object({
            readHandle: ResourceReadHandleParameter,
            spreadsheetId: z
                .string()
                .describe('The spreadsheet ID — the long string between /d/ and /edit in a Google Sheets URL.'),
            sheetId: z
                .number()
                .int()
                .describe('The numeric sheet ID to rename. Use getSpreadsheetInfo to find sheet IDs.'),
            newName: z.string().min(1).describe('The new name for the sheet.'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Renaming sheet ID", `${args.sheetId} to "${args.newName}" in spreadsheet ${args.spreadsheetId}`);
            let lease;
            try {
                lease = await beginSheetsStructureMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle,
                    sheets, drive: await getDriveClient(), legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                resolveStructureSheet(lease.structure, args);
                await lease.write(() => sheets.spreadsheets.batchUpdate({
                    spreadsheetId: args.spreadsheetId,
                    requestBody: {
                        requests: [
                            {
                                updateSheetProperties: {
                                    properties: {
                                        sheetId: args.sheetId,
                                        title: args.newName,
                                    },
                                    fields: 'title',
                                },
                            },
                        ],
                    },
                }));
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully renamed sheet (ID: ${args.sheetId}) to "${args.newName}".`;
            }
            catch (error) {
                await lease?.abort();
                log.error("Error renaming sheet in spreadsheet", `${args.spreadsheetId}: ${error.message || error}`);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('rename sheet', error, { status: error?.code });
            }
        },
    });
}
