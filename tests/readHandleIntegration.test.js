// End-to-end coverage for plan-PR3: the read-handle capability, its guard, and
// per-handle workspace ownership (https://github.com/karthikcsq/google-tools-mcp/blob/bc0816f/docs/plans/mcp-2026-07-28-migration.md §2/§3).
//
// Everything here drives the REAL SDK v2 facade (dist/mcpServer.js) over real
// wire requests, with only dist/clients.js mocked -- readHandles.js,
// requestContext.js, handleRuntime.js, docsHandles.js, readTracker.js, the
// tools, and the workspace filesystem layer all run for real. Following
// tests/mcpServerFacade.test.js for the wire helpers and
// tests/mutatingDocsToolsWriteControl.test.js for the Google client mocks.
import { describe, expect, it, jest, beforeEach, afterEach, afterAll } from '@jest/globals';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { z } from 'zod';

// Point the whole workspace layer at a throwaway sandbox before anything reads
// it, so these tests never touch the real per-user working-copy directory.
const WORKSPACE_ROOT = path.join(os.tmpdir(), `gt-mcp-handles-${process.pid}-${Date.now()}`);
process.env.GOOGLE_MCP_WORKSPACE_DIR = WORKSPACE_ROOT;

const TOKEN = 'read-handle-integration-token-aaaaaaaaaaaa';
const OTHER_TOKEN = 'read-handle-integration-token-bbbbbbbbbbbb';

let fakeDocs;
let fakeDrive;
let fakeSheets;

const unusedClient = async () => { throw new Error('client not used in this suite'); };
jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
    getSheetsClient: async () => fakeSheets,
    getAuthClient: unusedClient,
    getAuthClientIfReady: () => null,
    getContactsClient: unusedClient,
    getCalendarClient: unusedClient,
    getFormsClient: unusedClient,
    getGmailClient: unusedClient,
    getScriptClient: unusedClient,
    getSlidesClient: unusedClient,
    getTasksClient: unusedClient,
    resetClients: () => {},
    withAuthRetry: (fn) => fn(),
}));

const {
    createV2HttpHandler, prepareMcpServerFactory, startV2Stdio, MCP_PROTOCOL_VERSION,
} = await import('../dist/mcpServer.js');
const { register: registerReadDocument } = await import('../dist/tools/docs/readGoogleDoc.js');
const { register: registerFindAndReplace } = await import('../dist/tools/docs/findAndReplace.js');
const { registerAllTools } = await import('../dist/tools/index.js');
const { setResultHandle, setResultWarning, setResultResourceState } = await import('../dist/handleRuntime.js');
const { register: registerReplacement } = await import('../dist/tools/utils/replaceDocumentWithMarkdown.js');
const { register: registerAppendText } = await import('../dist/tools/docs/appendToGoogleDoc.js');
const { registerSheetsTools, additiveExemptions } = await import('../dist/tools/sheets/index.js');
const { register: registerGetFileInfo } = await import('../dist/tools/drive/getFileInfo.js');
const { register: registerDeleteFile } = await import('../dist/tools/drive/deleteFile.js');
const { beginDocsMutation } = await import('../dist/docsHandles.js');
const { cleanupHandleWorkspaces, resetHandleRuntimeState } = await import('../dist/handleRuntime.js');

const V2_ROOT = path.join(WORKSPACE_ROOT, 'v2-handles');
const BASELINE_DIR = path.join(V2_ROOT, 'baselines');

const DOC_ID = 'handle-doc-1';
const REVISION = 'rev-read-1';

// --- Google client fakes ----------------------------------------------------

function docPayload(text = 'Hello world\n', revisionId = REVISION) {
    return {
        data: {
            revisionId,
            body: { content: [{ startIndex: 1, endIndex: text.length + 1, paragraph: { elements: [{ startIndex: 1, endIndex: text.length + 1, textRun: { content: text } }] } }] },
        },
    };
}

let batchUpdate;
let documentsGet;

function setUpGoogleMocks({ text = 'Hello world\n', revisionId = REVISION } = {}) {
    documentsGet = jest.fn(async () => docPayload(text, revisionId));
    batchUpdate = jest.fn(async ({ requestBody }) => ({ data: { writeControl: requestBody.writeControl ?? { requiredRevisionId: 'rev-after-write' } } }));
    fakeDocs = { documents: { get: documentsGet, batchUpdate } };
    fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null, version: '1' } }) } };
    fakeSheets = {};
}

// A test-only tool that exercises the beginDocsMutation seam directly. It is
// the only way to cover `expectedRevisionId` today, because #108 has not landed
// and no shipped tool declares that parameter yet.
function registerProbe(server) {
    server.addTool({
        name: 'probeWrite',
        description: 'test probe',
        parameters: z.object({
            documentId: z.string(),
            readHandle: z.string().optional(),
            expectedRevisionId: z.string().optional(),
        }),
        execute: async (args) => {
            const lease = await beginDocsMutation(args.documentId, {
                tabId: null,
                readHandle: args.readHandle,
                expectedRevisionId: args.expectedRevisionId ?? null,
            });
            const response = await lease.write(
                (writeControl) => fakeDocs.documents.batchUpdate({
                    documentId: args.documentId,
                    requestBody: { requests: [{ insertText: { location: { index: 1 }, text: 'probe' } }], ...(writeControl && { writeControl }) },
                }),
                (result) => result?.data?.writeControl?.requiredRevisionId,
            );
            return `probe-ok:${JSON.stringify(response.data.writeControl ?? null)}`;
        },
    });
}

async function buildFactory() {
    return prepareMcpServerFactory({
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        registerTools: async (server) => {
            registerReadDocument(server);
            registerAppendText(server);
            registerFindAndReplace(server);
            registerSheetsTools(server);
            registerReplacement(server);
            registerGetFileInfo(server);
            registerDeleteFile(server);
            registerProbe(server);
        },
    });
}

// --- wire helpers -----------------------------------------------------------

function modernCall(name, args, token = TOKEN) {
    return new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'mcp-protocol-version': MCP_PROTOCOL_VERSION,
            'mcp-method': 'tools/call',
            'mcp-name': name,
        },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
                name,
                arguments: args,
                _meta: {
                    'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
                    'io.modelcontextprotocol/clientCapabilities': {},
                },
            },
        }),
    });
}

async function call(handler, name, args, token = TOKEN) {
    const response = await handler.fetch(modernCall(name, args, token));
    const body = await response.json();
    return body.result;
}

function textOf(result) {
    return result.content.map((entry) => entry.text ?? '').join('');
}

function localPathFrom(result) {
    const match = textOf(result).match(/Local file: (.+)\n/);
    return match ? match[1] : null;
}

function stdioMessages(output) {
    let buffer = '';
    const pending = [];
    const messages = [];
    output.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            const message = JSON.parse(line);
            const waiter = pending.shift();
            if (waiter) waiter(message); else messages.push(message);
        }
    });
    return () => (messages.length ? Promise.resolve(messages.shift()) : new Promise((resolve) => pending.push(resolve)));
}

