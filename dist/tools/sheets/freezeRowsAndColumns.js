import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { beginSheetsStructureMutation, resolveStructureSheet, ResourceReadHandleParameter } from '../../resourceHandles.js';
import { guardMutation } from '../../readTracker.js';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
export function register(server) {
    server.addTool({
        name: 'freezeRowsAndColumns',
        annotations: sheetWriteAnnotations('freezeRowsAndColumns', true),
        description: 'Freeze top rows and/or left columns; 0 unfreezes. Needs a getSpreadsheetInfo readHandle.',
        parameters: z
            .object({
            readHandle: ResourceReadHandleParameter,
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            sheetName: z
                .string()
                .optional()
                .describe('Default first sheet.'),
            frozenRows: z
                .number()
                .int()
                .min(0)
                .optional(),
            frozenColumns: z
                .number()
                .int()
                .min(0)
                .optional(),
        })
            .refine((data) => data.frozenRows !== undefined || data.frozenColumns !== undefined, {
            message: 'At least one of frozenRows or frozenColumns must be provided.',
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Freezing rows=", `${args.frozenRows ?? 'unchanged'}, cols=${args.frozenColumns ?? 'unchanged'} in spreadsheet ${args.spreadsheetId}`);
            let lease;
            try {
                lease = await beginSheetsStructureMutation({
                    spreadsheetId: args.spreadsheetId, readHandle: args.readHandle,
                    sheets, drive: await getDriveClient(), legacyGuard: () => guardMutation(args.spreadsheetId),
                });
                const { sheetId } = resolveStructureSheet(lease.structure, args);
                await lease.write(() => SheetsHelpers.freezeRowsAndColumns(sheets, args.spreadsheetId, args.sheetName, args.frozenRows, args.frozenColumns, sheetId));
                const parts = [];
                if (args.frozenRows !== undefined) {
                    parts.push(args.frozenRows === 0 ? 'unfroze rows' : `froze top ${args.frozenRows} row(s)`);
                }
                if (args.frozenColumns !== undefined) {
                    parts.push(args.frozenColumns === 0
                        ? 'unfroze columns'
                        : `froze left ${args.frozenColumns} column(s)`);
                }
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nSuccessfully ${parts.join(' and ')}.`;
            }
            catch (error) {
                await lease?.abort();
                log.error("Error freezing rows/columns:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('freeze rows/columns', error, { status: error?.code });
            }
        },
    });
}
