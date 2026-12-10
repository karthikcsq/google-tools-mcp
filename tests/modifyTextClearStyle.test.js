// Issue #121: modifyText replacement text silently inherited the character
// style of the text it replaced. Replacing a one-line italic placeholder with a
// 2,500-character section made the entire section italic, and the result read
// "Successfully replaced text at range 2934-3110" with nothing to suggest it.
//
// Two fixes, both covered here:
//   * `clearStyle: true` makes inserted text land as plain body text.
//   * When clearStyle is not set, the result NAMES the non-default formatting
//     the new text inherited, so the mistake is visible without opening the doc.
//
// Driven through the real SDK v2 facade with only dist/clients.js mocked, the
// same way tests/modifyTextNoOpLeaseRelease.test.js does, so the guard, the
// handle runtime and the request builder all run for real.
import { describe, expect, it, jest, afterEach } from '@jest/globals';
import { docsClientMocks, textOf } from './fixtures/docsToolFixture.js';
import { docsGuardHarness, paragraphContent } from './fixtures/docsGuardFixture.js';

const TOKEN = 'modifytext-clearstyle-token-aaaaaaaa';

let fakeDocs;

jest.unstable_mockModule('../dist/clients.js', () => docsClientMocks({
    getDocsClient: async () => fakeDocs,
}));

const mcpServer = await import('../dist/mcpServer.js');
const { register: registerReadDocument } = await import('../dist/tools/docs/readGoogleDoc.js');
const { register: registerModifyText, buildModifyTextRequests } = await import('../dist/tools/docs/modifyText.js');
const { resetHandleRuntimeState } = await import('../dist/handleRuntime.js');

const DOC_ID = 'modifytext-clearstyle-doc-1';
const REVISION = 'rev-read-1';

// One italic placeholder paragraph, exactly the shape from the issue.
const PLACEHOLDER = 'Not drafted yet.\n';
const REPLACEMENT = 'A much longer drafted section that replaces the placeholder.';
const INSERTED = { startIndex: 1, endIndex: 1 + REPLACEMENT.length };
const CLEARED_FIELDS = 'bold,italic,underline,strikethrough,smallCaps,baselineOffset,link,' +
    'foregroundColor,backgroundColor,fontSize,weightedFontFamily';
// namedStyles has no NORMAL_TEXT color, so new text is painted explicit black.
const paintBlack = (range) => ({
    updateTextStyle: {
        range,
        textStyle: { foregroundColor: { color: { rgbColor: { red: 0, green: 0, blue: 1 / 255 } } } },
        fields: 'foregroundColor',
    },
});
const clearOver = (range) => ({ updateTextStyle: { range, textStyle: {}, fields: CLEARED_FIELDS } });

function setUpGoogleMocks(textStyle = { italic: true }) {
    const batchUpdate = jest.fn(async ({ requestBody }) => ({ data: { writeControl: requestBody.writeControl } }));
    const get = jest.fn(async () => ({
        data: { revisionId: REVISION, namedStyles: { styles: [] }, body: { content: paragraphContent([PLACEHOLDER], textStyle) } },
    }));
    fakeDocs = { documents: { get, batchUpdate } };
    return { batchUpdate };
}

const { call, withHandler, readHandleFor } = docsGuardHarness(mcpServer, TOKEN, [registerReadDocument, registerModifyText]);

/** Read the placeholder doc, then replace the whole placeholder paragraph. */
const replacePlaceholder = (args) => withHandler(async (handler) => call(handler, 'modifyText', {
    documentId: DOC_ID,
    target: { startIndex: 1, endIndex: 1 + PLACEHOLDER.length },
    readHandle: await readHandleFor(handler, DOC_ID),
    ...args,
}));

const replacementRequests = (...styleRequests) => [
    { deleteContentRange: { range: { startIndex: 1, endIndex: 1 + PLACEHOLDER.length } } },
    { insertText: { location: { index: 1 }, text: REPLACEMENT } },
    ...styleRequests,
];

