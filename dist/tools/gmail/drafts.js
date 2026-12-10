// Gmail Draft tools
import { z } from 'zod';
import { UserError } from '../../errors.js';
import { getGmailClient } from '../../clients.js';
import { composeFields, buildMessageBody, readablePayload } from './compose.js';

export function register(server) {
    server.addTool({
        name: 'createDraft',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Create a Gmail draft.',
        parameters: z.object(composeFields),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.drafts.create({ userId: 'me', requestBody: { message: await buildMessageBody(gmail, params) } });
            readablePayload(data.message, params.includeBodyHtml);
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'updateDraft',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: "Replace a draft's content.",
        parameters: z.object({
            id: z.string(),
            ...composeFields,
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.drafts.update({ userId: 'me', id: params.id, requestBody: { message: await buildMessageBody(gmail, params) } });
            readablePayload(data.message, params.includeBodyHtml);
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'deleteDraft',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Delete a draft.',
        parameters: z.object({
            id: z.string(),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.drafts.delete({ userId: 'me', id: params.id });
            return JSON.stringify(data || { success: true });
        },
    });

    server.addTool({
        name: 'getDraft',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'Get a draft.',
        parameters: z.object({
            id: z.string(),
            includeBodyHtml: z.boolean().optional(),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.drafts.get({ userId: 'me', id: params.id, format: 'full' });
            readablePayload(data.message, params.includeBodyHtml);
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'listDrafts',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'List drafts.',
        parameters: z.object({
            maxResults: z.number().optional(),
            q: z.string().optional(),
            includeSpamTrash: z.boolean().optional(),
            includeBodyHtml: z.boolean().optional(),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const drafts = [];
            let pageToken;
            do {
                const { data } = await gmail.users.drafts.list({ userId: 'me', ...params, ...(pageToken && { pageToken }) });
                drafts.push(...(data.drafts || []));
                pageToken = data.nextPageToken;
            } while (pageToken);
            for (const draft of drafts) readablePayload(draft.message, params.includeBodyHtml);
            return JSON.stringify(drafts);
        },
    });

    server.addTool({
        name: 'sendDraft',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Send a saved draft. Use sendMessage to compose a new message.',
        parameters: z.object({
            id: z.string(),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            try {
                const { data } = await gmail.users.drafts.send({ userId: 'me', requestBody: { id: params.id } });
                return JSON.stringify(data);
            } catch (error) {
                throw new UserError('Error sending draft, are you sure you have at least one recipient?', error);
            }
        },
    });
}
