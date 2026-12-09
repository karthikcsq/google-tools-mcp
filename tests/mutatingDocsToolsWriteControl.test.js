import { describe, it, expect, jest, beforeAll, afterAll, beforeEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fakeDocs;
let fakeDrive;
let fakeScript;
jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
    getSheetsClient: async () => { throw new Error('not used'); },
    getCalendarClient: async () => { throw new Error('not used'); },
    getScriptClient: async () => fakeScript ?? (() => { throw new Error('not used'); })(),
}));

beforeEach(() => {
    fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null } }) } };
    fakeScript = undefined;
});

const { trackRead, getLastReadRevisionId } = await import('../dist/readTracker.js');
const { register: registerModifyText } = await import('../dist/tools/docs/modifyText.js');
const { register: registerAppendText } = await import('../dist/tools/docs/appendToGoogleDoc.js');
const { register: registerDeleteRange } = await import('../dist/tools/docs/deleteRange.js');
const { register: registerFindAndReplace } = await import('../dist/tools/docs/findAndReplace.js');
const { register: registerInsertPageBreak } = await import('../dist/tools/docs/insertPageBreak.js');
const { register: registerInsertTable } = await import('../dist/tools/docs/insertTable.js');
const { register: registerInsertTableWithData } = await import('../dist/tools/docs/insertTableWithData.js');
const { register: registerApplyParagraphStyle } = await import('../dist/tools/docs/formatting/applyParagraphStyle.js');
const { register: registerAddTab } = await import('../dist/tools/docs/addTab.js');
const { register: registerRenameTab } = await import('../dist/tools/docs/renameTab.js');
const { register: registerAppendMarkdown } = await import('../dist/tools/utils/appendMarkdownToGoogleDoc.js');
const { register: registerReplaceMarkdown } = await import('../dist/tools/utils/replaceDocumentWithMarkdown.js');
const { register: registerInsertImage } = await import('../dist/tools/docs/insertImage.js');

function createMockServer() {
    const tools = new Map();
    return { addTool(def) { tools.set(def.name, def); }, getTool(name) { return tools.get(name); } };
}
const noopLog = { info() {}, error() {}, warn() {}, debug() {} };

function conflictError() {
    return Object.assign(new Error('Precondition check failed.'), {
        code: 400,
        response: { data: { error: { status: 'FAILED_PRECONDITION', message: 'Precondition check failed.' } } },
    });
}

/** A minimal fake Docs server that enforces requiredRevisionId like the real API:
 * a write is rejected unless it matches the server's current revision, and the
 * server's revision advances by one on every accepted write. `getResponder` lets
 * each test customize what documents.get returns (some tools need specific shapes). */
function makeRevisionEnforcingDocs(startRevision, getResponder, firstReplies) {
    let serverRevision = startRevision;
    let counter = 0;
    const batchUpdate = jest.fn(async ({ requestBody }) => {
        const wc = requestBody.writeControl;
        if (wc && wc.requiredRevisionId !== serverRevision) {
            throw conflictError();
        }
        serverRevision = `${startRevision}-w${++counter}`;
        return {
            data: {
                writeControl: { requiredRevisionId: serverRevision },
                replies: (counter === 1 && firstReplies) || [{ addDocumentTab: { tabProperties: { tabId: 'new-tab', title: 'Untitled' } } }],
            },
        };
    });
    const get = jest.fn(getResponder ?? (async () => ({ data: {} })));
    return { documents: { get, batchUpdate }, _getCurrentRevision: () => serverRevision };
}


