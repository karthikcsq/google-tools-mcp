// Tests for the Gmail tool consolidation + legacy alias layer (issues #31/#32/#33).
import { jest, describe, it, expect, beforeAll, afterEach } from '@jest/globals';

// --- Record every underlying gmail.users.* call via a proxy client ---
let calls = [];
function recorder() {
    function make(path) {
        return new Proxy(function () {}, {
            get(_t, prop) {
                if (prop === 'then') return undefined; // not a thenable
                return make([...path, String(prop)]);
            },
            apply(_t, _this, args) {
                calls.push({ path: path.join('.'), args: args[0] });
                return { data: { ok: true, path: path.join('.') } };
            },
        });
    }
    return make([]);
}

// Mock the clients module so getGmailClient returns our recording proxy.
jest.unstable_mockModule('../dist/clients.js', () => ({
    getGmailClient: async () => recorder(),
}));

function createMockServer() {
    const tools = new Map();
    return {
        addTool(toolDef) {
            if (tools.has(toolDef.name)) throw new Error(`Duplicate tool name: ${toolDef.name}`);
            tools.set(toolDef.name, toolDef);
        },
        getTools() {
            return tools;
        },
    };
}

let registerSettings, registerLabels, registerLegacyAliases, legacyMod;

beforeAll(async () => {
    ({ register: registerSettings } = await import('../dist/tools/gmail/settings.js'));
    ({ register: registerLabels } = await import('../dist/tools/gmail/labels.js'));
    legacyMod = await import('../dist/tools/legacyAliases.js');
    registerLegacyAliases = legacyMod.registerLegacyAliases;
});

afterEach(() => {
    calls = [];
    delete process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES;
});

// Build a server with the consolidated tools + aliases registered. Aliases are
// opt-in by default (issue #31/#33), so tests exercising alias behavior itself
// explicitly enable them here.
function buildServer() {
    process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES = 'true';
    const server = createMockServer();
    registerSettings(server);
    registerLabels(server);
    registerLegacyAliases(server, server.getTools());
    return server;
}

/** Consolidated tools only (no aliases). */
function coreTools() {
    const server = createMockServer();
    registerSettings(server);
    registerLabels(server);
    return server.getTools();
}

describe('Consolidated dispatch tools are registered', () => {
    it('registers manageGmailSettings, manageSmime, manageFilter, manageLabel and no longer the old granular settings tools', () => {
        const tools = coreTools();
        // Profile/watch renamed to camelCase, still granular.
        for (const name of ['manageGmailSettings', 'manageSmime', 'manageFilter', 'manageLabel', 'getProfile', 'watchMailbox', 'stopMailWatch']) {
            expect(tools.has(name)).toBe(true);
        }
        for (const gone of ['get_imap', 'update_imap', 'create_filter', 'create_label', 'list_smime_info', 'get_profile']) {
            expect(tools.has(gone)).toBe(false);
        }
    });
});

describe('Legacy alias dispatch equivalence (issue #33)', () => {
    it('get_imap alias hits the same underlying API call as manageGmailSettings resource=imap action=get', async () => {
        const tools = buildServer().getTools();

        await tools.get('manageGmailSettings').execute({ resource: 'imap', action: 'get' });
        const viaNew = calls.pop();

        await tools.get('get_imap').execute({});
        const viaAlias = calls.pop();

        expect(viaAlias).toEqual({ path: 'users.settings.getImap', args: { userId: 'me' } });
        expect(viaAlias).toEqual(viaNew);
    });

    it.each([
        // update_imap forwards its params as the requestBody to updateImap.
        ['update_imap', { enabled: true, expungeBehavior: 'archive', maxFolderSize: 1000 }, 'users.settings.updateImap',
            { userId: 'me', requestBody: { enabled: true, expungeBehavior: 'archive', maxFolderSize: 1000 } }],
        ['create_label', { name: 'Work' }, 'users.labels.create', { userId: 'me', requestBody: { name: 'Work' } }],
        // create_filter maps its action object to the filter requestBody.action.
        ['create_filter', { criteria: { from: 'a@b.com' }, action: { addLabelIds: ['L1'] } }, 'users.settings.filters.create',
            { userId: 'me', requestBody: { criteria: { from: 'a@b.com' }, action: { addLabelIds: ['L1'] } } }],
    ])('%s alias dispatches to the original API call', async (alias, args, path, expectedArgs) => {
        await buildServer().getTools().get(alias).execute(args);
        expect(calls.pop()).toEqual({ path, args: expectedArgs });
    });

    it('alias descriptions start with the deprecation marker', () => {
        const tools = buildServer().getTools();
        expect(tools.get('list_labels').description.startsWith('[Deprecated alias of manageLabel]')).toBe(true);
        expect(tools.get('get_imap').description.startsWith('[Deprecated alias of manageGmailSettings]')).toBe(true);
    });
});

