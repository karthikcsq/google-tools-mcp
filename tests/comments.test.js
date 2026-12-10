import { describe, it, expect, jest, beforeAll, beforeEach } from '@jest/globals';

// Shared Drive client mock surface. Every comment tool must route through
// getDriveClient() — the "whole-directory regression" test below asserts
// this is the *only* Drive surface any tool touches.
const commentsList = jest.fn();
const commentsGet = jest.fn();
const commentsCreate = jest.fn();
const commentsUpdate = jest.fn();
const commentsDelete = jest.fn();
const repliesCreate = jest.fn();
const documentsGet = jest.fn();

const driveClient = {
    comments: {
        list: commentsList,
        get: commentsGet,
        create: commentsCreate,
        update: commentsUpdate,
        delete: commentsDelete,
    },
    replies: {
        create: repliesCreate,
    },
};

let getDriveClientCallCount = 0;

jest.unstable_mockModule('../dist/clients.js', () => ({
    getDriveClient: async () => {
        getDriveClientCallCount += 1;
        return driveClient;
    },
    getDocsClient: async () => ({ documents: { get: documentsGet } }),
    getAuthClient: async () => {
        throw new Error('getAuthClient must not be called by comment tools — they must use getDriveClient()');
    },
}));

/** A Drive comment resource with sensible defaults. */
const driveComment = (id, overrides = {}) => ({
    id,
    content: `${id} content`,
    author: { displayName: 'Alice', me: false },
    resolved: false,
    replies: [],
    ...overrides,
});
const reply = (id, me, content = 'ack') => ({ id, content, author: { displayName: me ? 'Me' : 'Alice', me }, createdTime: `t-${id}` });

