// Issue #108 end-to-end: the conflict guard is range-precise and explains
// itself. Driven through the REAL SDK v2 facade over real wire requests with
// only dist/clients.js mocked, exactly like
// tests/batchModifyTextHandleIntegration.test.js.
//
// The scenario every case shares: a caller reads the document (minting a read
// handle bound to revision A), a collaborator then changes the document
// (revision B), and the caller's write arrives afterwards. Before #108 the
// answer was always "conflict". These cases pin what the answer is now, per
// target kind and per kind of change.
import { describe, expect, it, jest, beforeEach, afterEach } from '@jest/globals';
import { docsClientMocks, docsToolFixture, textOf } from './fixtures/docsToolFixture.js';

const TOKEN = 'conflict-precision-token-cccccccccccc';
const DOC_ID = 'precision-doc';

let fakeDocs;
let fakeDrive;
jest.unstable_mockModule('../dist/clients.js', () => docsClientMocks({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
}));

const { createV2HttpHandler, prepareMcpServerFactory, MCP_PROTOCOL_VERSION } = await import('../dist/mcpServer.js');
const { register: registerReadDocument } = await import('../dist/tools/docs/readGoogleDoc.js');
const { register: registerModifyText } = await import('../dist/tools/docs/modifyText.js');
const { register: registerBatchModifyText } = await import('../dist/tools/docs/batchModifyText.js');
const { register: registerDeleteRange } = await import('../dist/tools/docs/deleteRange.js');
const { register: registerFindAndReplace } = await import('../dist/tools/docs/findAndReplace.js');
const { resetHandleRuntimeState } = await import('../dist/handleRuntime.js');

// --- the mutable document ---------------------------------------------------

const INITIAL = ['Alpha one\n', 'Beta two\n', 'Gamma three\n'];
// Indices in the document as READ: "Beta two" is the second paragraph.
const READ_BETA_START = 1 + INITIAL[0].length;
const READ_TWO = { startIndex: READ_BETA_START + 'Beta '.length, endIndex: READ_BETA_START + 'Beta two'.length };
const READ_ONE = { startIndex: 1 + 'Alpha '.length, endIndex: 1 + 'Alpha one'.length };

let paragraphs;
let extraElements;
let revision;
let batchUpdate;

function bodyContent() {
    const content = [];
    let index = 1;
    for (const text of paragraphs) {
        content.push({
            startIndex: index,
            endIndex: index + text.length,
            paragraph: { elements: [{ startIndex: index, endIndex: index + text.length, textRun: { content: text } }] },
        });
        index += text.length;
    }
    for (const make of extraElements) {
        content.push(make(index));
        index += 20;
    }
    return content;
}

function setUpGoogleMocks() {
    paragraphs = [...INITIAL];
    extraElements = [];
    revision = 'rev-A';
    fakeDocs = {
        documents: {
            get: jest.fn(async ({ fields }) => {
                if (fields === 'namedStyles') return { data: { namedStyles: { styles: [] } } };
                if (fields === 'revisionId') return { data: { revisionId: revision } };
                // A format='text' read really does fetch a mask with no
                // startIndex/endIndex anywhere, and the guard's ability to
                // classify later depends on that difference, so the fake honors
                // it instead of always returning the full shape.
                if (typeof fields === 'string' && fields.includes('textRun(content)') && !fields.includes('startIndex')) {
                    return {
                        data: {
                            revisionId: revision,
                            body: { content: bodyContent().map((element) => (element.paragraph
                                ? { paragraph: { elements: element.paragraph.elements.map((pe) => ({ textRun: pe.textRun })) } }
                                : element)) },
                        },
                    };
                }
                return { data: { revisionId: revision, body: { content: bodyContent() }, lists: {} } };
            }),
            batchUpdate: jest.fn(async () => ({ data: { writeControl: { requiredRevisionId: 'rev-after-write' } } })),
        },
    };
    batchUpdate = fakeDocs.documents.batchUpdate;
    fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null } }) } };
}

