import { describe, expect, it, jest, afterEach } from '@jest/globals';
import { docsClientMocks, docsToolFixture, textOf } from './fixtures/docsToolFixture.js';
import { PassThrough } from 'node:stream';

const TOKEN = 'create-flows-seed-token-aaaaaaaaaaaaaaaa';

let fakeDocs;
let fakeDrive;
// Fix 10: toggled true by the "Docs client failure after Drive create"
// test below to simulate getDocsClient() throwing AFTER the Drive file was
// already created — the exact ordering that used to orphan the file when
// getDocsClient() was hoisted to the top of createDocument's execute().
let docsClientShouldFail = false;
let docsClientFailure = new Error('simulated Docs client failure');

jest.unstable_mockModule('../dist/clients.js', () => docsClientMocks({
    getDocsClient: async () => {
        if (docsClientShouldFail) throw docsClientFailure;
        return fakeDocs;
    },
    getDriveClient: async () => fakeDrive,
}));

const {
    createV2HttpHandler, prepareMcpServerFactory, startV2Stdio, MCP_PROTOCOL_VERSION,
} = await import('../dist/mcpServer.js');
const { register: registerCreateDocument } = await import('../dist/tools/drive/createDocument.js');
const { register: registerCreateFromTemplate } = await import('../dist/tools/drive/createFromTemplate.js');
const { register: registerCopyFile } = await import('../dist/tools/drive/copyFile.js');
const { register: registerAppendText } = await import('../dist/tools/docs/appendToGoogleDoc.js');
const { resetHandleRuntimeState } = await import('../dist/handleRuntime.js');
const { hasBeenRead } = await import('../dist/readTracker.js');

const REVISION = 'rev-created-1';

let docIdSequence = 0;
// readTracker's no-context namespace is one module-global Map (by design —
// see dist/readTracker.js). Each test that exercises the legacy/no-context
// path needs its own document id so a previous test's trackRead doesn't leak
// into hasBeenRead() assertions here.
function freshDocId(label) {
    docIdSequence += 1;
    return `${label}-${docIdSequence}`;
}

function docPayload(docId, text = 'seeded content\n', revisionId = REVISION) {
    return {
        data: {
            id: docId,
            revisionId,
            body: { content: [{ startIndex: 1, endIndex: text.length + 1, paragraph: { elements: [{ startIndex: 1, endIndex: text.length + 1, textRun: { content: text } }] } }] },
        },
    };
}

function setUpGoogleMocks(docId, { text = 'seeded content\n', revisionId = REVISION, replacementsFail = false } = {}) {
    const documentsGet = jest.fn(async () => docPayload(docId, text, revisionId));
    const batchUpdate = jest.fn(async ({ requestBody }) => {
        if (replacementsFail) throw new Error('backend exploded during replaceAllText');
        return { data: { writeControl: requestBody.writeControl } };
    });
    fakeDocs = { documents: { get: documentsGet, batchUpdate } };
    const filesCreate = jest.fn(async () => ({ data: { id: docId, name: 'New Doc', webViewLink: 'https://docs/new-doc' } }));
    const filesCopy = jest.fn(async () => ({
        data: {
            id: docId,
            name: 'From Template',
            webViewLink: 'https://docs/from-template',
            mimeType: 'application/vnd.google-apps.document',
            modifiedTime: '2026-01-01T00:00:00.000Z',
        },
    }));
    fakeDrive = {
        files: {
            create: filesCreate,
            copy: filesCopy,
            get: jest.fn(async () => ({ data: { modifiedTime: '2026-01-01T00:00:00.000Z' } })),
        },
    };
    return { documentsGet, batchUpdate, filesCreate, filesCopy };
}

const { buildFactory, call } = docsToolFixture(prepareMcpServerFactory, MCP_PROTOCOL_VERSION, TOKEN, [
    registerCreateDocument,
    registerCreateFromTemplate,
    registerCopyFile,
    registerAppendText,
]);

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

afterEach(() => {
    resetHandleRuntimeState();
    docsClientShouldFail = false;
    docsClientFailure = new Error('simulated Docs client failure');
});

async function withHttp(run) {
    const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
    try {
        await run(handler);
    } finally {
        await handler.close();
    }
}

function executeDirect(register, args) {
    let tool;
    register({ addTool(definition) { tool = definition; } });
    return tool.execute(args, { log: { info() {}, warn() {}, error() {} } });
}

const newDoc = { title: 'New Doc' };
const rawDoc = { ...newDoc, initialContent: 'raw text', contentFormat: 'raw' };
const template = { templateId: 'template-1', newTitle: 'From Template' };
const replacements = { replacements: { '{{NAME}}': 'Ada' } };

