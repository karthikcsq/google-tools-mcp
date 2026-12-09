import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDocsClient } from '../../clients.js';
import { DocumentIdParameter } from '../../types.js';
import * as GDocsHelpers from '../../googleDocsApiHelpers.js';
import { ReadHandleParameter, beginDocsMutation } from '../../docsHandles.js';
export function register(server) {
    server.addTool({
        name: 'addTab',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Add a tab to a Google Doc, optionally nested, positioned, or with an emoji icon. Returns the new tab ID.',
        parameters: DocumentIdParameter.extend({
            title: z
                .string()
                .optional(),
            parentTabId: z
                .string()
                .optional()
                .describe('Nest under this tab ID; default root.'),
            index: z
                .number()
                .int()
                .min(0)
                .optional()
                .describe('Zero-based position among siblings; default last.'),
            iconEmoji: z
                .string()
                .optional(),
            readHandle: ReadHandleParameter,
        }),
        execute: async (args, { log }) => {
            const docs = await getDocsClient();
            log.info("Adding new tab to doc", args.documentId);
            try {
                // If parentTabId is provided, verify it exists
                if (args.parentTabId) {
                    const docInfo = await docs.documents.get({
                        documentId: args.documentId,
                        includeTabsContent: true,
                        fields: 'tabs(tabProperties,documentTab)',
                    });
                    const parentTab = GDocsHelpers.findTabById(docInfo.data, args.parentTabId);
                    if (!parentTab) {
                        throw publicError(`Parent tab with ID "${args.parentTabId}" not found in document.`);
                    }
                }
                const tabProperties = {};
                if (args.title !== undefined)
                    tabProperties.title = args.title;
                if (args.parentTabId !== undefined)
                    tabProperties.parentTabId = args.parentTabId;
                if (args.index !== undefined)
                    tabProperties.index = args.index;
                if (args.iconEmoji !== undefined)
                    tabProperties.iconEmoji = args.iconEmoji;
                // Document-scoped: adding a tab changes the document's tab
                // structure, so the authorizing read is a whole-document read.
                const lease = await beginDocsMutation(args.documentId, {
                    tabId: null,
                    readHandle: args.readHandle,
                });
                const response = await lease.write(
                    (writeControl) => GDocsHelpers.executeBatchUpdate(docs, args.documentId, [
                        {
                            addDocumentTab: {
                                tabProperties,
                            },
                        },
                    ], writeControl),
                    (result) => result?.writeControl?.requiredRevisionId,
                );
                const newTabProps = response.replies?.[0]?.addDocumentTab?.tabProperties;
                if (newTabProps) {
                    return JSON.stringify({
                        url: `https://docs.google.com/document/d/${args.documentId}/edit`,
                        message: `Successfully added new tab "${newTabProps.title || '(untitled)'}"`,
                        tabId: newTabProps.tabId,
                        title: newTabProps.title,
                        index: newTabProps.index,
                        parentTabId: newTabProps.parentTabId,
                        nestingLevel: newTabProps.nestingLevel,
                    }, null, 2);
                }
                return 'Tab created successfully, but could not retrieve the new tab details.';
            }
            catch (error) {
                log.error("Error adding tab to doc", `${args.documentId}: ${error.message || error}`);
                if (isPublicError(error))
                    throw error;
                if (error.code === 404)
                    throw publicError(`Document not found (ID: ${args.documentId}).`, error);
                if (error.code === 403)
                    throw publicError(`Permission denied for document (ID: ${args.documentId}).`, error);
throw wrapOperationError('add document tab', error, { status: error?.code });
            }
        },
    });
}
