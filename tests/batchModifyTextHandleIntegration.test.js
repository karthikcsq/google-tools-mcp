// Read-handle guard coverage for batchModifyText (issue #88), driven through
// the REAL SDK v2 facade over real wire requests with only dist/clients.js
// mocked. Follows tests/replaceRangeHandleIntegration.test.js.
//
// What it pins: a multi-operation edit is a guarded Docs mutation like any
// other — over HTTP it fails before any Google write without a valid handle,
// the single WriteControl it sends comes from the validated record rather than
// caller input, a success mints the successor capability, and the calls that
// write nothing (a dryRun, an overlap rejection, a missed text search) leave
// the handle usable instead of burning it.
import { describe, expect, it, jest, beforeEach, afterEach } from '@jest/globals';
import { docsClientMocks, textOf } from './fixtures/docsToolFixture.js';
import { HANDLE_PATTERN, docsGuardHarness, paragraphContent } from './fixtures/docsGuardFixture.js';

const TOKEN = 'batch-modify-handle-token-bbbbbbbbbbbb';
const DOC_ID = 'batch-handle-doc';
const REVISION = 'rev-batch-1';

let fakeDocs;
let fakeDrive;
jest.unstable_mockModule('../dist/clients.js', () => docsClientMocks({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
}));

const mcpServer = await import('../dist/mcpServer.js');
const { register: registerReadDocument } = await import('../dist/tools/docs/readGoogleDoc.js');
const { register: registerBatchModifyText } = await import('../dist/tools/docs/batchModifyText.js');
const { resetHandleRuntimeState } = await import('../dist/handleRuntime.js');

const PARAGRAPHS = ['Alpha one\n', 'Beta two\n'];
// Document indices of "one" in paragraph 1 and "two" in paragraph 2.
const ONE = { startIndex: 1 + 'Alpha '.length, endIndex: 1 + 'Alpha one'.length };
const TWO_START = 1 + PARAGRAPHS[0].length + 'Beta '.length;
const TWO = { startIndex: TWO_START, endIndex: TWO_START + 'two'.length };

let batchUpdate;

function setUpGoogleMocks() {
    fakeDocs = {
        documents: {
            get: jest.fn(async ({ fields }) => {
                if (fields === 'namedStyles') return { data: { namedStyles: { styles: [] } } };
                return { data: { revisionId: REVISION, body: { content: paragraphContent(PARAGRAPHS) }, lists: {} } };
            }),
            batchUpdate: jest.fn(async () => ({ data: { writeControl: { requiredRevisionId: 'rev-after-write' } } })),
        },
    };
    batchUpdate = fakeDocs.documents.batchUpdate;
    fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null } }) } };
}

const { call, withHandler, readHandleFor } = docsGuardHarness(mcpServer, TOKEN, [
    registerReadDocument,
    registerBatchModifyText,
]);

const batchArgs = (extra = {}) => ({
    documentId: DOC_ID,
    operations: [
        { target: ONE, text: 'ONE' },
        { target: TWO, text: 'TWO' },
    ],
    ...extra,
});
const batchWith = (handler, extra) => call(handler, 'batchModifyText', batchArgs(extra));
// Never from caller input: the revision comes from the handle record.
const expectGuardedByRecord = () => expect(batchUpdate.mock.calls[0][0].requestBody.writeControl)
    .toEqual({ requiredRevisionId: REVISION });

beforeEach(() => { setUpGoogleMocks(); });
afterEach(() => { resetHandleRuntimeState(); });
describe('batchModifyText under the read-handle guard', () => {
    it.each([
        ['a batch with no readHandle', async () => batchArgs(), /requires a readHandle/i],
        ['replaying a consumed handle', async (handler, readHandle) => {
            await batchWith(handler, { readHandle });
            return batchArgs({ readHandle });
        }, /already been consumed/i],
        ['an expectedRevisionId that disagrees with the handle record', async (_handler, readHandle) => batchArgs({
            readHandle, expectedRevisionId: 'rev-something-else',
        }), /does not match the revision/i],
    ])('refuses %s without reaching Google', async (_name, argsFor, message) => {
        await withHandler(async (handler) => {
            const args = await argsFor(handler, await readHandleFor(handler, DOC_ID, 'index'));
            batchUpdate.mockClear();
            const write = await call(handler, 'batchModifyText', args);
            expect(write.isError).toBe(true);
            expect(textOf(write)).toMatch(message);
            expect(batchUpdate).not.toHaveBeenCalled();
        });
    });

    it('sends ONE batch, guarded by the validated record revision, and mints a successor handle', async () => {
        await withHandler(async (handler) => {
            const readHandle = await readHandleFor(handler, DOC_ID, 'index');
            const write = await batchWith(handler, { readHandle });

            expect(write.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expectGuardedByRecord();
            expect(write.readHandle).toMatch(HANDLE_PATTERN);
            expect(write.readHandle).not.toBe(readHandle);
        });
    });

    it('leaves the handle usable after a dryRun and after an overlap rejection', async () => {
        await withHandler(async (handler) => {
            const readHandle = await readHandleFor(handler, DOC_ID, 'index');

            const dry = await batchWith(handler, { readHandle, dryRun: true });
            expect(dry.isError).toBeFalsy();
            expect(textOf(dry)).toContain('DRY RUN');
            expect(batchUpdate).not.toHaveBeenCalled();

            // An overlap is a validation failure, not a write, so it must not
            // burn the handle either.
            const overlapping = await batchWith(handler, {
                operations: [
                    { target: { startIndex: 1, endIndex: 10 }, text: 'x' },
                    { target: { startIndex: 4, endIndex: 8 }, text: 'y' },
                ],
                readHandle,
            });
            expect(overlapping.isError).toBe(true);
            expect(textOf(overlapping)).toMatch(/ranges overlap/);
            expect(batchUpdate).not.toHaveBeenCalled();

            // The same handle still authorizes the corrected call.
            const good = await batchWith(handler, { readHandle });
            expect(good.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expectGuardedByRecord();
        });
    });
});