/** What a collaborator did between the caller's read and the caller's write. */
const collaborator = {
    insertsParagraphAbove() { paragraphs = ['Zero inserted\n', ...paragraphs]; revision = 'rev-B'; },
    appendsParagraphBelow() { paragraphs = [...paragraphs, 'Delta four\n']; revision = 'rev-B'; },
    rewritesTargetLine() { paragraphs[1] = 'Beta two plus more\n'; revision = 'rev-B'; },
    rewritesFirstLine() { paragraphs[0] = 'Alpha one edited\n'; revision = 'rev-B'; },
    addsTable() {
        extraElements = [(start) => ({
            startIndex: start,
            endIndex: start + 20,
            table: {
                rows: 1,
                columns: 1,
                tableRows: [{
                    tableCells: [{
                        startIndex: start + 1,
                        endIndex: start + 19,
                        content: [{
                            startIndex: start + 2,
                            endIndex: start + 8,
                            paragraph: { elements: [{ startIndex: start + 2, endIndex: start + 8, textRun: { content: 'cell\n' } }] },
                        }],
                    }],
                }],
            },
        })];
        revision = 'rev-B';
    },
    removesTargetText() { paragraphs[1] = 'Beta gone\n'; revision = 'rev-B'; },
    changesSomethingInvisible() { revision = 'rev-B'; },
};

// --- transport --------------------------------------------------------------

const { buildFactory, call } = docsToolFixture(prepareMcpServerFactory, MCP_PROTOCOL_VERSION, TOKEN, [
    registerReadDocument,
    registerModifyText,
    registerBatchModifyText,
    registerDeleteRange,
    registerFindAndReplace,
]);

const writeControlOf = (index = 0) => batchUpdate.mock.calls[index][0].requestBody.writeControl;
const requestsOf = (index = 0) => batchUpdate.mock.calls[index][0].requestBody.requests;

let handler;