async function listWorkspaceEntries() {
    try {
        return (await fs.readdir(WORKSPACE_ROOT, { recursive: true })).sort();
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
}

async function listBaselines() {
    try {
        return (await fs.readdir(BASELINE_DIR)).sort();
    } catch {
        return [];
    }
}

const realDateNow = Date.now;

beforeEach(() => {
    setUpGoogleMocks();
});

afterEach(() => {
    Date.now = realDateNow;
    resetHandleRuntimeState();
});

afterAll(async () => {
    await fs.rm(WORKSPACE_ROOT, { recursive: true, force: true }).catch(() => {});
});

// ---------------------------------------------------------------------------

describe('v2 HTTP: reads mint handles and handles authorize writes', () => {
    it.each([
        ['warning', () => setResultWarning('inspect result'), { warnings: ['inspect result'] }],
        ['state', () => setResultResourceState({ version: 2 }), { observedResourceState: { version: 2 } }],
        ['structured', () => setResultHandle('successor'), { readHandle: 'successor', count: 3 }],
    ])('preserves the payload for %s annotations on the wire', async (name, annotate, expected) => {
        const content = [{ type: 'text', text: 'original' }];
        const factory = await prepareMcpServerFactory({ registerTools: (server) => server.addTool({
            name, description: 'result annotation test', parameters: z.object({}),
            execute() {
                annotate();
                return name === 'structured' ? { content, structuredContent: { count: 3 } } : { content };
            },
        }) });
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const result = await call(handler, name, {});
            expect(result.structuredContent).toEqual({ content, ...expected });
            expect(result.content[0]).toEqual(content[0]);
            expect(result.content).toHaveLength(2);
        } finally { await handler.close(); }
    });

    it('preserves full content and handles at the wire boundary for every registered tool', async () => {
        const names = [];
        const factory = await prepareMcpServerFactory({
            registerTools: (server) => registerAllTools({
                addTool(definition) {
                    names.push(definition.name);
                    server.addTool({
                        ...definition,
                        parameters: z.object({}),
                        execute() {
                            setResultHandle('test-handle', 12345);
                            return { content: [{ type: 'text', text: definition.name }, { type: 'text', text: 'second block' }] };
                        },
                    });
                },
            }),
        });
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            expect(names).toContain('readDocument');
            for (const name of names) {
                const result = await call(handler, name, {});
                const blocks = [{ type: 'text', text: name }, { type: 'text', text: 'second block' }];
                const handle = { readHandle: 'test-handle', readHandleExpiresAt: 12345 };
                expect(result.content.slice(0, -1)).toEqual(blocks);
                expect(JSON.parse(result.content.at(-1).text)).toEqual(handle);
                expect(result.structuredContent).toEqual({ content: blocks, ...handle });
            }
        } finally { await handler.close(); }
    });

    it('returns readHandle as a top-level result field for every format', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            // 'index' included: a structural index read is still a read, and it
            // must authorize the mutation that follows (issue #105).
            for (const format of ['markdown', 'text', 'json', 'index']) {
                const read = await call(handler, 'readDocument', { documentId: DOC_ID, format });
                expect(read.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
                expect(read.structuredContent.readHandle).toBe(read.readHandle);
                expect(read.structuredContent.readHandleExpiresAt).toBeGreaterThan(realDateNow());
                // Under 24h, per the plan's expiry bound.
                expect(read.structuredContent.readHandleExpiresAt - realDateNow())
                    .toBeLessThan(24 * 60 * 60 * 1000);
            }
        } finally { await handler.close(); }
    });

    it.each([
        ['text', false], ['text', true], ['markdown', false], ['markdown', true],
    ])('shows the %s read result in both representations with writeLocalFile=%s', async (format, writeLocalFile) => {
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format, writeLocalFile });
            expect(read.content[0].text).toContain('Hello world');
            expect(read.structuredContent.content).toEqual(read.content.slice(0, -1));
            expect(JSON.parse(read.content.at(-1).text).readHandle).toBe(read.structuredContent.readHandle);
        } finally { await handler.close(); }
    });

    it('carries the validated record revision into WriteControl.requiredRevisionId', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const write = await call(handler, 'appendText', {
                documentId: DOC_ID, text: 'appended', readHandle: read.readHandle,
            });
            expect(write.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expect(batchUpdate.mock.calls[0][0].requestBody.writeControl)
                .toEqual({ requiredRevisionId: REVISION });
            // A successful write mints the successor capability and surfaces it.
            expect(write.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
            expect(write.readHandle).not.toBe(read.readHandle);
        } finally { await handler.close(); }
    });

    it('rejects a consumed handle on replay without reaching Google', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            await call(handler, 'appendText', { documentId: DOC_ID, text: 'one', readHandle: read.readHandle });
            batchUpdate.mockClear();
            const replay = await call(handler, 'appendText', { documentId: DOC_ID, text: 'two', readHandle: read.readHandle });
            expect(replay.isError).toBe(true);
            expect(textOf(replay)).toMatch(/already been consumed/i);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });
});

describe('v2 HTTP: a mutation without a valid handle fails before any Google write', () => {
    it('refuses a guarded Docs mutation with no readHandle', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            batchUpdate.mockClear();
            const write = await call(handler, 'appendText', { documentId: DOC_ID, text: 'no handle' });
            expect(write.isError).toBe(true);
            expect(textOf(write)).toMatch(/requires a readHandle/i);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });

    it('refuses even when a current expectedRevisionId is supplied without a handle', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const probe = await call(handler, 'probeWrite', { documentId: DOC_ID, expectedRevisionId: REVISION });
            expect(probe.isError).toBe(true);
            expect(textOf(probe)).toMatch(/requires a readHandle/i);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });

    it('rejects an expectedRevisionId that disagrees with the handle record, and honours one that agrees', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const stale = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const mismatch = await call(handler, 'probeWrite', {
                documentId: DOC_ID, readHandle: stale.readHandle, expectedRevisionId: 'rev-something-else',
            });
            expect(mismatch.isError).toBe(true);
            expect(textOf(mismatch)).toMatch(/does not match the revision/i);
            expect(batchUpdate).not.toHaveBeenCalled();

            // The same handle is still usable once the assertion agrees, and the
            // WriteControl value comes from the record rather than the input.
            const ok = await call(handler, 'probeWrite', {
                documentId: DOC_ID, readHandle: stale.readHandle, expectedRevisionId: REVISION,
            });
            expect(ok.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expect(batchUpdate.mock.calls[0][0].requestBody.writeControl)
                .toEqual({ requiredRevisionId: REVISION });
        } finally { await handler.close(); }
    });

    it('rejects an unknown, malformed, or guessed high-entropy handle', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const guesses = [
                'A'.repeat(43),
                'not-a-handle',
                Buffer.from(Array.from({ length: 32 }, (_, index) => index)).toString('base64url'),
            ];
            for (const guess of guesses) {
                const write = await call(handler, 'appendText', { documentId: DOC_ID, text: 'x', readHandle: guess });
                expect(write.isError).toBe(true);
                expect(textOf(write)).toMatch(/not recognized|no longer valid|required/i);
            }
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });

    it('rejects a handle bound to a different file or tab', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const wrongFile = await call(handler, 'appendText', {
                documentId: 'a-different-document', text: 'x', readHandle: read.readHandle,
            });
            expect(wrongFile.isError).toBe(true);
            expect(textOf(wrongFile)).toMatch(/does not match this request or resource/i);

            const wrongTab = await call(handler, 'appendText', {
                documentId: DOC_ID, tabId: 'tab-that-was-not-read', text: 'x', readHandle: read.readHandle,
            });
            expect(wrongTab.isError).toBe(true);
            expect(textOf(wrongTab)).toMatch(/does not match this request or resource/i);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });

    it('rejects an expired handle', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const base = realDateNow();
            Date.now = () => base + (24 * 60 * 60 * 1000);
            const write = await call(handler, 'appendText', { documentId: DOC_ID, text: 'x', readHandle: read.readHandle });
            expect(write.isError).toBe(true);
            expect(textOf(write)).toMatch(/expired/i);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { Date.now = realDateNow; await handler.close(); }
    });

    it('rejects a handle presented under a different principal fingerprint, and invalidates on rotation', async () => {
        const factory = await buildFactory();
        // One process, one endpoint, two different configured bearer tokens ==
        // the token-rotation case: the fingerprint changes, so every handle
        // minted under the old one is invalidated before it can authorize a write.
        const original = createV2HttpHandler(factory, { auth: { token: TOKEN }, profile: 'p1', epoch: 'e1' });
        const rotated = createV2HttpHandler(factory, { auth: { token: OTHER_TOKEN }, profile: 'p1', epoch: 'e1' });
        try {
            const read = await call(original, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const stolen = await call(rotated, 'appendText', { documentId: DOC_ID, text: 'x', readHandle: read.readHandle }, OTHER_TOKEN);
            expect(stolen.isError).toBe(true);
            expect(batchUpdate).not.toHaveBeenCalled();

            // ... and the pre-rotation holder cannot use it afterwards either.
            const afterRotation = await call(original, 'appendText', { documentId: DOC_ID, text: 'x', readHandle: read.readHandle });
            expect(afterRotation.isError).toBe(true);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await original.close(); await rotated.close(); }
    });

    it('rejects a handle minted under a different configured Google profile', async () => {
        const factory = await buildFactory();
        const profileA = createV2HttpHandler(factory, { auth: { token: TOKEN }, profile: 'work', epoch: 'e1' });
        const profileB = createV2HttpHandler(factory, { auth: { token: TOKEN }, profile: 'personal', epoch: 'e1' });
        try {
            const read = await call(profileA, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const crossProfile = await call(profileB, 'appendText', { documentId: DOC_ID, text: 'x', readHandle: read.readHandle });
            expect(crossProfile.isError).toBe(true);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await profileA.close(); await profileB.close(); }
    });

    it('never stores or returns raw credential material alongside a handle', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const serialized = JSON.stringify(read);
            expect(serialized).not.toContain(TOKEN);
            expect(serialized).not.toContain('Bearer');
        } finally { await handler.close(); }
    });
});

