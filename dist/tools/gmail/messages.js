import { getMissingScope } from '../../authScopes.js';
// Gmail Message tools
import { describeGoogleFailure } from '../../errors.js';
import { z } from 'zod';
import { getGmailClient } from '../../clients.js';
import { processMessagePart, constructRawMessage, constructRawMessageWithAttachments, findHeader, formatEmailList, getNestedHistory, getPlainTextBody, isHtmlBody, formatMessageForOutput } from '../../helpers.js';
import { assembleMultipart, assembleSinglePart, encodeAddressList, encodeHeaderValue, foldHeader, toBase64Url } from '../../mime.js';

export function register(server) {
    server.addTool({
        name: 'sendMessage',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Send an email message to specified recipients. Use sendDraft to deliver a saved draft or replyMessage to answer an existing message. Set quoteThread to append the prior message when composing a threaded reply (default false).',
        parameters: z.object({
            raw: z.string().optional().describe("The entire email message in base64url encoded RFC 2822 format, ignores to, cc, bcc, subject, body if provided"),
            threadId: z.string().optional().describe("The thread ID to associate this message with"),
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
            const sendParams = { userId: 'me', requestBody: { raw } };
            if (params.threadId && sendParams.requestBody) {
                sendParams.requestBody.threadId = params.threadId;
            }
            const { data } = await gmail.users.messages.send(sendParams);
            if (data.payload) {
                data.payload = processMessagePart(data.payload, params.includeBodyHtml);
            }
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'replyMessage',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Reply to a message. Use forwardMessage to share the original with new recipients. Automatically handles To/Cc recipients, subject prefix, threading headers, and quoted content. Use replyAll to include all original recipients.',
        parameters: z.object({
            messageId: z.string().describe("The ID of the message to reply to"),
            body: z.string().describe("The reply body text. Supports plain text or HTML (auto-detected). Use HTML tags like <p>, <br>, <b> for formatted replies."),
            replyAll: z.boolean().optional().describe("If true, reply to all original recipients (To + Cc minus yourself). Default: false"),
            to: z.array(z.string()).optional().describe("Override recipient list (if omitted, replies to sender or Reply-To). Each entry must be either 'addr@example.com' or 'Display Name <addr@example.com>'; non-ASCII display names are RFC 2047 encoded automatically. Other RFC 5322 forms (groups, comments, a quoted display name containing a '<') are sent through unencoded."),
            cc: z.array(z.string()).optional().describe("Override CC list (if omitted and replyAll, uses original To + Cc minus yourself)"),
            bcc: z.array(z.string()).optional().describe("Optional BCC recipients"),
            attachments: z.array(z.object({
                filename: z.string().describe("Attachment file name"),
                mimeType: z.string().describe("MIME type of the attachment. Must be an RFC 2045 media type of the form 'type/subtype' (e.g. 'application/pdf'); anything else is rejected."),
                base64Data: z.string().describe("Base64 encoded attachment data"),
            })).optional().describe("Optional attachments to include in the reply"),
            includeBodyHtml: z.boolean().optional().describe("Whether to include the parsed HTML in the return"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            // Fetch original message
            const { data: original } = await gmail.users.messages.get({ userId: 'me', id: params.messageId, format: 'full' });
            const headers = original.payload?.headers || [];
            const threadId = original.threadId;
            // Get sender info for quoted content
            const fromHeader = findHeader(headers, 'reply-to') || findHeader(headers, 'from');
            const dateHeader = findHeader(headers, 'date');
            const originalSubject = findHeader(headers, 'subject') || '';
            const messageIdHeader = findHeader(headers, 'message-id');
            const referencesHeader = findHeader(headers, 'references');
            // Build subject
            let subject = originalSubject;
            if (!subject.toLowerCase().startsWith('re:')) {
                subject = `Re: ${subject}`;
            }
            // Build recipients
            let to = params.to;
            let cc = params.cc;
            if (!to) {
                to = fromHeader ? [fromHeader] : [];
            }
            if (!cc && params.replyAll) {
                // Get own email for exclusion
                const { data: profile } = await gmail.users.getProfile({ userId: 'me' });
                const myEmail = profile.emailAddress?.toLowerCase();
                const originalTo = formatEmailList(findHeader(headers, 'to'));
                const originalCc = formatEmailList(findHeader(headers, 'cc'));
                const allRecipients = [...originalTo, ...originalCc].filter(
                    email => !email.toLowerCase().includes(myEmail)
                );
                // Remove the sender from CC since they're in To
                cc = allRecipients.filter(email => !to.some(t => email.toLowerCase().includes(t.toLowerCase())));
            }
            // Build threading headers
            const references = [];
            if (referencesHeader) references.push(...referencesHeader.split(' '));
            if (messageIdHeader) references.push(messageIdHeader);
            // Build quoted content from the original message
            let quotedContent = '';
            if (original.payload) {
                const originalBody = getNestedHistory(original.payload);
                if (originalBody && fromHeader && dateHeader) {
                    quotedContent = `\n\nOn ${dateHeader} ${fromHeader} wrote:\n\n${originalBody}`;
                }
            }
            const fullBody = params.body + quotedContent;
            // Build raw message
            // Display names are encoded; the addr-spec, In-Reply-To and
            // References are protocol atoms copied verbatim from Gmail and are
            // never encoded (RFC 2047 §5 forbids encoded-words there).
            const msgHeaders = [];
            if (to?.length) msgHeaders.push(foldHeader('To', encodeAddressList(to)));
            if (cc?.length) msgHeaders.push(foldHeader('Cc', encodeAddressList(cc)));
            if (params.bcc?.length) msgHeaders.push(foldHeader('Bcc', encodeAddressList(params.bcc)));
            msgHeaders.push(foldHeader('Subject', encodeHeaderValue(subject)));
            if (messageIdHeader) msgHeaders.push(foldHeader('In-Reply-To', messageIdHeader));
            if (references.length) msgHeaders.push(foldHeader('References', references.join(' ')));
            const htmlMode = isHtmlBody(params.body);
            const rawStr = params.attachments?.length
                ? assembleMultipart(msgHeaders, fullBody, htmlMode, params.attachments)
                : assembleSinglePart(msgHeaders, fullBody, htmlMode);
            const raw = toBase64Url(rawStr);
            const { data } = await gmail.users.messages.send({
                userId: 'me',
                requestBody: { raw, threadId },
            });
            if (data.payload) {
                data.payload = processMessagePart(data.payload, params.includeBodyHtml);
            }
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'forwardMessage',
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description: 'Forward a message to new recipients. Use replyMessage to respond in the original conversation. Includes the original message body as quoted content and re-attaches any original attachments.',
        parameters: z.object({
            messageId: z.string().describe("The ID of the message to forward"),
            to: z.array(z.string()).describe("Recipient email addresses to forward to. Each entry must be either 'addr@example.com' or 'Display Name <addr@example.com>'; non-ASCII display names are RFC 2047 encoded automatically. Other RFC 5322 forms (groups, comments, a quoted display name containing a '<') are sent through unencoded."),
            cc: z.array(z.string()).optional().describe("CC recipient email addresses"),
            bcc: z.array(z.string()).optional().describe("BCC recipient email addresses"),
            body: z.string().optional().describe("Optional commentary to prepend above the forwarded content. Supports plain text or HTML (auto-detected)."),
            includeAttachments: z.boolean().optional().describe("Whether to include original attachments. Default: true"),
            includeBodyHtml: z.boolean().optional().describe("Whether to include the parsed HTML in the return"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            // Fetch original message
            const { data: original } = await gmail.users.messages.get({ userId: 'me', id: params.messageId, format: 'full' });
            const headers = original.payload?.headers || [];
            const originalSubject = findHeader(headers, 'subject') || '';
            const fromHeader = findHeader(headers, 'from') || '';
            const dateHeader = findHeader(headers, 'date') || '';
            const toHeader = findHeader(headers, 'to') || '';
            // Build subject
            let subject = originalSubject;
            if (!subject.toLowerCase().startsWith('fwd:')) {
                subject = `Fwd: ${subject}`;
            }
            // Build forwarded content
            const originalBody = original.payload ? getPlainTextBody(original.payload) : '';
            let forwardedContent = [
                '---------- Forwarded message ---------',
                `From: ${fromHeader}`,
                `Date: ${dateHeader}`,
                `Subject: ${originalSubject}`,
                `To: ${toHeader}`,
                '',
                originalBody,
            ].join('\n');
            const fullBody = (params.body ? params.body + '\n\n' : '') + forwardedContent;
            // Collect original attachments
            const attachments = [];
            const includeAttachments = params.includeAttachments !== false;
            if (includeAttachments && original.payload) {
                const collectAttachments = (part) => {
                    if (part.filename && part.body?.attachmentId) {
                        attachments.push({
                            filename: part.filename,
                            mimeType: part.mimeType || 'application/octet-stream',
                            attachmentId: part.body.attachmentId,
                        });
                    }
                    if (part.parts) part.parts.forEach(collectAttachments);
                };
                collectAttachments(original.payload);
            }
            // Fetch attachment data
            const attachmentParts = [];
            for (const att of attachments) {
                const { data: attData } = await gmail.users.messages.attachments.get({
                    userId: 'me', messageId: params.messageId, id: att.attachmentId,
                });
                attachmentParts.push({
                    filename: att.filename,
                    mimeType: att.mimeType,
                    // Gmail returns base64url; normalizeBase64 in dist/mime.js
                    // converts it to the standard alphabet when the part is built.
                    base64Data: attData.data,
                });
            }
            // Build raw message
            const msgHeaders = [];
            msgHeaders.push(foldHeader('To', encodeAddressList(params.to)));
            if (params.cc?.length) msgHeaders.push(foldHeader('Cc', encodeAddressList(params.cc)));
            if (params.bcc?.length) msgHeaders.push(foldHeader('Bcc', encodeAddressList(params.bcc)));
            msgHeaders.push(foldHeader('Subject', encodeHeaderValue(subject)));
            const fwdHtmlMode = Boolean(params.body && isHtmlBody(params.body));
            const rawStr = attachmentParts.length
                ? assembleMultipart(msgHeaders, fullBody, fwdHtmlMode, attachmentParts)
                : assembleSinglePart(msgHeaders, fullBody, fwdHtmlMode);
            const raw = toBase64Url(rawStr);
            const { data } = await gmail.users.messages.send({
                userId: 'me',
                requestBody: { raw },
            });
            if (data.payload) {
                data.payload = processMessagePart(data.payload, params.includeBodyHtml);
            }
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'getMessage',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "Fetch one Gmail message by ID. " +
            "Use getThread for its conversation or batchGetMessages for several IDs. " +
            "Clean mode removes quoted reply history by default. " +
            "Full mode returns the raw MIME tree with decoded text bodies limited by maxBodyChars.",
        parameters: z.object({
            id: z.string().describe("The ID of the message to retrieve"),
            format: z.enum(['full', 'clean', 'metadata']).optional().default('clean').describe("Response format: clean (default), metadata (headers only), or full (raw MIME tree)"),
            maxBodyChars: z.number().optional().default(3000).describe("Max decoded chars per text body — the message body in clean mode, each MIME text part in full mode; not a whole-response cap. Truncated text carries bodyTruncated + totalChars; oversized undecoded parts (e.g. HTML) are omitted with a totalChars note. 0 = unlimited."),
            includeQuoted: z.boolean().optional().default(false).describe("In clean mode: include quoted reply history. Default false."),
            includeBodyHtml: z.boolean().optional().describe("In full mode only: whether to include parsed HTML body parts"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.messages.get({ userId: 'me', id: params.id, format: 'full' });
            return JSON.stringify(formatMessageForOutput(data, params));
        },
    });

    server.addTool({
        name: 'listMessages',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "Search or page through individual Gmail messages. " +
            "Use listThreads for conversations or batchGetMessages for known IDs. " +
            "Clean mode removes quoted reply history by default. " +
            "Full mode limits decoded text bodies with maxBodyChars. " +
            "Omit format to get bare IDs only. resultSizeEstimate is approximate. countOnly ignores maxResults and format. " +
            "It enumerates unique matching IDs from pageToken (or the beginning), up to 20 pages or 10 seconds, returning total on completion or lowerBound on interruption. " +
            "Resumed scans return counted and resumed: true. complete indicates whether the last page was reached. " +
            "For incomplete scans, continue with nextPageToken. " +
            "If absent, zero IDs were counted and you can retry from the beginning.",
        parameters: z.object({
            countOnly: z.boolean().optional().describe("Count matching IDs without retrieving message details."),
            maxResults: z.number().optional().describe("Maximum number of messages to return (1-500)"),
            pageToken: z.string().optional().describe("Page token to retrieve a specific page of results"),
            q: z.string().optional().describe("Only return messages matching the specified query (same format as Gmail search box)"),
            labelIds: z.array(z.string()).optional().describe("Only return messages with labels that match all specified label IDs"),
            includeSpamTrash: z.boolean().optional().describe("Include messages from SPAM and TRASH"),
            format: z.enum(['full', 'clean', 'metadata']).optional().describe("When set, auto-fetches full message details. metadata=headers only (default when set), clean=with body, full=raw MIME tree."),
            maxBodyChars: z.number().optional().default(3000).describe("Max decoded chars per text body — per message in clean mode, per MIME text part in full mode; not a whole-response cap. Oversized undecoded parts (e.g. HTML) are omitted with a totalChars note. 0 = unlimited."),
            includeQuoted: z.boolean().optional().default(false).describe("In clean mode: include quoted reply history. Default false."),
            includeBodyHtml: z.boolean().optional().describe("In full mode only: whether to include parsed HTML body parts"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const filters = { userId: 'me', q: params.q, labelIds: params.labelIds, includeSpamTrash: params.includeSpamTrash };
            if (params.countOnly) {
                const ids = new Set();
                const deadline = AbortSignal.timeout(10_000);
                let pageToken = params.pageToken;
                for (let page = 0; page < 20 && !deadline.aborted; page++) {
                    let response;
                    try {
                        response = await gmail.users.messages.list({
                            ...filters, pageToken, maxResults: 500, fields: 'messages/id,nextPageToken',
                        }, { signal: deadline });
                    } catch (error) {
                        if (deadline.aborted) break;
                        throw error;
                    }
                    for (const message of response.data.messages ?? []) ids.add(message.id);
                    pageToken = response.data.nextPageToken;
                    if (!pageToken) return JSON.stringify(params.pageToken ? { counted: ids.size, resumed: true, complete: true } : { total: ids.size, complete: true });
                }
                return JSON.stringify({ ...(params.pageToken ? { counted: ids.size, resumed: true } : { lowerBound: ids.size }), complete: false, nextPageToken: pageToken });
            }
            const { data } = await gmail.users.messages.list({
                ...filters, maxResults: params.maxResults, pageToken: params.pageToken,
            });
            if (data.resultSizeEstimate !== undefined) data.resultSizeEstimateIsApproximate = true;
            if (params.format && data.messages?.length) {
                data.messages = await Promise.all(
                    data.messages.map(async ({ id }) => {
                        try {
                            const { data: msg } = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
                            return formatMessageForOutput(msg, params);
                        } catch (e) {
                            return { id, error: getMissingScope(e) || describeGoogleFailure(e, 'Failed to retrieve message') };
                        }
                    })
                );
            }
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'modifyMessage',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: "Change labels on selected Gmail messages. " +
            "Use modifyThread to label a conversation. " +
            "Pass a single id or an array of ids.",
        parameters: z.object({
            ids: z.union([z.string(), z.array(z.string())]).describe("Message ID or array of message IDs to modify"),
            addLabelIds: z.array(z.string()).optional().describe("Label IDs to add"),
            removeLabelIds: z.array(z.string()).optional().describe("Label IDs to remove"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const ids = Array.isArray(params.ids) ? params.ids : [params.ids];
            const { data } = await gmail.users.messages.batchModify({
                userId: 'me',
                requestBody: { ids, addLabelIds: params.addLabelIds, removeLabelIds: params.removeLabelIds },
            });
            return JSON.stringify(data || { success: true });
        },
    });

    server.addTool({
        name: 'deleteMessage',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: "Permanently delete selected Gmail messages. " +
            "Use trashMessage for recoverable removal. " +
            "Pass a single id or an array of ids.",
        parameters: z.object({
            ids: z.union([z.string(), z.array(z.string())]).describe("Message ID or array of message IDs to delete"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const ids = Array.isArray(params.ids) ? params.ids : [params.ids];
            const { data } = await gmail.users.messages.batchDelete({ userId: 'me', requestBody: { ids } });
            return JSON.stringify(data || { success: true });
        },
    });

    server.addTool({
        name: 'trashMessage',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: "Trash or restore selected Gmail messages. " +
            "Use trashThread for entire conversations. " +
            "Pass a single id or an array of ids.",
        parameters: z.object({
            ids: z.union([z.string(), z.array(z.string())]).describe("Message ID or array of message IDs"),
            action: z.enum(['trash', 'untrash']).describe("'trash' to move to trash, 'untrash' to restore"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const ids = Array.isArray(params.ids) ? params.ids : [params.ids];
            const fn = params.action === 'untrash' ? 'untrash' : 'trash';
            const results = await Promise.all(
                ids.map(async (id) => {
                    try {
                        const { data } = await gmail.users.messages[fn]({ userId: 'me', id });
                        return data;
                    } catch (e) {
                        return { id, error: getMissingScope(e) || describeGoogleFailure(e, `Failed to ${fn} message`) };
                    }
                })
            );
            return JSON.stringify(ids.length === 1 ? results[0] : results);
        },
    });


    server.addTool({
        name: 'batchGetMessages',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: "Fetch multiple Gmail messages by known message IDs. " +
            "Use listMessages to discover IDs or batchGetThreads for conversations. " +
            "Clean mode removes quoted reply history; full mode limits decoded text bodies with maxBodyChars.",
        parameters: z.object({
            ids: z.array(z.string()).describe("The IDs of the messages to retrieve"),
            format: z.enum(['full', 'clean', 'metadata']).optional().default('clean').describe("Response format: clean (default), metadata (headers only), or full (raw MIME tree)"),
            maxBodyChars: z.number().optional().default(3000).describe("Max decoded chars per text body — per message in clean mode, per MIME text part in full mode; not a whole-response cap. Oversized undecoded parts (e.g. HTML) are omitted with a totalChars note. 0 = unlimited."),
            includeQuoted: z.boolean().optional().default(false).describe("In clean mode: include quoted reply history. Default false."),
            includeBodyHtml: z.boolean().optional().describe("In full mode only: whether to include parsed HTML body parts"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const results = await Promise.all(
                params.ids.map(async (id) => {
                    try {
                        const { data } = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
                        return formatMessageForOutput(data, params);
                    } catch (error) {
                        return { id, error: getMissingScope(error) || describeGoogleFailure(error, 'Failed to retrieve message') };
                    }
                })
            );
            return JSON.stringify(results);
        },
    });

    server.addTool({
        name: 'getAttachment',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'Get a message attachment',
        parameters: z.object({
            messageId: z.string().describe("ID of the message containing the attachment"),
            id: z.string().describe("The ID of the attachment"),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.messages.attachments.get({ userId: 'me', messageId: params.messageId, id: params.id });
            return JSON.stringify(data);
        },
    });
}