describe('Docs comment tools (#86)', () => {
    let tools;

    beforeAll(async () => {
        tools = new Map();
        const { registerCommentTools } = await import('../dist/tools/docs/comments/index.js');
        registerCommentTools({ addTool: (tool) => tools.set(tool.name, tool) });
    });

    beforeEach(() => {
        jest.clearAllMocks();
        getDriveClientCallCount = 0;
    });

    const docId = 'doc-123';
    const log = { info() {}, error() {} };
    const execute = (name, args) => tools.get(name).execute(args, { log });
    const LIST_ARGS = { documentId: docId, maxResults: 50, includeDeleted: false, includeQuotedText: true, unansweredOnly: false };
    /** Serve one listComments page and return the parsed tool output. */
    const listPage = async (data, overrides = {}) => {
        commentsList.mockResolvedValueOnce({ data });
        return JSON.parse(await execute('listComments', { ...LIST_ARGS, ...overrides }));
    };

    // -------------------------------------------------------------------
    // resolve -> verify
    // -------------------------------------------------------------------
    describe('resolveComment', () => {
        it.each([
            ['without a note', undefined, { action: 'resolve' }],
            // An optional note passes through as the resolve reply content.
            ['with a note', 'Addressed in latest revision.', { action: 'resolve', content: 'Addressed in latest revision.' }],
        ])('resolves via replies.create %s, verifies, and never calls comments.update', async (_label, note, requestBody) => {
            repliesCreate.mockResolvedValueOnce({ data: { id: 'reply-1', action: 'resolve' } });
            commentsGet.mockResolvedValueOnce({ data: { resolved: true } });

            const result = await execute('resolveComment', { documentId: docId, commentId: 'c1', note });

            expect(repliesCreate).toHaveBeenCalledWith(expect.objectContaining({
                fileId: docId,
                commentId: 'c1',
                requestBody: expect.objectContaining(requestBody),
            }));
            expect(commentsGet).toHaveBeenCalledWith(expect.objectContaining({
                fileId: docId,
                commentId: 'c1',
                fields: 'resolved',
            }));
            expect(commentsUpdate).not.toHaveBeenCalled();
            expect(result).toContain('has been marked as resolved');
        });

        it('throws a hard failure (not a soft apology) when verification shows the comment is still unresolved', async () => {
            repliesCreate.mockResolvedValueOnce({ data: { id: 'reply-3', action: 'resolve' } });
            commentsGet.mockResolvedValueOnce({ data: { resolved: false } });

            await expect(execute('resolveComment', { documentId: docId, commentId: 'c1' })).rejects.toThrow(/did not persist/i);

            expect(commentsUpdate).not.toHaveBeenCalled();
        });
    });

    // -------------------------------------------------------------------
    // reply -> list (accurate reply metadata)
    // -------------------------------------------------------------------
    describe('listComments: reply metadata', () => {
        it('reports accurate replyCount and reply metadata for a commented thread', async () => {
            const result = await listPage({
                comments: [driveComment('c1', {
                    content: 'Please clarify this paragraph.',
                    quotedFileContent: { value: 'the quoted text' },
                    createdTime: '2026-08-01T00:00:00Z',
                    modifiedTime: '2026-08-02T00:00:00Z',
                    replies: [
                        { id: 'r1', content: 'Sure, here is why.', action: null, author: { displayName: 'Bob', me: true }, createdTime: '2026-08-01T01:00:00Z' },
                        { id: 'r2', content: 'Thanks, makes sense.', action: null, author: { displayName: 'Alice', me: false }, createdTime: '2026-08-01T02:00:00Z' },
                    ],
                })],
            });

            expect(result.comments).toHaveLength(1);
            expect(result.comments[0].replyCount).toBe(2);
            expect(result.comments[0].modifiedTime).toBe('2026-08-02T00:00:00Z');
            expect(result.comments[0].replies).toEqual([
                { id: 'r1', author: 'Bob', authorIsMe: true, content: 'Sure, here is why.', action: null, createdTime: '2026-08-01T01:00:00Z' },
                { id: 'r2', author: 'Alice', authorIsMe: false, content: 'Thanks, makes sense.', action: null, createdTime: '2026-08-01T02:00:00Z' },
            ]);
        });

        it('requests replies and modifiedTime in the field mask', async () => {
            await listPage({ comments: [] });

            const fields = commentsList.mock.calls[0][0].fields;
            expect(fields).toContain('replies(');
            expect(fields).toContain('modifiedTime');
            expect(fields).toContain('author(displayName,me)');
        });
    });

    // -------------------------------------------------------------------
    // incremental & pagination, end to end
    // -------------------------------------------------------------------
    describe('listComments: incremental filtering and pagination', () => {
        it('forwards updatedAfter as startModifiedTime, and includeDeleted/maxResults visibly alter the request', async () => {
            await listPage({ comments: [] }, { maxResults: 10, includeDeleted: true, updatedAfter: '2026-08-01T00:00:00.000Z' });

            expect(commentsList).toHaveBeenCalledWith(expect.objectContaining({
                fileId: docId,
                pageSize: 10,
                includeDeleted: true,
                startModifiedTime: '2026-08-01T00:00:00.000Z',
            }));
        });

        it('does not send startModifiedTime when updatedAfter is omitted', async () => {
            await listPage({ comments: [] });

            expect(commentsList.mock.calls[0][0]).not.toHaveProperty('startModifiedTime');
        });

        it('walks a two-page result set: first call returns nextPageToken, second call with that pageToken returns page two', async () => {
            const firstPage = await listPage({ nextPageToken: 'page-2-token', comments: [driveComment('c1', { author: {} })] });
            expect(firstPage.comments.map((c) => c.id)).toEqual(['c1']);
            expect(firstPage.nextPageToken).toBe('page-2-token');

            const secondPage = await listPage({ comments: [driveComment('c2', { author: {} })] }, { pageToken: firstPage.nextPageToken });
            expect(secondPage.comments.map((c) => c.id)).toEqual(['c2']);
            expect(secondPage.nextPageToken).toBeUndefined();
            expect(commentsList.mock.calls[1][0].pageToken).toBe('page-2-token');
        });

        // Fix 4(a): the maxResults schema default must be 100 (the old
        // hard-coded pageSize before maxResults/pageToken existed), not 50 —
        // 50 silently halved the effective default page size. The mock
        // server harness in this suite stores the raw tool (bypassing the
        // real server's schema-application layer, same as every other test
        // here), so the default is asserted against the schema directly,
        // exactly what the real server runs before execute() ever sees args.
        it('defaults maxResults to 100 in the schema and sends pageSize 100 to the Drive API', async () => {
            commentsList.mockResolvedValueOnce({ data: { comments: [] } });
            const parsed = tools.get('listComments').parameters.parse({ documentId: docId });
            expect(parsed.maxResults).toBe(100);

            await tools.get('listComments').execute(parsed, { log });

            expect(commentsList.mock.calls[0][0].pageSize).toBe(100);
        });
    });

    // -------------------------------------------------------------------
    // update-in-place
    // -------------------------------------------------------------------
    describe('updateComment', () => {
        // The exact requestBody also proves resolved status is never touched.
        it('sends only { content } in requestBody and surfaces modifiedTime', async () => {
            commentsUpdate.mockResolvedValueOnce({ data: { id: 'c1', content: 'edited text', modifiedTime: '2026-08-05T00:00:00Z' } });

            const result = await execute('updateComment', { documentId: docId, commentId: 'c1', content: 'edited text' });

            expect(commentsUpdate).toHaveBeenCalledWith({
                fileId: docId,
                commentId: 'c1',
                fields: 'id,content,modifiedTime',
                requestBody: { content: 'edited text' },
            });
            expect(result).toContain('2026-08-05T00:00:00Z');
        });
    });

    // -------------------------------------------------------------------
    // filters: unansweredOnly + truncation
    // -------------------------------------------------------------------
    describe('listComments: unansweredOnly filter and content truncation', () => {
        const baseComments = () => [
            driveComment('unanswered-no-replies'),
            driveComment('unanswered-last-reply-other', { replies: [reply('r1', false)] }),
            driveComment('answered-last-reply-me', { replies: [reply('r2', true, 'done')] }),
            driveComment('resolved-comment', { resolved: true }),
        ];

        it.each([
            // Keeps unresolved/no-or-other-last-reply comments and drops
            // resolved and self-answered ones.
            [true, ['unanswered-last-reply-other', 'unanswered-no-replies']],
            [false, ['answered-last-reply-me', 'resolved-comment', 'unanswered-last-reply-other', 'unanswered-no-replies']],
        ])('unansweredOnly=%p returns exactly the expected comments', async (unansweredOnly, expectedIds) => {
            const result = await listPage({ comments: baseComments() }, { unansweredOnly });

            expect(result.comments.map((c) => c.id).sort()).toEqual(expectedIds);
        });

        // Fix 4(b): count is post-filter, nextPageToken is pre-filter. A page
        // that unansweredOnly filters down to zero comments must still say
        // more pages exist via an explicit `note`, or count:0 + a token reads
        // as "nothing left", which is wrong.
        it('adds a note when unansweredOnly filters a non-empty page down to zero, with a nextPageToken', async () => {
            const allAnswered = [
                driveComment('answered-1', { replies: [reply('r1', true)] }),
                driveComment('resolved-1', { resolved: true }),
            ];

            const result = await listPage({ nextPageToken: 'page-2', comments: allAnswered }, { unansweredOnly: true });

            expect(result.comments).toHaveLength(0);
            expect(result.count).toBe(0);
            expect(result.nextPageToken).toBe('page-2');
            expect(result.note).toMatch(/filtered out/i);
            expect(result.note).toMatch(/nextPageToken/);
        });

        it.each([
            ['unansweredOnly filters nothing out', baseComments, false],
            ['the fetched page was already empty', () => [], true],
        ])('adds no note when %s', async (_label, comments, unansweredOnly) => {
            const result = await listPage({ comments: comments() }, { unansweredOnly });

            expect(result.note).toBeUndefined();
        });

        it('truncates comment content, reply content, and quoted text at the 2,000-char cap with a marker', async () => {
            const longText = 'x'.repeat(2500);
            const result = await listPage({
                comments: [driveComment('c-long', {
                    content: longText,
                    quotedFileContent: { value: longText },
                    replies: [reply('r-long', false, longText)],
                })],
            });
            const comment = result.comments[0];

            expect(comment.content.length).toBe(2000 + '…[truncated]'.length);
            expect(comment.content.endsWith('…[truncated]')).toBe(true);
            expect(comment.quotedText.endsWith('…[truncated]')).toBe(true);
            expect(comment.replies[0].content.endsWith('…[truncated]')).toBe(true);
        });

        it('omits quotedText entirely when includeQuotedText is false', async () => {
            const result = await listPage({
                comments: [driveComment('c1', { content: 'short', quotedFileContent: { value: 'quoted' } })],
            }, { includeQuotedText: false });

            expect(result.comments[0]).not.toHaveProperty('quotedText');
        });
    });

    // -------------------------------------------------------------------
    // whole-directory regression: every tool registered and every tool
    // exclusively uses the shared getDriveClient() mock.
    // -------------------------------------------------------------------
    describe('whole-directory regression', () => {
        it('registers all seven comment tools', () => {
            expect([...tools.keys()].sort()).toEqual([
                'addComment',
                'deleteComment',
                'getComment',
                'listComments',
                'replyToComment',
                'resolveComment',
                'updateComment',
            ]);
        });

        it.each([
            ['addComment', commentsCreate, { data: { id: 'new-comment' } }, { startIndex: 1, endIndex: 5, content: 'note' }],
            ['getComment', commentsGet, { data: { id: 'c1', author: {}, resolved: false, replies: [] } }, { commentId: 'c1' }],
            ['replyToComment', repliesCreate, { data: { id: 'r1' } }, { commentId: 'c1', content: 'reply text' }],
            ['deleteComment', commentsDelete, {}, { commentId: 'c1' }],
        ])('%s uses the shared getDriveClient() mock, not a private client', async (name, mock, response, args) => {
            if (name === 'addComment') documentsGet.mockResolvedValueOnce({ data: { body: { content: [] } } });
            mock.mockResolvedValueOnce(response);

            await execute(name, { documentId: docId, ...args });

            expect(mock).toHaveBeenCalledTimes(1);
            expect(getDriveClientCallCount).toBeGreaterThan(0);
        });

        // getAuthClient is wired to throw in this suite's mock, so any tool
        // that still constructed a private google.drive(...) client via
        // getAuthClient() would fail its own test here.
        it('no comment tool touches getAuthClient()', async () => {
            commentsList.mockResolvedValueOnce({ data: { comments: [] } });
            commentsGet.mockResolvedValueOnce({ data: { id: 'c1', author: {}, resolved: false, replies: [] } });
            repliesCreate.mockResolvedValue({ data: { id: 'r1', action: 'resolve' } });
            commentsGet.mockResolvedValueOnce({ data: { resolved: true } });
            commentsUpdate.mockResolvedValueOnce({ data: { id: 'c1', content: 'x', modifiedTime: 't' } });
            commentsDelete.mockResolvedValueOnce({});
            documentsGet.mockResolvedValueOnce({ data: { body: { content: [] } } });
            commentsCreate.mockResolvedValueOnce({ data: { id: 'new' } });

            await execute('listComments', LIST_ARGS);
            await execute('getComment', { documentId: docId, commentId: 'c1' });
            await execute('resolveComment', { documentId: docId, commentId: 'c1' });
            await execute('updateComment', { documentId: docId, commentId: 'c1', content: 'x' });
            await execute('deleteComment', { documentId: docId, commentId: 'c1' });
            await execute('addComment', { documentId: docId, startIndex: 1, endIndex: 5, content: 'note' });
            await execute('replyToComment', { documentId: docId, commentId: 'c1', content: 'reply' });

            // If any tool had called getAuthClient(), it would have thrown
            // synchronously inside its try/catch and surfaced as a
            // wrapped/public error instead of the mocked success path above
            // — the fact that every call above resolved proves none did.
            expect(getDriveClientCallCount).toBeGreaterThanOrEqual(7);
        });
    });

    // -------------------------------------------------------------------
    // Error tiers
    // -------------------------------------------------------------------
    describe('error boundary', () => {
        it.each([
            ['resolveComment', repliesCreate, { documentId: docId, commentId: 'c1' },
                'resolve document comment', 'ECONNRESET some internal detail', ['ECONNRESET', 'some internal detail']],
            ['listComments', commentsList, LIST_ARGS,
                'list document comments', 'raw internal stack trace text', ['raw internal stack trace text']],
            ['updateComment', commentsUpdate, { documentId: docId, commentId: 'c1', content: 'x' },
                'update document comment', 'raw internal stack trace text', ['raw internal stack trace text']],
        ])('%s wraps unstructured Drive errors without exposing their contents', async (name, mock, args, operation, source, hidden) => {
            mock.mockRejectedValueOnce(new Error(source));

            const failure = await execute(name, args).then(() => null, (error) => error);

            expect(mock).toHaveBeenCalledTimes(1);
            expect(failure?.message).toBe(`The ${operation} operation failed.`);
            for (const text of hidden) expect(failure.message).not.toContain(text);
        });

        it('resolveComment surfaces the Drive API structured error description', async () => {
            const apiError = new Error('generic');
            apiError.response = { data: { error: { message: 'Comment not found.', code: 404 } } };
            repliesCreate.mockRejectedValueOnce(apiError);
            await expect(execute('resolveComment', { documentId: docId, commentId: 'missing' }))
                .rejects.toThrow(/Comment not found/);
        });
    });
});
