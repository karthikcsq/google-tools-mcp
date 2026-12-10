// Tests that all tool categories register the expected tools.
// Uses a minimal mock server that records addTool calls instead of a real FastMCP instance.
import { describe, it, expect, beforeAll, jest } from '@jest/globals';

// Minimal mock server that captures tool registrations
function createMockServer() {
    const tools = new Map();
    return {
        addTool(toolDef) {
            if (tools.has(toolDef.name)) {
                throw new Error(`Duplicate tool name: ${toolDef.name}`);
            }
            tools.set(toolDef.name, toolDef);
        },
        getTools() {
            return tools;
        },
    };
}

// The base (camelCase + dispatch) registrars for the categories the server
// loads, in registration order.
const BASE_REGISTRARS = [
    ['docs/index.js', 'registerDocsTools'],
    ['utils/index.js', 'registerUtilsTools'],
    ['drive/index.js', 'registerDriveTools'],
    ['extras/index.js', 'registerExtrasTools'],
    ['sheets/index.js', 'registerSheetsTools'],
    ['calendar/index.js', 'registerCalendarTools'],
    ['forms/index.js', 'registerFormsTools'],
    ['maps/index.js', 'registerMapsTools'],
    ['gmail/messages.js', 'register'],
    ['gmail/drafts.js', 'register'],
    ['gmail/threads.js', 'register'],
    ['gmail/labels.js', 'register'],
    ['gmail/settings.js', 'register'],
];

async function registerModule(server, path, exportName) {
    (await import(`../dist/tools/${path}`))[exportName](server);
    return server.getTools();
}

// ---------------------------------------------------------------------------
// Category-level registration tests
// ---------------------------------------------------------------------------
describe('Tool Registration', () => {
    it.each([
        ['docs/index.js', 'registerDocsTools', 17, [
            'readDocument', 'listTabs', 'renameTab', 'addTab', 'appendText', 'deleteRange', 'modifyText',
            'batchModifyText', 'findAndReplace', 'findText', 'replaceRangeWithMarkdown', 'listHeadings',
            'insertTable', 'insertTableWithData', 'insertPageBreak', 'insertImage', 'updateComment',
        ]],
        ['drive/index.js', 'registerDriveTools', 24, [
            'listDriveFiles', 'searchDocuments', 'getFileInfo', 'createFolder', 'listFolderContents',
            'getFolderInfo', 'moveFile', 'copyFile', 'renameFile', 'deleteFile', 'createDocument',
            'createDocumentFromTemplate', 'listSharedDrives', 'listSharedWithMe', 'downloadFile', 'getFilePath',
            'uploadFile', 'listPermissions', 'addPermission', 'removePermission', 'updatePermission',
            'listRevisions', 'getRevision', 'updateRevision',
        ]],
        ['sheets/index.js', 'registerSheetsTools', 20, ['readSpreadsheet', 'writeSpreadsheet', 'createSpreadsheet', 'getSpreadsheetInfo']],
        ['extras/index.js', 'registerExtrasTools', 3, ['readFile', 'searchFileContents', 'readDriveFile']],
        ['utils/index.js', 'registerUtilsTools', 2, ['replaceDocumentWithMarkdown', 'appendMarkdown']],
        ['calendar/index.js', 'registerCalendarTools', 5, []],
        ['forms/index.js', 'registerFormsTools', 4, []],
    ])('%s %s registers at least %i well-formed tools including the expected names', async (path, exportName, minimum, expectedNames) => {
        const tools = await registerModule(createMockServer(), path, exportName);
        expect(tools.size).toBeGreaterThanOrEqual(minimum);
        expect([...tools.keys()]).toEqual(expect.arrayContaining(expectedNames));
        for (const tool of tools.values()) {
            expect(typeof tool.name).toBe('string');
            expect(tool.name.length).toBeGreaterThan(0);
            expect(typeof tool.description).toBe('string');
            expect(tool.description.length).toBeGreaterThan(0);
            expect(tool.parameters).toBeDefined();
            expect(typeof tool.execute).toBe('function');
        }
    });

    it('registers all first-milestone maps tools', async () => {
        expect([...(await registerModule(createMockServer(), 'maps/index.js', 'registerMapsTools')).keys()]).toEqual([
            'mapsGeocode', 'mapsReverseGeocode', 'mapsSearchNearby',
            'mapsSearchPlaces', 'mapsPlaceDetails', 'mapsDirections',
        ]);
    });
});

