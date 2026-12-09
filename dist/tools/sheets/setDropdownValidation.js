import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
import { guardMutation } from '../../readTracker.js';
import { beginSheetsCellStateMutation, prepareSheetRangeTargets, ResourceReadHandleParameter } from '../../resourceHandles.js';
export function register(server) {
    server.addTool({
        name: 'setDropdownValidation',
        annotations: sheetWriteAnnotations('setDropdownValidation', true),
        description: 'Add a dropdown to a range, or remove it by omitting values. Needs a readCellFormat readHandle for the exact range.',
        parameters: z.object({
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            range: z
                .string(),
            values: z
                .array(z.string())
                .optional()
                .describe('Allowed options; omit to remove the dropdown.'),
            strict: z
                .boolean()
                .optional()
                .default(true)
                .describe('Reject other input.'),
            inputMessage: z
                .string()
                .optional(),
            readHandle: ResourceReadHandleParameter,
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            const drive = await getDriveClient();
            const isClearing = !args.values || args.values.length === 0;
            log.info("Updating dropdown validation:", isClearing
                ? `Clearing dropdown validation on "${args.range}" in spreadsheet ${args.spreadsheetId}`
                : `Setting dropdown validation on "${args.range}" with ${args.values.length} options in spreadsheet ${args.spreadsheetId}`);
            try {
                const targets = await prepareSheetRangeTargets(sheets, args.spreadsheetId, [args.range]);
                const lease = await beginSheetsCellStateMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle, drive, sheets,
                    targets,
                    legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                await lease.write(() => SheetsHelpers.setDropdownValidation(
                    sheets, args.spreadsheetId, targets[0].canonical, args.values, args.strict, args.inputMessage,
                ));
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                if (isClearing) {
                    return `${sheetUrl}\nSuccessfully removed dropdown validation from range "${args.range}".`;
                }
                return `${sheetUrl}\nSuccessfully added dropdown validation to range "${args.range}" with ${args.values.length} options: ${args.values.join(', ')}.`;
            }
            catch (error) {
                log.error("Error setting dropdown validation:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('set dropdown validation', error, { status: error?.code });
            }
        },
    });
}
