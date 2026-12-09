import { getMissingScope } from '../../authScopes.js';
// Gmail Thread tools
import { describeGoogleFailure } from '../../errors.js';
import { z } from 'zod';
import { UserError } from '../../errors.js';
import { getGmailClient } from '../../clients.js';
import { formatMessageForOutput, capToResponseBudget, makeOmissionStub, DEFAULT_MAX_RESPONSE_CHARS } from '../../helpers.js';

// A single message can exceed maxResponseChars on its own (maxBodyChars only
// caps each MIME part independently, and headers/metadata add more on top).
// Rather than ship it unbounded or drop it with no explanation, replace it
// with a bounded stub naming the message id and how to fetch it directly.
const messageOmissionStub = (maxResponseChars) => (message, budgetForStub) => makeOmissionStub(message, budgetForStub, id =>
    `This message alone is larger than maxResponseChars (${maxResponseChars}), even with per-part caps applied. Fetch it directly with messageIds: ["${id}"] and a larger maxResponseChars, or use format: 'metadata' for headers only.`);

// A single thread can exceed maxResponseChars on its own even after every
// message inside it has already been capped (e.g. maxResponseChars is small
// enough that even the per-thread floor does not fit). Same treatment as a
// single oversized message: a bounded stub rather than an unbounded thread
// or a silently dropped one.
const threadOmissionStub = (maxResponseChars) => (thread, budgetForStub) => makeOmissionStub(thread, budgetForStub, id =>
    `This thread alone is larger than maxResponseChars (${maxResponseChars}), even after per-message capping. Fetch it directly with getThread using id: "${id}" and a larger maxResponseChars, a smaller maxMessages, or format: 'metadata'.`);

// Truncates fullNote to whatever room remains so that adding it to an object
// already measured at baseSize (before the note key exists) keeps the whole
// thing at or under maxChars. The same "measure the real remaining room,
// don't guess a constant" approach makeOmissionStub already uses for its
// reason text. Returns '' when there is no room left at all, so the caller
// can skip attaching the key entirely rather than add a useless empty note.
const boundedNote = (fullNote, baseSize, maxChars) => {
    if (!maxChars || maxChars <= 0) return fullNote;
    // Reserve a little extra for the "truncationNote" key, its quotes, and
    // the comma joining it to what is already in the object.
    const room = Math.max(0, maxChars - baseSize - 20);
    return room > 0 ? fullNote.slice(0, room) : '';
};

// Applies the whole-response character budget to a thread's formatted
// messages array, keeping the latest messages (dropping oldest-first),
// stamping truncation metadata directly on the thread object (degrading its
// own note text to whatever room is left rather than a fixed length), and
// replacing a still-oversized last message with a bounded stub. Caps against
// the real serialized size of the whole thread object (not just its messages
// array), so headers, snippet, and every other field the Gmail API attaches
// are accounted for too.
//
// If even the smallest possible response for this thread, every message
// stubbed, the note dropped, still cannot fit maxResponseChars, there is no
// honest payload to return: this throws a UserError naming the measured
// minimum instead of silently shipping something far larger than requested.
const capThreadMessages = (thread, maxResponseChars) => {
    if (!thread.messages) return thread;
    const items = thread.messages;
    const result = capToResponseBudget(items, maxResponseChars, 'start', messageOmissionStub(maxResponseChars), (capped, truncated, totalCount, includedCount, maxChars) => {
        thread.messages = capped;
        if (truncated) {
            thread.responseTruncated = true;
            thread.totalMessages = totalCount;
            thread.includedMessages = includedCount;
            const fullNote = `Showing the latest ${includedCount} of ${totalCount} messages to stay under maxResponseChars (${maxResponseChars}). Use maxMessages, messageIds, format:'metadata', or a smaller maxBodyChars to fetch specific messages, or raise/zero maxResponseChars for the rest.`;
            const note = boundedNote(fullNote, JSON.stringify(thread).length, maxChars);
            if (note) thread.truncationNote = note;
            else delete thread.truncationNote;
        } else {
            delete thread.responseTruncated;
            delete thread.totalMessages;
            delete thread.includedMessages;
            delete thread.truncationNote;
        }
        return thread;
    });
    if (!result.ok) {
        throw new UserError(`maxResponseChars (${maxResponseChars}) is too small to return this thread, even with every message reduced to a bare size-omission stub. The smallest possible response for this thread is about ${result.minimumViableChars} characters. Retry with a larger maxResponseChars (at least ${result.minimumViableChars}), or use format: 'metadata' for a much smaller response.`);
    }
    return thread;
};

