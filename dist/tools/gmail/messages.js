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
        description: 'Send a new email. Use sendDraft for a saved draft, replyMessage to answer a message.',
        parameters: z.object({
            raw: z.string().optional().describe('Complete base64url RFC 2822 message; other content fields are ignored.'),
            threadId: z.string().optional(),
            quoteThread: z.boolean().optional().describe('Quote the prior message when threadId is set.'),
            to: z.array(z.string()).optional().describe("'addr@example.com' or 'Name <addr@example.com>'."),
            cc: z.array(z.string()).optional(),
            bcc: z.array(z.string()).optional(),
            subject: z.string().optional(),
            body: z.string().optional().describe('Plain text or HTML (auto-detected).'),
            attachments: z.array(z.object({
                filename: z.string(),
                mimeType: z.string().describe('type/subtype, e.g. application/pdf.'),
                base64Data: z.string(),
            })).optional(),
            includeBodyHtml: z.boolean().optional(),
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
        description: 'Reply to a message, handling recipients, subject, threading and quoting. replyAll includes all original recipients. Use forwardMessage for new recipients.',
        parameters: z.object({
            messageId: z.string(),
            body: z.string().describe('Plain text or HTML (auto-detected).'),
            replyAll: z.boolean().optional(),
            to: z.array(z.string()).optional().describe("Default the sender or Reply-To. 'addr@example.com' or 'Name <addr@example.com>'."),
            cc: z.array(z.string()).optional(),
            bcc: z.array(z.string()).optional(),
            attachments: z.array(z.object({
                filename: z.string(),
                mimeType: z.string().describe('type/subtype, e.g. application/pdf.'),
                base64Data: z.string(),
            })).optional(),
            includeBodyHtml: z.boolean().optional(),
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
        description: 'Forward a message with its body quoted and attachments re-attached. Use replyMessage to answer in the conversation.',
        parameters: z.object({
            messageId: z.string(),
            to: z.array(z.string()).describe("'addr@example.com' or 'Name <addr@example.com>'."),
            cc: z.array(z.string()).optional(),
            bcc: z.array(z.string()).optional(),
            body: z.string().optional().describe('Text above the forwarded message.'),
            includeAttachments: z.boolean().optional(),
            includeBodyHtml: z.boolean().optional(),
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
        description: 'Fetch one Gmail message. Use getThread for its conversation, batchGetMessages for several IDs.',
        parameters: z.object({
            id: z.string(),
            format: z.enum(['full', 'clean', 'metadata']).optional().default('clean').describe('clean strips quoted history; metadata is headers only; full is the MIME tree.'),
            maxBodyChars: z.number().optional().default(3000).describe('Per text body, not per response; 0 = unlimited.'),
            includeQuoted: z.boolean().optional().default(false),
            includeBodyHtml: z.boolean().optional().describe('full format only.'),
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
        description: 'Search Gmail messages (Gmail search syntax in q). Use listThreads for conversations, batchGetMessages for known IDs. Without format returns IDs only. countOnly counts matches (up to 20 pages or 10 s; resume with nextPageToken when complete is false). On resume, counted covers only that scan, even with complete:true.',
        parameters: z.object({
            countOnly: z.boolean().optional(),
            maxResults: z.number().optional(),
            pageToken: z.string().optional(),
            q: z.string().optional(),
            labelIds: z.array(z.string()).optional().describe('Must have all of these.'),
            includeSpamTrash: z.boolean().optional(),
            format: z.enum(['full', 'clean', 'metadata']).optional().describe('Also fetch each message: metadata, clean (with body) or full.'),
            maxBodyChars: z.number().optional().default(3000).describe('Per text body, not per response; 0 = unlimited.'),
            includeQuoted: z.boolean().optional().default(false),
            includeBodyHtml: z.boolean().optional().describe('full format only.'),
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
        description: 'Add or remove labels on messages. Use modifyThread for a conversation.',
        parameters: z.object({
            ids: z.union([z.string(), z.array(z.string())]),
            addLabelIds: z.array(z.string()).optional(),
            removeLabelIds: z.array(z.string()).optional(),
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
        description: 'Permanently delete messages (irreversible). Use trashMessage to make it recoverable.',
        parameters: z.object({
            ids: z.union([z.string(), z.array(z.string())]),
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
        description: 'Trash or untrash messages. Use trashThread for conversations.',
        parameters: z.object({
            ids: z.union([z.string(), z.array(z.string())]),
            action: z.enum(['trash', 'untrash']),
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
        description: 'Fetch several Gmail messages by ID. Use listMessages to find IDs, batchGetThreads for conversations.',
        parameters: z.object({
            ids: z.array(z.string()),
            format: z.enum(['full', 'clean', 'metadata']).optional().default('clean').describe('clean strips quoted history; metadata is headers only; full is the MIME tree.'),
            maxBodyChars: z.number().optional().default(3000).describe('Per text body, not per response; 0 = unlimited.'),
            includeQuoted: z.boolean().optional().default(false),
            includeBodyHtml: z.boolean().optional().describe('full format only.'),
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
        description: 'Get a message attachment.',
        parameters: z.object({
            messageId: z.string(),
            id: z.string(),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.messages.attachments.get({ userId: 'me', messageId: params.messageId, id: params.id });
            return JSON.stringify(data);
        },
    });
}
