import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDocsClient } from '../../clients.js';
import { DocumentIdParameter } from '../../types.js';
import * as GDocsHelpers from '../../googleDocsApiHelpers.js';
import { docsJsonToMarkdown } from '../../markdown-transformer/index.js';
import { guardMutation } from '../../readTracker.js';
import { ReadHandleParameter, beginDocsMutation } from '../../docsHandles.js';
const FindAndReplaceParameters = DocumentIdParameter.extend({
    findText: z.string().min(1),
    replaceText: z
        .string(),
    matchCase: z
        .boolean()
        .optional(),
    tabId: z
        .string()
        .optional()
        .describe('Limit to one tab; default all tabs.'),
    readHandle: ReadHandleParameter,
});
export function register(server) {
    server.addTool({
        name: 'findAndReplace',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Replace every match throughout a Google Doc or tab; empty replaceText deletes. Use modifyText for one occurrence. Changes visible text only: to fix a link target use modifyText with style.linkUrl.',
        parameters: FindAndReplaceParameters,
        execute: async (args, { log }) => {
            const docs = await getDocsClient();
            const lease = await beginDocsMutation(args.documentId, {
                rearmWholeDocument: true,
                tabId: args.tabId ?? null,
                readHandle: args.readHandle,
                legacyGuard: () => guardMutation(args.documentId, {
                    contentFetcher: async () => {
                        const current = await docs.documents.get({ documentId: args.documentId });
                        // Return the revision this content came from alongside the
                        // content itself so guardMutation can refresh both together
                        // instead of leaving revisionId stale after a diff (see
                        // readTracker.js guardMutation for why that matters).
                        return { content: docsJsonToMarkdown(current.data), revisionId: current.data.revisionId };
                    },
                }),
            });
            log.info("findAndReplace diagnostic:", `findAndReplace in doc ${args.documentId}: "${args.findText}" → "${args.replaceText}"` +
                `${args.matchCase ? ' (case-sensitive)' : ''}` +
                `${args.tabId ? ` (tab: ${args.tabId})` : ''}`);
            try {
                // No explicit default-color styling here (issue #14 audit):
                // Docs API's ReplaceAllTextRequest inherits the text style of
                // the range being replaced — it doesn't create style-less
                // text the way a bare insertText does. Whatever explicit or
                // inherited color the matched text already had (including a
                // prior default-color paint from this server) carries over,
                // so there is no "undefined color" gap to close for this
                // path. See tests/findAndReplace.test.js for the regression
                // guard on this (no extra style request emitted).
                const request = {
                    replaceAllText: {
                        containsText: {
                            text: args.findText,
                            matchCase: args.matchCase ?? false,
                        },
                        replaceText: args.replaceText,
                        ...(args.tabId && { tabsCriteria: { tabIds: [args.tabId] } }),
                    },
                };
                const response = await lease.write(
                    (writeControl) => GDocsHelpers.executeBatchUpdate(docs, args.documentId, [request], writeControl),
                    (result) => result?.writeControl?.requiredRevisionId,
                );
                const changed = response.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0;
                const docUrl = `https://docs.google.com/document/d/${args.documentId}/edit`;
                return `${docUrl}\nReplaced ${changed} occurrence(s) of "${args.findText}" with "${args.replaceText}".`;
            }
            catch (error) {
                log.error("Error in findAndReplace for doc", `${args.documentId}: ${error.message || error}`);
                if (isPublicError(error))
                    throw error;
throw wrapOperationError('find and replace document text', error, { status: error?.code });
            }
        },
    });
}
