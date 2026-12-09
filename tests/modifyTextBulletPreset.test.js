// Issue #120: modifyText could not create or remove bullets/numbered-list
// items, so a mid-document insert into a live document (the only safe editor
// for one a human has open) could never match a parallel bulleted/numbered
// section elsewhere in the same doc — the result read fine but visibly did
// not match, and the mismatch had to be explained after the fact.
//
// paragraphStyle.bulletPreset maps onto the Docs API's createParagraphBullets
// / deleteParagraphBullets requests, applied over the same range the text
// edit touches, so the insert and its list marker land in one call.
//
// Driven through the real SDK v2 facade with only dist/clients.js mocked,
// the same way tests/modifyTextClearStyle.test.js does, so the guard, the
// handle runtime, and the request builder all run for real.
import { describe, expect, it, jest, afterEach } from '@jest/globals';
import { docsClientMocks, docsToolFixture, textOf } from './fixtures/docsToolFixture.js';

const TOKEN = 'modifytext-bullet-token-aaaaaaaa';

let fakeDocs;

jest.unstable_mockModule('../dist/clients.js', () => docsClientMocks({
    getDocsClient: async () => fakeDocs,
}));

const { createV2HttpHandler, prepareMcpServerFactory, MCP_PROTOCOL_VERSION } = await import('../dist/mcpServer.js');
const { register: registerReadDocument } = await import('../dist/tools/docs/readGoogleDoc.js');
const { register: registerModifyText } = await import('../dist/tools/docs/modifyText.js');
const { resetHandleRuntimeState } = await import('../dist/handleRuntime.js');

const DOC_ID = 'modifytext-bullet-doc-1';
const REVISION = 'rev-read-1';

// "Version B" placeholder: a bare paragraph where "Version A" (built via
// createDocument) has real bullets, exactly the mismatch from the issue.
const PLACEHOLDER = 'placeholder line\n';

function docPayload() {
    return {
        data: {
            revisionId: REVISION,
            namedStyles: { styles: [] },
            body: {
                content: [{
                    startIndex: 1,
                    endIndex: 1 + PLACEHOLDER.length,
                    paragraph: {
                        elements: [{
                            startIndex: 1,
                            endIndex: 1 + PLACEHOLDER.length,
                            textRun: { content: PLACEHOLDER },
                        }],
                    },
                }],
            },
        },
    };
}

function setUpGoogleMocks() {
    const batchUpdate = jest.fn(async ({ requestBody }) => ({ data: { writeControl: requestBody.writeControl } }));
    const get = jest.fn(async () => docPayload());
    fakeDocs = { documents: { get, batchUpdate } };
    return { batchUpdate, get };
}

const { buildFactory, call } = docsToolFixture(prepareMcpServerFactory, MCP_PROTOCOL_VERSION, TOKEN, [
    registerReadDocument,
    registerModifyText,
]);

const requestsOf = (batchUpdate) => batchUpdate.mock.calls.flatMap(([{ requestBody }]) => requestBody.requests);

afterEach(() => {
    resetHandleRuntimeState();
});

describe('modifyText — bulletPreset list control (#120)', () => {
    it('turns a mid-document insert into a real bulleted list item', async () => {
        const { batchUpdate } = setUpGoogleMocks();
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const result = await call(handler, 'modifyText', {
                documentId: DOC_ID,
                target: { startIndex: 1, endIndex: 1 + PLACEHOLDER.length },
                text: 'Matches Version A\n',
                paragraphStyle: { bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE' },
                readHandle: read.readHandle,
            });
            expect(result.isError).toBeFalsy();
            const output = textOf(result);
            expect(output).toMatch(/Successfully replaced text/);
            expect(output).toMatch(/list formatting \(BULLET_DISC_CIRCLE_SQUARE\)/);

            const requests = requestsOf(batchUpdate);
            const bulletRequest = requests.find((r) => r.createParagraphBullets);
            expect(bulletRequest).toBeTruthy();
            expect(bulletRequest.createParagraphBullets.bulletPreset).toBe('BULLET_DISC_CIRCLE_SQUARE');
            expect(bulletRequest.createParagraphBullets.range).toEqual({
                startIndex: 1,
                endIndex: 1 + 'Matches Version A\n'.length,
            });
            // The bullet request lands AFTER the insert in the same batchUpdate.
            const insertIdx = requests.findIndex((r) => r.insertText);
            const bulletIdx = requests.findIndex((r) => r.createParagraphBullets);
            expect(insertIdx).toBeGreaterThanOrEqual(0);
            expect(bulletIdx).toBeGreaterThan(insertIdx);
        } finally { await handler.close(); }
    });

    it('turns a mid-document insert into a real numbered list item', async () => {
        const { batchUpdate } = setUpGoogleMocks();
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const result = await call(handler, 'modifyText', {
                documentId: DOC_ID,
                target: { startIndex: 1, endIndex: 1 + PLACEHOLDER.length },
                text: 'First numbered step\n',
                paragraphStyle: { bulletPreset: 'NUMBERED_DECIMAL_ALPHA_ROMAN' },
                readHandle: read.readHandle,
            });
            expect(result.isError).toBeFalsy();
            const bulletRequest = requestsOf(batchUpdate).find((r) => r.createParagraphBullets);
            expect(bulletRequest.createParagraphBullets.bulletPreset).toBe('NUMBERED_DECIMAL_ALPHA_ROMAN');
        } finally { await handler.close(); }
    });

    it('removes bullets from an existing list item with bulletPreset: null', async () => {
        const { batchUpdate } = setUpGoogleMocks();
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const result = await call(handler, 'modifyText', {
                documentId: DOC_ID,
                target: { startIndex: 1, endIndex: 1 + PLACEHOLDER.length },
                paragraphStyle: { bulletPreset: null },
                readHandle: read.readHandle,
            });
            expect(result.isError).toBeFalsy();
            const output = textOf(result);
            expect(output).toMatch(/removed list bullet/);
            const requests = requestsOf(batchUpdate);
            expect(requests).toContainEqual({
                deleteParagraphBullets: { range: { startIndex: 1, endIndex: 1 + PLACEHOLDER.length } },
            });
            expect(requests.some((r) => r.createParagraphBullets)).toBe(false);
        } finally { await handler.close(); }
    });

    it('rejects an unrecognized bulletPreset value', async () => {
        setUpGoogleMocks();
        const factory = await buildFactory();
        const handler = createV2HttpHandler(factory, { auth: { token: TOKEN } });
        try {
            const read = await call(handler, 'readDocument', { documentId: DOC_ID, format: 'markdown' });
            const result = await call(handler, 'modifyText', {
                documentId: DOC_ID,
                target: { startIndex: 1, endIndex: 1 + PLACEHOLDER.length },
                text: 'x\n',
                paragraphStyle: { bulletPreset: 'NOT_A_REAL_PRESET' },
                readHandle: read.readHandle,
            });
            expect(result.isError).toBeTruthy();
        } finally { await handler.close(); }
    });
});
