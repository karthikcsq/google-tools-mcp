// Regression tests for the local-workspace mirror write ordering in
// dist/tools/utils/replaceDocumentWithMarkdown.js.
//
// The workspace mirror used to be written BEFORE the Google Docs mutation
// (fetch/delete/cleanup/insert) had succeeded. That meant a failure anywhere
// in that sequence left the local file holding content that was never
// actually committed to the document -- and if the delete step had already
// succeeded before the insert step failed, the workspace file showed the
// full intended result while the document itself was left partial. These
// tests pin that the mirror write now only happens after insertMarkdown
// resolves and the mutation is tracked, so a failed push never touches the
// previous local copy.
//
// Uses GOOGLE_MCP_WORKSPACE_DIR (dist/workspace.js) to sandbox these
// tests in a throwaway fs.mkdtemp() directory instead of the real per-user
// production workspace.
import { describe, expect, it, jest, beforeAll, afterAll } from '@jest/globals';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const documentsGet = jest.fn();
const documentsBatchUpdate = jest.fn();
const insertMarkdownMock = jest.fn();

jest.unstable_mockModule('../dist/clients.js', () => ({
    getAuthClientIfReady: jest.fn(), withAuthRetry: fn => fn(), resetClients: jest.fn(),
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

const { register } = await import('../dist/tools/utils/replaceDocumentWithMarkdown.js');
const { trackRead } = await import('../dist/readTracker.js');
const { writeWorkspaceFile, getWorkspacePath, getWorkspaceDir } = await import('../dist/workspace.js');

function createServer() {
    const tools = new Map();
    return {
        addTool(tool) {
            tools.set(tool.name, tool);
        },
        getTool(name) {
            return tools.get(name);
        },
    };
}

const log = { info() {}, error() {}, warn() {}, debug() {} };

// Body shape reused for both documents.get calls the tool makes (the initial
// structure fetch and the post-delete survivor re-read). The exact indices
// don't matter for these tests -- only that the delete/cleanup batchUpdate
// calls succeed so execution reaches insertMarkdown.
const genericBody = { data: { body: { content: [{ startIndex: 1, endIndex: 5, paragraph: {} }] } } };

let sandboxDir;
let previousEnvValue;

beforeAll(async () => {
    previousEnvValue = process.env.GOOGLE_MCP_WORKSPACE_DIR;
    sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtm-replace-md-test-'));
    process.env.GOOGLE_MCP_WORKSPACE_DIR = sandboxDir;
});

afterAll(async () => {
    if (previousEnvValue === undefined) {
        delete process.env.GOOGLE_MCP_WORKSPACE_DIR;
    } else {
        process.env.GOOGLE_MCP_WORKSPACE_DIR = previousEnvValue;
    }
    // Safe to remove unconditionally: this is our own throwaway sandbox
    // directory, never the real production workspace path.
    await fs.rm(sandboxDir, { recursive: true, force: true });
});

/**
 * Seed a workspace mirror holding `previous`, track a read, make the Docs
 * fetch/delete/cleanup succeed, and run the tool with `insert` standing in for
 * insertMarkdown. Resolves to the tool result or the thrown error.
 */
async function replaceWith(prefix, previous, markdown, insert) {
    const documentId = `doc-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await writeWorkspaceFile(documentId, previous);
    trackRead(documentId, null);

    documentsGet.mockReset().mockResolvedValue(genericBody);
    documentsBatchUpdate.mockReset().mockResolvedValue({ data: {} });
    insertMarkdownMock.mockReset().mockImplementation(insert);

    const server = createServer();
    register(server);
    const outcome = await server.getTool('replaceDocumentWithMarkdown').execute({ documentId, markdown }, { log })
        .then((result) => ({ result }), (failure) => ({ failure }));
    const onDisk = await fs.readFile(getWorkspacePath(documentId), 'utf-8');
    return { documentId, onDisk, ...outcome };
}

describe('replaceDocumentWithMarkdown workspace mirror ordering', () => {
    it('leaves the previous workspace copy untouched when the Docs insert fails', async () => {
        expect(getWorkspaceDir()).toBe(sandboxDir);

        const { documentId, failure, onDisk } = await replaceWith('fail', 'PREVIOUS COMMITTED CONTENT', 'NEW CONTENT THAT NEVER LANDS',
            async () => { throw Object.assign(new Error('simulated insert failure'), { response: { status: 400 } }); });

        // The tool still rejects. Since issue #88 the message is no longer the
        // generic operation template: a failure AFTER the delete has landed
        // leaves a partial document, and saying "the operation failed" invites
        // the caller to believe nothing changed. The arbitrary caught text is
        // still an internal cause and must not appear.
        expect(failure).toBeDefined();
        const { toolFailure } = await import('../dist/mcpServer.js');
        const result = toolFailure(failure, 'replaceDocumentWithMarkdown', log, { documentId });
        expect(result.content[0].text).toContain('HTTP 400');
        expect(result.content[0].text).toContain('PARTIAL');
        expect(result.content[0].text).not.toContain('simulated insert failure');
        // The exact markdown that never landed is recoverable from a NEW file,
        // named in the message — never from the shared mirror, which must keep
        // holding the last content that actually landed.
        expect(failure.message).toMatch(/\.recovery-[\dTZ-]+\.md/);
        expect(failure.message).not.toContain('simulated insert failure');

        // The Docs mutation never succeeded, so the local mirror must still
        // hold exactly what was there before this call -- never the new
        // content, and never deleted.
        expect(onDisk).toBe('PREVIOUS COMMITTED CONTENT');
    });

    it('leaves the previous workspace copy untouched when delete succeeds but insert fails', async () => {
        // Same as above, but explicit about the "partial document" scenario the
        // review comment called out: deleteContentRange (the first batchUpdate)
        // succeeds, then insertMarkdown fails. The workspace must not show the
        // full intended result while the document itself is left partial.
        const { failure, onDisk } = await replaceWith('partial', 'OLD DOCUMENT CONTENT', 'FULL NEW DOCUMENT',
            async () => { throw new Error('insert failed after delete'); });

        expect(failure).toBeInstanceOf(Error);
        expect(documentsBatchUpdate).toHaveBeenCalled(); // delete did happen
        expect(onDisk).toBe('OLD DOCUMENT CONTENT');
    });

    it('mirrors the new content only after insertMarkdown succeeds', async () => {
        const { result, onDisk } = await replaceWith('success', 'STALE CONTENT', 'SUCCESSFULLY PUSHED CONTENT',
            async () => ({ totalElapsedMs: 1, parseElapsedMs: 1 }));

        expect(result).toContain('Successfully replaced document content');
        expect(onDisk).toBe('SUCCESSFULLY PUSHED CONTENT');
    });
});
