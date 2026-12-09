import { sheetWriteAnnotations } from './writeAnnotations.js';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getSheetsClient } from '../../clients.js';
import * as SheetsHelpers from '../../googleSheetsApiHelpers.js';
export function register(server) {
    server.addTool({
        name: 'insertChart',
        annotations: sheetWriteAnnotations('insertChart'),
        description: 'Insert a chart overlay anchored at a cell: bar, column, line, area, scatter, pie, donut or treemap (needs label, parent label with "" for roots, and size columns).',
        parameters: z.object({
            spreadsheetId: z
                .string()
                .describe('Google Sheets spreadsheet ID (from its URL).'),
            sheetName: z
                .string()
                .optional()
                .describe('Default first sheet.'),
            chartType: z
                .enum(['BAR', 'COLUMN', 'LINE', 'AREA', 'SCATTER', 'PIE', 'DONUT', 'TREEMAP']),
            stackedType: z
                .enum(['NOT_STACKED', 'STACKED', 'PERCENT_STACKED'])
                .default('NOT_STACKED'),
            title: z.string().optional(),
            dataRange: z
                .string()
                .describe('Include the header row.'),
            headerRow: z
                .boolean()
                .default(true),
            // Column indices for flexible data mapping
            labelColumnIndex: z
                .number()
                .int()
                .min(1)
                .optional()
                .describe('Pie/donut/treemap: 1-based label column.'),
            parentColumnIndex: z
                .number()
                .int()
                .min(1)
                .optional()
                .describe('Treemap: 1-based parent label column.'),
            valueColumnIndex: z
                .number()
                .int()
                .min(1)
                .optional()
                .describe('Pie/donut/treemap: 1-based value column.'),
            // Chart position and size
            anchorRow: z
                .number()
                .int()
                .min(0)
                .default(0)
                .describe('0-based.'),
            anchorColumn: z
                .number()
                .int()
                .min(0)
                .default(6)
                .describe('0-based.'),
            offsetXPixels: z
                .number()
                .int()
                .default(0),
            offsetYPixels: z
                .number()
                .int()
                .default(0),
            widthPixels: z.number().int().default(600),
            heightPixels: z.number().int().default(400),
        }),
        execute: async (args, { log }) => {
            const sheets = await getSheetsClient();
            log.info("Inserting", `${args.chartType} chart into spreadsheet ${args.spreadsheetId}`);
            try {
                const sheetId = await SheetsHelpers.resolveSheetId(sheets, args.spreadsheetId, args.sheetName);
                const { a1Range } = SheetsHelpers.parseRange(args.dataRange);
                const gridRange = SheetsHelpers.parseA1ToGridRange(a1Range, sheetId);
                const startRow = gridRange.startRowIndex ?? 0;
                const endRow = gridRange.endRowIndex ?? startRow + 1;
                const startCol = gridRange.startColumnIndex ?? 0;
                const endCol = gridRange.endColumnIndex ?? startCol + 1;
                const dataStartRow = args.headerRow ? startRow + 1 : startRow;
                const labelCol = startCol + (args.labelColumnIndex ? args.labelColumnIndex - 1 : 0);
                const valueCol = startCol + (args.valueColumnIndex ? args.valueColumnIndex - 1 : 1);
                const parentCol = startCol + (args.parentColumnIndex ? args.parentColumnIndex - 1 : 0);
                const makeSourceRange = (colStart, colEnd, rowStart = dataStartRow) => ({
                    sources: [
                        {
                            sheetId,
                            startRowIndex: rowStart,
                            endRowIndex: endRow,
                            startColumnIndex: colStart,
                            endColumnIndex: colEnd,
                        },
                    ],
                });
                let chartSpec = {};
                if (args.chartType === 'PIE' || args.chartType === 'DONUT') {
                    chartSpec.pieChart = {
                        legendPosition: 'LABELED_LEGEND',
                        pieHole: args.chartType === 'DONUT' ? 0.5 : 0,
                        domain: {
                            data: { sourceRange: makeSourceRange(labelCol, labelCol + 1) },
                        },
                        series: {
                            data: { sourceRange: makeSourceRange(valueCol, valueCol + 1) },
                        },
                    };
                }
                else if (args.chartType === 'TREEMAP') {
                    chartSpec.treemapChart = {
                        labels: {
                            sourceRange: makeSourceRange(labelCol, labelCol + 1),
                        },
                        parentLabels: {
                            sourceRange: makeSourceRange(parentCol, parentCol + 1),
                        },
                        sizeData: {
                            sourceRange: makeSourceRange(valueCol, valueCol + 1),
                        },
                        colorData: {
                            sourceRange: makeSourceRange(valueCol, valueCol + 1),
                        },
                    };
                }
                else {
                    // Basic chart types: BAR, COLUMN, LINE, AREA, SCATTER
                    // Each series must be a separate entry with a single-column source range.
                    const seriesCount = endCol - startCol - 1;
                    const series = Array.from({ length: seriesCount }, (_, i) => ({
                        series: {
                            sourceRange: {
                                sources: [
                                    {
                                        sheetId,
                                        startRowIndex: startRow, // include header so Sheets names the series automatically
                                        endRowIndex: endRow,
                                        startColumnIndex: startCol + 1 + i,
                                        endColumnIndex: startCol + 2 + i,
                                    },
                                ],
                            },
                        },
                        targetAxis: 'LEFT_AXIS',
                    }));
                    chartSpec.basicChart = {
                        chartType: args.chartType,
                        stackedType: args.stackedType,
                        legendPosition: 'BOTTOM_LEGEND',
                        axis: [
                            { position: 'BOTTOM_AXIS', title: '' },
                            { position: 'LEFT_AXIS', title: '' },
                        ],
                        domains: [
                            {
                                domain: {
                                    sourceRange: {
                                        sources: [
                                            {
                                                sheetId,
                                                startRowIndex: startRow,
                                                endRowIndex: endRow,
                                                startColumnIndex: startCol,
                                                endColumnIndex: startCol + 1,
                                            },
                                        ],
                                    },
                                },
                                reversed: false,
                            },
                        ],
                        series,
                        headerCount: args.headerRow ? 1 : 0,
                    };
                }
                if (args.title) {
                    chartSpec.title = args.title;
                }
                const response = await sheets.spreadsheets.batchUpdate({
                    spreadsheetId: args.spreadsheetId,
                    requestBody: {
                        requests: [
                            {
                                addChart: {
                                    chart: {
                                        spec: chartSpec,
                                        position: {
                                            overlayPosition: {
                                                anchorCell: {
                                                    sheetId,
                                                    rowIndex: args.anchorRow,
                                                    columnIndex: args.anchorColumn,
                                                },
                                                offsetXPixels: args.offsetXPixels,
                                                offsetYPixels: args.offsetYPixels,
                                                widthPixels: args.widthPixels,
                                                heightPixels: args.heightPixels,
                                            },
                                        },
                                    },
                                },
                            },
                        ],
                    },
                });
                const chartId = response.data.replies?.[0]?.addChart?.chart?.chartId;
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${args.spreadsheetId}/edit`;
                return `${sheetUrl}\nChart created successfully${chartId ? ` (Chart ID: ${chartId})` : ''}.`;
            }
            catch (error) {
                log.error("Error inserting chart:", error.message || error);
                if (error instanceof UserError)
                    throw error;
                throw wrapOperationError('insert chart', error, { status: error?.code });
            }
        },
    });
}
