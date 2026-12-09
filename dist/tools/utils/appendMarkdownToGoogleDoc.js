import { guardLocalInputPath } from '../../localPathGuard.js';
import * as fs from 'fs/promises';
import { UserError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDocsClient } from '../../clients.js';
import { DocumentIdParameter, MarkdownConversionError } from '../../types.js';
import * as GDocsHelpers from '../../googleDocsApiHelpers.js';
import { insertMarkdown, formatInsertResult, docsJsonToMarkdown } from '../../markdown-transformer/index.js';
import { guardMutation } from '../../readTracker.js';
import { ReadHandleParameter, beginDocsMutation } from '../../docsHandles.js';
export function register(server) {
    server.addTool({
        name: 'appendMarkdown',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Append formatted Markdown to the end of a Google Doc (same syntax as replaceDocumentWithMarkdown; use appendText for plain text). To change existing content use modifyText, replaceRangeWithMarkdown or replaceDocumentWithMarkdown.',
        parameters: DocumentIdParameter.extend({
            markdown: z.string().optional().describe('Over ~2000 characters, use filePath.'),
            filePath: z.string().optional().describe('Local markdown file; overrides markdown.'),
            addNewlineIfNeeded: z
                .boolean()
                .optional()
                .default(true),
            tabId: z
                .string()
                .optional()
                .describe('Tab ID; default first tab.'),
            firstHeadingAsTitle: z
                .boolean()
                .optional()
                .default(false)
                .describe('Style the first H1 as TITLE.'),
            lineBreakMode: z.enum(['preserve', 'commonmark']).optional().default('commonmark')
                .describe("'preserve' keeps single newlines as soft returns; 'commonmark' folds them to spaces."),
            readHandle: ReadHandleParameter,
        }),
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
            // Resolve markdown content from filePath or inline parameter
            let markdown = args.markdown;
            if (args.filePath) {
                await guardLocalInputPath(args.filePath, lease);
                try {
                    markdown = await fs.readFile(args.filePath, 'utf-8');
                    log.info("Read", `${markdown.length} chars from file: ${args.filePath}`);
                } catch (err) {
                    // A local fs error message carries server-side absolute paths,
                    // so it stays an internal cause (matching appendToGoogleDoc).
                    throw wrapOperationError('read local markdown file', err, { code: err?.code });
                }
            }
            if (!markdown || markdown.length === 0) {
                throw new UserError('Either markdown or filePath must be provided with non-empty content.');
            }
            log.info("Appending markdown to doc", `${args.documentId} (${markdown.length} chars)${args.tabId ? ` in tab ${args.tabId}` : ''}`);
            try {
                // The guard's authorized revision: the validated read handle's on
                // the v2 runtime, the tracked read's on the legacy one.
                const revisionId = lease.revisionId;
                // Optimistic-concurrency guard. The first write carries the revision
                // from our last read; each subsequent write advances to the revision the
                // previous write produced (returned by batchUpdate). This keeps every
                // write in the operation guarded against concurrent edits instead of
                // dropping the guard after the first write (PR #42 review).
                const writeControlChain = GDocsHelpers.createWriteControlChain(revisionId);
                // 1. Get document end index
                const doc = await docs.documents.get({
                    documentId: args.documentId,
                    includeTabsContent: !!args.tabId,
                    fields: args.tabId ? 'tabs' : 'body(content(endIndex))',
                });
                let bodyContent;
                if (args.tabId) {
                    const targetTab = GDocsHelpers.findTabById(doc.data, args.tabId);
                    if (!targetTab) {
                        throw new UserError(`Tab with ID "${args.tabId}" not found in document.`);
                    }
                    if (!targetTab.documentTab) {
                        throw new UserError(`Tab "${args.tabId}" does not have content (may not be a document tab).`);
                    }
                    bodyContent = targetTab.documentTab.body?.content;
                }
                else {
                    bodyContent = doc.data.body?.content;
                }
                if (!bodyContent) {
                    throw new UserError('No content found in document/tab');
                }
                let startIndex = bodyContent[bodyContent.length - 1].endIndex - 1;
                log.info("Document end index:", startIndex);
                // 2. Add spacing if needed
                if (args.addNewlineIfNeeded && startIndex > 1) {
                    const location = { index: startIndex };
                    if (args.tabId) {
                        location.tabId = args.tabId;
                    }
                    const spacingResult = await GDocsHelpers.executeBatchUpdate(docs, args.documentId, [
                        {
                            insertText: {
                                location,
                                text: '\n\n',
                            },
                        },
                    ], writeControlChain.current);
                    writeControlChain.advance(spacingResult);
                    startIndex += 2;
                    log.info("Added spacing, new start index:", startIndex);
                }
                // 3. Convert and append markdown
                const result = await insertMarkdown(docs, args.documentId, markdown, {
                    startIndex,
                    tabId: args.tabId,
                    firstHeadingAsTitle: args.firstHeadingAsTitle,
                    lineBreakMode: args.lineBreakMode,
                    // Carries the current guard; insertMarkdown chains it across its own
                    // split batches so the whole insert stays guarded.
                    writeControl: writeControlChain.current,
                });
                const debugSummary = formatInsertResult(result);
                log.info("Markdown conversion summary:", debugSummary);
                const docUrl = `https://docs.google.com/document/d/${args.documentId}/edit`;
                // insertMarkdown chains the guard across its own internal split batches
                // and returns the final revision as batchUpdate.finalWriteControl; fold
                // that into our chain so trackMutation re-arms the guard against the
                // TRUE post-write revision instead of the pre-insert (spacing-only) one.
                writeControlChain.advance({ writeControl: result.batchUpdate?.finalWriteControl });
                await lease.complete(writeControlChain.current?.requiredRevisionId);
                const warningNote = result.warnings?.length
                    ? ` with ${result.warnings.length} warning${result.warnings.length === 1 ? '' : 's'} (content dropped — see below)`
                    : '';
                return `${docUrl}\nSuccessfully appended ${markdown.length} characters of markdown${warningNote}.\n\n${debugSummary}`;
            }
            catch (error) {
                // Settle the lease as a failed write so a dirty per-handle workspace
                // is retained for recovery rather than silently reclaimed.
                await lease.fail();
                log.error("Error appending markdown:", error.message);
                if (error instanceof UserError || error instanceof MarkdownConversionError) {
                    throw error;
                }
                throw wrapOperationError('append markdown', error, { status: error?.code });
            }
        },
    });
}
