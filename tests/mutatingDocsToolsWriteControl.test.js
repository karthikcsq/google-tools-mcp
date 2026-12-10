import { describe, it, expect, jest, beforeAll, afterAll, beforeEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';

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

/** The tool `register` adds, by name. */
function toolFrom(register, name) {
    const tools = new Map();
    register({ addTool(def) { tools.set(def.name, def); } });
    return tools.get(name);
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

        const tool = toolFrom(register, name);
        const { batchUpdate } = fakeDocs.documents;

        async function expectBatchesForWrite(offset, requiredRevisionId) {
            expect(batchUpdate).toHaveBeenCalledTimes(offset + batchesPerWrite);
            for (let i = offset; i < offset + batchesPerWrite; i++) {
                const [{ requestBody }] = batchUpdate.mock.calls[i];
                expect(requestBody.writeControl).toEqual({ requiredRevisionId });
                const { data } = await batchUpdate.mock.results[i].value;
                requiredRevisionId = data.writeControl.requiredRevisionId;
            }
        }

        const first = await tool.execute({ documentId, ...args }, { log: noopLog });
        await expectBatchesForWrite(0, 'R0');
        if (firstResult) expect(first).toMatch(firstResult);
        const revision = fakeDocs._getCurrentRevision();
        expect(revision).not.toBe('R0');
        expect(getLastReadRevisionId(documentId)).toBe(revision);

        const result = await tool.execute({ documentId, ...args, ...second }, { log: noopLog });
        await expectBatchesForWrite(batchesPerWrite, revision);
        if (secondResult) expect(result).toMatch(secondResult);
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

        await expect(
            toolFrom(register, name).execute({ documentId, ...args, ...conflictArgs }, { log: noopLog }),
        ).rejects.toThrow(/changed since you last read/i);
    });

    it('insertTableWithData keeps WriteControl when fetching the default color fails', async () => {
        const documentId = 'table-data-missing-default-color';
        const batchUpdate = jest.fn(async ({ requestBody }) => ({ data: { writeControl: requestBody.writeControl } }));
        fakeDocs = { documents: { get: jest.fn(), batchUpdate } };
        trackRead(documentId, null, null, 'rev-read');
        const log = { ...noopLog, warn: jest.fn() };

        await expect(toolFrom(registerInsertTableWithData, 'insertTableWithData').execute({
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

            await toolFrom(register, name).execute({ documentId, ...args }, { log: noopLog });
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expect(batchUpdate.mock.calls[0][0].requestBody.writeControl).toBeUndefined();
        },
    );
});

describe('Multi-batch Markdown writes', () => {
    it.each([
        {
            name: 'appendMarkdown', register: registerAppendMarkdown, content: [{ endIndex: 20 }],
            markdown: ['Some **bold** text.', 'More text.'], secondResult: /Successfully appended/,
            label: 'second call carries the TRUE post-insert revision, not just the post-spacing one',
        },
        {
            name: 'replaceDocumentWithMarkdown', register: registerReplaceMarkdown, content: [{ startIndex: 1, endIndex: 10 }],
            markdown: ['# Title\n\nBody text.', '# New Title\n\nOther text.'], secondResult: /Successfully replaced/,
            label: 'second call carries the TRUE post-insert revision',
        },
    ])('$name: $label', async ({ name, register, content, markdown, secondResult }) => {
        const documentId = `${name}-${Date.now()}`;
        fakeDocs = makeRevisionEnforcingDocs('R0', async ({ fields } = {}) => {
            if (fields === 'namedStyles')
                return { data: { namedStyles: { styles: [] } } };
            return { data: { body: { content } } };
        });
        trackRead(documentId, null, null, 'R0');
        const tool = toolFrom(register, name);

        await tool.execute({ documentId, markdown: markdown[0] }, { log: noopLog });
        // Multiple internal batches ran (spacing + insert); the tracked revision
        // must reflect the LAST one, not an intermediate one.
        expect(getLastReadRevisionId(documentId)).toBe(fakeDocs._getCurrentRevision());

        await expect(
            tool.execute({ documentId, markdown: markdown[1] }, { log: noopLog })
        ).resolves.toMatch(secondResult);
    });
});

async function mockImageUpload({ media }) {
    // The Drive client consumes the lazy read stream before the test removes the file.
    media.body.resume();
    await finished(media.body);
    return { data: { id: 'uploaded-file-id' } };
}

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

    function setUpAppsScriptMocks(batchUpdateImpl, driveFiles = { get: async () => ({ data: {} }) }) {
        const batchUpdate = jest.fn(batchUpdateImpl);
        fakeDocs = { documents: { get: jest.fn(), batchUpdate } };
        fakeDrive = { files: { ...driveFiles, create: mockImageUpload } };
        fakeScript = { scripts: { run: jest.fn(async () => ({ data: { response: { result: { success: true } } } })) } };
        return { batchUpdate };
    }

    const insertLocalImage = (documentId) => toolFrom(registerInsertImage, 'insertImage').execute({
        documentId,
        localImagePath: tmpImagePath,
        index: 1,
    }, { log: noopLog });

    it('attaches the tracked revision to the marker-insertion batchUpdate call', async () => {
        const documentId = `insertimage-appsscript-${Date.now()}`;
        const { batchUpdate } = setUpAppsScriptMocks(async ({ requestBody }) => ({
            data: { writeControl: requestBody.writeControl },
        }));
        trackRead(documentId, null, null, 'rev-read');

        await insertLocalImage(documentId);

        expect(batchUpdate).toHaveBeenCalledTimes(1);
        expect(batchUpdate.mock.calls[0][0].requestBody.writeControl).toEqual({ requiredRevisionId: 'rev-read' });
    });

    it('rejects a stale-revision write with a clear re-read error', async () => {
        const documentId = `insertimage-appsscript-stale-${Date.now()}`;
        setUpAppsScriptMocks(async () => { throw conflictError(); });
        trackRead(documentId, null, null, 'rev-read');

        await expect(insertLocalImage(documentId)).rejects.toThrow(/changed since you last read/i);
    });

    // Revision cannot be known after the script mutates the doc.
    it('clears the tracked revision instead of propagating a now-stale one', async () => {
        const documentId = `image-appsscript-${Date.now()}`;
        // The marker insert succeeds and (like the real API) returns the
        // resulting revision. If insertImage's Apps Script path naively
        // captured this as the tracked revision, it would be stale — the
        // subsequent Apps Script call mutates the doc again outside our view.
        setUpAppsScriptMocks(async () => ({ data: { writeControl: { requiredRevisionId: 'rev-after-marker-only' } } }), {
            get: async () => ({ data: { parents: ['folder-1'] } }),
            permissions: { create: async () => ({ data: {} }) },
        });
        trackRead(documentId, null, null, 'rev-read');

        expect(await insertLocalImage(documentId)).toMatch(/Successfully inserted local image/);

        // The Apps Script call replaced the marker with the actual image — a real
        // mutation we have no batchUpdate response for. The tracked revision must
        // be cleared (disabling the guard until the next real read), not left at
        // the marker-only revision, which would make the NEXT write's stale-check
        // pass against a document state that no longer exists.
        expect(getLastReadRevisionId(documentId)).toBeNull();
    });
});
