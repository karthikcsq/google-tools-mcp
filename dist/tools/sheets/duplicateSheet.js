import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSheetsClient } from '../../clients.js';
export function register(server) {
    server.addTool({
        name: 'duplicateSheet',
        annotations: sheetWriteAnnotations('duplicateSheet'),
        description: 'Duplicate a sheet (tab) with values, formulas, formatting and validation.',
        parameters: z.object({
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            sheetId: z
                .number()
                .int()
                .describe('Numeric sheet ID from getSpreadsheetInfo.'),
            newSheetName: z
                .string()
                .min(1)
                .optional()
                .describe('Default "Copy of <original>".'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Duplicating sheet ID", `${args.sheetId} in spreadsheet ${args.spreadsheetId}${args.newSheetName ? ` as "${args.newSheetName}"` : ''}`);
            try {
                const response = await sheets.spreadsheets.batchUpdate({
                    spreadsheetId: args.spreadsheetId,
                    requestBody: {
                        requests: [
                            {
                                duplicateSheet: {
                                    sourceSheetId: args.sheetId,
                                    newSheetName: args.newSheetName,
                                },
                            },
                        ],
                    },
                });
                const duplicatedSheet = response.data.replies?.[0]?.duplicateSheet?.properties;
                if (!duplicatedSheet) {
                    throw new UserError('Failed to duplicate sheet - no sheet properties returned.');
                }
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully duplicated sheet as "${duplicatedSheet.title}" (Sheet ID: ${duplicatedSheet.sheetId}).`;
            }
            catch (error) {
                log.error("Error duplicating sheet in spreadsheet", `${args.spreadsheetId}: ${error.message || error}`);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('duplicate sheet', error, { status: error?.code });
            }
        },
    });
}
