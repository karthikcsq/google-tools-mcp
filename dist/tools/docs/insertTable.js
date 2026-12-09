import { toolError } from '../toolErrors.js';
import { z } from 'zod';
import { getDocsClient } from '../../clients.js';
import { DocumentIdParameter } from '../../types.js';
import * as GDocsHelpers from '../../googleDocsApiHelpers.js';
import { ReadHandleParameter, beginDocsMutation } from '../../docsHandles.js';
export function register(server) {
    server.addTool({
        name: 'insertTable',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Insert an empty table into a Google Doc. Use insertTableWithData to fill it.',
        parameters: DocumentIdParameter.extend({
            rows: z.number().int().min(1),
            columns: z.number().int().min(1),
            index: z
                .number()
                .int()
                .min(1)
                .describe("1-based index; find with readDocument format='index'."),
            tabId: z
                .string()
                .optional(),
            readHandle: ReadHandleParameter,
        }),
        execute: async (args, { log }) => {
            const docs = await getDocsClient();
            log.info("Inserting", `${args.rows}x${args.columns} table in doc ${args.documentId} at index ${args.index}${args.tabId ? ` (tab: ${args.tabId})` : ''}`);
            try {
                if (args.tabId) await GDocsHelpers.assertDocumentTab(docs, args.documentId, args.tabId);
                const lease = await beginDocsMutation(args.documentId, {
                    tabId: args.tabId ?? null,
                    readHandle: args.readHandle,
                });
                await lease.write(
                    (writeControl) => GDocsHelpers.createTable(docs, args.documentId, args.rows, args.columns, args.index, args.tabId, writeControl),
                    (response) => response?.writeControl?.requiredRevisionId,
                );
                const docUrl = `https://docs.google.com/document/d/${args.documentId}/edit`;
                return `${docUrl}\nSuccessfully inserted a ${args.rows}x${args.columns} table at index ${args.index}${args.tabId ? ` in tab ${args.tabId}` : ''}.`;
            }
            catch (error) {
                log.error("Error inserting table in doc", `${args.documentId}: ${error.message || error}`);
                throw toolError(error, 'insert document table');
            }
        },
    });
}
