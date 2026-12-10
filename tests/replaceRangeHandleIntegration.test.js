// Read-handle guard coverage for replaceRangeWithMarkdown (issue #107), driven
// through the REAL SDK v2 facade over real wire requests with only
// dist/clients.js mocked. Follows tests/readHandleIntegration.test.js.
//
// What it pins: a section-scoped markdown replace is a guarded Docs mutation
// like any other — over HTTP it fails before any Google write without a valid
// handle, the WriteControl it sends comes from the validated record rather than
// caller input, a success mints the successor capability, and a dryRun (which
// writes nothing) leaves the handle usable instead of burning it.
import { describe, expect, it, jest, beforeEach, afterEach } from '@jest/globals';
import { docsClientMocks, textOf } from './fixtures/docsToolFixture.js';
import { HANDLE_PATTERN, docsGuardHarness, paragraphContent } from './fixtures/docsGuardFixture.js';

const TOKEN = 'replace-range-handle-token-aaaaaaaaaaaa';
const DOC_ID = 'range-handle-doc';
const REVISION = 'rev-range-1';

let fakeDocs;
let fakeDrive;
jest.unstable_mockModule('../dist/clients.js', () => docsClientMocks({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
}));

const mcpServer = await import('../dist/mcpServer.js');
const { register: registerReadDocument } = await import('../dist/tools/docs/readGoogleDoc.js');
const { register: registerReplaceRange } = await import('../dist/tools/docs/replaceRangeWithMarkdown.js');
const { resetHandleRuntimeState } = await import('../dist/handleRuntime.js');

// "Alpha\n" then "Beta\n": the first paragraph is the range under test, the
// second is the content that must survive.
const PARAGRAPHS = ['Alpha\n', 'Beta\n'];
const RANGE_START = 1;
const RANGE_END = 1 + PARAGRAPHS[0].length;

let batchUpdate;

function setUpGoogleMocks() {
    let growth = 0;
    let currentRevisionId = REVISION;
    // The last paragraph absorbs whatever earlier batches inserted or deleted,
    // so later batches see the document's real end index.
    const content = () => {
        const elements = paragraphContent(PARAGRAPHS);
        const last = elements[elements.length - 1];
        return [...elements.slice(0, -1), { ...last, endIndex: last.endIndex + growth }];
    };
    fakeDocs = {
        documents: {
            get: jest.fn(async ({ fields }) => {
                if (fields === 'namedStyles') return { data: { namedStyles: { styles: [] } } };
                return { data: { revisionId: currentRevisionId, body: { content: content() }, lists: {} } };
            }),
            batchUpdate: jest.fn(async ({ requestBody }) => {
                for (const request of requestBody.requests) {
                    if (request.insertText) growth += request.insertText.text.length;
                    if (request.deleteContentRange) {
                        growth -= request.deleteContentRange.range.endIndex - request.deleteContentRange.range.startIndex;
                    }
                }
                currentRevisionId = 'rev-after-write';
                return { data: { writeControl: { requiredRevisionId: currentRevisionId } } };
            }),
        },
    };
    batchUpdate = fakeDocs.documents.batchUpdate;
    fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null } }) } };
}

const { call, withHandler, readHandleFor } = docsGuardHarness(mcpServer, TOKEN, [
    registerReadDocument,
    registerReplaceRange,
]);

const replaceArgs = (extra = {}) => ({
    documentId: DOC_ID,
    target: { startIndex: RANGE_START, endIndex: RANGE_END },
    markdown: '- rewritten\n',
    ...extra,
});
const replaceWith = (handler, extra) => call(handler, 'replaceRangeWithMarkdown', replaceArgs(extra));

beforeEach(() => { setUpGoogleMocks(); });
afterEach(() => { resetHandleRuntimeState(); });
describe('replaceRangeWithMarkdown under the read-handle guard', () => {
    it.each([
        ['a range replace with no readHandle', async () => replaceArgs(), /requires a readHandle/i],
        ['replaying a consumed handle', async (handler, readHandle) => {
            await replaceWith(handler, { readHandle });
            return replaceArgs({ readHandle });
        }, /already been consumed/i],
        ['an expectedRevisionId that disagrees with the handle record', async (_handler, readHandle) => replaceArgs({
            readHandle, expectedRevisionId: 'rev-something-else',
        }), /does not match the revision/i],
    ])('refuses %s without reaching Google', async (_name, argsFor, message) => {
        await withHandler(async (handler) => {
            const args = await argsFor(handler, await readHandleFor(handler, DOC_ID, 'index'));
            batchUpdate.mockClear();
            const write = await call(handler, 'replaceRangeWithMarkdown', args);
            expect(write.isError).toBe(true);
            expect(textOf(write)).toMatch(message);
            expect(batchUpdate).not.toHaveBeenCalled();
        });
    });

    it('carries the validated record revision into every batch and mints a successor handle', async () => {
        await withHandler(async (handler) => {
            const readHandle = await readHandleFor(handler, DOC_ID, 'index');
            const write = await replaceWith(handler, { readHandle });
            expect(write.isError).toBeFalsy();
            // The first write is guarded by the revision the read saw, and each
            // later batch by the revision the previous one returned.
            const writeControls = batchUpdate.mock.calls.map(([{ requestBody }]) => requestBody.writeControl);
            expect(writeControls.length).toBeGreaterThan(0);
            expect(writeControls).toEqual([
                { requiredRevisionId: REVISION },
                ...writeControls.slice(1).map(() => ({ requiredRevisionId: 'rev-after-write' })),
            ]);
            // A successful write consumes the handle and mints its successor.
            expect(write.readHandle).toMatch(HANDLE_PATTERN);
            expect(write.readHandle).not.toBe(readHandle);
        });
    });

    it('leaves the handle usable after a dryRun and after a range that fails validation', async () => {
        await withHandler(async (handler) => {
            const readHandle = await readHandleFor(handler, DOC_ID, 'index');

            const dry = await replaceWith(handler, { readHandle, dryRun: true });
            expect(dry.isError).toBeFalsy();
            expect(textOf(dry)).toContain('DRY RUN');
            expect(batchUpdate).not.toHaveBeenCalled();

            // A bad range is not a write either, so it must not burn the handle.
            const bad = await replaceWith(handler, { target: { startIndex: 1, endIndex: 9999 }, markdown: '- x\n', readHandle });
            expect(bad.isError).toBe(true);
            expect(textOf(bad)).toMatch(/runs past the end/);
            expect(batchUpdate).not.toHaveBeenCalled();

            // The same handle still authorizes the corrected call.
            const good = await replaceWith(handler, { readHandle });
            expect(good.isError).toBeFalsy();
            expect(batchUpdate.mock.calls[0][0].requestBody.writeControl)
                .toEqual({ requiredRevisionId: REVISION });
        });
    });
});
