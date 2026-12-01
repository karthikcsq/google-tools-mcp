import { jest } from '@jest/globals';
import { compileCriteria, previewFilter, writeFilter } from '../dist/tools/gmail/filterOperations.js';

test('compiles supported fields and refuses incomplete or unsupported criteria', () => {
    expect(compileCriteria({ from: 'A', to: 'B', subject: 'report', query: 'is:read', negatedQuery: 'draft', hasAttachment: true, size: 8, sizeComparison: 'larger' }))
        .toBe('from:A {to:B cc:B bcc:B} subject:"report" (is:read) -draft has:attachment larger:8 -in:sent -in:drafts -in:spam -in:trash');
    for (const criteria of [{}, { excludeChats: true }, { size: 1 }, { sizeComparison: 'larger' }, { future: true }])
        expect(() => compileCriteria(criteria)).toThrow();
});

function fixture() {
    const old = { id: 'old', criteria: { from: 'sender', subject: 'old' }, action: { addLabelIds: ['IMPORTANT'], forward: 'test@example.com' } };
    const filters = {
        get: jest.fn().mockResolvedValue({ data: old }),
        create: jest.fn(async ({ requestBody }) => ({ data: { id: 'new', ...requestBody } })),
        delete: jest.fn(),
    };
    const messages = { list: jest.fn(), batchModify: jest.fn(), get: jest.fn() };
    return { filters, messages, gmail: { users: { settings: { filters }, messages } } };
}
const update = { action: 'update', id: 'old', criteria: { subject: 'new' } };

test('merges fields and creates before deleting', async () => {
    const { gmail, filters } = fixture();
    const result = await writeFilter(gmail, update);
    expect(result.filter.criteria).toEqual({ from: 'sender', subject: 'new' });
    expect(result.filter.action.addLabelIds).toEqual(['IMPORTANT']);
    expect(result.diff).toEqual({ 'criteria.subject': { before: 'old', after: 'new' } });
    expect(filters.create.mock.invocationCallOrder[0]).toBeLessThan(filters.delete.mock.invocationCallOrder[0]);
});

test('retains original on create failure and identifies both filters on delete failure', async () => {
    const { gmail, filters } = fixture();
    filters.create.mockRejectedValueOnce(Error());
    await expect(writeFilter(gmail, update)).rejects.toThrow();
    expect(filters.delete).not.toHaveBeenCalled();
    filters.delete.mockRejectedValueOnce(Error());
    await expect(writeFilter(gmail, update)).rejects.toThrow(/new.*old/);
});

test('pages matches before batching and reports confirmed partial progress', async () => {
    const { gmail, messages } = fixture();
    for (let page = 0; page < 3; page++) messages.list.mockResolvedValueOnce({ data: {
        messages: Array.from({ length: page === 2 ? 1 : 500 }, (_, i) => ({ id: String(page * 500 + i) })),
        nextPageToken: page < 2 ? String(page + 1) : undefined,
    } });
    messages.batchModify.mockResolvedValueOnce({}).mockRejectedValueOnce(Error());
    const result = await writeFilter(gmail, { ...update, applyToExisting: true });
    expect(result.appliedToExisting).toMatchObject({ matched: 1001, modified: 1000, complete: false, skipped: ['forward'] });
    expect(messages.batchModify.mock.calls.map(([{ requestBody }]) => requestBody.ids.length)).toEqual([1000, 1]);
});

test('preview counts IDs and requests only sample metadata', async () => {
    const { messages } = fixture();
    messages.list.mockResolvedValue({ data: { messages: Array.from({ length: 7 }, (_, i) => ({ id: String(i) })) } });
    messages.get.mockResolvedValue({ data: { payload: { headers: [{ name: 'From', value: 'sender' }] } } });
    const result = await previewFilter(messages, { from: 'sender' });
    expect(result.matched).toBe(7);
    expect(result.sample).toHaveLength(5);
    expect(result.sample[0]).toEqual({ id: '0', from: 'sender', subject: null, date: null });
    expect(messages.batchModify).not.toHaveBeenCalled();
});

