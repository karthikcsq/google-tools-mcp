import { z } from 'zod';
import { constructRawMessage, constructRawMessageWithAttachments } from '../../helpers.js';

export const AttachmentsParameter = z.array(z.object({
    filename: z.string(),
    mimeType: z.string().describe('type/subtype, e.g. application/pdf.'),
    base64Data: z.string(),
})).optional();

/** Message content fields shared by sendMessage, createDraft and updateDraft. */
export const composeFields = {
    raw: z.string().optional().describe('Complete base64url RFC 2822 message; other content fields are ignored.'),
    threadId: z.string().optional(),
    quoteThread: z.boolean().optional().describe('Quote the prior message when threadId is set.'),
    to: z.array(z.string()).optional().describe("'addr@example.com' or 'Name <addr@example.com>'."),
    cc: z.array(z.string()).optional(),
    bcc: z.array(z.string()).optional(),
    subject: z.string().optional(),
    body: z.string().optional().describe('Plain text or HTML (auto-detected).'),
    attachments: AttachmentsParameter,
    includeBodyHtml: z.boolean().optional(),
};

/** The caller's raw message, or one built from the content fields. */
export async function buildRawMessage(gmail, params) {
    if (params.raw) return params.raw;
    return params.attachments?.length
        ? constructRawMessageWithAttachments(gmail, params)
        : constructRawMessage(gmail, params);
}
