import { guardMutation } from '../../readTracker.js';
import { docsJsonToMarkdown } from '../../markdown-transformer/index.js';

/**
 * The `legacyGuard` a Docs write passes to `beginDocsMutation`. On a detected
 * external change, guardMutation diffs the tracked read against the current
 * markdown. The fetcher returns that content's revision with it, so the guard
 * refreshes both together instead of leaving revisionId stale after a diff
 * (see readTracker.js guardMutation).
 */
export function docsContentGuard(docs, documentId) {
    return () => guardMutation(documentId, {
        contentFetcher: async () => {
            const current = await docs.documents.get({ documentId });
            return { content: docsJsonToMarkdown(current.data), revisionId: current.data.revisionId };
        },
    });
}
