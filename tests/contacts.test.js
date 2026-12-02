import { expect, it, jest } from '@jest/globals';
import { register } from '../dist/tools/contacts/index.js';
import { guardMethods, requestedScopes, SCOPES } from '../dist/authScopes.js';

function fixture(grantedScopes = requestedScopes('contacts')) {
    const list = jest.fn(), searchContacts = jest.fn(), get = jest.fn();
    const api = guardMethods({ people: { connections: { list }, searchContacts, get } }, 'contacts', { grantedScopes });
    const tools = {};
    register({ addTool(tool) { tools[tool.name] = tool; } }, async () => api);
    return { list, searchContacts, get, tools, call: async (name, args) => JSON.parse(await tools[name].execute(args)) };
}

it('pages through saved contacts and preserves multiple addresses and missing names', async () => {
    const { list, call } = fixture();
    list.mockResolvedValueOnce({ data: { connections: [{ resourceName: 'people/c1', emailAddresses: [{ value: 'one@example.invalid' }, { value: 'two@example.invalid' }] }], nextPageToken: 'next' } })
        .mockResolvedValueOnce({ data: {} });
    const page = await call('listContacts', { pageSize: 1 });
    expect(page.contacts).toEqual([{ resourceName: 'people/c1', names: [], emailAddresses: ['one@example.invalid', 'two@example.invalid'], phoneNumbers: [] }]);
    expect(await call('listContacts', { pageSize: 1, pageToken: page.nextPageToken })).toEqual({ contacts: [], nextPageToken: null });
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ resourceName: 'people/me', personFields: 'names,emailAddresses,phoneNumbers', pageSize: 1, pageToken: 'next' }));
});

it('uses narrow masks for lookup and search, including cache warmup', async () => {
    const { get, searchContacts, call } = fixture();
    const person = { resourceName: 'people/c1', names: [{ displayName: 'Fixture' }], phoneNumbers: [{ value: '000' }] };
    get.mockResolvedValue({ data: person });
    expect(await call('getContact', { resourceName: person.resourceName, fields: ['phoneNumbers'] })).toEqual({ resourceName: person.resourceName, phoneNumbers: ['000'] });
    expect(get).toHaveBeenCalledWith(expect.objectContaining({ personFields: 'phoneNumbers' }));
    searchContacts.mockResolvedValueOnce({ data: {} }).mockResolvedValueOnce({ data: { results: [{ person }] } });
    expect(await call('searchContacts', { query: 'Fix', fields: ['names'] })).toEqual({ contacts: [{ resourceName: person.resourceName, names: ['Fixture'] }] });
    expect(searchContacts.mock.calls.map(([args]) => [args.query, args.readMask])).toEqual([['', 'names'], ['Fix', 'names']]);
});

it('requests only optional read access and gates all three tools before contacting Google', async () => {
    const { call, tools, list, get, searchContacts } = fixture([]);
    expect(requestedScopes('contacts')).toEqual(['https://www.googleapis.com/auth/contacts.readonly']);
    expect(SCOPES).not.toContain(requestedScopes('contacts')[0]);
    for (const tool of Object.values(tools)) {
        expect(tool.annotations.readOnlyHint).toBe(true);
        await expect(call(tool.name, {})).rejects.toThrow('auth --service contacts');
    }
    for (const method of [list, get, searchContacts]) expect(method).not.toHaveBeenCalled();
});

it('gives legacy tokens a consent command and keeps upstream contact details out of other errors', async () => {
    const { get, call } = fixture();
    get.mockRejectedValueOnce({ response: { data: { error: { details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } } } });
    await expect(call('getContact', { resourceName: 'people/c1' })).rejects.toThrow('auth --service contacts');
    get.mockRejectedValueOnce(new Error('upstream text containing sample@example.invalid'));
    await expect(call('getContact', { resourceName: 'people/c1' })).rejects.toThrow(/^Google Contacts request failed/);
});