describe('Docs writes guarded by the last read', () => {
    const cases = [
        {
            name: 'modifyText', register: registerModifyText,
            args: { target: { insertionIndex: 1 }, text: 'first' },
            second: { text: 'second' },
        },
        {
            name: 'appendText', register: registerAppendText,
            args: { text: 'hello' }, second: { text: 'second' },
            document: { body: { content: [{ endIndex: 10 }] } },
            firstResult: /Successfully appended text/,
        },
        {
            name: 'deleteRange', register: registerDeleteRange,
            args: { startIndex: 1, endIndex: 5 },
            firstResult: /Successfully deleted content/,
        },
        {
            name: 'findAndReplace', register: registerFindAndReplace,
            args: { findText: 'foo', replaceText: 'bar' },
            replies: [{ replaceAllText: { occurrencesChanged: 2 } }],
            firstResult: /Replaced 2 occurrence/,
        },
        {
            name: 'insertPageBreak', register: registerInsertPageBreak,
            args: { index: 5 }, secondResult: /Successfully/,
        },
        {
            name: 'insertTable', register: registerInsertTable,
            args: { rows: 2, columns: 2, index: 1 }, secondResult: /Successfully/,
        },
        {
            name: 'insertTableWithData', register: registerInsertTableWithData,
            args: { data: [['a', 'b'], ['c', 'd']], index: 1 },
            conflictArgs: { data: [['a', 'b']] }, secondResult: /Successfully/, batchesPerWrite: 2,
        },
        {
            name: 'applyParagraphStyle', register: registerApplyParagraphStyle,
            args: { target: { startIndex: 1, endIndex: 10 }, style: { alignment: 'CENTER' } },
            secondResult: /Successfully/,
        },
        {
            name: 'addTab', register: registerAddTab,
            args: {}, secondResult: /Successfully added new tab/,
        },
        {
            name: 'renameTab', register: registerRenameTab,
            args: { tabId: 'tab-1', newTitle: 'New Title' },
            second: { newTitle: 'Title B' },
            document: { tabs: [{ tabProperties: { tabId: 'tab-1', title: 'Old Title' } }] },
            secondResult: /Successfully renamed/,
        },
        {
            name: 'insertImage', register: registerInsertImage,
            args: { imageUrl: 'https://example.com/pic.png', index: 1 },
            secondResult: /Successfully inserted image/,
        },
    ];

    it.each(cases)('$name sends the read revision and advances it for the next write', async ({
        name, register, args, second, document, replies, firstResult, secondResult, batchesPerWrite = 1,
    }) => {
        const documentId = name + '-consecutive-writes';
        fakeDocs = makeRevisionEnforcingDocs('R0', async () => ({ data: document ?? {} }), replies);
        trackRead(documentId, null, null, 'R0');

        const server = createMockServer();
        register(server);
        const tool = server.getTool(name);
        const first = await tool.execute({ documentId, ...args }, { log: noopLog });
        if (firstResult) expect(first).toMatch(firstResult);
        const revision = fakeDocs._getCurrentRevision();
        expect(revision).not.toBe('R0');
        expect(getLastReadRevisionId(documentId)).toBe(revision);

        const result = await tool.execute({ documentId, ...args, ...second }, { log: noopLog });
        if (secondResult) expect(result).toMatch(secondResult);
        const { batchUpdate } = fakeDocs.documents;
        expect(batchUpdate).toHaveBeenCalledTimes(2 * batchesPerWrite);
        const requiredRevisions = batchUpdate.mock.calls.map(([call]) => call.requestBody.writeControl.requiredRevisionId);
        const results = await Promise.all(batchUpdate.mock.results.map(({ value }) => value));
        expect(requiredRevisions).toEqual([
            'R0', ...results.slice(0, -1).map(({ data }) => data.writeControl.requiredRevisionId),
        ]);
    });

    it.each(cases.filter(({ name }) => name !== 'modifyText'))('$name reports a stale revision as a re-read error', async ({
        name, register, args, conflictArgs, document,
    }) => {
        const documentId = name + '-stale';
        fakeDocs = {
            documents: {
                get: document ? jest.fn().mockResolvedValue({ data: document }) : jest.fn(),
                batchUpdate: jest.fn().mockRejectedValue(conflictError()),
            },
        };
        trackRead(documentId, null, null, 'rev-read');
        const server = createMockServer();
        register(server);

        await expect(
            server.getTool(name).execute({ documentId, ...args, ...conflictArgs }, { log: noopLog }),
        ).rejects.toThrow(/changed since you last read/i);
    });

    it('insertTableWithData keeps WriteControl when fetching the default color fails', async () => {
        const documentId = 'table-data-missing-default-color';
        const batchUpdate = jest.fn(async ({ requestBody }) => ({ data: { writeControl: requestBody.writeControl } }));
        fakeDocs = { documents: { get: jest.fn(), batchUpdate } };
        trackRead(documentId, null, null, 'rev-read');
        const server = createMockServer();
        registerInsertTableWithData(server);
        const log = { ...noopLog, warn: jest.fn() };

        await expect(server.getTool('insertTableWithData').execute({
            documentId, data: [['a', 'b'], ['c', 'd']], index: 1,
        }, { log })).resolves.toMatch(/Successfully/);

        expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('default text color'), expect.any(String));
        expect(batchUpdate.mock.calls[0][0].requestBody.writeControl).toEqual({ requiredRevisionId: 'rev-read' });
    });

    it.each(['appendText', 'deleteRange', 'findAndReplace', 'insertImage'])(
        '%s omits WriteControl when there is no tracked revision', async (name) => {
            const { register, args, document } = cases.find((entry) => entry.name === name);
            const documentId = name + '-no-revision';
            const batchUpdate = jest.fn().mockResolvedValue({
                data: name === 'findAndReplace'
                    ? { replies: [{ replaceAllText: { occurrencesChanged: 1 } }] }
                    : {},
            });
            fakeDocs = { documents: { get: jest.fn(async () => ({ data: document ?? {} })), batchUpdate } };
            // The image URL path also supports a document that has no legacy read.
            if (name !== 'insertImage') trackRead(documentId, null, null, undefined);
            const server = createMockServer();
            register(server);

            await server.getTool(name).execute({ documentId, ...args }, { log: noopLog });
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expect(batchUpdate.mock.calls[0][0].requestBody.writeControl).toBeUndefined();
        },
    );
});