describe('v2 HTTP: one request\'s read can never authorize another request\'s mutation', () => {
    // The regression this whole PR exists for. Before the readTracker request
    // scoping below, both requests fell into readTracker's shared DEFAULT_SESSION
    // namespace, so B's guardMutation found A's entry and authorized B's write.
    it('does not let request A\'s Docs read authorize request B\'s Docs mutation', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            // Request A: a full read of the document, populating every tracker field.
            const readA = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            expect(readA.readHandle).toBeTruthy();
            batchUpdate.mockClear();

            // Request B: an independent authenticated request that never read the
            // document and presents no handle.
            const writeB = await call(handler, 'appendText', { documentId: DOC_ID, text: 'from B' });
            expect(writeB.isError).toBe(true);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });

    it('requires an explicit Sheets read handle and permits its bounded successor flow', async () => {
        const factory = await buildFactory();
        const writeRange = jest.fn(async () => ({ data: { updatedCells: 1, updatedRows: 1, updatedColumns: 1 } }));
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({
                    data: {
                        properties: { title: 'Handle spreadsheet' },
                        sheets: [{
                            properties: {
                                sheetId: 0, title: 'Sheet1', hidden: false,
                                gridProperties: { rowCount: 1000, columnCount: 26 },
                            },
                            data: [{ startRow: 0, startColumn: 0, rowData: [{ values: [{ formattedValue: 'a', effectiveValue: { stringValue: 'a' }, userEnteredValue: { stringValue: 'a' } }] }] }],
                        }],
                    },
                })),
                values: {
                    update: writeRange,
                },
            },
        };
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            // Request A reads the spreadsheet (trackRead runs for real).
            const readA = await call(handler, 'readSpreadsheet', { spreadsheetId: 'sheet-1', range: 'A1:B2' });
            expect(readA.isError).toBeFalsy();
            expect(readA.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);

            // Request B mutates it without ever reading it. It must fail closed
            // rather than borrow A's tracker entry.
            const writeB = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'sheet-1', range: 'A1:B2', values: [['x']],
            });
            expect(writeB.isError).toBe(true);
            expect(textOf(writeB)).toMatch(/requires a readHandle/i);
            expect(writeRange).not.toHaveBeenCalled();

            const writeA = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'sheet-1', range: 'A1:B2', values: [['x']], readHandle: readA.readHandle,
            });
            expect(writeA.isError).toBeFalsy();
            expect(writeA.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
            expect(writeA.structuredContent.observedResourceState.ranges[0].range).toMatch(/'Sheet1'!A1:B2/);
            expect(writeRange).toHaveBeenCalledTimes(1);
        } finally { await handler.close(); }
    });

    it('rejects overlapping batch outputs before Google and consumes Drive deletion handles', async () => {
        const valuesBatchUpdate = jest.fn(async () => ({ data: {} }));
        const moveToTrash = jest.fn(async () => ({ data: {} }));
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({
                    data: {
                        properties: { title: 'Handle spreadsheet' },
                        sheets: [{
                            properties: { sheetId: 0, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } },
                            data: [],
                        }],
                    },
                })),
                values: { batchUpdate: valuesBatchUpdate },
            },
        };
        fakeDrive = {
            files: {
                get: jest.fn(async ({ fileId }) => ({
                    data: fileId === 'drive-file-1'
                        ? {
                            id: 'drive-file-1', name: 'Delete me', mimeType: 'text/plain', parents: ['folder-1'],
                            trashed: false, modifiedTime: '2026-09-07T00:00:00.000Z', version: '7',
                        }
                        : { id: fileId, version: '1' },
                })),
                update: moveToTrash,
                delete: jest.fn(async () => ({ data: {} })),
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readSpreadsheet', { spreadsheetId: 'sheet-1', range: 'A1:C3' });
            const overlap = await call(handler, 'batchWrite', {
                spreadsheetId: 'sheet-1', readHandle: read.readHandle,
                data: [{ range: 'A1:B2', values: [[1, 2], [3, 4]] }, { range: 'B2:C3', values: [[5, 6], [7, 8]] }],
            });
            expect(overlap.isError).toBe(true);
            expect(textOf(overlap)).toMatch(/overlapping output ranges/i);
            expect(valuesBatchUpdate).not.toHaveBeenCalled();

            const info = await call(handler, 'getFileInfo', { fileId: 'drive-file-1' });
            expect(info.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
            const missing = await call(handler, 'deleteFile', { fileId: 'drive-file-1' });
            expect(missing.isError).toBe(true);
            expect(moveToTrash).not.toHaveBeenCalled();

            const deleted = await call(handler, 'deleteFile', { fileId: 'drive-file-1', readHandle: info.readHandle });
            expect(deleted.isError).toBeFalsy();
            expect(moveToTrash).toHaveBeenCalledTimes(1);
            const replay = await call(handler, 'deleteFile', { fileId: 'drive-file-1', readHandle: info.readHandle });
            expect(replay.isError).toBe(true);
            expect(textOf(replay)).toMatch(/If the write returned a new handle, use it. Otherwise read the resource again/i);
        } finally { await handler.close(); }
    });

    it.each([
        ['writeSpreadsheet', 'update', { range: 'A1', values: [[1]] }],
        ['batchWrite', 'batchUpdate', { data: [{ range: 'A1', values: [[1]] }] }],
        ['clearRange', 'clear', { range: 'A1' }],
    ])('%s sends a qualified destination for the visible sheet', async (tool, method, args) => {
        const spreadsheetId = 'qualified-destination';
        const send = jest.fn(async () => ({ data: {} }));
        const sheets = ['First', 'Second'].map((title, sheetId) => ({
            properties: { title, sheetId, hidden: sheetId === 0, gridProperties: { rowCount: 20, columnCount: 5 } },
            data: [],
        }));
        fakeSheets = { spreadsheets: {
            get: async ({ ranges }) => ({ data: { sheets: ranges ? sheets.filter(sheet => ranges[0].includes(sheet.properties.title)) : sheets } }),
            values: { [method]: send },
        } };
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        try {
            for (const title of ['First', 'Second']) {
                sheets[0].properties.hidden = false;
                const read = await call(handler, 'readSpreadsheet', { spreadsheetId, range: `${title}!A1` });
                sheets[0].properties.hidden = true;
                expect(read.readHandle).toBeTruthy();
                const result = await call(handler, tool, { spreadsheetId, ...args, readHandle: read.readHandle });
                if (title === 'First') {
                    expect(result.isError).toBe(true);
                    expect(send).not.toHaveBeenCalled();
                } else {
                    expect(result.isError).toBeFalsy();
                    const [request] = send.mock.calls[0];
                    expect(request.range ?? request.requestBody.data[0].range).toBe("'Second'!A1:A1");
                }
            }
        } finally { await handler.close(); }
    });

    it('allows version-only bumps for reads and successors while rejecting cross-resource handles', async () => {
        let version = '1';
        const valuesUpdate = jest.fn(async () => ({ data: { updatedCells: 1, updatedRows: 1, updatedColumns: 1 } }));
        fakeDrive = { files: { get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version } })) } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({
                    data: {
                        properties: { title: 'Handle spreadsheet' },
                        sheets: [{
                            properties: { sheetId: 0, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } },
                            data: [],
                        }],
                    },
                })),
                values: { update: valuesUpdate },
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            for (const [reader, readerArgs, writer, writerArgs] of [
                ['getSpreadsheetInfo', {}, 'renameSheet', { sheetId: 0, newName: 'Renamed' }],
                ['readCellFormat', { range: 'A1' }, 'formatCells', { range: 'A1', bold: true }],
            ]) {
                const spreadsheetId = 'strict-sheet';
                const read = await call(handler, reader, { spreadsheetId, ...readerArgs });
                expect(read.readHandle).toBeTruthy();
                version = String(Number(version) + 1);
                const refused = await call(handler, writer, { spreadsheetId, ...writerArgs, readHandle: read.readHandle });
                expect(refused.isError).toBe(true);
                expect(textOf(refused)).toMatch(/spreadsheet changed/i);
            }
            const first = await call(handler, 'readSpreadsheet', { spreadsheetId: 'sheet-stale', range: 'A1:B2' });
            version = '5';
            const outside = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'sheet-stale', range: 'C1', values: [['outside']], readHandle: first.readHandle,
            });
            expect(outside.isError).toBe(true);
            expect(valuesUpdate).not.toHaveBeenCalled();
            const written = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'sheet-stale', range: 'A1', values: [['x']], readHandle: first.readHandle,
            });
            expect(written.isError).toBeFalsy();
            version = '6';
            const successor = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'sheet-stale', range: 'A1', values: [['y']], readHandle: written.readHandle,
            });
            expect(successor.isError).toBeFalsy();

            const fresh = await call(handler, 'readSpreadsheet', { spreadsheetId: 'sheet-one', range: 'A1:B2' });
            const crossResource = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'sheet-two', range: 'A1', values: [['x']], readHandle: fresh.readHandle,
            });
            expect(crossResource.isError).toBe(true);
            expect(textOf(crossResource)).toMatch(/does not match this request or resource/i);
            expect(valuesUpdate).toHaveBeenCalledTimes(2);
        } finally { await handler.close(); }
    });

    it('rejects changed formulas even while Drive version is unchanged', async () => {
        let formula = '=1';
        const valuesUpdate = jest.fn(async () => ({ data: { updatedCells: 1, updatedRows: 1, updatedColumns: 1 } }));
        fakeDrive = { files: { get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })) } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({ data: {
                    properties: { title: 'Formula sheet' },
                    sheets: [{
                        properties: { sheetId: 0, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } },
                        data: [{ startRow: 0, startColumn: 0, rowData: [{ values: [{
                            userEnteredValue: { formulaValue: formula }, effectiveValue: { numberValue: formula === '=1' ? 1 : 2 }, formattedValue: formula === '=1' ? '1' : '2',
                        }] }] }],
                    }],
                } })),
                values: { update: valuesUpdate },
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readSpreadsheet', { spreadsheetId: 'formula-sheet', range: 'A1' });
            const observedRead = JSON.parse(read.content[0].text);
            expect(observedRead.range).toBe('A1');
            expect(observedRead.values).toEqual([['1']]);
            expect(observedRead.enteredValues).toEqual([['=1']]);
            expect(observedRead.formulas).toEqual([['=1']]);
            formula = '=2';
            const write = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'formula-sheet', range: 'A1', values: [['replacement']], readHandle: read.readHandle,
            });
            expect(write.isError).toBe(true);
            expect(textOf(write)).toMatch(/does not authorize|spreadsheet changed/i);
            expect(valuesUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });

    it('mints and advances a handle for all 32 documented bounded ranges', async () => {
        const valuesUpdate = jest.fn(async () => ({ data: { updatedCells: 1, updatedRows: 1, updatedColumns: 1 } }));
        fakeDrive = { files: { get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })) } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({ data: {
                    properties: { title: 'Maximum range sheet' },
                    sheets: [{
                        properties: { sheetId: 0, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } },
                        data: [],
                    }],
                } })),
                values: { update: valuesUpdate },
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const ranges = Array.from({ length: 32 }, (_, index) => `Sheet1!A${index + 1}`);
            const read = await call(handler, 'readSpreadsheet', { spreadsheetId: 'max-ranges', ranges });
            expect(read.isError).toBeFalsy();
            expect(read.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
            expect(JSON.parse(read.content[0].text).ranges.map((entry) => entry.range)).toEqual(ranges);

            const write = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'max-ranges', range: 'Sheet1!A1', values: [['written']], readHandle: read.readHandle,
            });
            expect(write.isError).toBeFalsy();
            expect(valuesUpdate).toHaveBeenCalledTimes(1);
            expect(write.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
            expect(write.readHandle).not.toBe(read.readHandle);
        } finally { await handler.close(); }
    });

    it('returns the chart spec from the registered getSpreadsheetInfo tool', async () => {
        const spec = {
            title: 'Revenue',
            basicChart: {
                chartType: 'COLUMN',
                legendPosition: 'BOTTOM_LEGEND',
            },
        };
        fakeDrive = {
            files: {
                get: jest.fn(async ({ fileId }) => ({
                    data: { id: fileId, version: '1' },
                })),
            },
        };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({
                    data: {
                        properties: { title: 'Observed chart sheet' },
                        sheets: Array.from({ length: 8 }, (_, index) => ({
                            properties: {
                                sheetId: 7 + index,
                                title:
                                    index === 0 ? 'Dashboard' : `Data ${index}`,
                                hidden: false,
                                gridProperties: {
                                    rowCount: 100,
                                    columnCount: 12,
                                },
                            },
                            rowGroups: Array.from({ length: 101 }, (_, i) => ({ depth: 1, range: { startIndex: i, endIndex: i + 1 } })),
                            charts:
                                index === 0
                                    ? [
                                          {
                                              chartId: 55,
                                              position: { newSheet: true },
                                              spec,
                                          },
                                      ]
                                    : [],
                            tables: [],
                        })),
                    },
                })),
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, {
            auth: { token: TOKEN },
        });
        try {
            const result = await call(handler, 'getSpreadsheetInfo', {
                spreadsheetId: 'chart-info',
            });
            expect(result.isError).toBeFalsy();
            const payload = JSON.parse(result.content[0].text);
            expect(payload.sheets).toHaveLength(8);
            expect(payload.sheets[0].rowGroups).toHaveLength(100);
            expect(payload.sheets[0]).toMatchObject({ rowGroupCount: 101, rowGroupsTruncated: true });
            expect(result.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
            expect(payload.sheets[0].charts[0]).toEqual({
                chartId: 55,
                position: { newSheet: true },
                spec,
            });
        } finally {
            await handler.close();
        }
    });

    it.each([['deleteSheet', true], ['deleteSheet', false], ['deleteColumns', true], ['deleteColumns', false]])(
        '%s consumes both handles with read-back failure=%s',
        async (tool, readbackFails) => {
            let cell = {
                userEnteredValue: { formulaValue: '=1+1' },
                effectiveValue: { numberValue: 2 },
                formattedValue: '2',
            };
            const destructiveWrite = jest.fn(async () => {
                if (readbackFails) fakeSheets.spreadsheets.get.mockRejectedValueOnce(new Error('read failed'));
                else fakeSheets.spreadsheets.get.mockResolvedValueOnce({ data: { sheets: [{
                    properties: { sheetId: 0, title: 'Sheet1', gridProperties: { columnCount: 1, rowCount: 2 } },
                }] } });
                return { data: {} };
            });
            fakeDrive = {
                files: {
                    get: jest.fn(async () => ({ data: { version: '1' } })),
                },
            };
            fakeSheets = {
                spreadsheets: {
                    get: jest.fn(async () => ({
                        data: {
                            properties: { title: 'Deletion test' },
                            sheets: [
                                {
                                    properties: {
                                        sheetId: 0,
                                        title: 'Sheet1',
                                        hidden: false,
                                        gridProperties: {
                                            rowCount: 2,
                                            columnCount: 2,
                                        },
                                    },
                                    data: [
                                        {
                                            startRow: 0,
                                            startColumn: 0,
                                            rowData: [{ values: [cell] }],
                                        },
                                    ],
                                },
                            ],
                        },
                    })),
                    batchUpdate: destructiveWrite,
                },
            };
            const handler = createV2HttpHandler(await buildFactory(), {
                auth: { token: TOKEN },
            });
            try {
                const args = {
                    spreadsheetId: 'delete-values',
                    ...(tool === 'deleteSheet'
                        ? { sheetId: 0 }
                        : { columns: [{ startIndex: 1, endIndex: 1 }] }),
                };
                const structure = await call(handler, 'getSpreadsheetInfo', {
                    spreadsheetId: args.spreadsheetId,
                });
                const onlyStructure = await call(handler, tool, {
                    ...args,
                    readHandle: structure.readHandle,
                });
                expect(onlyStructure.isError).toBe(true);
                expect(textOf(onlyStructure)).toMatch(/valueReadHandle/);
                const partial = await call(handler, 'readSpreadsheet', {
                    spreadsheetId: args.spreadsheetId,
                    range: 'A1',
                });
                expect(
                    (
                        await call(handler, tool, {
                            ...args,
                            readHandle: structure.readHandle,
                            valueReadHandle: partial.readHandle,
                        })
                    ).isError,
                ).toBe(true);
                const values = await call(handler, 'readSpreadsheet', {
                    spreadsheetId: args.spreadsheetId,
                    range: 'A1:B2',
                });
                // Same effective/displayed value, different formula, unchanged Drive version.
                cell = { ...cell, userEnteredValue: { formulaValue: '=2' } };
                expect(
                    (
                        await call(handler, tool, {
                            ...args,
                            readHandle: structure.readHandle,
                            valueReadHandle: values.readHandle,
                        })
                    ).isError,
                ).toBe(true);
                expect(destructiveWrite).not.toHaveBeenCalled();
                const fresh = await call(handler, 'readSpreadsheet', {
                    spreadsheetId: args.spreadsheetId,
                    range: 'A1:B2',
                });
                const deleted = await call(handler, tool, {
                    ...args,
                    readHandle: structure.readHandle,
                    valueReadHandle: fresh.readHandle,
                });
                expect(deleted.isError).toBeFalsy();
                expect(deleted.readHandle).toBeUndefined();
                if (readbackFails) expect(textOf(deleted)).toContain('remaining structure could not be observed');
                else expect(deleted.structuredContent.observedResourceState.structure.sheets[0].columnCount).toBe(1);
                expect(destructiveWrite).toHaveBeenCalledTimes(1);
                expect(
                    (
                        await call(handler, tool, {
                            ...args,
                            readHandle: structure.readHandle,
                            valueReadHandle: fresh.readHandle,
                        })
                    ).isError,
                ).toBe(true);
                // Neither consumed handle can be combined with a new counterpart.
                const anotherStructure = await call(
                    handler,
                    'getSpreadsheetInfo',
                    { spreadsheetId: args.spreadsheetId },
                );
                expect(
                    (
                        await call(handler, tool, {
                            ...args,
                            readHandle: anotherStructure.readHandle,
                            valueReadHandle: fresh.readHandle,
                        })
                    ).isError,
                ).toBe(true);
                expect(destructiveWrite).toHaveBeenCalledTimes(1);
            } finally {
                await handler.close();
            }
        },
    );

    it('carries a 100-sheet structure read through deleteChart without persisting the full structure metadata', async () => {
        const batchUpdate = jest.fn(async () => ({ data: {} }));
        fakeDrive = { files: { get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })) } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({ data: {
                    properties: { title: 'Large workbook' },
                    sheets: Array.from({ length: 100 }, (_, index) => ({
                        properties: { sheetId: index, title: `Sheet ${index + 1}`, hidden: false, gridProperties: { rowCount: 100, columnCount: 26 } },
                        charts: index === 99 ? [{ chartId: 9001, position: { newSheet: true }, spec: { title: 'Last chart' } }] : [], tables: [],
                    })),
                } })),
                batchUpdate,
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'getSpreadsheetInfo', { spreadsheetId: 'large-structure' });
            expect(read.isError).toBeFalsy();
            const deleted = await call(handler, 'deleteChart', {
                spreadsheetId: 'large-structure', chartId: 9001, readHandle: read.readHandle,
            });
            expect(deleted.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
        } finally { await handler.close(); }
    });

    it('rejects a sheet identity shift before a values update', async () => {
        let sheetId = 0;
        const valuesUpdate = jest.fn(async () => ({ data: { updatedCells: 1, updatedRows: 1, updatedColumns: 1 } }));
        fakeDrive = { files: { get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })) } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({ data: {
                    properties: { title: 'Identity sheet' },
                    sheets: [{
                        properties: { sheetId, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } },
                        data: [],
                    }],
                } })),
                values: { update: valuesUpdate },
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readSpreadsheet', { spreadsheetId: 'identity-sheet', range: 'A1' });
            sheetId = 99;
            const write = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'identity-sheet', range: 'A1', values: [['replacement']], readHandle: read.readHandle,
            });
            expect(write.isError).toBe(true);
            expect(textOf(write)).toMatch(/does not authorize|spreadsheet changed/i);
            expect(valuesUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });

    it.each([
        ['createTable', { name: 'NewTable', range: 'Tab!A:C' }, { range: 'Other!A1:B2' }],
        ['renameSheet', { sheetId: 1, newName: 'Renamed' }, { sheetId: 9 }],
        ['freezeRowsAndColumns', { frozenRows: 2 }, { sheetName: 'Missing' }],
        ['groupRows', { groups: [{ startRowIndex: 1, endRowIndex: 2 }] }, { sheetName: 'Missing' }],
        ['ungroupAllRows', {}, { sheetName: 'Missing' }],
        ['ungroupAllRows', { totalRows: 5 }, { sheetName: 'Missing' }],
        ['updateTableRange', { tableIdentifier: 'Table1', range: 'Tab!A1:B7' }, { range: 'Other!A1:B7' }],
    ])('%s validates its target and returns observed post-write structure', async (name, args, wrong) => {
        const properties = { sheetId: 1, title: 'Tab', gridProperties: { rowCount: 600, columnCount: 4 } };
        const group = { depth: 1, range: { sheetId: 1, dimension: 'ROWS', startIndex: 0, endIndex: 2 } };
        const table = { tableId: '1', name: 'Table1', range: { sheetId: 1, endRowIndex: 2, endColumnIndex: 2 } };
        const sheet = { properties, rowGroups: name === 'ungroupAllRows' ? [{ ...group, range: { ...group.range, endIndex: 550 } }] : [], tables: [table] };
        const batchUpdate = jest.fn(async ({ requestBody: { requests: [request] } }) => {
            const updated = request.updateSheetProperties?.properties;
            if (updated?.title) properties.title = updated.title;
            if (updated?.gridProperties) Object.assign(properties.gridProperties, updated.gridProperties);
            if (request.addTable) {
                expect(request.addTable.table.range).toEqual({ sheetId: 1, startRowIndex: 0, endRowIndex: 600, startColumnIndex: 0, endColumnIndex: 3 });
                const created = { ...request.addTable.table, tableId: '2' };
                sheet.tables.push(created);
                return { data: { replies: [{ addTable: { table: created } }] } };
            }
            if (request.updateTable) table.range = request.updateTable.table.range;
            if (request.addDimensionGroup) sheet.rowGroups.push({ depth: 1, range: request.addDimensionGroup.range });
            if (request.deleteDimensionGroup) sheet.rowGroups = args.totalRows ? [{ ...group, range: { ...group.range, startIndex: 5, endIndex: 550 } }, sheet.rowGroups[1]] : [];
            return { data: {} };
        });
        fakeSheets = { spreadsheets: { get: async () => ({ data: { sheets: [sheet] } }), batchUpdate } };
        fakeDrive = { files: { get: async () => ({ data: { version: '1' } }) } };
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        const spreadsheetId = 'structural-' + name;
        const read = () => call(handler, 'getSpreadsheetInfo', { spreadsheetId });
        const mutate = (readHandle, overrides) => call(handler, name, { spreadsheetId, ...args, ...overrides, readHandle });
        try {
            const first = await read();
            if (name === 'updateTableRange') table.range.endRowIndex++;
            else if (name === 'freezeRowsAndColumns') properties.gridProperties.frozenColumnCount = 1;
            else if (name === 'renameSheet') properties.title = 'Changed';
            else sheet.rowGroups.push({ depth: 2, collapsed: true, range: { ...group.range, startIndex: 501, endIndex: 505 } });
            expect((await mutate(first.readHandle)).isError).toBe(true);
            const fresh = await read();
            expect((await mutate(fresh.readHandle, { spreadsheetId: 'foreign' })).isError).toBe(true);
            expect((await mutate(fresh.readHandle, wrong)).isError).toBe(true);
            expect(batchUpdate).not.toHaveBeenCalled();
            if (name === 'updateTableRange') expect((await mutate(fresh.readHandle, { range: 'Tab!A1' })).isError).toBe(true);
            const result = await mutate(fresh.readHandle);
            if (name === 'ungroupAllRows' && args.totalRows) expect(textOf(result)).toContain('1 original group range(s) changed; 2 group(s) remain');
            else if (name === 'ungroupAllRows') {
                expect(batchUpdate.mock.calls[0][0].requestBody.requests.map(r => r.deleteDimensionGroup.range.startIndex)).toEqual([501, 0]);
                expect(textOf(result)).toContain('2 original group range(s) changed');
            }
            expect(result.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expect(result.readHandle).toEqual(expect.any(String));
            expect(result.readHandle).not.toBe(fresh.readHandle);
            if (name === 'freezeRowsAndColumns') expect(batchUpdate.mock.calls[0][0].requestBody.requests[0].updateSheetProperties.properties.sheetId).toBe(1);
            expect(result.structuredContent.observedResourceState.structure.sheets[0]).toMatchObject({
                title: properties.title, frozenRowCount: properties.gridProperties.frozenRowCount ?? 0,
                rowGroups: sheet.rowGroups, tables: expect.arrayContaining([{ ...table, range: expect.objectContaining(table.range) }]),
            });
            expect((await mutate(fresh.readHandle)).isError).toBe(true);
            expect(batchUpdate).toHaveBeenCalledTimes(1);
        } finally { await handler.close(); }
    });

    it('checks every registered Sheets mutation against the modern missing-handle contract', async () => {
        const readsOrNewFile = new Set(['readSpreadsheet', 'getSpreadsheetInfo', 'getTable', 'listTables', 'readCellFormat', 'createSpreadsheet']);
        const fixtures = {
            createTable: { name: 'NewTable', range: 'A1:B3' },
            renameSheet: { sheetId: 1, newName: 'Renamed' }, updateTableRange: { tableIdentifier: 'Table1', range: 'A1:B3' },
            freezeRowsAndColumns: { frozenRows: 1 }, groupRows: { groups: [{ startRowIndex: 1, endRowIndex: 3 }] }, ungroupAllRows: {},
            autoResizeColumns: {}, setColumnWidths: { columnWidths: [{ column: 'A', width: 50 }] },
            writeSpreadsheet: { range: 'A1', values: [[1]] }, batchWrite: { data: [{ range: 'A1', values: [[1]] }] },
            clearRange: { range: 'A1' }, deleteChart: { chartId: 1 }, deleteSheet: { sheetId: 1 },
            deleteColumns: { sheetName: 'Tab', columns: [{ startIndex: 1, endIndex: 2 }] },
            deleteTable: { tableIdentifier: 'Table1' }, formatCells: { range: 'A1', bold: true },
            copyFormatting: { sourceSheetName: 'Tab', destinationSheetName: 'Tab', sourceRange: 'A1', destinationRange: 'A1' },
            setDropdownValidation: { range: 'A1', values: ['x'] },
        };
        const names = [];
        registerSheetsTools({ addTool: ({ name }) => names.push(name) });
        const batchUpdate = jest.fn();
        fakeSheets = { spreadsheets: { get: async () => ({ data: { sheets: [{
            properties: { sheetId: 1, title: 'Tab', gridProperties: { columnCount: 4, rowCount: 5 } },
            tables: [{ name: 'Table1', tableId: '1' }],
        }] } }), batchUpdate } };
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        try {
            for (const name of names.filter(n => !readsOrNewFile.has(n) && !additiveExemptions.has(n))) {
                expect(Object.keys(fixtures)).toContain(name);
                const result = await call(handler, name, { spreadsheetId: 'guards', ...fixtures[name] });
                expect([name, result.isError, textOf(result)]).toEqual([name, true, expect.stringMatching(/readHandle/i)]);
            }
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });

    it('binds every requested width to the read sheet identity and grid', async () => {
        let sheetId = 0;
        let title = 'Tab';
        fakeDrive = { files: { get: async () => ({ data: { version: '1' } }) } };
        const batchUpdate = jest.fn(async () => ({ data: {} }));
        fakeSheets = { spreadsheets: { batchUpdate, get: async () => ({ data: { sheets:
            [[sheetId, title], [1, 'Other']].map(([id, name]) => ({
                properties: { sheetId: id, title: name, gridProperties: { columnCount: 2, rowCount: 5 } },
                data: [{ columnMetadata: [{ pixelSize: 80 }, { pixelSize: 80 }] }],
            })) } }) } };
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        try {
            const spreadsheetId = 'width-identity';
            const { readHandle } = await call(handler, 'readCellFormat', { spreadsheetId, range: 'Tab!A5:B5' });
            const partial = await call(handler, 'readCellFormat', { spreadsheetId, range: 'Tab!A5' });
            for (const [sheetName, column] of [['Tab', 'B'], ['Other', 'A']]) {
                const rejected = await call(handler, 'setColumnWidths', {
                    spreadsheetId, sheetName, readHandle: partial.readHandle, columnWidths: [{ column, width: 85 }],
                });
                expect(rejected.isError).toBe(true);
                expect(textOf(rejected)).toMatch(/observed pixel width/i);
            }
            const resize = (options = {}) => call(handler, 'autoResizeColumns', { spreadsheetId, readHandle, ...options });
            for (const args of [{ sheetName: 'Other' }, { columns: 'A1' }, { columns: 'B:A' }, { columns: 'C' }])
                expect((await resize(args)).isError).toBe(true);
            sheetId = 2;
            expect((await resize()).isError).toBe(true);
            sheetId = 0;
            title = 'Renamed';
            expect((await resize()).isError).toBe(true);
            expect(batchUpdate).not.toHaveBeenCalled();
            title = 'Tab';
            const fresh = await resize();
            expect(fresh.readHandle).toBeTruthy();
            expect(batchUpdate.mock.calls[0][0].requestBody.requests[0].autoResizeDimensions.dimensions)
                .toEqual({ sheetId: 0, dimension: 'COLUMNS', startIndex: 0, endIndex: 2 });
            const set = await call(handler, 'setColumnWidths', { spreadsheetId, readHandle: fresh.readHandle,
                columnWidths: [{ column: 'B', width: 80 }] });
            expect(set.readHandle).toBeTruthy();
        } finally { await handler.close(); }
    });

    it('requires observed widths for each resized column and returns refreshed widths', async () => {
        let width = 100;
        const columnCount = 2;
        const batchUpdate = jest.fn(async () => { width = 150; return { data: {} }; });
        fakeDrive = { files: { get: async () => ({ data: { version: '1' } }) } };
        fakeSheets = { spreadsheets: {
            get: async () => ({ data: { sheets: [{
                properties: { sheetId: 0, title: 'Tab', gridProperties: { rowCount: 10, columnCount } },
                data: [{ startColumn: 1, columnMetadata: [{ pixelSize: width }] }],
            }] } }),
            batchUpdate,
        } };
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        const args = { spreadsheetId: 'width-sheet' };
        const read = () => call(handler, 'readCellFormat', { ...args, range: 'B5' });
        const resize = (options) => call(handler, 'autoResizeColumns', { ...args, ...options });
        try {
            expect((await resize({})).isError).toBe(true);
            const first = await read();
            expect(JSON.parse(first.content[0].text).columnWidths).toEqual([{ column: 2, pixelSize: 100 }]);
            expect((await resize({ readHandle: first.readHandle })).isError).toBe(true);
            width = 125;
            expect((await resize({ columns: 'B', readHandle: first.readHandle })).isError).toBe(true);
            expect(batchUpdate).not.toHaveBeenCalled();
            const fresh = await read();
            const write = await resize({ columns: 'B', readHandle: fresh.readHandle });
            expect(write.readHandle).toBeTruthy();
            expect(textOf(write)).toContain('"pixelSize":150');
            expect(batchUpdate.mock.calls[0][0].requestBody.requests[0].autoResizeDimensions.dimensions)
                .toEqual({ sheetId: 0, dimension: 'COLUMNS', startIndex: 1, endIndex: 2 });
            expect((await resize({ columns: 'B', readHandle: fresh.readHandle })).isError).toBe(true);
            batchUpdate.mockImplementationOnce(async () => { width = undefined; return { data: {} }; });
            const incomplete = await resize({ columns: 'B', readHandle: write.readHandle });
            expect(incomplete.isError).toBeFalsy();
            expect(incomplete.readHandle).toBeFalsy();
            expect(textOf(incomplete)).toMatch(/post-write state could not be observed/);
            expect((await resize({ columns: 'B', readHandle: write.readHandle })).isError).toBe(true);
            expect(batchUpdate).toHaveBeenCalledTimes(2);
        } finally { await handler.close(); }
    });

    it('rejects formatting overwrite after a collaborator changes its target state', async () => {
        let bold = false;
        const batchUpdate = jest.fn(async () => ({ data: {} }));
        fakeDrive = { files: { get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })) } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({ data: {
                    properties: { title: 'Format sheet' },
                    sheets: [{
                        properties: { sheetId: 0, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } },
                        data: [{ startRow: 0, startColumn: 0, rowData: [{ values: [{ userEnteredFormat: {
                            textFormat: { bold },
                            padding: { top: 7, bottom: 3, left: 2, right: 2 },
                        } }] }] }],
                    }],
                } })),
                batchUpdate,
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readCellFormat', { spreadsheetId: 'format-sheet', range: 'A1' });
            expect(read.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
            const observed = JSON.parse(read.content[0].text);
            expect(observed.cells[0]).toMatchObject({
                cell: 'A1',
                userEnteredFormat: { padding: { top: 7, bottom: 3, left: 2, right: 2 } },
            });
            const unbounded = await call(handler, 'formatCells', {
                spreadsheetId: 'format-sheet', range: '1:1', bold: true, readHandle: read.readHandle,
            });
            expect(unbounded.isError).toBe(true);
            expect(textOf(unbounded)).toMatch(/bounded A1/);
            expect(batchUpdate).not.toHaveBeenCalled();
            bold = true;
            const write = await call(handler, 'formatCells', {
                spreadsheetId: 'format-sheet', range: 'A1', bold: false, readHandle: read.readHandle,
            });
            expect(write.isError).toBe(true);
            expect(textOf(write)).toMatch(/spreadsheet changed/i);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });

    it('rejects a CopyPaste whose smaller destination expands outside the format handle', async () => {
        const batchUpdate = jest.fn(async () => ({ data: {} }));
        fakeDrive = { files: { get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })) } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({ data: {
                    properties: { title: 'Copy scope sheet' },
                    sheets: [{
                        properties: { sheetId: 0, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } },
                        data: [],
                    }],
                } })),
                batchUpdate,
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readCellFormat', { spreadsheetId: 'copy-scope-sheet', range: 'D1' });
            expect(read.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
            const write = await call(handler, 'copyFormatting', {
                spreadsheetId: 'copy-scope-sheet',
                sourceSheetName: 'Sheet1', sourceRange: 'A1:B10',
                destinationSheetName: 'Sheet1', destinationRange: 'D1',
                readHandle: read.readHandle,
            });
            expect(write.isError).toBe(true);
            expect(textOf(write)).toMatch(/does not authorize|exact bounded destination range|read every range/i);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await handler.close(); }
    });

    it('invalidates a successful write when its post-write observation fails', async () => {
        let postWriteReadFails = false;
        const valuesUpdate = jest.fn(async () => {
            postWriteReadFails = true;
            return { data: { updatedCells: 1, updatedRows: 1, updatedColumns: 1 } };
        });
        fakeDrive = { files: { get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })) } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => {
                    if (postWriteReadFails) throw new Error('post-write read unavailable');
                    return { data: {
                        properties: { title: 'Post state sheet' },
                        sheets: [{ properties: { sheetId: 0, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } }, data: [] }],
                    } };
                }),
                values: { update: valuesUpdate },
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readSpreadsheet', { spreadsheetId: 'post-state-sheet', range: 'A1' });
            const write = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'post-state-sheet', range: 'A1', values: [['x']], readHandle: read.readHandle,
            });
            expect(write.isError).toBeFalsy();
            expect(write.readHandle).toBeUndefined();
            expect(textOf(write)).toMatch(/post-write state could not be observed/i);
            expect(valuesUpdate).toHaveBeenCalledTimes(1);
        } finally { await handler.close(); }
    });

    it('reserves a handle before the first in-flight Google write completes', async () => {
        let releaseWrite;
        const writeStarted = new Promise((resolve) => {
            releaseWrite = () => resolve();
        });
        let startWrite;
        const writeHasStarted = new Promise((resolve) => { startWrite = resolve; });
        const valuesUpdate = jest.fn(async () => {
            startWrite();
            await writeStarted;
            return { data: { updatedCells: 1, updatedRows: 1, updatedColumns: 1 } };
        });
        fakeDrive = { files: { get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })) } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({ data: {
                    properties: { title: 'Concurrency sheet' },
                    sheets: [{ properties: { sheetId: 0, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } }, data: [] }],
                } })),
                values: { update: valuesUpdate },
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readSpreadsheet', { spreadsheetId: 'concurrency-sheet', range: 'A1' });
            const first = call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'concurrency-sheet', range: 'A1', values: [['one']], readHandle: read.readHandle,
            });
            await writeHasStarted;
            const second = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'concurrency-sheet', range: 'A1', values: [['two']], readHandle: read.readHandle,
            });
            expect(second.isError).toBe(true);
            expect(textOf(second)).toMatch(/in progress|already been consumed/i);
            expect(valuesUpdate).toHaveBeenCalledTimes(1);
            releaseWrite();
            expect((await first).isError).toBeFalsy();
        } finally { await handler.close(); }
    });

    it('seeds a verified blank default grid after creation for a multi-cell write', async () => {
        const valuesUpdate = jest.fn(async () => ({ data: { updatedCells: 4, updatedRows: 2, updatedColumns: 2 } }));
        fakeDrive = { files: {
            create: jest.fn(async () => ({ data: { id: 'created-grid', name: 'Created grid', webViewLink: 'https://sheets/created-grid' } })),
            get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })),
        } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({ data: {
                    properties: { title: 'Created grid' },
                    sheets: [{ properties: { sheetId: 0, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } }, data: [] }],
                } })),
                values: { update: valuesUpdate },
            },
        };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const created = await call(handler, 'createSpreadsheet', { title: 'Created grid' });
            expect(created.isError).toBeFalsy();
            expect(created.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
            expect(textOf(created)).toMatch(/'Sheet1'!A1:Z1000/);
            const write = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'created-grid', range: 'A1', values: [[1, 2], [3, 4]], readHandle: created.readHandle,
            });
            expect(write.isError).toBeFalsy();
            expect(valuesUpdate).toHaveBeenCalledTimes(1);
        } finally { await handler.close(); }
    });

    it('accepts a version-only change for a populated create handle (#218)', async () => {
        const id = 'created-populated';
        const valuesUpdate = jest.fn(async () => ({ data: { updatedCells: 1, updatedRows: 1, updatedColumns: 1 } }));
        fakeDrive = { files: {
            create: async () => ({ data: { id, name: 'Populated' } }),
            get: jest.fn().mockResolvedValueOnce({ data: { version: '3' } }).mockResolvedValue({ data: { version: '4' } }),
        } };
        fakeSheets = { spreadsheets: {
            values: { update: valuesUpdate },
            get: async () => ({ data: { sheets: [{
                properties: { sheetId: 0, title: 'Sheet1', gridProperties: { rowCount: 1000, columnCount: 26 } },
                data: [{ rowData: [{ values: [{ userEnteredValue: { stringValue: 'Open' } }] }] }],
            }] } }),
        } };
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        try {
            const created = await call(handler, 'createSpreadsheet', { title: 'Populated', initialData: [['Open']] });
            expect(created.readHandle).toBeTruthy();
            const written = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: id, range: 'Sheet1!A1', values: [['Done']], readHandle: created.readHandle,
            });
            expect(written.isError).toBeFalsy();
            expect(valuesUpdate).toHaveBeenCalledTimes(2);
        } finally { await handler.close(); }
    });

    it('does not mint a handle after createSpreadsheet initialData fails', async () => {
        const valuesUpdate = jest.fn(async () => { throw new Error('initial write unavailable'); });
        fakeDrive = { files: {
            create: jest.fn(async () => ({ data: { id: 'created-failed-data', name: 'Created failed data', webViewLink: 'https://sheets/created-failed-data' } })),
            get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })),
        } };
        fakeSheets = { spreadsheets: { values: { update: valuesUpdate }, get: jest.fn() } };
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const created = await call(handler, 'createSpreadsheet', { title: 'Failed initial data', initialData: [['x']] });
            expect(created.isError).toBeFalsy();
            expect(created.readHandle).toBeUndefined();
            expect(textOf(created)).toMatch(/initial data was not confirmed/i);
            const write = await call(handler, 'writeSpreadsheet', {
                spreadsheetId: 'created-failed-data', range: 'A1', values: [['retry']],
            });
            expect(write.isError).toBe(true);
            expect(valuesUpdate).toHaveBeenCalledTimes(1);
        } finally { await handler.close(); }
    });
});