test('normalizes subject phrases, scopes literal words, and refuses ambiguous syntax', () => {
    expect(compileCriteria({ subject: '  weekly   OR report  ' })).toContain('subject:"weekly OR report"');
    for (const criteria of [{ negatedQuery: 'a b' }, { from: 'a OR b' }, { subject: 'a"b' }, { excludeChats: true }])
        expect(() => compileCriteria(criteria)).toThrow();
    for (const char of '(){}":') expect(() => compileCriteria({ to: 'a' + char })).toThrow();
    expect(compileCriteria({ from: 'A', excludeChats: false })).toContain('-in:sent -in:drafts');
});

test('pages by token, returning a lower bound at the budget and leaving broad backfills untouched', async () => {
    const { messages, gmail } = fixture();
    messages.list.mockImplementation(async ({ pageToken = '0', maxResults, includeSpamTrash }) => {
        expect(maxResults).toBe(500);
        expect(includeSpamTrash).toBe(false);
        return { data: { nextPageToken: String(Number(pageToken) + 1), messages: Array.from({ length: 500 }, (_, i) => ({ id: pageToken + '-' + i })) } };
    });
    messages.get.mockResolvedValue({ data: {} });
    expect(await previewFilter(messages, { from: 'A' })).toMatchObject({ matched: 10000, complete: false });
    const result = await writeFilter(gmail, { ...update, applyToExisting: true });
    expect(result.appliedToExisting).toMatchObject({ matched: 10000, complete: false, modified: 0 });
    expect(messages.batchModify).not.toHaveBeenCalled();
});

test('rejects repeated tokens and unsafe searches before a filter write', async () => {
    const { messages, gmail, filters } = fixture();
    messages.list.mockResolvedValue({ data: { nextPageToken: 'same' } });
    await expect(previewFilter(messages, { from: 'A' })).rejects.toThrow(/repeated/);
    await expect(writeFilter(gmail, { ...update, criteria: { negatedQuery: 'a b' }, applyToExisting: true })).rejects.toThrow(/negatedQuery/);
    expect(filters.create).not.toHaveBeenCalled();
});

test('create backfills labels, forward-only skips listing, and retry update preserves the filter ID', async () => {
    const { messages, gmail, filters } = fixture();
    const params = { action: 'create', criteria: { from: 'A' }, applyToExisting: true };
    await writeFilter(gmail, { ...params, filterAction: { forward: 'user@example.com' } });
    expect(messages.list).not.toHaveBeenCalled();
    messages.list.mockResolvedValue({ data: { messages: [{ id: '1' }] } });
    const created = await writeFilter(gmail, { ...params, filterAction: { addLabelIds: ['IMPORTANT'] } });
    expect(created.appliedToExisting).toMatchObject({ modified: 1, complete: true });
    filters.create.mockClear();
    const retried = await writeFilter(gmail, { action: 'update', id: 'old', applyToExisting: true });
    expect(retried.filter.id).toBe('old');
    expect(filters.create).not.toHaveBeenCalled();
    expect(filters.delete).not.toHaveBeenCalled();
});

test('null clears fields and supplied arrays replace previous labels', async () => {
    const { gmail } = fixture();
    const result = await writeFilter(gmail, { ...update, filterAction: { forward: null, addLabelIds: ['STARRED'] } });
    expect(result.filter.action).toEqual({ addLabelIds: ['STARRED'] });
    expect(result.diff['action.forward'].after).toBeNull();
});

test('missing replacement id retains original', async () => {
    const { gmail, filters } = fixture();
    filters.create.mockResolvedValue({ data: {} });
    await expect(writeFilter(gmail, update)).rejects.toThrow(/ID missing/);
    expect(filters.delete).not.toHaveBeenCalled();
});

test('refuses the current-user search alias in sender and recipient criteria', () => {
    for (const key of ['from', 'to']) expect(() => compileCriteria({ [key]: 'Me' })).toThrow();
});

test('refuses a trailing at sign in sender and recipient searches', () => {
    for (const key of ['from', 'to']) expect(() => compileCriteria({ [key]: 'example@' })).toThrow();
});

test('refuses search keywords in negatedQuery', () => {
    for (const keyword of ['OR', 'AND', 'AROUND']) expect(() => compileCriteria({ negatedQuery: keyword })).toThrow();
});
