// End-to-end coverage for issue #14 (explicit default text color on inserted
// text) across every insertion path that emits its own batchUpdate requests,
// per https://github.com/karthikcsq/google-tools-mcp/blob/bc0816f/docs/plans/issue-14-explicit-font-color.md.
//
// These tests run the tools against a mocked client and inspect the emitted requests.
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

let fakeDocs;
let fakeDrive;
jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
    getSheetsClient: async () => { throw new Error('not used'); },
    getCalendarClient: async () => { throw new Error('not used'); },
    getScriptClient: async () => { throw new Error('not used'); },
}));

const { trackRead } = await import('../dist/readTracker.js');
const { register: registerModifyText } = await import('../dist/tools/docs/modifyText.js');
const { register: registerAppendText } = await import('../dist/tools/docs/appendToGoogleDoc.js');
const { register: registerFindAndReplace } = await import('../dist/tools/docs/findAndReplace.js');
const { register: registerInsertTableWithData } = await import('../dist/tools/docs/insertTableWithData.js');
const { register: registerCreateDocument } = await import('../dist/tools/drive/createDocument.js');
const { register: registerCreateFromTemplate } = await import('../dist/tools/drive/createFromTemplate.js');
const { insertMarkdown } = await import('../dist/markdown-transformer/index.js');

const noopLog = { info() {}, error() {}, warn() {}, debug() {} };
const DEFAULT_RGB = { red: 0.1, green: 0.2, blue: 0.3 };
const EXPLICIT_BLACK = { red: 0, green: 0, blue: 1 / 255 };
const normalText = (color) => [{ namedStyleType: 'NORMAL_TEXT', textStyle: color ? { foregroundColor: { color } } : {} }];
const rgbStyles = normalText({ rgbColor: DEFAULT_RGB });
const themeStyles = normalText({ themeColor: 'TEXT1' });
const requestsOf = (batchUpdate) => batchUpdate.mock.calls.flatMap(([{ requestBody }]) => requestBody.requests);
const colorsIn = (batchUpdate) => requestsOf(batchUpdate)
    .filter((request) => request.updateTextStyle?.fields === 'foregroundColor')
    .map((request) => request.updateTextStyle);

function setUpDocs({
    styles = rgbStyles,
    document = {},
    styleError,
    update = async ({ requestBody }) => ({ data: { writeControl: requestBody.writeControl, requests: requestBody.requests } }),
} = {}) {
    const get = jest.fn(async ({ fields } = {}) => {
        if (fields !== 'namedStyles') return { data: document };
        if (styleError) throw styleError;
        return { data: { namedStyles: { styles } } };
    });
    const batchUpdate = jest.fn(update);
    fakeDocs = { documents: { get, batchUpdate } };
    return { get, batchUpdate };
}

function execute(register, args, log = noopLog) {
    let tool;
    register({ addTool(definition) { tool = definition; } });
    return tool.execute(args, { log });
}

let nextDocument = 0;
function trackedDoc() {
    const documentId = 'text-color-' + ++nextDocument;
    trackRead(documentId, null, null, 'rev-read');
    return documentId;
}

beforeEach(() => {
    fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null } }) } };
});

describe('modifyText default foreground color (#14)', () => {
    it.each([
        ['insert', { insertionIndex: 5 }, 'hello'],
        ['replace', { startIndex: 5, endIndex: 8 }, 'longer replacement'],
    ])('paints the newly added text for %s', async (_name, target, text) => {
        const { batchUpdate } = setUpDocs();
        await execute(registerModifyText, { documentId: trackedDoc(), target, text });

        const colors = colorsIn(batchUpdate);
        expect(colors).toHaveLength(1);
        expect(colors[0].range).toEqual({ startIndex: 5, endIndex: 5 + text.length });
        expect(colors[0].textStyle.foregroundColor.color.rgbColor).toEqual(DEFAULT_RGB);
    });

    it('applies the caller’s foreground color after the default paint', async () => {
        const { batchUpdate } = setUpDocs();
        await execute(registerModifyText, {
            documentId: trackedDoc(), target: { insertionIndex: 5 }, text: 'hi', style: { foregroundColor: '#ff0000' },
        });

        const colors = colorsIn(batchUpdate);
        expect(colors.length).toBeGreaterThanOrEqual(1);
        expect(colors.at(-1).textStyle.foregroundColor.color.rgbColor).toEqual({ red: 1, green: 0, blue: 0 });
    });

    it('uses explicit black for a theme-based NORMAL_TEXT default', async () => {
        const { batchUpdate } = setUpDocs({ styles: themeStyles });
        const result = await execute(registerModifyText, {
            documentId: trackedDoc(), target: { insertionIndex: 5 }, text: 'hi',
        });

        expect(result).toMatch(/Successfully/);
        expect(colorsIn(batchUpdate)[0].textStyle.foregroundColor.color).toEqual({ rgbColor: EXPLICIT_BLACK });
    });

    it('does not set the default color for a style-only call', async () => {
        const { batchUpdate } = setUpDocs();
        await execute(registerModifyText, {
            documentId: trackedDoc(), target: { startIndex: 1, endIndex: 10 }, style: { bold: true },
        });
        expect(requestsOf(batchUpdate)).toContainEqual({
            updateTextStyle: { range: { startIndex: 1, endIndex: 10 }, textStyle: { bold: true }, fields: 'bold' },
        });
        expect(colorsIn(batchUpdate)).toHaveLength(0);
    });

    it('logs a warning and inserts without a color request when named styles cannot be fetched', async () => {
        const warn = jest.fn();
        const { batchUpdate } = setUpDocs({ styleError: new Error('boom') });
        const result = await execute(registerModifyText, {
            documentId: trackedDoc(), target: { insertionIndex: 1 }, text: 'hi',
        }, { ...noopLog, warn });

        expect(result).toMatch(/Successfully/);
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not fetch document default text color/i), expect.any(String));
        expect(requestsOf(batchUpdate)).toContainEqual({ insertText: { location: { index: 1 }, text: 'hi' } });
        expect(colorsIn(batchUpdate)).toHaveLength(0);
    });
});

