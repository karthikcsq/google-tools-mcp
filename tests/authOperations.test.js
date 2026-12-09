import { expect, it, jest } from '@jest/globals';
import { checkServiceScope, guardMethods, parseAuthService, requestedScopes } from '../dist/authScopes.js';

it('parses targeted auth and rejects invalid arguments', () => {
    expect(parseAuthService([])).toBeUndefined();
    expect(parseAuthService(['--service', 'calendar'])).toBe('calendar');
});

it.each([[['--service']], [['--service', 'unknown']], [['calendar']]])('rejects auth arguments %p with usage', (args) => {
    expect(() => parseAuthService(args)).toThrow('Usage');
});

it.each([
    ['gmail', 'users.messages.get', 'gmail.readonly', 'gmail.metadata'],
    ['gmail', 'users.messages.list', 'gmail.readonly', 'gmail.metadata'],
    ['drive', 'files.get', 'drive.readonly', 'drive.metadata.readonly'],
    ['gmail', 'users.getProfile', 'gmail.readonly', 'gmail.send'],
    ['docs', 'documents.get', 'drive', 'gmail.modify'],
    ['drive', 'files.list', 'drive.readonly', 'documents'],
    ['sheets', 'spreadsheets.get', 'spreadsheets.readonly', 'documents'],
    ['slides', 'presentations.get', 'presentations.readonly', 'documents'],
    ['script', 'scripts.run', 'documents', 'gmail.send'],
    ['forms', 'forms.responses.list', 'forms.responses.readonly', 'forms.body'],
    ['tasks', 'tasks.list', 'tasks.readonly', 'documents'],
    ['calendar', 'events.list', 'calendar.readonly', 'gmail.send'],
    ['serviceusage', 'services.batchEnable', 'service.management', 'drive'],
])('%s checks %s and picks up a new grant on retry', async (service, path, allowed, denied) => {
    const client = { grantedScopes: ['https://www.googleapis.com/auth/' + denied] };
    const api = {};
    const parts = path.split('.');
    const name = parts.pop();
    const resource = parts.reduce((parent, key) => parent[key] = {}, api);
    const method = resource[name] = jest.fn().mockResolvedValue('ok');
    guardMethods(api, service, client);
    await expect(resource[name]()).rejects.toThrow('auth --service ' + service);
    expect(method).not.toHaveBeenCalled();
    client.reloadGrant = async () => {
        client.grantedScopes = ['https://www.googleapis.com/auth/' + allowed];
        return true;
    };
    await expect(resource[name]()).resolves.toBe('ok');
    expect(method).toHaveBeenCalledTimes(1);
});

it('offers a usable consent path for every guarded method', async () => {
    const { methodScopes } = await import('../dist/googleMethodScopes.js');
    // Guard against a vacuous pass: the loops below must visit real methods.
    expect(Object.keys(methodScopes).length).toBeGreaterThan(0);
    for (const [service, methods] of Object.entries(methodScopes)) {
        expect(Object.keys(methods).length).toBeGreaterThan(0);
        for (const [method, accepted] of Object.entries(methods)) {
            expect({ method, covered: accepted.some(scope => requestedScopes(service).includes(scope) || (service === 'gmail' && requestedScopes('gmail-delete').includes(scope))) }).toEqual({ method, covered: true });
        }
    }
    expect(requestedScopes('gmail-delete')).toEqual(['https://www.googleapis.com/auth/gmail.messages.delete']);
    expect(() => checkServiceScope({ grantedScopes: [] }, 'gmail', methodScopes.gmail['users.messages.delete'])).toThrow('auth --service gmail-delete');
    expect(() => checkServiceScope({ grantedScopes: [] }, 'gmail', ['unsupported'])).toThrow('outside the supported');
});
