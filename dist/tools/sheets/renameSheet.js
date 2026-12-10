import { sheetWriteAnnotations } from './writeAnnotations.js';
import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { resolveStructureSheet, ResourceReadHandleParameter } from '../../resourceHandles.js';
import { beginStructureWrite } from './structureMutation.js';
import { getSheetsClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'renameSheet',
        annotations: sheetWriteAnnotations('renameSheet', true),
        description: 'Rename a sheet (tab). Needs a getSpreadsheetInfo readHandle.',
        parameters: z.object({
            readHandle: ResourceReadHandleParameter,
            spreadsheetId: z
                .string(),
            sheetId: z
                .number()
                .int()
                .describe('Numeric sheet ID from getSpreadsheetInfo.'),
            newName: z.string().min(1),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Renaming sheet ID", `${args.sheetId} to "${args.newName}" in spreadsheet ${args.spreadsheetId}`);
            let lease;
            try {
                lease = await beginStructureWrite(args, sheets);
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
                throw toolError(error, 'rename sheet');
            }
        },
    });
}
