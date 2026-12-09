import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs/promises';
import { getWorkspacePath } from '../dist/workspace.js';

const documentsGet = jest.fn();
let driveModifiedTime;

jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => ({ documents: { get: documentsGet } }),
    getDriveClient: async () => ({
        files: { get: async () => ({ data: { modifiedTime: driveModifiedTime } }) },
    }),
}));

const { register } = await import('../dist/tools/docs/readGoogleDoc.js');
const { getLastReadContent, guardMutation } = await import('../dist/readTracker.js');
const { docsJsonToMarkdown } = await import('../dist/markdown-transformer/index.js');

const log = { info() {}, error() {}, warn() {}, debug() {} };
let tool;
register({ addTool(definition) { tool = definition; } });

beforeEach(() => {
    driveModifiedTime = null;
    documentsGet.mockReset();
});

const docWithBody = (content) => ({ data: { body: { content } } });
const paragraph = (elements, properties) => ({ paragraph: { elements, ...properties } });
const textRun = (content, textStyle) => ({ textRun: { content, textStyle } });
const paraDoc = (text) => docWithBody([paragraph([textRun(text + '\n')])]);
const red = { foregroundColor: { color: { rgbColor: { red: 1, green: 0, blue: 0 } } } };
const coloredDoc = () => docWithBody([paragraph([textRun('Colored text\n', red)])]);
const displayPath = (file) => file.replace(/\\/g, '/');
const readFile = (file) => fs.readFile(file, 'utf8');

function read(documentId, args = {}) {
    return tool.execute({ documentId, format: 'markdown', diffFromLastRead: false, ...args }, { log });
}

function tabDoc(tabId, content, lists) {
    return {
        data: {
            tabs: [{
                tabProperties: { tabId, title: tabId },
                documentTab: { body: { content }, lists },
            }],
        },
    };
}

describe('readDocument local workspace and fidelity warnings', () => {
    it('allows a title-only modifiedTime change after a text read with structured body content (#108)', async () => {
        const documentId = 'read-title-change';
        const fullDoc = {
            data: {
                body: {
                    content: [
                        {
                            paragraph: {
                                paragraphStyle: { namedStyleType: 'HEADING_1' },
                                elements: [{ textRun: { content: 'Run of show\n' } }],
                            },
                        },
                        {
                            paragraph: {
                                bullet: { listId: 'agenda-list', nestingLevel: 0 },
                                elements: [{ textRun: { content: 'Doors open at six.\n' } }],
                            },
                        },
                    ],
                },
                lists: {
                    'agenda-list': { listProperties: { nestingLevels: [{ glyphSymbol: '•' }] } },
                },
            },
        };
        const textOnlyDoc = docWithBody(fullDoc.data.body.content.map((element) => ({
            paragraph: { elements: element.paragraph.elements },
        })));
        driveModifiedTime = '2026-08-29T10:00:00.000Z';
        documentsGet.mockImplementationOnce(async ({ fields }) => (
            fields === '*' ? fullDoc : textOnlyDoc
        ));

        await read(documentId, { format: 'text' });

        expect(documentsGet.mock.calls[0][0].fields).toBe('*');
        expect(getLastReadContent(documentId)).toBe(docsJsonToMarkdown(fullDoc.data));
        driveModifiedTime = '2026-08-29T10:01:00.000Z';
        await expect(guardMutation(documentId, {
            contentFetcher: async () => ({
                content: docsJsonToMarkdown(fullDoc.data),
                revisionId: 'body-unchanged-title-renamed',
            }),
        })).resolves.toBeUndefined();
    });

    it('saves markdown by default and reports its local path', async () => {
        const documentId = 'default-mirror';
        documentsGet.mockResolvedValueOnce(paraDoc('Hello world'));

        const localPath = getWorkspacePath(documentId);
        const result = await read(documentId);

        expect(result).toContain('Hello world');
        expect(result).toContain('📄 Local file:');
        expect(result).toContain(displayPath(localPath));
        expect(result).not.toContain('FORMATTING LOSS WARNING');
        expect(await readFile(localPath)).toBe('Hello world');
    });

    it('appends a fidelity warning when the body contains an image', async () => {
        documentsGet.mockResolvedValueOnce(docWithBody([
            paragraph([textRun('before '), { inlineObjectElement: { inlineObjectId: 'io1' } }, textRun(' after\n')]),
        ]));

        const result = await read('mirror-image');

        expect(result).toContain('⚠️ FORMATTING LOSS WARNING');
        expect(result).toContain('1 image(s) — will be removed');
        expect(result).toContain('replaceDocumentWithMarkdown');
    });

    it('does not warn about custom colors or alignment', async () => {
        documentsGet.mockResolvedValueOnce(docWithBody([
            paragraph([textRun('red centered\n', red)], { paragraphStyle: { alignment: 'CENTER' } }),
        ]));
        await expect(read('mirror-color')).resolves.not.toContain('FORMATTING LOSS WARNING');
    });

    it('keeps two tabs of the same document in separate workspace files', async () => {
        const documentId = 'mirror-tabs';
        for (const [tabId, text] of [['tab-1', 'Tab one content'], ['tab-2', 'Tab two content']]) {
            documentsGet.mockResolvedValueOnce(tabDoc(tabId, [paragraph([textRun(text + '\n')])]));
            const localPath = getWorkspacePath(documentId, tabId);
            expect(await read(documentId, { tabId })).toContain(displayPath(localPath));
            expect(await readFile(localPath)).toBe(text);
        }
        // Recheck the first file after writing the second tab.
        expect(await readFile(getWorkspacePath(documentId, 'tab-1'))).toBe('Tab one content');
    });

    it('renders ordered lists from the selected tab’s list definitions', async () => {
        const tabId = 'tab-1';
        const bullet = { listId: 'ordered-list', nestingLevel: 0 };
        documentsGet.mockResolvedValueOnce(tabDoc(tabId, [paragraph([textRun('First step\n')], { bullet })], {
            'ordered-list': { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }] } },
        }));

        const result = await read('tab-list', { tabId });
        expect(result).toContain('1. First step');
        expect(result).not.toContain('- First step');
    });
});