describe('Multi-batch Markdown writes', () => {
    it('appendMarkdown: second call carries the TRUE post-insert revision, not just the post-spacing one', async () => {
        const documentId = `appendmd-${Date.now()}`;
        fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null } }) } };
        fakeDocs = makeRevisionEnforcingDocs('R0', async ({ fields } = {}) => {
            if (fields === 'namedStyles')
                return { data: { namedStyles: { styles: [] } } };
            return { data: { body: { content: [{ endIndex: 20 }] } } };
        });
        trackRead(documentId, null, null, 'R0');

        const server = createMockServer();
        registerAppendMarkdown(server);
        const tool = server.getTool('appendMarkdown');

        await tool.execute({ documentId, markdown: 'Some **bold** text.' }, { log: noopLog });
        // Multiple internal batches ran (spacing + insert); the tracked revision
        // must reflect the LAST one, not an intermediate one.
        expect(getLastReadRevisionId(documentId)).toBe(fakeDocs._getCurrentRevision());

        await expect(
            tool.execute({ documentId, markdown: 'More text.' }, { log: noopLog })
        ).resolves.toMatch(/Successfully appended/);
    });

    it('replaceDocumentWithMarkdown: second call carries the TRUE post-insert revision', async () => {
        const documentId = `replacemd-${Date.now()}`;
        fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null } }) } };
        fakeDocs = makeRevisionEnforcingDocs('R0', async ({ fields } = {}) => {
            if (fields === 'namedStyles')
                return { data: { namedStyles: { styles: [] } } };
            return { data: { body: { content: [{ startIndex: 1, endIndex: 10 }] } } };
        });
        trackRead(documentId, null, null, 'R0');

        const server = createMockServer();
        registerReplaceMarkdown(server);
        const tool = server.getTool('replaceDocumentWithMarkdown');

        await tool.execute({ documentId, markdown: '# Title\n\nBody text.' }, { log: noopLog });
        expect(getLastReadRevisionId(documentId)).toBe(fakeDocs._getCurrentRevision());

        await expect(
            tool.execute({ documentId, markdown: '# New Title\n\nOther text.' }, { log: noopLog })
        ).resolves.toMatch(/Successfully replaced/);
    });
});

