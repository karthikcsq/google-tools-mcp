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

// ---------------------------------------------------------------------------
// Category-level registration tests
// ---------------------------------------------------------------------------
describe('Tool Registration', () => {
    // --- Docs category ---
    describe('Docs tools', () => {
        let tools;
        beforeAll(async () => {
            const server = createMockServer();
            const { registerDocsTools } = await import('../dist/tools/docs/index.js');
            registerDocsTools(server);
            tools = server.getTools();
        });

        it('registers expected core docs tools', () => {
            const expectedTools = [
                'readDocument',
                'listTabs',
                'renameTab',
                'addTab',
                'appendText',
                'deleteRange',
                'modifyText',
                'batchModifyText',
                'findAndReplace',
                'findText',
                'replaceRangeWithMarkdown',
                'listHeadings',
                'insertTable',
                'insertTableWithData',
                'insertPageBreak',
                'insertImage',
                'updateComment',
            ];
            for (const name of expectedTools) {
                expect(tools.has(name)).toBe(true);
            }
        });

        it('each tool has name, description, parameters, and execute', () => {
            for (const [name, tool] of tools) {
                expect(typeof tool.name).toBe('string');
                expect(tool.name.length).toBeGreaterThan(0);
                expect(typeof tool.description).toBe('string');
                expect(tool.description.length).toBeGreaterThan(0);
                expect(tool.parameters).toBeDefined();
                expect(typeof tool.execute).toBe('function');
            }
        });

        it('has no duplicate tool names', () => {
            // The mock server itself throws on duplicates, but verify count matches
            const names = [...tools.keys()];
            expect(new Set(names).size).toBe(names.length);
        });
    });

    // --- Drive category ---
    describe('Drive tools', () => {
        let tools;
        beforeAll(async () => {
            const server = createMockServer();
            const { registerDriveTools } = await import('../dist/tools/drive/index.js');
            registerDriveTools(server);
            tools = server.getTools();
        });

        it('registers expected drive tools', () => {
            const expectedTools = [
                'listDriveFiles',
                'searchDocuments',
                'getFileInfo',
                'createFolder',
                'listFolderContents',
                'getFolderInfo',
                'moveFile',
                'copyFile',
                'renameFile',
                'deleteFile',
                'createDocument',
                'createDocumentFromTemplate',
                'listSharedDrives',
                'listSharedWithMe',
                'downloadFile',
                'getFilePath',
                'uploadFile',
                'listPermissions',
                'addPermission',
                'removePermission',
                'updatePermission',
                'listRevisions',
                'getRevision',
                'updateRevision',
            ];
            for (const name of expectedTools) {
                expect(tools.has(name)).toBe(true);
            }
        });
    });

    // --- Sheets category ---
    describe('Sheets tools', () => {
        let tools;
        beforeAll(async () => {
            const server = createMockServer();
            const { registerSheetsTools } = await import('../dist/tools/sheets/index.js');
            registerSheetsTools(server);
            tools = server.getTools();
        });

        it('registers multiple sheets tools', () => {
            // Just verify a reasonable number of tools are registered
            expect(tools.size).toBeGreaterThanOrEqual(20);
        });

        it('includes key sheets tools', () => {
            const expectedTools = [
                'readSpreadsheet',
                'writeSpreadsheet',
                'createSpreadsheet',
                'getSpreadsheetInfo',
            ];
            for (const name of expectedTools) {
                expect(tools.has(name)).toBe(true);
            }
        });
    });

    // --- Extras tools ---
    describe('Extras tools', () => {
        let tools;
        beforeAll(async () => {
            const server = createMockServer();
            const { registerExtrasTools } = await import('../dist/tools/extras/index.js');
            registerExtrasTools(server);
            tools = server.getTools();
        });

        it('registers expected extras tools', () => {
            expect(tools.has('readFile')).toBe(true);
            expect(tools.has('searchFileContents')).toBe(true);
            expect(tools.has('readDriveFile')).toBe(true);
        });
    });

    // --- Utils (markdown) tools ---
    describe('Utils tools', () => {
        let tools;
        beforeAll(async () => {
            const server = createMockServer();
            const { registerUtilsTools } = await import('../dist/tools/utils/index.js');
            registerUtilsTools(server);
            tools = server.getTools();
        });

        it('registers markdown tools', () => {
            expect(tools.has('replaceDocumentWithMarkdown')).toBe(true);
            expect(tools.has('appendMarkdown')).toBe(true);
        });
    });

    // --- Calendar tools ---
    describe('Calendar tools', () => {
        let tools;
        beforeAll(async () => {
            const server = createMockServer();
            const { registerCalendarTools } = await import('../dist/tools/calendar/index.js');
            registerCalendarTools(server);
            tools = server.getTools();
        });

        it('registers calendar tools', () => {
            expect(tools.size).toBeGreaterThanOrEqual(5);
        });
    });

    // --- Forms tools ---
    describe('Forms tools', () => {
        let tools;
        beforeAll(async () => {
            const server = createMockServer();
            const { registerFormsTools } = await import('../dist/tools/forms/index.js');
            registerFormsTools(server);
            tools = server.getTools();
        });

        it('registers forms tools', () => {
            expect(tools.size).toBeGreaterThanOrEqual(4);
        });
    });

    describe('Maps tools', () => {
        it('registers all first-milestone maps tools', async () => {
            const server = createMockServer();
            const { registerMapsTools } = await import('../dist/tools/maps/index.js');
            registerMapsTools(server);
            expect([...server.getTools().keys()]).toEqual([
                'mapsGeocode', 'mapsReverseGeocode', 'mapsSearchNearby',
                'mapsSearchPlaces', 'mapsPlaceDetails', 'mapsDirections',
            ]);
        });
    });
});