describe('readDocument plainMarkdown option (#96)', () => {
    it.each([
        ['default rich output', {}, true],
        ['plain output', { plainMarkdown: true }, false],
    ])('keeps the working copy rich with %s', async (scenario, options, richOutput) => {
        const documentId = 'mirror-' + scenario.replaceAll(' ', '-');
        documentsGet.mockResolvedValueOnce(coloredDoc());

        const result = await read(documentId, options);

        expect(result.includes('<span style=')).toBe(richOutput);
        expect(result).toContain('Colored text');
        expect(await readFile(getWorkspacePath(documentId))).toContain('<span style=');
    });

    it('applies maxLength to plain output after removing rich markup', async () => {
        documentsGet.mockResolvedValueOnce(coloredDoc());
        const result = await read('mirror-plain-length', { plainMarkdown: true, maxLength: 20 });
        expect(result).not.toContain('truncated');
        expect(result).toContain('Colored text');
        expect(result).not.toContain('<span style=');
    });

    it('explains why diffs use rich markdown even when plainMarkdown is requested', async () => {
        const documentId = 'mirror-rich-diff';
        documentsGet.mockResolvedValueOnce(coloredDoc()).mockResolvedValueOnce(paraDoc('Colored text changed'));
        await read(documentId);

        const diff = await read(documentId, { diffFromLastRead: true, plainMarkdown: true });

        expect(diff).toContain('plainMarkdown was ignored');
        expect(diff).toContain('<span style=');
    });
});

describe('readDocument local mirror conflicts (#122)', () => {
    it.each([false, true])('backs up unpushed edits before overwriting a mirror (diffFromLastRead=%s)', async (diffFromLastRead) => {
        const documentId = 'mirror-conflict-' + diffFromLastRead;
        const localPath = getWorkspacePath(documentId);
        const backupPath = localPath + '.bak';
        documentsGet.mockResolvedValueOnce(paraDoc('Original document content'))
            .mockResolvedValueOnce(paraDoc('Original document content'));
        await read(documentId);
        expect(await readFile(localPath)).toBe('Original document content');
        await fs.writeFile(localPath, 'Unpushed local section', 'utf8');

        const result = await read(documentId, { diffFromLastRead });

        expect(result).toContain('⚠️ LOCAL MIRROR CONFLICT');
        expect(result).toContain(displayPath(backupPath));
        expect(await readFile(localPath)).toBe('Original document content');
        expect(await readFile(backupPath)).toBe('Unpushed local section');
    });

    it('reports a fresh server read without a conflict when the mirror was unedited', async () => {
        const documentId = 'mirror-unchanged';
        documentsGet.mockResolvedValueOnce(paraDoc('v1'))
            .mockResolvedValueOnce(paraDoc('v2, changed on the server only'));
        await read(documentId);

        const result = await read(documentId);

        expect(result).not.toContain('LOCAL MIRROR CONFLICT');
        expect(result).toContain('v2, changed on the server only');
    });

    it('skips creating a mirror and backup with writeLocalFile:false', async () => {
        const documentId = 'mirror-absent';
        const localPath = getWorkspacePath(documentId);
        documentsGet.mockResolvedValueOnce(paraDoc('v1'));

        await read(documentId, { writeLocalFile: false });

        await expect(fs.stat(localPath)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.stat(localPath + '.bak')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('leaves an existing edit and skips creating a backup on a read-only diff', async () => {
        const documentId = 'mirror-read-only-diff';
        const localPath = getWorkspacePath(documentId);
        documentsGet.mockResolvedValueOnce(paraDoc('v1')).mockResolvedValueOnce(paraDoc('v1'));
        await read(documentId);
        await fs.writeFile(localPath, 'Unpushed edit', 'utf8');
        const future = new Date(Date.now() + 10_000);
        await fs.utimes(localPath, future, future);

        const result = await read(documentId, { diffFromLastRead: true, writeLocalFile: false });

        expect(result).not.toContain('LOCAL MIRROR CONFLICT');
        expect(await readFile(localPath)).toBe('Unpushed edit');
        await expect(fs.stat(localPath + '.bak')).rejects.toMatchObject({ code: 'ENOENT' });
    });
});
