// Fix 3: modifyText's early `return 'No operations to perform.'` (when
// {target, style: {}} parses but builds zero requests) used to exit without
// settling the mutation lease, leaving the v2 handle-runtime record stuck
// RESERVED. A subsequent mutation against the same handle was then rejected
// as an in-flight operation even though nothing was ever written. The fix
// calls `lease.abort()` before that early return, which releases the
// reservation without consuming the handle.
//
// Driving the real SDK v2 facade (dist/mcpServer.js) the same way
// tests/insertImageGuardBeforeUpload.test.js and
// tests/readHandleIntegration.test.js do, with only dist/clients.js mocked,
// is what makes the RESERVED-state bug observable: the legacy/stdio implicit
// read-tracker path has no such state to get stuck in.
import { describe, expect, it, jest, afterEach } from '@jest/globals';
import { docsClientMocks, textOf } from './fixtures/docsToolFixture.js';
import { docsGuardHarness, paragraphContent } from './fixtures/docsGuardFixture.js';

const TOKEN = 'modifytext-noop-token-aaaaaaaaaaaaaaaa';

let fakeDocs;

jest.unstable_mockModule('../dist/clients.js', () => docsClientMocks({
    getDocsClient: async () => fakeDocs,
}));

const mcpServer = await import('../dist/mcpServer.js');
const { register: registerReadDocument } = await import('../dist/tools/docs/readGoogleDoc.js');
const { register: registerModifyText } = await import('../dist/tools/docs/modifyText.js');
const { resetHandleRuntimeState } = await import('../dist/handleRuntime.js');

const DOC_ID = 'modifytext-noop-doc-1';
const REVISION = 'rev-read-1';

function setUpGoogleMocks() {
    const batchUpdate = jest.fn(async ({ requestBody }) => ({ data: { writeControl: requestBody.writeControl } }));
    const get = jest.fn(async () => ({ data: { revisionId: REVISION, body: { content: paragraphContent(['Hello world\n']) } } }));
    fakeDocs = { documents: { get, batchUpdate } };
    return { batchUpdate };
}

const { call, withHandler, readHandleFor } = docsGuardHarness(mcpServer, TOKEN, [registerReadDocument, registerModifyText]);

afterEach(() => {
    resetHandleRuntimeState();
});

describe('modifyText releases the lease on a zero-request no-op (#fix3)', () => {
    it('a call that produces zero requests leaves the SAME readHandle usable for a follow-up mutation', async () => {
        const { batchUpdate } = setUpGoogleMocks();
        await withHandler(async (handler) => {
            const readHandle = await readHandleFor(handler, DOC_ID);
            expect(readHandle).toBeTruthy();

            // target + style: {} parses (at least one of text/style/paragraphStyle
            // is present) but builds zero requests, since style has no set fields.
            const noOp = await call(handler, 'modifyText', {
                documentId: DOC_ID, target: { startIndex: 1, endIndex: 5 }, style: {}, readHandle,
            });
            expect(noOp.isError).toBeFalsy();
            expect(textOf(noOp)).toMatch(/No operations to perform/);
            expect(batchUpdate).not.toHaveBeenCalled();

            // The SAME handle, never consumed by a write, must still work.
            const followUp = await call(handler, 'modifyText', {
                documentId: DOC_ID, target: { insertionIndex: 1 }, text: 'inserted', readHandle,
            });
            expect(followUp.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
            expect(batchUpdate.mock.calls[0][0].requestBody.writeControl).toEqual({ requiredRevisionId: REVISION });
        });
    });
});
