import { describe, expect, it, jest, beforeEach, beforeAll, afterAll } from '@jest/globals';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const documentsGet = jest.fn();
const documentsBatchUpdate = jest.fn();
const insertMarkdownMock = jest.fn();

jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => ({
        documents: { get: documentsGet, batchUpdate: documentsBatchUpdate },
    }),
    getDriveClient: async () => ({
        files: { get: async () => ({ data: { modifiedTime: null } }) },
    }),
}));

jest.unstable_mockModule('../dist/markdown-transformer/index.js', () => ({
    docsJsonToMarkdown: () => '',
    checkMarkdownFidelity: () => [],
    insertMarkdown: insertMarkdownMock,
    formatInsertResult: () => 'mock insert summary',
}));

const { register: registerAppend } = await import('../dist/tools/utils/appendMarkdownToGoogleDoc.js');
const { register: registerReplace } = await import('../dist/tools/utils/replaceDocumentWithMarkdown.js');
const { trackRead } = await import('../dist/readTracker.js');

const log = { info() {}, error() {}, warn() {}, debug() {} };

// Body shape reused for the documents.get calls both tools make. The exact
// indices don't matter -- only that the surrounding batchUpdate/get calls
// succeed so execution reaches insertMarkdown.
const genericBody = {
    data: { body: { content: [{ startIndex: 1, endIndex: 5, paragraph: {} }] } },
};

// replaceDocumentWithMarkdown mirrors pushed content into the local workspace
// (dist/workspace.js) after a successful insert. Sandbox that in a throwaway
// directory rather than the real per-user production workspace, matching
// tests/replaceDocumentWithMarkdown.test.js.
let sandboxDir;
let previousEnvValue;

beforeAll(async () => {
    previousEnvValue = process.env.GOOGLE_MCP_WORKSPACE_DIR;
    sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtm-success-msg-test-'));
    process.env.GOOGLE_MCP_WORKSPACE_DIR = sandboxDir;
});

afterAll(async () => {
    if (previousEnvValue === undefined) {
        delete process.env.GOOGLE_MCP_WORKSPACE_DIR;
    } else {
        process.env.GOOGLE_MCP_WORKSPACE_DIR = previousEnvValue;
    }
    await fs.rm(sandboxDir, { recursive: true, force: true });
});

beforeEach(() => {
    documentsGet.mockReset().mockResolvedValue(genericBody);
    documentsBatchUpdate.mockReset().mockResolvedValue({ data: {} });
});

describe.each([
    {
        name: 'appendMarkdown',
        register: registerAppend,
        prefix: 'Successfully appended 12 characters of markdown',
        warnings: ['Dropped an unsupported <img> tag.', 'Dropped a second unsupported tag.'],
        warningNote: 'with 2 warnings (content dropped',
    },
    {
        name: 'replaceDocumentWithMarkdown',
        register: registerReplace,
        prefix: 'Successfully replaced document content with 12 characters of markdown',
        warnings: ['Dropped an unsupported <img> tag.'],
        warningNote: 'with 1 warning (content dropped',
    },
])('$name success message', ({ name, register, prefix, warnings, warningNote }) => {
    it.each([
        ['without warnings', [], '.', false],
        ['with dropped content', warnings, ' ' + warningNote, true],
    ])('keeps the success prefix %s', async (_scenario, reportedWarnings, suffix, hasWarnings) => {
        insertMarkdownMock.mockReset().mockResolvedValue({
            totalElapsedMs: 1,
            parseElapsedMs: 1,
            warnings: reportedWarnings,
        });
        const documentId = name + (hasWarnings ? '-dropped' : '-clean');
        trackRead(documentId, null);
        let tool;
        register({ addTool(definition) { tool = definition; } });

        const result = await tool.execute({ documentId, markdown: 'Some content' }, { log });

        expect(result).toContain(prefix + suffix);
        if (!hasWarnings) expect(result).not.toContain('warning');
    });
});