/** Read the document, run `change`, and return the handle the read minted. */
async function readThen(change, format = 'index') {
    const read = await call(handler, 'readDocument', { documentId: DOC_ID, format });
    expect(read.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
    if (change) change();
    batchUpdate.mockClear();
    return read.readHandle;
}

/** readThen, then send `tool` with that handle. */
async function writeAfter(change, tool, args) {
    const readHandle = await readThen(change);
    return { readHandle, write: await call(handler, tool, { documentId: DOC_ID, ...args, readHandle }) };
}

beforeEach(async () => {
    setUpGoogleMocks();
    handler = createV2HttpHandler(await buildFactory(), { auth: { token: TOKEN } });
});
afterEach(async () => {
    await handler.close();
    resetHandleRuntimeState();
});
// --- the permitted paths ----------------------------------------------------

describe('a change that cannot have affected the target', () => {
    it('permits a re-resolved textToFind write after an insertion shifted its indices', async () => {
        const { readHandle, write } = await writeAfter(collaborator.insertsParagraphAbove, 'modifyText', {
            target: { textToFind: 'two' }, text: 'TWO',
        });

        expect(write.isError).toBeFalsy();
        expect(batchUpdate).toHaveBeenCalledTimes(1);
        // The write landed at the CORRECTED position: "two" moved down by
        // the length of the paragraph the collaborator inserted above it.
        const shift = 'Zero inserted\n'.length;
        const requests = requestsOf();
        expect(requests[0].deleteContentRange.range).toEqual({
            startIndex: READ_TWO.startIndex + shift,
            endIndex: READ_TWO.endIndex + shift,
        });
        expect(requests[1].insertText.location.index).toBe(READ_TWO.startIndex + shift);
        // ...and the guard re-armed onto the revision it classified, never
        // the stale revision the handle was issued for.
        expect(writeControlOf()).toEqual({ requiredRevisionId: 'rev-B' });
        // The successor handle is minted as part of the same completion.
        expect(write.readHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(write.readHandle).not.toBe(readHandle);
    });

    it('permits an explicit range when the change landed strictly after it', async () => {
        const { readHandle, write } = await writeAfter(collaborator.appendsParagraphBelow, 'modifyText', {
            target: READ_ONE, text: 'ONE',
        });

        expect(write.isError).toBeFalsy();
        expect(requestsOf()[0].deleteContentRange.range).toEqual(READ_ONE);
        expect(writeControlOf()).toEqual({ requiredRevisionId: 'rev-B' });
        expect(write.readHandle).not.toBe(readHandle);
    });

    it('sends the handle revision, not a re-armed one, when nothing changed at all', async () => {
        const { write } = await writeAfter(null, 'modifyText', { target: READ_ONE, text: 'ONE' });
        expect(write.isError).toBeFalsy();
        expect(writeControlOf()).toEqual({ requiredRevisionId: 'rev-A' });
    });
});

// --- the refused paths ------------------------------------------------------

describe('a change that could have affected the target', () => {
    it.each([
        ['an explicit range when the change landed before it, however far away',
            collaborator.insertsParagraphAbove, { target: READ_TWO, text: 'TWO' },
            [/changed BEFORE the indices you asked to edit/, /"Zero inserted" was inserted/, /rev-A/, /rev-B/,
                /no anchor to re-resolve/, /format='index'/]],
        ['a semantic target whose own text the change rewrote',
            collaborator.rewritesTargetLine, { target: { textToFind: 'Beta two' }, text: 'REPLACED' },
            [/changed inside the range you asked to edit/, /silently overwrite/, /END DIFF/]],
        // modifyText's own resolution fails first here, which is the same
        // outcome by a shorter route; either way nothing is written.
        ['when a semantic anchor no longer resolves',
            collaborator.removesTargetText, { target: { textToFind: 'Beta two' }, text: 'REPLACED' },
            [/Could not find|can no longer be located/i]],
        ['every target when the structure changed',
            collaborator.addsTable, { target: { textToFind: 'two' }, text: 'TWO' },
            [/structure changed/, /number of table elements changed \(0 → 1\)/]],
        ['when the revision moved but the change is invisible to the guard',
            collaborator.changesSomethingInvisible, { target: { textToFind: 'two' }, text: 'TWO' },
            [/cannot classify/, /formatting, styles, comments or suggestions/]],
    ])('refuses %s', async (_name, change, args, patterns) => {
        const { write } = await writeAfter(change, 'modifyText', args);

        expect(write.isError).toBe(true);
        expect(patterns.length).toBeGreaterThan(0);
        for (const pattern of patterns) expect(textOf(write)).toMatch(pattern);
        expect(batchUpdate).not.toHaveBeenCalled();
    });

    it('leaves the read handle usable after a refusal, so the corrected retry works', async () => {
        const { readHandle, write: refused } = await writeAfter(collaborator.insertsParagraphAbove, 'modifyText', {
            target: READ_TWO, text: 'TWO',
        });
        expect(refused.isError).toBe(true);

        // Same handle, semantic target: the guard can prove this one safe.
        const retry = await call(handler, 'modifyText', {
            documentId: DOC_ID, target: { textToFind: 'two' }, text: 'TWO', readHandle,
        });
        expect(retry.isError).toBeFalsy();
        expect(batchUpdate).toHaveBeenCalledTimes(1);
    });
});

// --- the other consumers ----------------------------------------------------

describe('the interface reaches every range-scoped Docs writer', () => {
    it('batchModifyText re-resolves its whole batch against one snapshot and re-arms once', async () => {
        const { write } = await writeAfter(collaborator.insertsParagraphAbove, 'batchModifyText', {
            operations: [
                { target: { textToFind: 'one' }, text: 'ONE', label: 'first' },
                { target: { textToFind: 'three' }, text: 'THREE', label: 'second' },
            ],
        });

        expect(write.isError).toBeFalsy();
        expect(batchUpdate).toHaveBeenCalledTimes(1);
        expect(writeControlOf()).toEqual({ requiredRevisionId: 'rev-B' });
        const shift = 'Zero inserted\n'.length;
        const deletes = requestsOf().filter((request) => request.deleteContentRange);
        expect(deletes.map((request) => request.deleteContentRange.range.startIndex).sort((a, b) => a - b))
            .toEqual([READ_ONE.startIndex + shift, 1 + shift + INITIAL[0].length + INITIAL[1].length + 'Gamma '.length]);
    });

    it('batchModifyText refuses the whole batch when ONE operation cannot be cleared', async () => {
        const { write } = await writeAfter(collaborator.rewritesFirstLine, 'batchModifyText', {
            operations: [
                // Safe on its own: a semantic target far from the change.
                { target: { textToFind: 'three' }, text: 'THREE', label: 'safe' },
                // Explicit indices in the line the collaborator rewrote.
                { target: READ_ONE, text: 'ONE', label: 'unsafe' },
            ],
        });

        expect(write.isError).toBe(true);
        expect(textOf(write)).toMatch(/operation 2 \("unsafe"\)/);
        expect(batchUpdate).not.toHaveBeenCalled();
    });

    it('deleteRange permits a change strictly after its range', async () => {
        const { write } = await writeAfter(collaborator.appendsParagraphBelow, 'deleteRange', { ...READ_ONE });
        expect(write.isError).toBeFalsy();
        expect(writeControlOf()).toEqual({ requiredRevisionId: 'rev-B' });
    });

    it('deleteRange refuses a change before its range', async () => {
        const { write } = await writeAfter(collaborator.insertsParagraphAbove, 'deleteRange', { ...READ_TWO });
        expect(write.isError).toBe(true);
        expect(textOf(write)).toMatch(/changed BEFORE the indices/);
        expect(textOf(write)).toMatch(/deleteRange/);
        expect(batchUpdate).not.toHaveBeenCalled();
    });

    it('leaves findAndReplace document-scoped: no classification, no re-arm', async () => {
        // A document-wide replace can affect any number of ranges, so there is
        // no single target to be precise about. It keeps the pre-#108 contract:
        // the write goes out pinned to the revision the READ saw, and Google
        // rejects it if the document moved.
        const { write } = await writeAfter(collaborator.insertsParagraphAbove, 'findAndReplace', {
            findText: 'two', replaceText: 'TWO',
        });
        expect(write.isError).toBeFalsy();
        expect(writeControlOf()).toEqual({ requiredRevisionId: 'rev-A' });
    });

    it('refuses when the read that minted the handle captured no indexed text', async () => {
        // A format='text' read fetches a field mask with no indices, so there
        // is nothing to compare the current document against. Conservative
        // default: refuse, and name the read that would work.
        const readHandle = await readThen(collaborator.appendsParagraphBelow, 'text');

        const write = await call(handler, 'modifyText', { documentId: DOC_ID, target: READ_ONE, text: 'ONE', readHandle });

        expect(write.isError).toBe(true);
        const message = textOf(write);
        expect(message).toMatch(/cannot classify/);
        expect(message).toMatch(/did not capture indexed document text/);
        expect(message).toMatch(/format='index'/);
        expect(batchUpdate).not.toHaveBeenCalled();
    });

    it('deleteRange spends only a revision probe when the document did not move', async () => {
        const readHandle = await readThen(null);
        fakeDocs.documents.get.mockClear();
        const write = await call(handler, 'deleteRange', { documentId: DOC_ID, ...READ_ONE, readHandle });
        expect(write.isError).toBeFalsy();
        // One cheap `fields: 'revisionId'` probe, and no full document fetch.
        const masks = fakeDocs.documents.get.mock.calls.map(([params]) => params.fields);
        expect(masks).toEqual(['revisionId']);
        expect(writeControlOf()).toEqual({ requiredRevisionId: 'rev-A' });
    });
});
