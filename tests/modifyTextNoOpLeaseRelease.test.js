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
import { docsClientMocks, docsToolFixture, textOf } from './fixtures/docsToolFixture.js';

const TOKEN = 'modifytext-noop-token-aaaaaaaaaaaaaaaa';

let fakeDocs;

jest.unstable_mockModule('../dist/clients.js', () => docsClientMocks({
    getDocsClient: async () => fakeDocs,
}));

const { createV2HttpHandler, prepareMcpServerFactory, MCP_PROTOCOL_VERSION } = await import('../dist/mcpServer.js');
const { register: registerReadDocument } = await import('../dist/tools/docs/readGoogleDoc.js');
const { register: registerModifyText } = await import('../dist/tools/docs/modifyText.js');
const { resetHandleRuntimeState } = await import('../dist/handleRuntime.js');

const DOC_ID = 'modifytext-noop-doc-1';
const REVISION = 'rev-read-1';

function docPayload(text = 'Hello world\n', revisionId = REVISION) {
    return {
        data: {
            revisionId,
            body: { content: [{ startIndex: 1, endIndex: text.length + 1, paragraph: { elements: [{ startIndex: 1, endIndex: text.length + 1, textRun: { content: text } }] } }] },
        },
    };
}

function setUpGoogleMocks() {
    const batchUpdate = jest.fn(async ({ requestBody }) => ({ data: { writeControl: requestBody.writeControl } }));
    fakeDocs = { documents: { get: jest.fn(async () => docPayload()), batchUpdate } };
    return { batchUpdate };
}

const { buildFactory, call } = docsToolFixture(prepareMcpServerFactory, MCP_PROTOCOL_VERSION, TOKEN, [
    registerReadDocument,
    registerModifyText,
]);

afterEach(() => {
    resetHandleRuntimeState();
});

describe('modifyText releases the lease on a zero-request no-op (#fix3)', () => {
    it('a call that produces zero requests leaves the SAME readHandle usable for a follow-up mutation', async () => {
        const { batchUpdate } = setUpGoogleMocks();
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            expect(read.readHandle).toBeTruthy();

            // target + style: {} parses (at least one of text/style/paragraphStyle
            // is present) but builds zero requests, since style has no set fields.
            const noOp = await call(handler, 'modifyText', {
                documentId: DOC_ID,
                target: { startIndex: 1, endIndex: 5 },
                style: {},
                readHandle: read.readHandle,
            });
            expect(noOp.isError).toBeFalsy();
            expect(textOf(noOp)).toMatch(/No operations to perform/);
            expect(batchUpdate).not.toHaveBeenCalled();

            // The SAME handle, never consumed by a write, must still work.
            const followUp = await call(handler, 'modifyText', {
                documentId: DOC_ID,
                target: { insertionIndex: 1 },
                text: 'inserted',
                readHandle: read.readHandle,
            });
            expect(followUp.isError).toBeFalsy();
            expect(batchUpdate).toHaveBeenCalledTimes(1);
        } finally { await handler.close(); }
    });
});
