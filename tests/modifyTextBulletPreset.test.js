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
import { docsClientMocks, textOf } from './fixtures/docsToolFixture.js';
import { docsGuardHarness, paragraphContent } from './fixtures/docsGuardFixture.js';

const TOKEN = 'modifytext-bullet-token-aaaaaaaa';

let fakeDocs;

jest.unstable_mockModule('../dist/clients.js', () => docsClientMocks({
    getDocsClient: async () => fakeDocs,
}));

const mcpServer = await import('../dist/mcpServer.js');
const { register: registerReadDocument } = await import('../dist/tools/docs/readGoogleDoc.js');
const { register: registerModifyText } = await import('../dist/tools/docs/modifyText.js');
const { resetHandleRuntimeState } = await import('../dist/handleRuntime.js');

const DOC_ID = 'modifytext-bullet-doc-1';
const REVISION = 'rev-read-1';

// "Version B" placeholder: a bare paragraph where "Version A" (built via
// createDocument) has real bullets, exactly the mismatch from the issue.
const PLACEHOLDER = 'placeholder line\n';
const PLACEHOLDER_RANGE = { startIndex: 1, endIndex: 1 + PLACEHOLDER.length };

function setUpGoogleMocks() {
    const batchUpdate = jest.fn(async ({ requestBody }) => ({ data: { writeControl: requestBody.writeControl } }));
    const get = jest.fn(async () => ({
        data: { revisionId: REVISION, namedStyles: { styles: [] }, body: { content: paragraphContent([PLACEHOLDER]) } },
    }));
    fakeDocs = { documents: { get, batchUpdate } };
    return { batchUpdate };
}

const { call, withHandler, readHandleFor } = docsGuardHarness(mcpServer, TOKEN, [registerReadDocument, registerModifyText]);

/** Read the placeholder doc, then modifyText over the whole placeholder paragraph. */
const modifyPlaceholder = (args) => withHandler(async (handler) => call(handler, 'modifyText', {
    documentId: DOC_ID,
    target: PLACEHOLDER_RANGE,
    readHandle: await readHandleFor(handler, DOC_ID),
    ...args,
}));

afterEach(() => {
    resetHandleRuntimeState();
});

describe('modifyText — bulletPreset list control (#120)', () => {
    // The bullet request lands AFTER the insert (and its default-colour paint)
    // in the same guarded batchUpdate, over exactly the inserted range.
    it.each([
        ['bulleted', 'Matches Version A\n', 'BULLET_DISC_CIRCLE_SQUARE'],
        ['numbered', 'First numbered step\n', 'NUMBERED_DECIMAL_ALPHA_ROMAN'],
    ])('turns a mid-document insert into a real %s list item', async (_kind, text, bulletPreset) => {
        const { batchUpdate } = setUpGoogleMocks();
        const result = await modifyPlaceholder({ text, paragraphStyle: { bulletPreset } });

        expect(result.isError).toBeFalsy();
        const output = textOf(result);
        expect(output).toMatch(/Successfully replaced text/);
        expect(output).toContain(`list formatting (${bulletPreset})`);

        const inserted = { startIndex: 1, endIndex: 1 + text.length };
        expect(batchUpdate).toHaveBeenCalledTimes(1);
        expect(batchUpdate.mock.calls[0][0].requestBody).toEqual({
            requests: [
                { deleteContentRange: { range: PLACEHOLDER_RANGE } },
                { insertText: { location: { index: 1 }, text } },
                {
                    updateTextStyle: {
                        range: inserted,
                        textStyle: { foregroundColor: { color: { rgbColor: { red: 0, green: 0, blue: 1 / 255 } } } },
                        fields: 'foregroundColor',
                    },
                },
                { createParagraphBullets: { range: inserted, bulletPreset } },
            ],
            writeControl: { requiredRevisionId: REVISION },
        });
    });

    it('removes bullets from an existing list item with bulletPreset: null', async () => {
        const { batchUpdate } = setUpGoogleMocks();
        const result = await modifyPlaceholder({ paragraphStyle: { bulletPreset: null } });

        expect(result.isError).toBeFalsy();
        expect(textOf(result)).toMatch(/removed list bullet/);
        expect(batchUpdate).toHaveBeenCalledTimes(1);
        expect(batchUpdate.mock.calls[0][0].requestBody).toEqual({
            requests: [{ deleteParagraphBullets: { range: PLACEHOLDER_RANGE } }],
            writeControl: { requiredRevisionId: REVISION },
        });
    });

    it('rejects an unrecognized bulletPreset value', async () => {
        const { batchUpdate } = setUpGoogleMocks();
        const result = await modifyPlaceholder({ text: 'x\n', paragraphStyle: { bulletPreset: 'NOT_A_REAL_PRESET' } });
        expect(result.isError).toBeTruthy();
        expect(result.content[0].text).toMatch(/bulletPreset|NOT_A_REAL_PRESET/);
        expect(batchUpdate).not.toHaveBeenCalled();
    });
});
