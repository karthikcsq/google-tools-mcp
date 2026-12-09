import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDriveClient, getSheetsClient } from '../../clients.js';
import { trackRead } from '../../readTracker.js';
import { mintSheetsReadHandle, readSheetsStructureBaseline } from '../../resourceHandles.js';
export function register(server) {
    server.addTool({
        name: 'getSpreadsheetInfo',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'Get spreadsheet title, URL, sheets with IDs and sizes, charts and tables. Its readHandle authorizes structure changes. Use readSpreadsheet for values.',
        parameters: z.object({
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            const drive = await getDriveClient();
            log.info("Getting info for spreadsheet:", args.spreadsheetId);
            try {
                const baseline = await readSheetsStructureBaseline({ drive, sheets, spreadsheetId: args.spreadsheetId });
                trackRead(args.spreadsheetId);
                await mintSheetsReadHandle(args.spreadsheetId, baseline);
                const sheetList = baseline.observedStructure.sheets || [];
                return JSON.stringify({
                    title: baseline.title,
                    id: args.spreadsheetId,
                    url: `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}`,
                    sheets: sheetList.map((sheet) => {
                        return {
                            title: sheet.title,
                            sheetId: sheet.sheetId,
                            rows: sheet.rowCount,
                            columns: sheet.columnCount,
                            hidden: sheet.hidden,
                            frozenRowCount: sheet.frozenRowCount,
                            frozenColumnCount: sheet.frozenColumnCount,
                            rowGroups: sheet.rowGroups,
                            rowGroupCount: sheet.rowGroupCount,
                            rowGroupsTruncated: sheet.rowGroupsTruncated,
                            charts: sheet.charts.map((chart) => ({ chartId: chart.chartId, position: chart.position, spec: chart.spec })),
                            tables: sheet.tables.map((table) => ({ tableId: table.tableId, name: table.name, range: table.range })),
                        };
                    }),
                }, null, 2);
            }
            catch (error) {
                log.error("Error getting spreadsheet info", `${args.spreadsheetId}: ${error.message || error}`);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('get spreadsheet info', error, { status: error?.code });
            }
        },
    });
}