// Shared by getThread/listThreads/batchGetThreads: applies the "latest N"
// maxMessages slice (0 and negatives = unlimited; fractional values are
// floored for compatibility), dispatches
// each remaining message through the shared
// clean/metadata/full formatter, then caps the whole thread against
// maxResponseChars. messageIds filtering (getThread-only) happens before this
// is called, since only getThread supports it. No-op when the thread has no
// messages (e.g. an error stub already substituted in its place).
const applyThreadMessageFormatting = (thread, params) => {
    if (!thread.messages) return thread;
    if (params.maxMessages > 0) thread.messages = thread.messages.slice(-Math.floor(params.maxMessages));
    thread.messages = thread.messages.map(message => formatMessageForOutput(message, params));
    return capThreadMessages(thread, params.maxResponseChars);
};

export function register(server) {
    server.addTool({
        name: 'getThread',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'Fetch one Gmail conversation. Use getMessage for one message, batchGetThreads for several conversations. Ambiguous quoted history is kept and flagged (quotedHistoryAmbiguous). Narrow with maxMessages or messageIds; maxResponseChars (default 100000) drops the oldest messages when exceeded.',
        parameters: z.object({
            id: z.string(),
            format: z.enum(['full', 'clean', 'metadata']).optional().default('clean').describe('clean strips quoted history; metadata is headers only; full is the MIME tree.'),
            maxBodyChars: z.number().optional().default(3000).describe('Per text body, not per response; 0 = unlimited.'),
            includeQuoted: z.boolean().optional().default(false).describe('Clean format: keep quoted history instead of detecting it.'),
            includeBodyHtml: z.boolean().optional().describe('full format only.'),
            messageIds: z.array(z.string()).optional().describe('Only these message IDs; [] = all.'),
            maxMessages: z.number().optional().describe('Latest N after messageIds; omit or 0 for all.'),
            maxResponseChars: z.number().optional().default(DEFAULT_MAX_RESPONSE_CHARS).describe('Whole-response budget; oldest messages drop first. 0 = unlimited.'),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.threads.get({ userId: 'me', id: params.id, format: 'full' });
            if (data.messages) {
                if (params.messageIds?.length) data.messages = data.messages.filter(message => params.messageIds.includes(message.id));
                applyThreadMessageFormatting(data, params);
            }
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'listThreads',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'Search Gmail conversations (Gmail search syntax in q). Use listMessages for individual messages, batchGetThreads for known IDs. Without format returns thread stubs. Ambiguous quoted history is kept and flagged. maxResponseChars (default 100000) caps the whole response, dropping threads from the end first.',
        parameters: z.object({
            maxResults: z.number().optional(),
            pageToken: z.string().optional(),
            q: z.string().optional(),
            labelIds: z.array(z.string()).optional().describe('Must have all of these.'),
            includeSpamTrash: z.boolean().optional(),
            format: z.enum(['full', 'clean', 'metadata']).optional().describe('Also fetch each thread: metadata, clean (with bodies) or full.'),
            maxBodyChars: z.number().optional().default(3000).describe('Per text body, not per response; 0 = unlimited.'),
            includeQuoted: z.boolean().optional().default(false).describe('Clean format: keep quoted history instead of detecting it.'),
            includeBodyHtml: z.boolean().optional().describe('full format only.'),
            maxMessages: z.number().optional().describe('Latest N messages per thread; omit or 0 for all.'),
            maxResponseChars: z.number().optional().default(DEFAULT_MAX_RESPONSE_CHARS).describe('Whole-response budget; 0 = unlimited.'),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.threads.list({
                userId: 'me',
                maxResults: params.maxResults,
                pageToken: params.pageToken,
                q: params.q,
                labelIds: params.labelIds,
                includeSpamTrash: params.includeSpamTrash,
            });
            if (params.format && data.threads?.length) {
                data.threads = await Promise.all(
                    data.threads.map(async ({ id }) => {
                        try {
                            const { data: thread } = await gmail.users.threads.get({ userId: 'me', id, format: 'full' });
                            applyThreadMessageFormatting(thread, params);
                            return thread;
                        } catch (e) {
                            return { id, error: getMissingScope(e) || describeGoogleFailure(e, 'Failed to retrieve thread') };
                        }
                    })
                );
                const threads = data.threads;
                const threadsResult = capToResponseBudget(threads, params.maxResponseChars, 'end', threadOmissionStub(params.maxResponseChars), (capped, truncated, totalCount, includedCount, maxChars) => {
                    data.threads = capped;
                    if (truncated) {
                        data.responseTruncated = true;
                        data.totalThreads = totalCount;
                        data.includedThreads = includedCount;
                        const fullNote = `Showing ${includedCount} of ${totalCount} threads fetched this call to stay under maxResponseChars (${params.maxResponseChars}). Use pageToken to continue, a smaller maxResults/maxMessages/maxBodyChars, or raise/zero maxResponseChars for the rest.`;
                        const note = boundedNote(fullNote, JSON.stringify(data).length, maxChars);
                        if (note) data.truncationNote = note;
                        else delete data.truncationNote;
                    }
                    return data;
                });
                if (!threadsResult.ok) {
                    throw new UserError(`maxResponseChars (${params.maxResponseChars}) is too small to return any threads for this call, even a single thread reduced to a bare size-omission stub. The smallest possible response is about ${threadsResult.minimumViableChars} characters. Retry with a larger maxResponseChars, fewer maxResults, or format: 'metadata'.`);
                }
            }
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'batchGetThreads',
        annotations: { readOnlyHint: true, openWorldHint: true },
        description: 'Fetch several Gmail conversations by ID. Use listThreads to find IDs, batchGetMessages for individual messages. maxResponseChars (default 100000) caps the whole response, dropping threads from the end of ids first.',
        parameters: z.object({
            ids: z.array(z.string()),
            format: z.enum(['full', 'clean', 'metadata']).optional().default('clean').describe('clean strips quoted history; metadata is headers only; full is the MIME tree.'),
            maxBodyChars: z.number().optional().default(3000).describe('Per text body, not per response; 0 = unlimited.'),
            includeQuoted: z.boolean().optional().default(false).describe('Clean format: keep quoted history instead of detecting it.'),
            includeBodyHtml: z.boolean().optional().describe('full format only.'),
            maxMessages: z.number().optional().describe('Latest N messages per thread; omit or 0 for all.'),
            maxResponseChars: z.number().optional().default(DEFAULT_MAX_RESPONSE_CHARS).describe('Whole-response budget; 0 = unlimited.'),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const results = await Promise.all(
                params.ids.map(async (id) => {
                    try {
                        const { data } = await gmail.users.threads.get({ userId: 'me', id, format: 'full' });
                        applyThreadMessageFormatting(data, params);
                        return data;
                    } catch (error) {
                        return { id, error: getMissingScope(error) || describeGoogleFailure(error, 'Failed to retrieve thread') };
                    }
                })
            );
            const batchResult = capToResponseBudget(results, params.maxResponseChars, 'end', threadOmissionStub(params.maxResponseChars), (capped, truncated, totalCount, includedCount, maxChars) => {
                if (!truncated) return capped;
                const withMetadata = capped.slice();
                const lastIndex = withMetadata.length - 1;
                withMetadata[lastIndex] = {
                    ...withMetadata[lastIndex],
                    batchResponseTruncated: true,
                    totalThreadsRequested: totalCount,
                    includedThreads: includedCount,
                };
                const fullNote = `Only ${includedCount} of ${totalCount} requested threads are included to stay under maxResponseChars (${params.maxResponseChars}). Re-run with fewer ids, a smaller maxMessages/maxBodyChars, or raise/zero maxResponseChars for the rest.`;
                const note = boundedNote(fullNote, JSON.stringify(withMetadata).length, maxChars);
                if (note) withMetadata[lastIndex] = { ...withMetadata[lastIndex], truncationNote: note };
                return withMetadata;
            });
            if (!batchResult.ok) {
                throw new UserError(`maxResponseChars (${params.maxResponseChars}) is too small to return any of the requested threads, even a single thread reduced to a bare size-omission stub. The smallest possible response is about ${batchResult.minimumViableChars} characters. Retry with a larger maxResponseChars, fewer ids, or format: 'metadata'.`);
            }
            return JSON.stringify(batchResult.payload);
        },
    });

    server.addTool({
        name: 'modifyThread',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Add or remove labels on every message in a conversation. Use modifyMessage for individual messages.',
        parameters: z.object({
            id: z.string(),
            addLabelIds: z.array(z.string()).optional(),
            removeLabelIds: z.array(z.string()).optional(),
        }),
        execute: async (params) => {
            const { id, ...threadData } = params;
            const gmail = await getGmailClient();
            const { data } = await gmail.users.threads.modify({ userId: 'me', id, requestBody: threadData });
            return JSON.stringify(data);
        },
    });

    server.addTool({
        name: 'deleteThread',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: 'Permanently delete a conversation (irreversible). Use trashThread to make it recoverable.',
        parameters: z.object({
            id: z.string(),
        }),
        execute: async (params) => {
            const gmail = await getGmailClient();
            const { data } = await gmail.users.threads.delete({ userId: 'me', id: params.id });
            return JSON.stringify(data || { success: true });
        },
    });

    server.addTool({
        name: 'trashThread',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
        description: 'Trash or untrash conversations. Use trashMessage for individual messages.',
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
                        const { data } = await gmail.users.threads[fn]({ userId: 'me', id });
                        return data;
                    } catch (e) {
                        return { id, error: getMissingScope(e) || describeGoogleFailure(e, `Failed to ${fn} thread`) };
                    }
                })
            );
            return JSON.stringify(ids.length === 1 ? results[0] : results);
        },
    });
}
