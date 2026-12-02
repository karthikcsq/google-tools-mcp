// Gmail Draft tools
import { z } from 'zod';
import { UserError } from '../../errors.js';
import { getGmailClient } from '../../clients.js';
import { processMessagePart, constructRawMessage, constructRawMessageWithAttachments } from '../../helpers.js';

export function register(server) {
    server.addTool({
        name: 'createDraft',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Create a draft email in Gmail. Set quoteThread to append the prior message when composing a threaded reply (default false).',
        parameters: z.object({
            raw: z.string().optional().describe("The entire email message in base64url encoded RFC 2822 format, ignores params.to, cc, bcc, subject, body, includeBodyHtml if provided"),
            threadId: z.string().optional().describe("The thread ID to associate this draft with"),
            quoteThread: z.boolean().optional().describe("Append a quote when composing with threadId. Defaults to false. Ignored with raw."),
            to: z.array(z.string()).optional().describe("List of recipient email addresses. Each entry must be either 'addr@example.com' or 'Display Name <addr@example.com>'; non-ASCII display names are RFC 2047 encoded automatically. Other RFC 5322 forms (groups, comments, a quoted display name containing a '<') are sent through unencoded."),
            cc: z.array(z.string()).optional().describe("List of CC recipient email addresses"),
            bcc: z.array(z.string()).optional().describe("List of BCC recipient email addresses"),
            subject: z.string().optional().describe("The subject of the email"),
            body: z.string().optional().describe("The body of the email. Supports plain text or HTML (auto-detected). Use HTML tags like <p>, <br>, <b> for formatted emails."),
            attachments: z.array(z.object({
                filename: z.string().describe("Attachment file name"),
                mimeType: z.string().describe("MIME type of the attachment. Must be an RFC 2045 media type of the form 'type/subtype' (e.g. 'application/pdf'); anything else is rejected."),
                base64Data: z.string().describe("Base64 encoded attachment data"),
            })).optional().describe("File attachments to include"),
            includeBodyHtml: z.boolean().optional().describe("Whether to include the parsed HTML in the return for each body"),
        }),
        execute: async (params, { log }) => {
            const gmail = await getGmailClient();
            let raw = params.raw;
            if (!raw) {
                if (params.attachments?.length) {
                    raw = await constructRawMessageWithAttachments(gmail, params);
                } else {
                    raw = await constructRawMessage(gmail, params);
                }
            }
            const createParams = { userId: 'me', requestBody: { message: { raw } } };
            if (params.threadId && createParams.requestBody?.message) {
                createParams.requestBody.message.threadId = params.threadId;
            }
            const { data } = await gmail.users.drafts.create(createParams);
            if (data.message?.payload) {
                data.message.payload = processMessagePart(data.message.payload, params.includeBodyHtml);
            }
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'updateDraft',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Update an existing draft\'s content. Replaces the draft message with new content. Set quoteThread to append the prior message (default false).',
        parameters: z.object({
            id: z.string().describe("The ID of the draft to update"),
            raw: z.string().optional().describe("The entire email message in base64url encoded RFC 2822 format, ignores other params if provided"),
            threadId: z.string().optional().describe("The thread ID to associate this draft with"),
            quoteThread: z.boolean().optional().describe("Append a quote when composing with threadId. Defaults to false. Ignored with raw."),
            to: z.array(z.string()).optional().describe("List of recipient email addresses. Each entry must be either 'addr@example.com' or 'Display Name <addr@example.com>'; non-ASCII display names are RFC 2047 encoded automatically. Other RFC 5322 forms (groups, comments, a quoted display name containing a '<') are sent through unencoded."),
            cc: z.array(z.string()).optional().describe("List of CC recipient email addresses"),
            bcc: z.array(z.string()).optional().describe("List of BCC recipient email addresses"),
            subject: z.string().optional().describe("The subject of the email"),
            body: z.string().optional().describe("The body of the email. Supports plain text or HTML (auto-detected). Use HTML tags like <p>, <br>, <b> for formatted emails."),
            attachments: z.array(z.object({
                filename: z.string().describe("Attachment file name"),
                mimeType: z.string().describe("MIME type of the attachment. Must be an RFC 2045 media type of the form 'type/subtype' (e.g. 'application/pdf'); anything else is rejected."),
                base64Data: z.string().describe("Base64 encoded attachment data"),
            })).optional().describe("File attachments to include"),
            includeBodyHtml: z.boolean().optional().describe("Whether to include the parsed HTML in the return for each body"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            let raw = params.raw;
            if (!raw) {
                if (params.attachments?.length) {
                    raw = await constructRawMessageWithAttachments(gmail, params);
                } else {
                    raw = await constructRawMessage(gmail, params);
                }
            }
            const updateParams = { userId: 'me', id: params.id, requestBody: { message: { raw } } };
            if (params.threadId && updateParams.requestBody?.message) {
                updateParams.requestBody.message.threadId = params.threadId;
            }
            const { data } = await gmail.users.drafts.update(updateParams);
            if (data.message?.payload) {
                data.message.payload = processMessagePart(data.message.payload, params.includeBodyHtml);
            }
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'deleteDraft',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Delete a draft',
        parameters: z.object({
            id: z.string().describe("The ID of the draft to delete"),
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
        description: 'Get a specific draft by ID',
        parameters: z.object({
            id: z.string().describe("The ID of the draft to retrieve"),
            includeBodyHtml: z.boolean().optional().describe("Whether to include the parsed HTML in the return for each body"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.drafts.get({ userId: 'me', id: params.id, format: 'full' });
            if (data.message?.payload) {
                data.message.payload = processMessagePart(data.message.payload, params.includeBodyHtml);
            }
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'listDrafts',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'List drafts in the user\'s mailbox',
        parameters: z.object({
            maxResults: z.number().optional().describe("Maximum number of drafts to return (1-500)"),
            q: z.string().optional().describe("Only return drafts matching the specified query"),
            includeSpamTrash: z.boolean().optional().describe("Include drafts from SPAM and TRASH"),
            includeBodyHtml: z.boolean().optional().describe("Whether to include the parsed HTML in the return for each body"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            let drafts = [];
            const { data } = await gmail.users.drafts.list({ userId: 'me', ...params });
            drafts.push(...(data.drafts || []));
            let pageToken = data.nextPageToken;
            while (pageToken) {
                const { data: nextData } = await gmail.users.drafts.list({ userId: 'me', ...params, pageToken });
                drafts.push(...(nextData.drafts || []));
                pageToken = nextData.nextPageToken;
            }
            drafts = drafts.map(draft => {
                if (draft.message?.payload) {
                    draft.message.payload = processMessagePart(draft.message.payload, params.includeBodyHtml);
                }
                return draft;
            });
            return JSON.stringify(drafts);
        },
    });

    server.addTool({
        name: 'sendDraft',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Send an existing draft. Use sendMessage to compose and deliver a new message.',
        parameters: z.object({
            id: z.string().describe("The ID of the draft to send"),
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
