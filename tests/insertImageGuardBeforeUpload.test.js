// #87 gap 1: insertImage used to upload to Drive BEFORE the beginDocsMutation
// guard ran, so a rejected mutation (no/invalid readHandle on the v2 HTTP
// runtime) still left a file behind in the user's Drive. This suite proves the
// guard now runs first on both the standard (public URL / local file via
// insertInlineImage) and Apps Script local-file paths, driving the real SDK v2
// facade (dist/mcpServer.js) the same way tests/readHandleIntegration.test.js
// does, with only dist/clients.js mocked.
import { describe, expect, it, jest, beforeAll, afterAll, afterEach } from '@jest/globals';
import { docsClientMocks, docsToolFixture, textOf } from './fixtures/docsToolFixture.js';
import * as fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import * as os from 'node:os';
import * as path from 'node:path';

const WORKSPACE_ROOT = path.join(os.tmpdir(), `gt-mcp-insertimage-${process.pid}-${Date.now()}`);
process.env.GOOGLE_MCP_WORKSPACE_DIR = WORKSPACE_ROOT;

const TOKEN = 'insert-image-guard-token-aaaaaaaaaaaaaaaa';

let fakeDocs;
let fakeDrive;
let fakeScript;

jest.unstable_mockModule('../dist/clients.js', () => docsClientMocks({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
    getScriptClient: async () => fakeScript,
}));

const { createV2HttpHandler, startV2Stdio, prepareMcpServerFactory, MCP_PROTOCOL_VERSION } = await import('../dist/mcpServer.js');
const { register: registerReadDocument } = await import('../dist/tools/docs/readGoogleDoc.js');
const { register: registerInsertImage } = await import('../dist/tools/docs/insertImage.js');
const { resetHandleRuntimeState } = await import('../dist/handleRuntime.js');

const DOC_ID = 'insert-image-doc-1';
const REVISION = 'rev-read-1';

function docPayload(text = 'Hello world\n', revisionId = REVISION) {
    return {
        data: {
            revisionId,
            body: { content: [{ startIndex: 1, endIndex: text.length + 1, paragraph: { elements: [{ startIndex: 1, endIndex: text.length + 1, textRun: { content: text } }] } }] },
        },
    };
}

function setUpGoogleMocks({ failUploadTimes = 0 } = {}) {
    let uploadFailuresLeft = failUploadTimes;
    const uploadCreate = jest.fn(async ({ media } = {}) => {
        if (media?.body) {
            // Drain the readable stream regardless of outcome, matching how a
            // real HTTP client consumes the request body before failing.
            await new Promise((resolve, reject) => {
                media.body.on('data', () => {});
                media.body.on('end', resolve);
                media.body.on('close', resolve);
                media.body.on('error', reject);
            });
        }
        if (uploadFailuresLeft > 0) {
            uploadFailuresLeft -= 1;
            throw new Error('simulated Drive upload failure');
        }
        return { data: { id: 'uploaded-file-id', webViewLink: 'https://drive/uploaded', webContentLink: 'https://drive/uploaded-content' } };
    });
    const batchUpdate = jest.fn(async ({ requestBody }) => ({ data: { writeControl: requestBody.writeControl } }));
    fakeDocs = { documents: { get: jest.fn(async () => docPayload()), batchUpdate } };
    fakeDrive = {
        files: {
            get: jest.fn(async () => ({ data: { modifiedTime: null, webContentLink: 'https://drive/uploaded-content' } })),
            create: uploadCreate,
        },
        // insertInlineImage's non-AppsScript path additionally sets sharing
        // permissions on the uploaded file before building the public URL.
        permissions: { create: jest.fn(async () => ({ data: {} })) },
    };
    fakeScript = { scripts: { run: jest.fn(async () => ({ data: { response: { result: { success: true } } } })) } };
    return { uploadCreate, batchUpdate };
}

const { buildFactory, call, request: modernCall } = docsToolFixture(prepareMcpServerFactory, MCP_PROTOCOL_VERSION, TOKEN, [
    registerReadDocument,
    registerInsertImage,
]);

function stdioClient(factory) {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = createInterface({ input: output })[Symbol.asyncIterator]();
    const runtime = startV2Stdio(factory, {input, output});
    let id = 0;
    return {
        async send(name, args) {
            const request = await modernCall(name, args).json();
            request.id = ++id;
            input.write(JSON.stringify(request) + '\n');
            return JSON.parse((await lines.next()).value).result;
        },
        close: () => runtime.close(),
    };
}

const tmpImagePath = path.join(os.tmpdir(), `insert-image-guard-${process.pid}.png`);

