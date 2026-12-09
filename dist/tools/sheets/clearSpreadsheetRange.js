import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
import { guardMutation, trackMutation } from '../../readTracker.js';
import { beginSheetsMutation, prepareSheetValueTargets, ResourceReadHandleParameter } from '../../resourceHandles.js';
export function register(server) {
    server.addTool({
        name: 'clearRange',
        annotations: sheetWriteAnnotations('clearRange', true),
        description: 'Clear values in a range, keeping cells and formatting. Every cell must be inside a readSpreadsheet handle whose values still match.',
        parameters: z.object({
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            range: z.string(),
            readHandle: ResourceReadHandleParameter,
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            const drive = await getDriveClient();
            log.info("Clearing range", `${args.range} in spreadsheet ${args.spreadsheetId}`);
            try {
                const targets = await prepareSheetValueTargets(sheets, args.spreadsheetId, [{ range: args.range }], { clear: true });
                const lease = await beginSheetsMutation({
                    operation: 'clearRange',
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle, drive, sheets, targets,
                    legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                const response = await lease.write(() => SheetsHelpers.clearRange(sheets, args.spreadsheetId, targets[0].canonical));
                const clearedRange = response.clearedRange || args.range;
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully cleared range ${clearedRange}.`;
            }
            catch (error) {
                log.error("Error clearing range in spreadsheet", `${args.spreadsheetId}: ${error.message || error}`);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('clear range', error, { status: error?.code });
            }
        },
    });
}
