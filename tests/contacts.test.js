import { expect, it, jest } from '@jest/globals';
import { register } from '../dist/tools/contacts/index.js';
import { guardMethods, requestedScopes, SCOPES } from '../dist/authScopes.js';

function fixture(grantedScopes = requestedScopes('contacts')) {
    const list = jest.fn(), searchContacts = jest.fn(), get = jest.fn();
    const credentials = {};
    const api = guardMethods({ people: { context: { _options: { auth: { credentials } } }, connections: { list }, searchContacts, get } }, 'contacts', { grantedScopes });
    const tools = {};
    register({ addTool(tool) { tools[tool.name] = tool; } }, async () => api);
    return { credentials, list, searchContacts, get, tools, call: async (name, args) => JSON.parse(await tools[name].execute(args)) };
}

it('pages through saved contacts and preserves multiple addresses and missing names', async () => {
    const { list, call } = fixture();
    list.mockResolvedValueOnce({ data: { connections: [{ resourceName: 'people/c1', emailAddresses: [{ value: 'one@example.invalid' }, { value: 'two@example.invalid' }] }], nextPageToken: 'next' } })
        .mockResolvedValueOnce({ data: {} });
    const page = await call('listContacts', { pageSize: 1 });
    expect(page.contacts).toEqual([{ resourceName: 'people/c1', names: [], emailAddresses: ['one@example.invalid', 'two@example.invalid'].map(value => ({ value, type: null, primary: false })), phoneNumbers: [] }]);
    expect(await call('listContacts', { pageSize: 1, pageToken: page.nextPageToken })).toEqual({ contacts: [], nextPageToken: null });
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ resourceName: 'people/me', personFields: 'names,emailAddresses,phoneNumbers', pageSize: 1, pageToken: 'next' }));
});

it('uses narrow masks for lookup and search, including cache warmup', async () => {
    const { get, searchContacts, call } = fixture();
    const person = { resourceName: 'people/c1', names: [{ displayName: 'Fixture' }], phoneNumbers: [{ value: '000' }] };
    get.mockResolvedValue({ data: person });
    expect(await call('getContact', { resourceName: person.resourceName, fields: ['phoneNumbers'] })).toEqual({ resourceName: person.resourceName, phoneNumbers: [{ value: '000', type: null, primary: false }] });
    expect(get).toHaveBeenCalledWith(expect.objectContaining({ personFields: 'phoneNumbers' }));
    searchContacts.mockResolvedValueOnce({ data: {} }).mockResolvedValueOnce({ data: {} }).mockResolvedValueOnce({ data: { results: [{ person }] } });
    expect(await call('searchContacts', { query: 'Fix', fields: ['names'] })).toEqual({ contacts: [{ resourceName: person.resourceName, names: ['Fixture'] }] });
    expect(searchContacts.mock.calls.map(([args]) => [args.query, args.readMask])).toEqual([['', 'names'], ['Fix', 'names'], ['Fix', 'names']]);
    searchContacts.mockResolvedValue({ data: {} });
    expect(await call('searchContacts', { query: 'absent' })).toEqual({ contacts: [] });
    expect(searchContacts).toHaveBeenCalledTimes(4);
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

it('validates contact field masks, page sizes and resource paths', () => {
    const { tools } = fixture();
    for (const [name, args] of [
        ['listContacts', { fields: ['photos'] }], ['listContacts', { fields: [] }],
        ['listContacts', { pageSize: 0 }], ['searchContacts', { query: 'a', pageSize: 31 }],
        ['getContact', { resourceName: 'people/../x' }],
    ]) expect(tools[name].parameters.safeParse(args).success).toBe(false);
});

it('preserves revoked-token errors and distinguishes disabled API from unrelated 403s', async () => {
    const { get, call } = fixture();
    const read = () => call('getContact', { resourceName: 'people/c1' });
    const revoked = new Error('invalid_grant');
    get.mockRejectedValueOnce(revoked);
    await expect(read()).rejects.toBe(revoked);
    get.mockRejectedValueOnce({ response: { data: { error: { details: [{ reason: 'SERVICE_DISABLED' }] } } } });
    await expect(read()).rejects.toThrow('Enable the People API');
    get.mockRejectedValueOnce({ response: { status: 403 } });
    await expect(read()).rejects.toThrow('Google Contacts request failed');
});

it('reports optional, ungranted and configured Contacts access', async () => {
    const { contactsScopeStatus } = await import('../dist/tools/index.js');
    expect(contactsScopeStatus(undefined)).toBe('optional');
    expect(contactsScopeStatus(['https://www.googleapis.com/auth/contacts'])).toBe('configured');
    expect(contactsScopeStatus([])).toBe('no_scope');
    expect(contactsScopeStatus(requestedScopes('contacts'))).toBe('configured');
});

it('returns structured missing-scope details for OAuth and service-account users', async () => {
    const { getMissingScope } = await import('../dist/authScopes.js');
    const { get, call } = fixture();
    const previous = process.env.SERVICE_ACCOUNT_PATH;
    try {
        for (const serviceAccount of [false, true]) {
            if (serviceAccount) process.env.SERVICE_ACCOUNT_PATH = 'fixture';
            else delete process.env.SERVICE_ACCOUNT_PATH;
            get.mockRejectedValueOnce({ response: { data: { error: { errors: [{ reason: 'insufficientPermissions' }] } } } });
            const error = await call('getContact', { resourceName: 'people/c1' }).catch(err => err);
            expect(getMissingScope(error)).toEqual({ code: 'MISSING_SCOPE', service: 'contacts',
                ...(serviceAccount ? {} : { command: 'npx google-tools-mcp auth --service contacts' }) });
            if (serviceAccount) expect(error.message).toContain('SERVICE_ACCOUNT_PATH');
        }
    } finally {
        if (previous === undefined) delete process.env.SERVICE_ACCOUNT_PATH;
        else process.env.SERVICE_ACCOUNT_PATH = previous;
    }
});

it('warms the same People client again on refresh-token rotation and ten-minute expiry', async () => {
    const { credentials, searchContacts, call } = fixture();
    searchContacts.mockResolvedValue({ data: { results: [{ person: {} }] } });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(0);
    try {
        credentials.refresh_token = 'fixture-a';
        const search = () => call('searchContacts', { query: 'x' });
        await search();
        await search();
        credentials.refresh_token = 'fixture-b';
        await search();
        clock.mockReturnValue(600_001);
        await search();
        expect(searchContacts.mock.calls.map(([args]) => args.query)).toEqual(['', 'x', 'x', '', 'x', '', 'x']);
    } finally {
        clock.mockRestore();
    }
});
