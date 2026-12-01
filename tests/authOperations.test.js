import { expect, it, jest } from '@jest/globals';
import { guardMethods, parseAuthService } from '../dist/authScopes.js';

it('parses targeted auth and rejects invalid arguments', () => {
    expect(parseAuthService([])).toBeUndefined();
    expect(parseAuthService(['--service', 'calendar'])).toBe('calendar');
    for (const args of [['--service'], ['--service', 'unknown'], ['calendar']]) {
        expect(() => parseAuthService(args)).toThrow('Usage');
    }
});

it.each([
    ['gmail', 'users.getProfile', 'gmail.readonly', 'gmail.send'],
    ['docs', 'documents.get', 'drive', 'gmail.modify'],
    ['drive', 'files.list', 'drive.readonly', 'documents'],
    ['sheets', 'spreadsheets.get', 'spreadsheets.readonly', 'documents'],
    ['slides', 'presentations.get', 'presentations.readonly', 'documents'],
    ['script', 'projects.get', 'script.projects.readonly', 'gmail.send'],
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