it.each([
    ['implicit black', normalText(), '# Title\n\nParagraph\n\n- Bullet'],
    ['empty RGB', normalText({ rgbColor: {} }), 'Font Color Probe'],
    ['no NORMAL_TEXT', [], 'Font Color Probe'],
])('markdown insertion supplies explicit black for %s', async (name, styles, markdown) => {
    const { batchUpdate } = setUpDocs({ styles });
    await insertMarkdown(fakeDocs, 'markdown-color-' + name.replaceAll(' ', '-'), markdown);

    const colors = colorsIn(batchUpdate);
    expect(colors).toHaveLength(1);
    expect(colors[0].textStyle.foregroundColor.color).toEqual({ rgbColor: EXPLICIT_BLACK });
});

it.each([
    ['RGB default', rgbStyles, DEFAULT_RGB],
    ['theme default', themeStyles, EXPLICIT_BLACK],
])('appendText paints the appended text with the %s', async (_name, styles, rgbColor) => {
    const { batchUpdate } = setUpDocs({ styles, document: { body: { content: [{ endIndex: 10 }] } } });
    await execute(registerAppendText, { documentId: trackedDoc(), text: 'hello' });

    const colors = colorsIn(batchUpdate);
    expect(colors).toHaveLength(1);
    expect(colors[0].textStyle.foregroundColor.color).toEqual({ rgbColor });
});

it('insertTableWithData colors the three populated cells and skips the empty cell', async () => {
    const { batchUpdate } = setUpDocs();
    await execute(registerInsertTableWithData, {
        documentId: trackedDoc(), data: [['a', ''], ['c', 'd']], index: 1,
    });
    expect(colorsIn(batchUpdate)).toHaveLength(3);
});

describe('createDocument raw initial content', () => {
    const initialContent = 'raw text';

    async function createRaw(documentId, update) {
        const { batchUpdate } = setUpDocs({ update });
        fakeDrive = { files: { create: async () => ({ data: { id: documentId, name: 'Test Doc', webViewLink: 'https://example.com' } }) } };
        const result = await execute(registerCreateDocument, { title: 'Test Doc', initialContent, contentFormat: 'raw' });
        return { batchUpdate, body: JSON.parse(result) };
    }

    it('paints the raw-inserted range in a separate batch', async () => {
        const { batchUpdate, body } = await createRaw('doc-1');

        expect(batchUpdate).toHaveBeenCalledTimes(2);
        const [[insertBatch], [paintBatch]] = batchUpdate.mock.calls;
        expect(insertBatch.requestBody.requests).toEqual([
            { insertText: { location: { index: 1 }, text: initialContent } },
        ]);
        expect(paintBatch.requestBody.requests).toEqual([{
            updateTextStyle: {
                range: { startIndex: 1, endIndex: 1 + initialContent.length },
                fields: 'foregroundColor',
                textStyle: { foregroundColor: { color: { rgbColor: DEFAULT_RGB } } },
            },
        }]);
        expect(body.warnings).toBeUndefined();
    });

    it('returns the created document with a warning if the color batch fails', async () => {
        const { body } = await createRaw('doc-2', async ({ requestBody }) => {
            if (requestBody.requests[0]?.updateTextStyle) throw new Error('color update failed');
            return { data: { requests: requestBody.requests } };
        });

        expect(body.id).toBe('doc-2');
        expect(body.warnings.join(' ')).toMatch(/default text color/i);
    });
});

it('findAndReplace emits only replaceAllText and skips the color lookup', async () => {
    const { get, batchUpdate } = setUpDocs({
        update: async ({ requestBody }) => ({
            data: { writeControl: requestBody.writeControl, replies: [{ replaceAllText: { occurrencesChanged: 1 } }] },
        }),
    });
    await execute(registerFindAndReplace, { documentId: trackedDoc(), findText: 'foo', replaceText: 'bar' });

    expect(batchUpdate).toHaveBeenCalledTimes(1);
    expect(requestsOf(batchUpdate)).toEqual([expect.objectContaining({ replaceAllText: expect.any(Object) })]);
    expect(get.mock.calls.some(([args]) => args?.fields === 'namedStyles')).toBe(false);
});

it('createDocumentFromTemplate emits only replaceAllText and skips the color lookup', async () => {
    const { get, batchUpdate } = setUpDocs();
    fakeDrive = { files: { copy: async () => ({ data: { id: 'copy-1', name: 'Copy', webViewLink: 'https://example.com' } }) } };
    await execute(registerCreateFromTemplate, {
        templateId: 'template-1', newTitle: 'Copy', replacements: { '{{NAME}}': 'Alice' },
    });

    expect(batchUpdate).toHaveBeenCalledTimes(1);
    expect(requestsOf(batchUpdate)).toEqual([{
        replaceAllText: { containsText: { text: '{{NAME}}', matchCase: false }, replaceText: 'Alice' },
    }]);
    expect(get.mock.calls.some(([args]) => args?.fields === 'namedStyles')).toBe(false);
});