describe('GOOGLE_MCP_ENABLE_LEGACY_ALIASES (issue #31/#33: aliases must be opt-in, not opt-out)', () => {
    it('does NOT register aliases by default (var unset) — the whole point of #31/#33 is a smaller default surface', () => {
        const server = createMockServer();
        registerSettings(server);
        registerLabels(server);
        const before = server.getTools().size;
        const added = registerLegacyAliases(server, server.getTools());
        expect(added).toBe(0);
        expect(server.getTools().size).toBe(before);
        expect(server.getTools().has('get_imap')).toBe(false);
    });

    it('registers aliases only when explicitly enabled', () => {
        process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES = 'true';
        const server = createMockServer();
        registerSettings(server);
        registerLabels(server);
        expect(registerLegacyAliases(server, server.getTools())).toBeGreaterThan(0);
        expect(server.getTools().has('get_imap')).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Rejections before any Gmail API call (issue #31 resource/action validation,
// per-action required fields, and the payload TYPE/ENUM regression:
// z.record(z.any()) previously accepted any shape, so malformed values like a
// string boolean or an invalid enum reached the Gmail API instead of being
// rejected up front).
// ---------------------------------------------------------------------------
describe('dispatch tools reject invalid calls before reaching the API', () => {
    it.each([
        ['manageGmailSettings', { resource: 'imap', action: 'create' }, /Invalid resource\/action combination/],
        ['manageGmailSettings', { resource: 'sendAs', action: 'verify' }, /payload validation failed.*sendAsEmail/i],
        ['manageGmailSettings', { resource: 'delegate', action: 'create', payload: {} }, /delegateEmail/],
        ['manageGmailSettings', { resource: 'imap', action: 'update' }, /payload validation failed.*enabled/i],
        // maxFolderSize alone is not enough — the original update_imap schema required `enabled`.
        ['manageGmailSettings', { resource: 'imap', action: 'update', payload: { maxFolderSize: 500 } }, /payload validation failed.*enabled/i],
        // autoForwarding update requires all three of enabled, emailAddress, disposition.
        ['manageGmailSettings', { resource: 'autoForwarding', action: 'update', payload: { enabled: true } },
            /payload validation failed.*emailAddress.*disposition.*(?:leaveInInbox|archive|trash|markRead)/i],
        ['manageGmailSettings', { resource: 'imap', action: 'update', payload: { enabled: 'false' } }, /payload validation failed.*enabled.*boolean/i],
        ['manageGmailSettings', { resource: 'autoForwarding', action: 'update', payload: { enabled: true, emailAddress: 'a@b.com', disposition: 'shredIt' } },
            /payload validation failed.*disposition.*(?:leaveInInbox|archive|trash|markRead)/i],
        ['manageGmailSettings', { resource: 'imap', action: 'update', payload: { enabled: true, maxFolderSize: 'lots' } },
            /payload validation failed.*maxFolderSize.*number/i],
        ['manageSmime', { action: 'get', sendAsEmail: 'a@b.com' }, /requires id/],
        ['manageSmime', { action: 'insert', sendAsEmail: 'a@b.com' }, /encryptedKeyPassword and pkcs12/],
        ['manageFilter', { action: 'create' }, /criteria and filterAction/],
        ['manageFilter', { action: 'delete' }, /requires id/],
        ['manageFilter', { action: 'update' }, /requires id/],
        ['manageFilter', { action: 'preview' }, /requires criteria/],
        ['manageLabel', { action: 'create' }, /requires name/],
        ['manageLabel', { action: 'get' }, /requires id/],
    ])('%s rejects %j', async (name, args, message) => {
        await expect(coreTools().get(name).execute(args)).rejects.toThrow(message);
        expect(calls).toHaveLength(0);
    });

    it('lists the valid combinations when manageGmailSettings rejects a combo', async () => {
        const failure = await coreTools().get('manageGmailSettings').execute({ resource: 'language', action: 'delete' })
            .then(() => null, (error) => error);
        expect(failure.message).toContain('Valid combinations');
        expect(failure.message).toContain('imap: get, update');
        expect(failure.message).toContain('sendAs:');
    });

    // The regression specifically bypassed validation at the *schema* boundary,
    // not just inside execute(): calling `parameters.parse(...)` (what fastmcp
    // itself does with the arguments before ever reaching execute) must also
    // reject bad resource/action combos and bad payload shapes on its own.
    it.each([
        ['manageGmailSettings', { resource: 'imap', action: 'create' }, /Invalid resource\/action combination/],
        ['manageGmailSettings', { resource: 'bogus', action: 'get' }, undefined],
        ['manageGmailSettings', { resource: 'imap', action: 'nuke' }, undefined],
        ['manageGmailSettings', { resource: 'imap', action: 'update', payload: { enabled: 'false' } }, /payload[\s\S]*enabled/],
        ['manageGmailSettings', { resource: 'pop', action: 'update', payload: { accessWindow: 'everything', disposition: 'archive' } }, /payload[\s\S]*accessWindow/],
        // Strict filter fields.
        ['manageFilter', { action: 'preview', criteria: { typo: true } }, undefined],
        ['manageFilter', { action: 'update', filterAction: { removeLabelId: [] } }, undefined],
    ])('%s parameters.parse() rejects %j', (name, args, message) => {
        expect(() => coreTools().get(name).parameters.parse(args)).toThrow(message);
    });

    it('parameters.parse() accepts a valid, fully-typed payload', () => {
        const payload = { enabled: true, expungeBehavior: 'archive', maxFolderSize: 1000 };
        const parsed = coreTools().get('manageGmailSettings').parameters.parse({ resource: 'imap', action: 'update', payload });
        expect(parsed.payload).toEqual(payload);
    });
});

describe('API-call fidelity for valid dispatches', () => {
    it.each([
        ['manageGmailSettings', { resource: 'vacation', action: 'get' }, 'users.settings.getVacation'],
        // enabled=false is a valid value for a boolean setting.
        ['manageGmailSettings', { resource: 'imap', action: 'update', payload: { enabled: false } }, 'users.settings.updateImap',
            { userId: 'me', requestBody: { enabled: false } }],
        // sendAs patch strips sendAsEmail into the path param and keeps the rest as body.
        ['manageGmailSettings', { resource: 'sendAs', action: 'patch', payload: { sendAsEmail: 'alias@b.com', displayName: 'Alias', signature: '<b>sig</b>' } },
            'users.settings.sendAs.patch', { userId: 'me', sendAsEmail: 'alias@b.com', requestBody: { displayName: 'Alias', signature: '<b>sig</b>' } }],
        // smime insert sends sendAsEmail both as path param and inside the requestBody.
        ['manageSmime', { action: 'insert', sendAsEmail: 'alias@b.com', encryptedKeyPassword: 'pw', pkcs12: 'base64data' },
            'users.settings.sendAs.smimeInfo.insert',
            { userId: 'me', sendAsEmail: 'alias@b.com', requestBody: { sendAsEmail: 'alias@b.com', encryptedKeyPassword: 'pw', pkcs12: 'base64data' } }],
        ['manageFilter', { action: 'preview', criteria: { from: 'A' } }, 'users.messages.list'],
        ['manageFilter', { action: 'update', id: 'old', filterAction: {} }, 'users.settings.filters.get'],
    ])('%s %j dispatches to the expected API call', async (name, args, path, expectedArgs = undefined) => {
        await coreTools().get(name).execute(args);
        const call = calls.pop();
        expect(call.path).toBe(path);
        if (expectedArgs) expect(call.args).toEqual(expectedArgs);
    });
});