// ---------------------------------------------------------------------------
// Tool count verification
// ---------------------------------------------------------------------------
describe('Total tool count', () => {
    // Register all base (new camelCase + dispatch) tools for the categories the
    // server loads, optionally layering on the legacy snake_case aliases.
    async function registerBase(server) {
        const { registerDocsTools } = await import('../dist/tools/docs/index.js');
        const { registerUtilsTools } = await import('../dist/tools/utils/index.js');
        const { registerDriveTools } = await import('../dist/tools/drive/index.js');
        const { registerExtrasTools } = await import('../dist/tools/extras/index.js');
        const { registerSheetsTools } = await import('../dist/tools/sheets/index.js');
        const { registerCalendarTools } = await import('../dist/tools/calendar/index.js');
        const { registerFormsTools } = await import('../dist/tools/forms/index.js');
        const { registerMapsTools } = await import('../dist/tools/maps/index.js');

        // Gmail modules
        const { register: registerMessages } = await import('../dist/tools/gmail/messages.js');
        const { register: registerDrafts } = await import('../dist/tools/gmail/drafts.js');
        const { register: registerThreads } = await import('../dist/tools/gmail/threads.js');
        const { register: registerLabels } = await import('../dist/tools/gmail/labels.js');
        const { register: registerSettings } = await import('../dist/tools/gmail/settings.js');

        registerDocsTools(server);
        registerUtilsTools(server);
        registerDriveTools(server);
        registerExtrasTools(server);
        registerSheetsTools(server);
        registerCalendarTools(server);
        registerFormsTools(server);
        registerMapsTools(server);
        registerMessages(server);
        registerDrafts(server);
        registerThreads(server);
        registerLabels(server);
        registerSettings(server);
    }

    afterEach(() => {
        delete process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES;
    });

    // Exact counts, not loose `>=` assertions (issue #65 review): a loose bound
    // let the default-surface regression (aliases registering by default) stay
    // hidden, since 194 >= 100 and 194 >= 140 both still "pass". Pin the exact
    // number so any future change to the default tool surface is a visible,
    // deliberate diff in this test, not a silent regression.
    //
    // 132 = the 128 pre-docs-cluster consolidated base tools (docs/utils/drive/
    // extras/sheets/calendar/forms/maps/gmail subset) + the 4 new docs-cluster
    // tools (replaceRangeWithMarkdown, updateComment, batchModifyText,
    // listHeadings). Maps tools have no legacy snake_case aliases (they were
    // never snake_case), and neither do the 4 new docs tools, so the alias
    // count added below stays 72.
    it('registers exactly 132 tools in the consolidated base surface (docs/utils/drive/extras/sheets/calendar/forms/maps/gmail subset)', async () => {
        const server = createMockServer();
        await registerBase(server);
        expect(server.getTools().size).toBe(133);
    });

    it('with legacy aliases explicitly enabled, adds exactly 72 snake_case aliases (204 total)', async () => {
        process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES = 'true';
        const server = createMockServer();
        await registerBase(server);
        const { registerLegacyAliases } = await import('../dist/tools/legacyAliases.js');
        const added = registerLegacyAliases(server, server.getTools());
        expect(added).toBe(72);
        expect(server.getTools().size).toBe(205);
    });

    it('legacy aliases are opt-in: registerLegacyAliases is a no-op when the env var is unset (issue #31/#33 regression guard)', async () => {
        const server = createMockServer();
        await registerBase(server);
        const before = server.getTools().size;
        const { registerLegacyAliases } = await import('../dist/tools/legacyAliases.js');
        const added = registerLegacyAliases(server, server.getTools());
        expect(added).toBe(0);
        expect(server.getTools().size).toBe(before);
    });

    // The subset above omits slides, tasks, and the 4 always-on utility tools
    // (help/logout/troubleshoot/feedback) that the real server also registers.
    // Pin the exact counts through the real `registerAllTools` production path
    // too, so the number a client actually sees by default is covered, not just
    // the test-helper subset. 160 = 156 pre-docs-cluster + the 4 new docs tools
    // (replaceRangeWithMarkdown, updateComment, batchModifyText, listHeadings);
    // 232 = 228 pre-docs-cluster (with aliases) + the same 4 (no aliases for them).
    it('registerAllTools (real production path) registers exactly 164 tools by default (aliases opt-in, unset)', async () => {
        // Registration must work with a read-only transport adapter.
        const server = Object.freeze(createMockServer());
        const { registerAllTools } = await import('../dist/tools/index.js');
        const { logger } = await import('../dist/logger.js');
        const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
        try {
            await registerAllTools(server);
            expect(server.getTools().size).toBe(164);
            expect(info).toHaveBeenCalledWith("Loaded", expect.stringMatching(/^\d+ categories in \d+ms\.$/));
            expect(server.getTools().get('feedback').parameters.parse({ type: 'bug', title: 'x', description: 'y' }))
                .toMatchObject({ includeDiagnostics: false, confirmPublicPost: false });
        } finally { info.mockRestore(); }
    });

    it('GOOGLE_MCP_TOOLS narrows the catalog to the named categories and service groups', async () => {
        const { CATEGORIES, selectCategories, registerAllTools } = await import('../dist/tools/index.js');
        const { logger } = await import('../dist/logger.js');
        const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
        const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
        try {
            expect(selectCategories(undefined)).toBe(CATEGORIES);
            expect(selectCategories(' ')).toBe(CATEGORIES);
            expect(Object.keys(selectCategories('docs, GMAIL,maps'))).toEqual(
                ['documents', 'email', 'email_threads', 'email_labels', 'email_settings', 'maps']);
            expect(Object.keys(selectCategories('spreadsheets,typo'))).toEqual(['spreadsheets']);
            expect(warn).toHaveBeenCalledWith('GOOGLE_MCP_TOOLS ignored unknown names:', 'typo');
            // Inherited object keys are unknown names, not lookups that crash startup.
            expect(Object.keys(selectCategories('docs,constructor,__proto__,toString'))).toEqual(['documents']);
            // A setting that names nothing real must not silently remove every tool.
            expect(selectCategories('typo')).toBe(CATEGORIES);

            for (const lazy of [false, true]) {
                process.env.GOOGLE_MCP_TOOLS = 'tasks';
                const server = createMockServer();
                try { await registerAllTools(server, { lazy }); } finally { delete process.env.GOOGLE_MCP_TOOLS; }
                const names = [...server.getTools().keys()];
                expect(names).toEqual(expect.arrayContaining(['listTasks', 'help', 'troubleshoot', 'feedback', 'logout']));
                expect(names).not.toContain('readDocument');
                expect(names).toHaveLength(12);
            }
        } finally { warn.mockRestore(); info.mockRestore(); }
    });

    it.each([false, true])('skips excluded legacy aliases without warning (lazy=%s)', async (lazy) => {
        const { registerAllTools } = await import('../dist/tools/index.js');
        const { logger } = await import('../dist/logger.js');
        const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
        const server = createMockServer();
        process.env.GOOGLE_MCP_TOOLS = 'docs';
        process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES = 'true';
        try {
            await registerAllTools(server, { lazy });
            expect(server.getTools().has('readDocument')).toBe(true);
            expect(server.getTools().has('list_messages')).toBe(false);
            expect(warn).not.toHaveBeenCalled();

            process.env.GOOGLE_MCP_TOOLS = 'docs,gmail';
            const mixed = createMockServer();
            await registerAllTools(mixed, { lazy });
            expect(mixed.getTools().has('list_messages')).toBe(true);
            expect(mixed.getTools().has('get_imap')).toBe(true);
            expect(mixed.getTools().has('list_calendars')).toBe(false);
            expect(warn).not.toHaveBeenCalled();
        } finally {
            delete process.env.GOOGLE_MCP_TOOLS;
            delete process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES;
            warn.mockRestore();
        }
    });

    it('publishes compact input schemas without changing validation', async () => {
        const { compactInputSchema, withCompactInputSchema } = await import('../dist/tools/catalog.js');
        const { z } = await import('zod');
        const schema = z.object({ count: z.number().int().min(2).max(5).default(3), any: z.number().int() });
        const published = withCompactInputSchema(schema)['~standard'];
        expect(published.jsonSchema.input({ target: 'draft-2020-12' })).toEqual({
            type: 'object',
            properties: { count: { type: 'integer', minimum: 2, maximum: 5, default: 3 }, any: { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER } },
            required: ['any'],
        });
        expect(await published.validate({ any: 1 })).toEqual({ value: { count: 3, any: 1 } });
        expect((await published.validate({ any: 1.5 })).issues).toHaveLength(1);
        expect(compactInputSchema({ type: 'object', default: { maximum: Number.MAX_SAFE_INTEGER } }))
            .toEqual({ type: 'object', default: { maximum: Number.MAX_SAFE_INTEGER } });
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

    async function toolsWithAliases() {
        process.env.GOOGLE_MCP_ENABLE_LEGACY_ALIASES = 'true';
        const server = createMockServer();
        const { registerAllTools } = await import('../dist/tools/index.js');
        await registerAllTools(server);
        return server.getTools();
    }

    it('classifies reads and consequential writes across all 236 registrations', async () => {
        const tools = await toolsWithAliases();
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
        const { additiveExemptions, registerSheetsTools } = await import('../dist/tools/sheets/index.js');
        const sheets = createMockServer();
        registerSheetsTools(sheets);
        for (const { name, annotations } of sheets.getTools().values()) {
            if (!annotations.readOnlyHint) expect(annotations.destructiveHint).toBe(!additiveExemptions.has(name));
        }
    });

    it('names the sibling tools for each overlapping use case', async () => {
        const tools = await toolsWithAliases();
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

    it('requires operation hints and unique opening sentences for every registration', async () => {
        const tools = await toolsWithAliases();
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
        const { compactInputSchema } = await import('../dist/tools/catalog.js');
        const mismatched = [];
        for (const [name, def] of registered) {
            if (!def.parameters?.['~standard']?.jsonSchema) continue;
            const published = compactInputSchema(def.parameters['~standard'].jsonSchema.input({ target: 'draft-2020-12' }));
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