// ---------------------------------------------------------------------------
// Tool count verification
// ---------------------------------------------------------------------------
describe('Total tool count', () => {
    afterEach(() => {
        delete process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES;
    });

    // Exact counts, not loose `>=` assertions (issue #65 review): a loose bound
    // let the default-surface regression (aliases registering by default) stay
    // hidden, since 194 >= 100 and 194 >= 140 both still "pass". Pin the exact
    // number so any future change to the default tool surface is a visible,
    // deliberate diff in this test, not a silent regression.
    //
    // The base surface is the docs/utils/drive/extras/sheets/calendar/forms/maps/
    // gmail subset: 133 tools. Maps tools and the docs-cluster tools
    // (replaceRangeWithMarkdown, updateComment, batchModifyText, listHeadings)
    // have no legacy snake_case aliases, so the alias count stays 72. The unset
    // row is the issue #31/#33 regression guard: aliases are opt-in, and
    // registerLegacyAliases is a no-op without the env var.
    it.each([
        { label: 'unset', env: undefined, expectedAdded: 0, total: 133 },
        { label: 'true', env: 'true', expectedAdded: 72, total: 205 },
    ])('with GOOGLE_MCP_ENABLE_LEGACY_ALIASES $label, the exact 133-tool base surface gains exactly $expectedAdded aliases ($total total)', async ({ env, expectedAdded, total }) => {
        if (env) process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES = env;
        const server = createMockServer();
        for (const [path, exportName] of BASE_REGISTRARS) await registerModule(server, path, exportName);
        expect(server.getTools().size).toBe(133);
        const { registerLegacyAliases } = await import('../dist/tools/legacyAliases.js');
        expect(registerLegacyAliases(server, server.getTools())).toBe(expectedAdded);
        expect(server.getTools().size).toBe(total);
    });

    // The subset above omits slides, tasks, and the 4 always-on utility tools
    // (help/logout/troubleshoot/feedback) that the real server also registers.
    // Pin the exact counts through the real `registerAllTools` production path
    // too, so the number a client actually sees by default is covered, not just
    // the test-helper subset: 164 by default, 236 with aliases (the docs-cluster
    // tools have no aliases).
    it('registerAllTools (real production path) registers exactly 164 tools by default (aliases opt-in, unset)', async () => {
        // Registration must work with a read-only transport adapter.
        const server = Object.freeze(createMockServer());
        const { registerAllTools } = await import('../dist/tools/index.js');
        const { logger } = await import('../dist/logger.js');
        const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
        try {
            await registerAllTools(server);
            expect(server.getTools().size).toBe(164);
            expect(info).toHaveBeenCalledWith("Loaded all", expect.stringMatching(/^\d+ categories in \d+ms\.$/));
            expect(server.getTools().get('feedback').parameters.parse({ type: 'bug', title: 'x', description: 'y' }))
                .toMatchObject({ includeDiagnostics: false, confirmPublicPost: false });
        } finally { info.mockRestore(); }
    });

    it('rejects a category tool that omitted operation hints', async () => {
        const { CATEGORIES, registerAllTools } = await import('../dist/tools/index.js');
        const loader = jest.spyOn(CATEGORIES.files, 'loader').mockImplementation(async server => {
            server.addTool({ name: 'unclassified' });
        });
        try {
            await expect(registerAllTools(createMockServer())).rejects.toThrow('Missing tool annotations for unclassified');
        } finally { loader.mockRestore(); }
    });

    describe('with legacy aliases enabled', () => {
        let tools;
        beforeAll(async () => {
            process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES = 'true';
            const server = createMockServer();
            const { registerAllTools } = await import('../dist/tools/index.js');
            try {
                await registerAllTools(server);
            } finally { delete process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES; }
            tools = server.getTools();
        });

        it('classifies reads and consequential writes across all 236 registrations', async () => {
            expect(tools.size).toBe(236);
            const { RETRY_SAFE_READ_TOOL_NAMES } = await import('../dist/tools/index.js');
            const { PURE_RENAMES } = await import('../dist/tools/legacyAliases.js');
            const otherReads = new Set([
                'help', 'troubleshoot', 'listContacts', 'searchContacts', 'getContact',
                'get_auto_forwarding', 'get_imap', 'get_language', 'get_pop', 'get_vacation',
                'get_delegate', 'list_delegates', 'get_forwarding_address', 'list_forwarding_addresses',
                'get_send_as', 'list_send_as', 'get_smime_info', 'list_smime_info',
                'get_filter', 'list_filters', 'get_label', 'list_labels',
            ]);
            for (const { name, annotations } of tools.values()) {
                if (annotations.readOnlyHint) {
                    expect({ name, knownRead: otherReads.has(name) || RETRY_SAFE_READ_TOOL_NAMES.has(PURE_RENAMES[name] ?? name) })
                        .toEqual({ name, knownRead: true });
                }
            }
            const destructive = [
                ...Array.from(tools.keys()).filter(name => /^(delete|trash|remove)/.test(name)),
                'addPermission', 'updatePermission', 'writeSpreadsheet', 'clearRange', 'replaceDocumentWithMarkdown', 'logout',
            ];
            for (const name of destructive) {
                expect(tools.get(name).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
            }
            expect(tools.get('sendMessage').annotations).toMatchObject({
                readOnlyHint: false, destructiveHint: false, idempotentHint: false,
            });
            const { additiveExemptions } = await import('../dist/tools/sheets/index.js');
            const sheets = await registerModule(createMockServer(), 'sheets/index.js', 'registerSheetsTools');
            for (const { name, annotations } of sheets.values()) {
                if (!annotations.readOnlyHint) expect(annotations.destructiveHint).toBe(!additiveExemptions.has(name));
            }
        });

        it('names the sibling tools for each overlapping use case', () => {
            const siblings = {
                readFile: 'readDriveFile',
                readDriveFile: 'downloadFile getFileInfo',
                downloadFile: 'readDriveFile',
                getFileInfo: 'readDriveFile getFilePath',
                getFilePath: 'getFileInfo',
                getFolderInfo: 'getFileInfo',
                listDriveFiles: 'listFolderContents',
                listFolderContents: 'listDriveFiles',
                searchDocuments: 'searchFileContents',
                searchFileContents: 'searchDocuments',
                listSharedDrives: 'listSharedWithMe',
                listSharedWithMe: 'listSharedDrives',
                readDocument: 'listHeadings findText',
                listHeadings: 'readDocument',
                findText: 'readDocument',
                appendText: 'appendMarkdown replaceDocumentWithMarkdown',
                appendMarkdown: 'appendText replaceRangeWithMarkdown replaceDocumentWithMarkdown',
                replaceRangeWithMarkdown: 'appendMarkdown replaceDocumentWithMarkdown',
                replaceDocumentWithMarkdown: 'appendMarkdown replaceRangeWithMarkdown',
                modifyText: 'batchModifyText',
                batchModifyText: 'modifyText',
                findAndReplace: 'modifyText',
                insertTable: 'insertTableWithData',
                insertTableWithData: 'insertTable',
                readSpreadsheet: 'getSpreadsheetInfo readCellFormat',
                getSpreadsheetInfo: 'readSpreadsheet',
                readCellFormat: 'readSpreadsheet',
                writeSpreadsheet: 'batchWrite',
                batchWrite: 'writeSpreadsheet',
                appendRows: 'appendTableRows',
                appendTableRows: 'appendRows',
                listMessages: 'listThreads batchGetMessages',
                listThreads: 'listMessages batchGetThreads',
                getMessage: 'getThread batchGetMessages',
                getThread: 'getMessage batchGetThreads',
                batchGetMessages: 'listMessages batchGetThreads',
                batchGetThreads: 'listThreads batchGetMessages',
                modifyMessage: 'modifyThread',
                modifyThread: 'modifyMessage',
                trashMessage: 'trashThread',
                trashThread: 'trashMessage',
                deleteMessage: 'trashMessage',
                deleteThread: 'trashThread',
                sendMessage: 'sendDraft replyMessage',
                sendDraft: 'sendMessage',
                replyMessage: 'forwardMessage',
                forwardMessage: 'replyMessage',
                listContacts: 'searchContacts',
                searchContacts: 'getContact',
                getContact: 'searchContacts',
                getBusy: 'getFree',
                getFree: 'getBusy',
                list_form_responses: 'get_form_response',
                get_form_response: 'list_form_responses',
                formatSlidesText: 'formatSlidesParagraph',
                formatSlidesParagraph: 'formatSlidesText',
                mapsGeocode: 'mapsReverseGeocode',
                mapsReverseGeocode: 'mapsGeocode',
                mapsSearchPlaces: 'mapsSearchNearby',
                mapsSearchNearby: 'mapsSearchPlaces',
            };
            for (const [name, alternatives] of Object.entries(siblings)) {
                for (const sibling of alternatives.split(' ')) {
                    expect(tools.get(name).description).toMatch(new RegExp(`\\b${sibling}\\b`));
                }
            }
        });

        it('requires operation hints and unique opening sentences for every registration', () => {
            const firstSentences = new Map();
            for (const { name, description, annotations } of tools.values()) {
                expect({ name, ...annotations }).toMatchObject({
                    name, readOnlyHint: expect.any(Boolean), openWorldHint: expect.any(Boolean),
                });
                if (!annotations.readOnlyHint) {
                    expect(annotations).toMatchObject({
                        destructiveHint: expect.any(Boolean), idempotentHint: expect.any(Boolean),
                    });
                }
                const [first] = description.trim().split(/(?<!\be\.g\.)(?<!\bi\.e\.)(?<=\.)\s+(?=[A-Z])/);
                if (firstSentences.has(first)) throw new Error(`${name} and ${firstSentences.get(first)} share: ${first}`);
                firstSentences.set(first, name);
            }
        });
    });
});

// ---------------------------------------------------------------------------
// help: per-tool schema lookup
//
// A live agent (see docs/live-agent-loop.md) lost an attempt on formatCells
// because the only discovery paths were a bare list of names and a ~39,000
// character README dump, neither of which states a tool's argument shape. It
// guessed the underlying Google Sheets API shape, which this server does not
// take. These tests pin the cheaper path that replaced that guess.
// ---------------------------------------------------------------------------
describe('help: per-tool discovery', () => {
    let help;
    let registered;
    beforeAll(async () => {
        delete process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES;
        const server = createMockServer();
        const { registerAllTools } = await import('../dist/tools/index.js');
        const info = jest.spyOn((await import('../dist/logger.js')).logger, 'info').mockImplementation(() => {});
        try {
            await registerAllTools(server);
        } finally { info.mockRestore(); }
        registered = server.getTools();
        help = registered.get('help');
    });

    // The schema help hands back has to be the one the client already saw in
    // tools/list, or help is a second, contradicting source of truth. The SDK
    // renders tools/list through Standard Schema's `~standard.jsonSchema.input`
    // (see standardSchemaToJsonSchema in @modelcontextprotocol/server), which is
    // the INPUT schema: a field with `.optional().default(x)` is optional. Zod's
    // bare `z.toJSONSchema()` defaults to the OUTPUT schema, where that same
    // field is always present and therefore `required`. help shipped with the
    // bare call and told callers that readDocument's seven optional fields were
    // all mandatory, for 50 of the 160 tools in total.
    it('returns the same JSON Schema the SDK publishes in tools/list, for every tool', async () => {
        const mismatched = [];
        for (const [name, def] of registered) {
            if (!def.parameters?.['~standard']?.jsonSchema) continue;
            const published = def.parameters['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
            const { inputSchema } = JSON.parse(await help.execute({ tool: name }));
            if (JSON.stringify(inputSchema) !== JSON.stringify(published)) mismatched.push(name);
        }
        expect(mismatched).toEqual([]);
    });

    it('lists only the genuinely required fields of a tool whose optional fields carry defaults', async () => {
        const { inputSchema } = JSON.parse(await help.execute({ tool: 'readDocument' }));
        expect(inputSchema.required).toEqual(['documentId']);
        // The optional fields are still described, just not required.
        expect(Object.keys(inputSchema.properties)).toEqual(expect.arrayContaining(['format', 'fromIndex', 'plainMarkdown']));
    });

    it('returns a single tool description and JSON Schema, not the manual', async () => {
        const raw = await help.execute({ tool: 'formatCells' });
        const payload = JSON.parse(raw);
        expect(payload.name).toBe('formatCells');
        expect(payload.description).toEqual(expect.any(String));
        expect(payload.inputSchema.type).toBe('object');
        expect(Object.keys(payload.inputSchema.properties)).toEqual(
            expect.arrayContaining(['spreadsheetId', 'range', 'bold', 'backgroundColor']),
        );
        expect(payload.inputSchema.required).toEqual(expect.arrayContaining(['spreadsheetId', 'range']));
        // The whole point is that this is cheap next to the full manual.
        expect(raw.length).toBeLessThan(10000);
    });

    it('lists every registered tool name when asked', async () => {
        const names = (await help.execute({ listTools: true })).split('\n');
        expect(names).toContain('formatCells');
        expect(names).toContain('readDocument');
        expect(names.length).toBe(164);
        expect([...names]).toEqual([...names].sort());
    });

    it('suggests a near match rather than failing blankly on a typo', async () => {
        await expect(help.execute({ tool: 'formatCell' })).rejects.toThrow(/Did you mean: formatCells/);
    });

    it('still returns the full manual when called with no arguments', async () => {
        const manual = await help.execute({});
        expect(manual).toContain('Diagnostics & Feedback');
        expect(manual.length).toBeGreaterThan(10000);
    });
});