describe('create and copy seed Docs read state (#87)', () => {
    it.each([
        ['createDocument', newDoc],
        ['copyFile', { fileId: 'template-1' }],
    ])('%s returns an HTTP handle for an immediate write with the seeded revision', async (name, args) => {
        const documentId = freshDocId(name);
        const { batchUpdate } = setUpGoogleMocks(documentId);

        await withHttp(async (handler) => {
            const result = await call(handler, name, args);
            expect(result.isError).toBeFalsy();
            expect(result.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
            if (name === 'copyFile') expect(textOf(result)).toMatch(/seeded as read/i);

            batchUpdate.mockClear();
            const write = await call(handler, 'appendText', {
                documentId, text: 'appended', readHandle: result.readHandle,
            });
            expect(write.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expect(batchUpdate.mock.calls[0][0].requestBody.writeControl).toEqual({ requiredRevisionId: REVISION });
        });
    });

    it('returns a handle and a seeding note in the JSON body for raw initial content', async () => {
        setUpGoogleMocks(freshDocId('createdoc-raw'));
        await withHttp(async (handler) => {
            const created = await call(handler, 'createDocument', rawDoc);
            expect(created.isError).toBeFalsy();
            expect(JSON.parse(created.content[0].text).readHandleNote).toMatch(/seeded as read/i);
            expect(created.readHandle).toBeTruthy();
        });
    });

    it('seeds implicit state for a follow-up stdio mutation with no explicit handle', async () => {
        const documentId = freshDocId('createdoc-stdio');
        const { batchUpdate } = setUpGoogleMocks(documentId);
        const client = await stdioClient(await buildFactory(), 'create-doc-stdio-epoch');
        try {
            const created = await client.send('createDocument', newDoc);
            expect(created.isError).toBeFalsy();

            batchUpdate.mockClear();
            const write = await client.send('appendText', { documentId, text: 'implicit append' });
            expect(write.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
        } finally {
            await client.runtime.close();
        }
    });

    it('seeds the legacy tracker when creating a document outside a request context', async () => {
        const documentId = freshDocId('createdoc-legacy');
        setUpGoogleMocks(documentId);

        const body = JSON.parse(await executeDirect(registerCreateDocument, newDoc));

        expect(body.id).toBe(documentId);
        expect(hasBeenRead(documentId)).toBe(true);
    });

    it.each([['without initial content', newDoc], ['with initial content', rawDoc]])(
        'still reports the created file on Docs client failure (%s)', async (_name, args) => {
            const documentId = freshDocId('createdoc-docsclient-fail');
            const { filesCreate } = setUpGoogleMocks(documentId);
            docsClientShouldFail = true;

            const body = JSON.parse(await executeDirect(registerCreateDocument, args));

            expect(filesCreate).toHaveBeenCalledTimes(1);
            expect(body.id).toBe(documentId);
            expect(body.name).toBe('New Doc');
            expect(body.readHandle).toBeUndefined();
            expect(body.readHandleNote).toBeUndefined();
            expect(body.warnings).toEqual(expect.arrayContaining([expect.stringContaining(documentId)]));
        },
    );

    it('redacts seed failure details from the caller-visible warning', async () => {
        const documentId = freshDocId('createdoc-seed-warning-redaction');
        setUpGoogleMocks(documentId);
        docsClientShouldFail = true;
        docsClientFailure = new Error('seed error from C:/private/google-tools-mcp/token.json bearer hidden-token');

        const body = JSON.parse(await executeDirect(registerCreateDocument, newDoc));
        const warnings = body.warnings.join('\n');

        expect(warnings).toContain(documentId);
        expect(warnings).not.toContain('C:/private');
        expect(warnings).not.toContain('hidden-token');
    });
});

describe('createDocumentFromTemplate seeds only when the final content is known (#87)', () => {
    it.each([['without replacements', template], ['with successful replacements', { ...template, ...replacements }]])(
        'returns a handle for an immediate HTTP write %s', async (_name, args) => {
            const documentId = freshDocId('from-template-http');
            const { batchUpdate } = setUpGoogleMocks(documentId);

            await withHttp(async (handler) => {
                const created = await call(handler, 'createDocumentFromTemplate', args);
                expect(created.isError).toBeFalsy();
                expect(created.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
                expect(textOf(created)).toMatch(/seeded as read/i);

                batchUpdate.mockClear();
                const write = await call(handler, 'appendText', {
                    documentId, text: 'appended', readHandle: created.readHandle,
                });
                expect(write.isError).toBeFalsy();
                expect(batchUpdate).toHaveBeenCalledTimes(1);
            });
        },
    );

    it('reports the partial result without an HTTP read handle when replacements fail', async () => {
        const documentId = freshDocId('fromtemplate-http-replace-fail');
        setUpGoogleMocks(documentId, { replacementsFail: true });

        await withHttp(async (handler) => {
            const created = await call(handler, 'createDocumentFromTemplate', { ...template, ...replacements });
            expect(created.isError).toBeFalsy();
            expect(created.readHandle).toBeUndefined();
            expect(textOf(created)).toMatch(/NOT seeded as read/i);
            expect(textOf(created)).toMatch(/call readDocument/i);

            const write = await call(handler, 'appendText', { documentId, text: 'no handle' });
            expect(write.isError).toBe(true);
            expect(textOf(write)).toMatch(/requires a readHandle/i);
        });
    });

    it.each([
        ['skips the legacy read after failure', { ...template, ...replacements }, true],
        ['seeds the legacy read after success', template, false],
    ])('%s', async (_name, args, replacementsFail) => {
        const documentId = freshDocId('from-template-legacy');
        setUpGoogleMocks(documentId, { replacementsFail });

        const result = await executeDirect(registerCreateFromTemplate, args);

        expect(/NOT seeded as read/i.test(result)).toBe(replacementsFail);
        expect(hasBeenRead(documentId)).toBe(!replacementsFail);
    });
});
