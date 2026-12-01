import { jest } from '@jest/globals';
import { compileCriteria, previewFilter, writeFilter } from '../dist/tools/gmail/filterOperations.js';

test('compiles supported fields and refuses incomplete or unsupported criteria', () => {
    expect(compileCriteria({ from: 'A', to: 'B', subject: 'report', query: 'is:read', negatedQuery: 'draft', hasAttachment: true, size: 8, sizeComparison: 'larger' }))
        .toBe('from:(A) to:(B) subject:(report) (is:read) -(draft) has:attachment larger:8');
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