describe('local-file Apps Script path (insertImageViaAppsScript)', () => {
    const tmpImagePath = path.join(os.tmpdir(), `write-control-test-${process.pid}.png`);
    const originalDeploymentId = process.env.APPS_SCRIPT_DEPLOYMENT_ID;

    beforeAll(() => {
        // A 1x1 PNG's exact bytes don't matter — uploadImageToDrive only reads
        // the file as a stream and inspects the extension for mime-type mapping.
        fs.writeFileSync(tmpImagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        process.env.APPS_SCRIPT_DEPLOYMENT_ID = 'test-deployment-id';
    });

    afterAll(() => {
        fs.rmSync(tmpImagePath, { force: true });
        if (originalDeploymentId === undefined) {
            delete process.env.APPS_SCRIPT_DEPLOYMENT_ID;
        }
        else {
            process.env.APPS_SCRIPT_DEPLOYMENT_ID = originalDeploymentId;
        }
    });

    function setUpAppsScriptMocks(batchUpdateImpl) {
        const batchUpdate = jest.fn(batchUpdateImpl);
        fakeDocs = { documents: { get: jest.fn(), batchUpdate } };
        fakeDrive = {
            files: {
                get: async () => ({ data: {} }),
                // uploadImageToDrive passes a real fs.createReadStream as media.body.
                // Drain it fully before resolving so the stream's lazy internal
                // fs.open()/read() has already completed by the time this test's
                // afterAll deletes the temp file — otherwise the open races the
                // deletion and throws an unhandled ENOENT on the stream.
                create: async ({ media } = {}) => {
                    if (media?.body) {
                        await new Promise((resolve, reject) => {
                            media.body.on('data', () => { });
                            media.body.on('end', resolve);
                            media.body.on('close', resolve);
                            media.body.on('error', reject);
                        });
                    }
                    return { data: { id: 'uploaded-file-id' } };
                },
            },
        };
        fakeScript = { scripts: { run: jest.fn(async () => ({ data: { response: { result: { success: true } } } })) } };
        return { batchUpdate };
    }

    it('attaches the tracked revision to the marker-insertion batchUpdate call', async () => {
        const documentId = `insertimage-appsscript-${Date.now()}`;
        const { batchUpdate } = setUpAppsScriptMocks(async ({ requestBody }) => ({
            data: { writeControl: requestBody.writeControl },
        }));
        trackRead(documentId, null, null, 'rev-read');

        const server = createMockServer();
        registerInsertImage(server);
        await server.getTool('insertImage').execute({
            documentId,
            localImagePath: tmpImagePath,
            index: 1,
        }, { log: noopLog });

        expect(batchUpdate).toHaveBeenCalledTimes(1);
        expect(batchUpdate.mock.calls[0][0].requestBody.writeControl).toEqual({ requiredRevisionId: 'rev-read' });
    });

    it('rejects a stale-revision write with a clear re-read error', async () => {
        const documentId = `insertimage-appsscript-stale-${Date.now()}`;
        setUpAppsScriptMocks(async () => { throw conflictError(); });
        trackRead(documentId, null, null, 'rev-read');

        const server = createMockServer();
        registerInsertImage(server);
        await expect(
            server.getTool('insertImage').execute({
                documentId,
                localImagePath: tmpImagePath,
                index: 1,
            }, { log: noopLog })
        ).rejects.toThrow(/changed since you last read/i);
    });
});

describe('insertImage Apps Script path: revision cannot be known after the script mutates the doc', () => {
    it('clears the tracked revision instead of propagating a now-stale one', async () => {
        const fs = await import('fs/promises');
        const os = await import('os');
        const path = await import('path');
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wc-img-'));
        const tmpFile = path.join(tmpDir, 'pic.png');
        await fs.writeFile(tmpFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        const documentId = `image-appsscript-${Date.now()}`;
        process.env.APPS_SCRIPT_DEPLOYMENT_ID = 'deploy-1';
        fakeDrive = {
            files: {
                get: async () => ({ data: { parents: ['folder-1'] } }),
                create: jest.fn((params) => {
                    const media = params.media?.body;
                    if (media && typeof media.on === 'function') {
                        media.on('data', () => {});
                        media.on('end', () => {});
                        media.resume?.();
                    }
                    return Promise.resolve({ data: { id: 'drive-file-1' } });
                }),
                permissions: { create: async () => ({ data: {} }) },
            },
        };
        fakeDocs = {
            documents: {
                get: jest.fn(async () => ({ data: {} })),
                // The marker insert succeeds and (like the real API) returns the
                // resulting revision. If insertImage's Apps Script path naively
                // captured this as the tracked revision, it would be stale — the
                // subsequent Apps Script call mutates the doc again outside our view.
                batchUpdate: jest.fn(async () => ({ data: { writeControl: { requiredRevisionId: 'rev-after-marker-only' } } })),
            },
        };
        fakeScript = {
            scripts: {
                run: jest.fn(async () => ({ data: { response: { result: { success: true } } } })),
            },
        };
        trackRead(documentId, null, null, 'rev-read');

        const server = createMockServer();
        registerInsertImage(server);
        const tool = server.getTool('insertImage');

        const result = await tool.execute({ documentId, localImagePath: tmpFile, index: 1 }, { log: noopLog });
        expect(result).toMatch(/Successfully inserted local image/);

        // The Apps Script call replaced the marker with the actual image — a real
        // mutation we have no batchUpdate response for. The tracked revision must
        // be cleared (disabling the guard until the next real read), not left at
        // the marker-only revision, which would make the NEXT write's stale-check
        // pass against a document state that no longer exists.
        expect(getLastReadRevisionId(documentId)).toBeNull();

        await fs.rm(tmpDir, { recursive: true, force: true });
        delete process.env.APPS_SCRIPT_DEPLOYMENT_ID;
    });
});