beforeAll(() => {
    fsSync.writeFileSync(tmpImagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
});

afterAll(async () => {
    fsSync.rmSync(tmpImagePath, { force: true });
    await fs.rm(WORKSPACE_ROOT, { recursive: true, force: true }).catch(() => {});
});

afterEach(() => {
    resetHandleRuntimeState();
    delete process.env.APPS_SCRIPT_DEPLOYMENT_ID;
});

const insertArgs = (readHandle) => ({ documentId: DOC_ID, localImagePath: tmpImagePath, index: 1, readHandle });

async function withHttp(run) {
    const handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
    try { await run(handler); } finally { await handler.close(); }
}

async function withStdio(run) {
    const client = stdioClient(await buildFactory());
    try { await run(client); } finally { await client.close(); }
}

describe('insertImage guard-before-upload (#87 gap 1) over v2 HTTP', () => {
    // A local image over HTTP is refused before Drive or Docs is touched, on
    // both the standard (insertInlineImage) and Apps Script local-file paths,
    // whatever the readHandle: missing, guessed, or a real document handle.
    it.each([
        ['standard path, no readHandle', undefined, false],
        ['standard path, a guessed/invalid readHandle', 'A'.repeat(43), false],
        ['standard path, even with a valid document handle', 'valid', false],
        ['Apps Script path, no readHandle', undefined, true],
    ])('rejects on the %s before any Drive upload call', async (_name, handle, appsScript) => {
        if (appsScript) process.env.APPS_SCRIPT_DEPLOYMENT_ID = 'test-deployment-id';
        const { uploadCreate, batchUpdate } = setUpGoogleMocks();
        await withHttp(async (handler) => {
            const readHandle = handle === 'valid'
                ? (await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' })).readHandle
                : handle;
            const result = await call(handler, 'insertImage', insertArgs(readHandle));
            expect(result.isError).toBe(true);
            expect(textOf(result)).toMatch(/local file.*stdio/i);
            expect(uploadCreate).not.toHaveBeenCalled();
            expect(batchUpdate).not.toHaveBeenCalled();
        });
    });
});

describe('insertImage guard-before-upload (#87 gap 1) over stdio, standard path', () => {
    it('uploads then writes once a valid readHandle authorizes the mutation', async () => {
        const { uploadCreate, batchUpdate } = setUpGoogleMocks();
        await withStdio(async (client) => {
            const read = await client.send('readDocument', { documentId: DOC_ID, format: 'markdown' });
            expect(read.readHandle).toBeTruthy();

            const write = await client.send('insertImage', insertArgs(read.readHandle));
            expect(write.isError).toBeFalsy();
            expect(uploadCreate).toHaveBeenCalledTimes(1);
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            // The upload must have happened strictly before the batchUpdate write.
            expect(uploadCreate.mock.invocationCallOrder[0]).toBeLessThan(batchUpdate.mock.invocationCallOrder[0]);
        });
    });

    // Fix 1: a failed Drive upload wrote nothing to the document, so the
    // mutation lease must be released with abort() (returns the handle to
    // active) rather than fail() (terminalizes it as INVALID). This proves
    // it end to end: the SAME readHandle from the failed attempt authorizes
    // the corrected retry.
    it('an upload failure releases the lease so the SAME readHandle succeeds on retry', async () => {
        const { uploadCreate, batchUpdate } = setUpGoogleMocks({ failUploadTimes: 1 });
        await withStdio(async (client) => {
            const read = await client.send('readDocument', { documentId: DOC_ID, format: 'markdown' });
            expect(read.readHandle).toBeTruthy();

            const failedWrite = await client.send('insertImage', insertArgs(read.readHandle));
            expect(failedWrite.isError).toBe(true);
            expect(uploadCreate).toHaveBeenCalledTimes(1);
            expect(batchUpdate).not.toHaveBeenCalled();

            // Retry with the exact same handle — a fail()-terminalized handle
            // would be rejected here as already-consumed/invalid.
            const retryWrite = await client.send('insertImage', insertArgs(read.readHandle));
            expect(retryWrite.isError).toBeFalsy();
            expect(uploadCreate).toHaveBeenCalledTimes(2);
            expect(batchUpdate).toHaveBeenCalledTimes(1);
        });
    });
});

describe('insertImage guard-before-upload (#87 gap 1) over stdio, Apps Script local-file path', () => {
    it('uploads then inserts via Apps Script once a valid readHandle authorizes the mutation', async () => {
        process.env.APPS_SCRIPT_DEPLOYMENT_ID = 'test-deployment-id';
        const { uploadCreate } = setUpGoogleMocks();
        await withStdio(async (client) => {
            const read = await client.send('readDocument', { documentId: DOC_ID, format: 'markdown' });
            const write = await client.send('insertImage', insertArgs(read.readHandle));
            expect(write.isError).toBeFalsy();
            expect(uploadCreate).toHaveBeenCalledTimes(1);
            expect(fakeScript.scripts.run).toHaveBeenCalledTimes(1);
            expect(uploadCreate.mock.invocationCallOrder[0]).toBeLessThan(fakeScript.scripts.run.mock.invocationCallOrder[0]);
        });
    });
});