describe('v2 stdio: implicit state is pinned to one connection', () => {
    async function stdioClient(factory, epoch) {
        const input = new PassThrough();
        const output = new PassThrough();
        const runtime = startV2Stdio(factory, {
            input, output, epoch, profile: 'default', logger: { info() {}, warn() {}, error() {} },
        });
        const next = stdioMessages(output);
        const meta = {
            'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
            'io.modelcontextprotocol/clientCapabilities': {},
        };
        let id = 0;
        const send = async (name, args) => {
            id += 1;
            input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: meta } })}\n`);
            return (await next()).result;
        };
        return { runtime, send };
    }

    it('keeps full and diff reads in memory when editable files are disabled', async () => {
        const client = await stdioClient(await buildFactory(), 'no-editable-file');
        const args = { documentId: DOC_ID, format: 'markdown', writeLocalFile: false };
        try {
            const before = await listWorkspaceEntries();
            const full = await client.send('readDocument', args);
            documentsGet.mockResolvedValue(docPayload('Changed text\n'));
            const diff = await client.send('readDocument', { ...args, diffFromLastRead: true });
            expect(textOf(full)).toContain('Hello world');
            expect(textOf(diff)).toContain('+Changed text');
            for (const result of [full, diff]) {
                expect(result.structuredContent.readHandle).toEqual(expect.any(String));
                expect(textOf(result)).not.toMatch(/Local file:|Edit this file|filePath=/);
            }
            expect(await listWorkspaceEntries()).toEqual(before);
            const write = await client.send('probeWrite', { documentId: DOC_ID, readHandle: diff.readHandle });
            expect(textOf(write)).toContain('probe-ok');
        } finally { await client.runtime.close(); }
    });

    it('chains three findAndReplace successors and explains a lost handle after restart', async () => {
        const factory = await buildFactory();
        const client = await stdioClient(factory, 'first-epoch');
        let handle;
        try {
            const read = await client.send('readDocument', { documentId: DOC_ID, format: 'text' });
            handle = read.readHandle;
            let revision = REVISION;
            for (const [findText, replaceText] of [['Hello', 'One'], ['One', 'Two'], ['Two', 'Three']]) {
                const nextRevision = `rev-${replaceText}`;
                batchUpdate.mockResolvedValueOnce({ data: {
                    writeControl: { requiredRevisionId: nextRevision },
                    replies: [{ replaceAllText: { occurrencesChanged: 1 } }],
                } });
                // The next revision becomes observable after the batch commits.
                documentsGet.mockResolvedValueOnce(docPayload(findText, revision))
                    .mockResolvedValue(docPayload(replaceText, nextRevision));
                const write = await client.send('findAndReplace', { documentId: DOC_ID, findText, replaceText, readHandle: handle });
                expect(write.structuredContent.content[0].text).toContain('Replaced 1 occurrence');
                expect(batchUpdate.mock.lastCall[0].requestBody.writeControl.requiredRevisionId).toBe(revision);
                expect(write.readHandle).toBeTruthy();
                expect(write.readHandle).not.toBe(handle);
                handle = write.readHandle;
                revision = nextRevision;
            }
        } finally { await client.runtime.close(); }
        const restarted = await stdioClient(factory, 'second-epoch');
        try {
            const failed = await restarted.send('findAndReplace', { documentId: DOC_ID, findText: 'Three', replaceText: 'Four', readHandle: handle });
            expect(failed.isError).toBe(true);
            expect(textOf(failed)).toMatch(/server restart.*read the resource again/i);
            expect(batchUpdate).toHaveBeenCalledTimes(3);
        } finally { await restarted.runtime.close(); }
    });

    it('lets a mutation resolve the connection\'s own last read, and denies a second connection', async () => {
        const factory = await buildFactory();
        // A shared epoch keeps this test about connection pinning rather than
        // about the per-start epoch rotation covered above.
        const first = await stdioClient(factory, 'stdio-shared-epoch');
        const second = await stdioClient(factory, 'stdio-shared-epoch');
        try {
            const read = await first.send('readDocument', { documentId: DOC_ID, format: 'markdown' });
            expect(read.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);

            // No explicit handle: the pinned connection resolves its own state.
            const implicitWrite = await first.send('appendText', { documentId: DOC_ID, text: 'implicit' });
            expect(implicitWrite.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expect(batchUpdate.mock.calls[0][0].requestBody.writeControl)
                .toEqual({ requiredRevisionId: REVISION });

            batchUpdate.mockClear();
            // The second connection has no implicit state of its own and cannot
            // reach the first connection's.
            const otherConnection = await second.send('appendText', { documentId: DOC_ID, text: 'stolen' });
            expect(otherConnection.isError).toBe(true);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally {
            await first.runtime.close();
            await second.runtime.close();
        }
    });

    it('requires an explicit Sheets handle even on the modern stdio runtime', async () => {
        const valuesUpdate = jest.fn(async () => ({ data: { updatedCells: 1, updatedRows: 1, updatedColumns: 1 } }));
        fakeDrive = { files: { get: jest.fn(async ({ fileId }) => ({ data: { id: fileId, version: '1' } })) } };
        fakeSheets = {
            spreadsheets: {
                get: jest.fn(async () => ({ data: {
                    properties: { title: 'Stdio sheet' },
                    sheets: [{ properties: { sheetId: 0, title: 'Sheet1', hidden: false, gridProperties: { rowCount: 1000, columnCount: 26 } }, data: [] }],
                } })),
                values: { update: valuesUpdate },
            },
        };
        const factory = await buildFactory();
        const client = await stdioClient(factory, 'stdio-sheets-explicit');
        try {
            const read = await client.send('readSpreadsheet', { spreadsheetId: 'stdio-sheet', range: 'A1' });
            const missing = await client.send('writeSpreadsheet', {
                spreadsheetId: 'stdio-sheet', range: 'A1', values: [['missing']],
            });
            expect(missing.isError).toBe(true);
            expect(textOf(missing)).toMatch(/requires a readHandle/i);
            expect(valuesUpdate).not.toHaveBeenCalled();

            const write = await client.send('writeSpreadsheet', {
                spreadsheetId: 'stdio-sheet', range: 'A1', values: [['present']], readHandle: read.readHandle,
            });
            expect(write.isError).toBeFalsy();
            expect(valuesUpdate).toHaveBeenCalledTimes(1);
        } finally { await client.runtime.close(); }
    });
});

describe('workspace ownership: unique editable copies over shared immutable baselines', () => {
    it('refuses a revision-only replacement after an index read', async () => {
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'index' });
            expect(read.readHandle).toBeTruthy();
            documentsGet.mockResolvedValue(docPayload('Hello world\n', 'moved'));
            const result = await call(handler, 'replaceDocumentWithMarkdown', {
                documentId: DOC_ID, readHandle: read.readHandle, markdown: 'updated', dryRun: true,
            });
            expect(result.isError).toBe(true);
            expect(textOf(result)).toMatch(/projection was unavailable/);
        } finally { await handler.close(); }
    });

    it('pins an append to the verified revision after comment activity', async () => {
        fakeDrive.files.get = async () => ({ data: { modifiedTime: '2026-09-02T12:00:00Z' } });
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            documentsGet.mockImplementation(async () => docPayload('Hello world\n', 'comment-revision'));
            const result = await call(handler, 'appendText', {documentId: DOC_ID, readHandle: read.readHandle, text: 'append'});
            expect(result.isError).toBeFalsy();
            expect(batchUpdate.mock.calls[0][0].requestBody.writeControl.requiredRevisionId).toBe('comment-revision');
        } finally { await handler.close(); }
    });

    it('re-arms a whole-document replacement only for an unchanged body and timestamp (#145)', async () => {
        let time = '2026-09-02T12:00:00Z';
        fakeDrive.files.get = async () => ({ data: { modifiedTime: time } });
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            documentsGet.mockImplementation(async () => docPayload('Hello world\n', 'comment-revision'));
            const args = { documentId: DOC_ID, readHandle: read.readHandle, markdown: 'replacement', dryRun: true };
            expect((await call(handler, 'replaceDocumentWithMarkdown', args)).isError).toBeFalsy();
            documentsGet.mockImplementation(async () => docPayload('Changed body\n', 'another-revision'));
            expect(textOf(await call(handler, 'replaceDocumentWithMarkdown', args))).toMatch(/whole-body state/);
            time = '2026-09-02T12:01:00Z';
            expect(textOf(await call(handler, 'replaceDocumentWithMarkdown', args))).toMatch(/modification time changed/);
        } finally { await handler.close(); }
    });

    it('shares JSON output and baseline identity across rotating image download URLs', async () => {
        let serial = 0;
        documentsGet.mockImplementation(async () => {
            const response = docPayload();
            response.data.inlineObjects = { image: {inlineObjectProperties: {embeddedObject: {
                imageProperties: {sourceUri: 'source', contentUri: 'temporary-' + ++serial},
            }}} };
            return response;
        });
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        try {
            const args = { documentId: DOC_ID, format: 'json' };
            const first = await call(handler, 'readDocument', args);
            const ids = await listBaselines();
            expect(ids).toHaveLength(1);
            const second = await call(handler, 'readDocument', args);
            expect(first.readHandle).toBeTruthy();
            expect(second.readHandle).toBeTruthy();
            expect(second.content[0].text).toBe(first.content[0].text);
            expect(first.content[0].text).toContain('sourceUri');
            expect(first.content[0].text).not.toContain('contentUri');
            expect(await listBaselines()).toEqual(ids);
        } finally { await handler.close(); }
    });

    it('returns a usable HTTP handle without writing a local file', async () => {
        const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
        try {
            const before = await listWorkspaceEntries();
            const read = await call(handler, 'readDocument', {
                documentId: DOC_ID, format: 'markdown', writeLocalFile: false,
            });
            expect(textOf(read)).not.toMatch(/Local file:|Edit this file|filePath=/);
            expect(await listWorkspaceEntries()).toEqual(before);
            const rejected = await call(handler, 'replaceDocumentWithMarkdown', {
                documentId: DOC_ID, readHandle: read.readHandle, filePath: path.join(WORKSPACE_ROOT, 'content.md'),
            });
            expect(rejected.isError).toBe(true);
            expect(textOf(rejected)).toContain('has no working copy');
            const write = await call(handler, 'findAndReplace', {
                documentId: DOC_ID, readHandle: read.readHandle, findText: 'Hello', replaceText: 'Updated',
            });
            expect(write.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expect(write.readHandle).toEqual(expect.any(String));
            expect(write.readHandle).not.toBe(read.readHandle);
            expect(await listWorkspaceEntries()).toEqual(before);
            const expired = await cleanupHandleWorkspaces({ now: write.structuredContent.readHandleExpiresAt + 1 });
            expect(expired.removed).toHaveLength(1);
            expect((await cleanupHandleWorkspaces({ all: true })).removed).toHaveLength(0);
        } finally { await handler.close(); }
    });

    it('gives two identical reads distinct editable files backed by one baseline', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const [readA, readB] = await Promise.all([
                call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' }),
                call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' }),
            ]);
            const pathA = localPathFrom(readA);
            const pathB = localPathFrom(readB);

            expect(textOf(readA)).toContain(`Local file: ${pathA}`);
            expect(pathA).toBeTruthy();
            expect(pathB).toBeTruthy();
            expect(pathA).not.toBe(pathB);
            expect(await fs.readFile(pathA, 'utf-8')).toBe(await fs.readFile(pathB, 'utf-8'));
            // Identical content, one immutable baseline shared between them.
            expect(await listBaselines()).toHaveLength(1);

            // An edit through A's workspace is invisible in B's.
            await fs.writeFile(pathA, 'edited only in A', 'utf-8');
            expect(await fs.readFile(pathB, 'utf-8')).toBe('Hello world');
            const wrong = await call(handler, 'replaceDocumentWithMarkdown', {
                documentId: DOC_ID, readHandle: readB.readHandle, filePath: pathA, dryRun: true,
            });
            expect(wrong.isError).toBe(true);
            expect(textOf(wrong)).toMatch(/same readHandle/);
            const own = await call(handler, 'replaceDocumentWithMarkdown', {
                documentId: DOC_ID, readHandle: readA.readHandle, filePath: pathA, dryRun: true,
            });
            expect(own.isError).toBeFalsy();
        } finally { await handler.close(); }
    });

    it('preserves a dirty workspace through expiry cleanup and reclaims clean unreferenced baselines', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const readA = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const readB = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const pathA = localPathFrom(readA);
            const pathB = localPathFrom(readB);

            // A third read of *different* content gets its own baseline.
            setUpGoogleMocks({ text: 'Totally different content\n', revisionId: 'rev-read-2' });
            const readC = await call(handler, 'readDocument', { documentId: 'handle-doc-2', format: 'markdown' });
            const pathC = localPathFrom(readC);
            expect(await listBaselines()).toHaveLength(2);

            // The caller edits A's working copy but never pushes it.
            await fs.writeFile(pathA, '# rewritten and unsaved', 'utf-8');

            const base = realDateNow();
            Date.now = () => base + (24 * 60 * 60 * 1000);
            const cleaned = await cleanupHandleWorkspaces();

            // Dirty A survives and is reported; clean B and C are reclaimed.
            expect(cleaned.retained.map((entry) => entry.editablePath)).toEqual([pathA]);
            expect(cleaned.removed).toHaveLength(2);
            await expect(fs.readFile(pathA, 'utf-8')).resolves.toBe('# rewritten and unsaved');
            await expect(fs.access(pathB)).rejects.toBeDefined();
            await expect(fs.access(pathC)).rejects.toBeDefined();

            // C's baseline had no other reference and is gone; A still holds the
            // shared one, so that baseline is retained.
            expect(await listBaselines()).toHaveLength(1);
        } finally { Date.now = realDateNow; await handler.close(); }
    });

    it('retains a dirty workspace when the Google write fails after the guard passed', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const editable = localPathFrom(read);
            await fs.writeFile(editable, 'unsaved local edit', 'utf-8');
            batchUpdate.mockImplementation(async () => { throw new Error('backend exploded'); });

            const write = await call(handler, 'appendText', { documentId: DOC_ID, text: 'x', readHandle: read.readHandle });
            expect(write.isError).toBe(true);
            // The file the caller was editing is still there to recover from.
            await expect(fs.readFile(editable, 'utf-8')).resolves.toBe('unsaved local edit');
        } finally { await handler.close(); }
    });

    it('reclaims clean workspaces on shutdown and starts the next runtime fresh', async () => {
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
        const editable = localPathFrom(read);
        await handler.close();

        await expect(fs.access(editable)).rejects.toBeDefined();
        expect(await listBaselines()).toHaveLength(0);

        // A restart in the same process must not honour the previous run's handle.
        const restarted = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const write = await call(restarted, 'appendText', { documentId: DOC_ID, text: 'x', readHandle: read.readHandle });
            expect(write.isError).toBe(true);
            expect(batchUpdate).not.toHaveBeenCalled();
        } finally { await restarted.close(); }
    });
});
