import { z } from 'zod';
import { getDocsClient } from '../../clients.js';
import { DocumentIdParameter } from '../../types.js';
import { textSearchFields, findTextOccurrencesInDoc } from '../../googleDocsApiHelpers.js';

export function register(server) {
    server.addTool({
        name: 'findText',
        description: 'Read-only exact text search. Returns bounded UTF-16 Docs indices and context; use readDocument format=index for wider structure.',
        parameters: DocumentIdParameter.extend({
            textToFind: z.string().min(1).max(10000),
            tabId: z.string().optional(),
            maxMatches: z.number().int().min(1).max(100).optional().default(20),
        }),
        execute: async (args, { log }) => {
            const docs = await getDocsClient();
            const response = await docs.documents.get({
                documentId: args.documentId, includeTabsContent: Boolean(args.tabId),
                fields: `revisionId,${args.tabId ? 'tabs' : textSearchFields()}`,
            });
            const limit = args.maxMatches ?? 20;
            const matches = findTextOccurrencesInDoc(response.data, args.textToFind, args.tabId, limit + 1);
            const truncated = matches.length > limit;
            if (truncated) matches.pop();
            const payload = { documentId: args.documentId, tabId: args.tabId ?? null, revisionId: response.data?.revisionId ?? null, matches, truncated };
            log.info('Found document text matches:', matches.length, args.documentId);
            return JSON.stringify(payload, null, 2);
        },
    });
}
