import { describe, it, expect, jest, beforeAll } from '@jest/globals';

const getThread = jest.fn();
const listThreads = jest.fn();

jest.unstable_mockModule('../dist/clients.js', () => ({
    getGmailClient: async () => ({
        users: { threads: { get: getThread, list: listThreads } },
    }),
}));

describe('Gmail thread output controls', () => {
    let getThreadTool;
    let listThreadsTool;
    let batchGetThreadsTool;

    beforeAll(async () => {
        const tools = new Map();
        const { register } = await import('../dist/tools/gmail/threads.js');
        register({ addTool: tool => tools.set(tool.name, tool) });
        getThreadTool = tools.get('getThread');
        listThreadsTool = tools.get('listThreads');
        batchGetThreadsTool = tools.get('batchGetThreads');
    });

    const allMessageIds = ['message-1', 'message-2', 'message-3'];
    const metadataThread = (id = 'thread-1', messageIds = allMessageIds) => ({
        data: { id, messages: messageIds.map((messageId) => ({ id: messageId, payload: { headers: [] } })) },
    });
    const mockThreadList = (ids) => {
        listThreads.mockResolvedValueOnce({ data: { threads: ids.map((id) => ({ id })) } });
    };
    const get = (id, options) => getThreadTool.execute({ id, ...options });
    const list = (ids, options) => {
        mockThreadList(ids);
        return listThreadsTool.execute(options);
    };
    const batch = (ids, options) => batchGetThreadsTool.execute({ ids, ...options });

    it.each([
        ['requested messageIds', { messageIds: ['message-2'] }, ['message-2']],
        ['empty messageIds', { messageIds: [] }, allMessageIds],
        ['latest N', { maxMessages: 2 }, ['message-2', 'message-3']],
        ['limit larger than the thread', { maxMessages: 50 }, allMessageIds],
    ])('getThread filters messages for %s', async (_name, options, expected) => {
        getThread.mockResolvedValueOnce(metadataThread());
        const result = JSON.parse(await get('thread-1', { format: 'metadata', ...options }));
        expect(result.messages.map(({ id }) => id)).toEqual(expected);
    });

    it.each([
        ['thread-solo', ['only-message'], 1],
        ['thread-empty', [], 5],
    ])('getThread accepts a small or empty thread (%s)', async (id, expected, maxMessages) => {
        getThread.mockResolvedValueOnce(metadataThread(id, expected));
        const result = JSON.parse(await get(id, { format: 'metadata', maxMessages }));
        expect(result.messages.map((message) => message.id)).toEqual(expected);
    });

    const messageLimits = [
        [-1, allMessageIds], [0, allMessageIds], [2.7, ['message-2', 'message-3']],
    ];

    describe.each([
        ['getThread', (options) => get('thread-1', options), (output) => output.messages, 2],
        ['listThreads', (options) => list(['thread-1'], options), (output) => output.threads[0].messages, 1],
        ['batchGetThreads', (options) => batch(['thread-1'], options), (output) => output[0].messages, 2],
    ])('%s message limits', (name, run, messages, integerLimit) => {
        it.each([...messageLimits, [integerLimit, allMessageIds.slice(-integerLimit)]])(
            'returns the expected messages for maxMessages=%s', async (maxMessages, expected) => {
                getThread.mockResolvedValueOnce(metadataThread());
                const output = JSON.parse(await run({ format: 'metadata', maxMessages }));
                expect(messages(output).map(({ id }) => id)).toEqual(expected);
            },
        );

        // The getThread call without an explicit format also accepts these limits.
        if (name === 'getThread') {
            it('accepts negative, zero and fractional limits in the default format', async () => {
                for (const [maxMessages, expected] of messageLimits) {
                    getThread.mockResolvedValueOnce(metadataThread());
                    const output = JSON.parse(await get('thread-1', { maxMessages }));
                    expect(messages(output).map(({ id }) => id)).toEqual(expected);
                }
            });
        }
    });

    it('accepts negative, zero and fractional limits in the tool schemas', () => {
        expect(() => getThreadTool.parameters.parse({ id: 't1', maxMessages: -1 })).not.toThrow();
        expect(() => listThreadsTool.parameters.parse({ maxMessages: 2.7 })).not.toThrow();
        expect(() => batchGetThreadsTool.parameters.parse({ ids: ['t1'], maxMessages: 0 })).not.toThrow();
    });

    const clean = { format: 'clean', maxBodyChars: 0 };
    const message = (id, text) => ({
        id,
        payload: { mimeType: 'text/plain', headers: [], body: { data: Buffer.from(text).toString('base64') } },
    });
    const threadWithMessages = (id, count, bodyLength) => ({
        data: {
            id,
            messages: Array.from({ length: count }, (_, index) => message(id + '-message-' + (index + 1), 'x'.repeat(bodyLength))),
        },
    });
    const largeMessageThread = (id, messageId = 'message-1') => ({
        data: { id, messages: [message(messageId, 'y'.repeat(50_000))] },
    });
    const mockThreads = (ids) => {
        for (const id of ids) getThread.mockResolvedValueOnce(threadWithMessages(id, 2, 1500));
    };

    it('getThread budgets the full response and keeps the newest messages', async () => {
        getThread.mockResolvedValueOnce(threadWithMessages('thread-budget', 5, 2000));
        const result = JSON.parse(await get('thread-budget', { ...clean, maxResponseChars: 6000 }));

        expect(result.messages.length).toBeLessThan(5);
        expect(result.responseTruncated).toBe(true);
        expect(result.totalMessages).toBe(5);
        expect(result.includedMessages).toBe(result.messages.length);
        expect(typeof result.truncationNote).toBe('string');
        expect(JSON.stringify(result.messages).length).toBeLessThanOrEqual(6000);
        expect(result.messages.at(-1).id).toBe('thread-budget-message-5');
        expect(result.messages[0].id).not.toBe('thread-budget-message-1');
    });

    it('getThread keeps all messages with an unlimited response budget', async () => {
        getThread.mockResolvedValueOnce(threadWithMessages('thread-nolimit', 5, 2000));
        const result = JSON.parse(await get('thread-nolimit', { ...clean, maxResponseChars: 0 }));
        expect(result.messages).toHaveLength(5);
        expect(result.responseTruncated).toBeUndefined();
    });

    it('listThreads budgets the combined results even if every thread fits alone', async () => {
        const ids = ['t1', 't2', 't3', 't4', 't5'];
        mockThreads(ids);
        const result = JSON.parse(await list(ids, { ...clean, maxResponseChars: 6000 }));

        expect(result.threads.length).toBeLessThan(5);
        expect(result.responseTruncated).toBe(true);
        expect(result.totalThreads).toBe(5);
        expect(result.includedThreads).toBe(result.threads.length);
        expect(typeof result.truncationNote).toBe('string');
        expect(JSON.stringify(result.threads).length).toBeLessThanOrEqual(6000);
    });

    it('batchGetThreads reports aggregate truncation on the last included thread', async () => {
        const ids = ['b1', 'b2', 'b3', 'b4', 'b5'];
        mockThreads(ids);
        const result = JSON.parse(await batch(ids, { ...clean, maxResponseChars: 6000 }));

        expect(result.length).toBeLessThan(5);
        const last = result.at(-1);
        expect(last.batchResponseTruncated).toBe(true);
        expect(last.totalThreadsRequested).toBe(5);
        expect(last.includedThreads).toBe(result.length);
        expect(typeof last.truncationNote).toBe('string');
    });

    it('batchGetThreads keeps all threads with an unlimited response budget', async () => {
        const ids = ['c1', 'c2', 'c3'];
        mockThreads(ids);
        const result = JSON.parse(await batch(ids, { ...clean, maxResponseChars: 0 }));
        expect(result).toHaveLength(3);
        expect(result[2].batchResponseTruncated).toBeUndefined();
    });

    it('getThread replaces a single oversized message with a bounded omission stub', async () => {
        getThread.mockResolvedValueOnce(largeMessageThread('thread-oversized'));
        const raw = await get('thread-oversized', { ...clean, maxResponseChars: 2000 });

        expect(raw.length).toBeLessThanOrEqual(2000);
        const result = JSON.parse(raw);
        expect(result.messages).toHaveLength(1);
        const [stub] = result.messages;
        expect(stub.id).toBe('message-1');
        expect(stub.responseOmitted).toBe(true);
        expect(stub.body).toBeUndefined();
        expect(typeof stub.omittedReason).toBe('string');
        expect(stub.omittedReason).toContain('message-1');
        expect(result.responseTruncated).toBe(true);
        expect(result.totalMessages).toBe(1);
        expect(result.includedMessages).toBe(1);
    });

    it('listThreads omits an oversized message before budgeting the full response', async () => {
        getThread.mockResolvedValueOnce(largeMessageThread('t1', 'm1'));
        const raw = await list(['t1'], { ...clean, maxResponseChars: 1500 });

        expect(raw.length).toBeLessThanOrEqual(1500);
        const { threads } = JSON.parse(raw);
        expect(threads).toHaveLength(1);
        expect(threads[0].messages[0].responseOmitted).toBe(true);
        expect(threads[0].messages[0].body).toBeUndefined();
        expect(threads[0].responseTruncated).toBe(true);
    });

    it('batchGetThreads can budget a single oversized message without aggregate truncation', async () => {
        getThread.mockResolvedValueOnce(largeMessageThread('bt1', 'm1'));
        const raw = await batch(['bt1'], { ...clean, maxResponseChars: 1500 });

        expect(raw.length).toBeLessThanOrEqual(1500);
        const result = JSON.parse(raw);
        expect(result).toHaveLength(1);
        expect(result[0].messages[0].responseOmitted).toBe(true);
        expect(result[0].messages[0].body).toBeUndefined();
        expect(result[0].batchResponseTruncated).toBeUndefined();
    });

    it('getThread reserves space for truncation metadata within the budget', async () => {
        const messages = Array.from({ length: 4 }, (_, index) => message('near-message-' + (index + 1), 'z'.repeat(200)));
        getThread.mockResolvedValueOnce({ data: { id: 'thread-near', messages } });
        const raw = await get('thread-near', { ...clean, maxResponseChars: 900 });

        expect(raw.length).toBeLessThanOrEqual(900);
        const result = JSON.parse(raw);
        expect(result.includedMessages).toBeLessThan(4);
        expect(result.messages).toHaveLength(result.includedMessages);
        expect(result.responseTruncated).toBe(true);
    });

    it('getThread omits truncation metadata when the full response fits', async () => {
        getThread.mockResolvedValueOnce({ data: { id: 'thread-small', messages: [message('small-1', 'hello')] } });
        const result = JSON.parse(await get('thread-small', { format: 'clean', maxResponseChars: 100000 }));

        expect(result.messages).toHaveLength(1);
        expect(result.messages[0].responseOmitted).toBeUndefined();
        expect(result.responseTruncated).toBeUndefined();
        expect(result.totalMessages).toBeUndefined();
        expect(result.includedMessages).toBeUndefined();
        expect(result.truncationNote).toBeUndefined();
    });

    it('getThread keeps an oversized message with an unlimited response budget', async () => {
        getThread.mockResolvedValueOnce(largeMessageThread('thread-unbounded'));
        const result = JSON.parse(await get('thread-unbounded', { ...clean, maxResponseChars: 0 }));

        expect(result.messages[0].responseOmitted).toBeUndefined();
        expect(result.messages[0].body).toHaveLength(50000);
        expect(result.responseTruncated).toBeUndefined();
    });

    // Sample the full budget range to catch collision with the unlimited (zero) sentinel.
    it.each([
        ['getThread', 'thread-sweep', 'sweep-message-1', (id, options) => get(id, options)],
        ['listThreads', 'sweep-t1', 'sweep-m1', (id, options) => list([id], options)],
        ['batchGetThreads', 'sweep-bt1', 'sweep-bm1', (id, options) => batch([id], options)],
    ])('%s bounds or rejects oversized results across the budget range', async (_name, id, messageId, run) => {
        for (let maxResponseChars = 1; maxResponseChars <= 2000; maxResponseChars += 41) {
            getThread.mockResolvedValueOnce(largeMessageThread(id, messageId));
            let raw;
            try {
                raw = await run(id, { ...clean, maxResponseChars });
            } catch (error) {
                expect(error.message).toMatch(/maxResponseChars/);
                expect(error.message).not.toContain('yyyyyyyyyy');
                continue;
            }
            expect(raw.length).toBeLessThanOrEqual(maxResponseChars);
            expect(raw).not.toContain('yyyyyyyyyy');
        }
    });

    it('getThread reports the minimum response budget when a result cannot fit', async () => {
        getThread.mockResolvedValueOnce(largeMessageThread('thread-impossible'));
        await expect(get('thread-impossible', { ...clean, maxResponseChars: 5 })).rejects.toThrow(
            /maxResponseChars \(5\).*too small.*\d+ characters/i,
        );
    });
});