afterEach(() => {
    resetHandleRuntimeState();
});

describe('modifyText — inherited character style (#121)', () => {
    it('names the formatting the replacement inherited instead of reporting a bare success', async () => {
        const { batchUpdate } = setUpGoogleMocks();
        const result = await replacePlaceholder({ text: REPLACEMENT });

        expect(result.isError).toBeFalsy();
        const output = textOf(result);
        expect(output).toMatch(/Successfully replaced text/);
        expect(output).toMatch(/inherited italic/);
        expect(output).toMatch(/clearStyle:true/);
        // Nothing was cleared: the caller did not ask for it. The whole batch is
        // delete, insert, default-color paint — no reset request.
        expect(batchUpdate).toHaveBeenCalledTimes(1);
        expect(batchUpdate.mock.calls[0][0].requestBody).toEqual({
            requests: replacementRequests(paintBlack(INSERTED)),
            writeControl: { requiredRevisionId: REVISION },
        });
    });

    it('clearStyle:true emits a reset over exactly the inserted range and says so', async () => {
        const { batchUpdate } = setUpGoogleMocks();
        const result = await replacePlaceholder({ text: REPLACEMENT, clearStyle: true });

        expect(result.isError).toBeFalsy();
        const output = textOf(result);
        expect(output).toMatch(/formatting was cleared/i);
        // With the inherit suppressed there is nothing to warn about.
        expect(output).not.toMatch(/inherited/);
        // The reset clears every character field (bold, italic, underline,
        // strikethrough, link, ...) over the inserted range, before the paint.
        expect(batchUpdate).toHaveBeenCalledTimes(1);
        expect(batchUpdate.mock.calls[0][0].requestBody).toEqual({
            requests: replacementRequests(clearOver(INSERTED), paintBlack(INSERTED)),
            writeControl: { requiredRevisionId: REVISION },
        });
    });

    it('says nothing about inheritance when the surrounding text is plain', async () => {
        setUpGoogleMocks(null);
        const result = await replacePlaceholder({ text: 'Plain replacement.' });
        expect(result.isError).toBeFalsy();
        expect(textOf(result)).toMatch(/Successfully replaced text/);
        expect(textOf(result)).not.toMatch(/inherited/);
    });
});

describe('buildModifyTextRequests — clearStyle ordering (#121)', () => {
    it.each([
        // [2] is the clear (empty payload), [3] paints the default color, [4]
        // applies the caller's bold, so both still win. Order is the whole contract.
        ['clears before the default color and before caller-supplied style',
            { startIndex: 5, endIndex: 10, text: 'Hello', defaultColor: { red: 0, green: 0, blue: 0 }, style: { bold: true } },
            [
                { deleteContentRange: { range: { startIndex: 5, endIndex: 10 } } },
                { insertText: { location: { index: 5 }, text: 'Hello' } },
                clearOver({ startIndex: 5, endIndex: 10 }),
                paintBlack({ startIndex: 5, endIndex: 10 }),
                { updateTextStyle: { range: { startIndex: 5, endIndex: 10 }, textStyle: { bold: true }, fields: 'bold' } },
            ]],
        ['emits no clear request when no text is inserted',
            { startIndex: 5, endIndex: 10, text: '' },
            [{ deleteContentRange: { range: { startIndex: 5, endIndex: 10 } } }]],
        ['clears the inserted range for a pure insertion too',
            { startIndex: 5, text: 'New text' },
            [{ insertText: { location: { index: 5 }, text: 'New text' } }, clearOver({ startIndex: 5, endIndex: 13 })]],
        ['carries tabId onto the clear request',
            { startIndex: 5, text: 'New text', tabId: 'tab-7' },
            [
                { insertText: { location: { index: 5, tabId: 'tab-7' }, text: 'New text' } },
                clearOver({ startIndex: 5, endIndex: 13, tabId: 'tab-7' }),
            ]],
    ])('%s', (_name, input, expected) => {
        expect(buildModifyTextRequests({ ...input, clearStyle: true })).toEqual(expected);
    });
});
