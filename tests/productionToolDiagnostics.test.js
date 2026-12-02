import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const TOKEN = 'production-tool-diagnostics-token';

let driveList;
let driveGet;
let docsGet;
let gmailList;
let gmailBatchModify;

jest.unstable_mockModule('../dist/auth.js', () => ({
    authorize: async () => ({ setCredentials() {}, on() {} }),
    getTokenPath: () => 'C:/test-config/token.json',
    SCOPES: [],
}));

jest.unstable_mockModule('@googleapis/drive', () => ({
    drive: () => ({ files: {
        list: (...args) => driveList(...args),
        get: (...args) => driveGet(...args),
    } }),
}));
jest.unstable_mockModule('@googleapis/docs', () => ({
    docs: () => ({ documents: { get: (...args) => docsGet(...args) } }),
}));
jest.unstable_mockModule('@googleapis/gmail', () => ({
    gmail: () => ({ users: { messages: {
        list: (...args) => gmailList(...args),
        batchModify: (...args) => gmailBatchModify(...args),
    } } }),
}));
let calendarFailureReason;
jest.unstable_mockModule('@googleapis/calendar', () => ({ calendar: () => ({
    freebusy: { query: async () => ({ data: { calendars: { primary: { errors: [{ reason: calendarFailureReason }] } } } }) },
}) }));
jest.unstable_mockModule('@googleapis/forms', () => ({ forms: () => ({}) }));
jest.unstable_mockModule('@googleapis/script', () => ({ script: () => ({}) }));
jest.unstable_mockModule('@googleapis/sheets', () => ({ sheets: () => ({}) }));
jest.unstable_mockModule('@googleapis/slides', () => ({ slides: () => ({}) }));
jest.unstable_mockModule('@googleapis/tasks', () => ({ tasks: () => ({}) }));

const { registerAllTools, isRetrySafeReadTool } = await import('../dist/tools/index.js');
const { createV2HttpHandler, MCP_PROTOCOL_VERSION, prepareMcpServerFactory } = await import('../dist/mcpServer.js');
const { resetClients } = await import('../dist/clients.js');

function apiError(status, reason, detail) {
    return Object.assign(new Error(detail), {
        code: status,
        response: { status, data: { error: { code: status, message: detail, errors: [{ reason }] } } },
    });
}

function toolRequest(name, args = {}) {
    return new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
            authorization: `Bearer ${TOKEN}`,
            'content-type': 'application/json',
            'mcp-protocol-version': MCP_PROTOCOL_VERSION,
            'mcp-method': 'tools/call',
            'mcp-name': name,
        },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
                name,
                arguments: args,
                _meta: {
                    'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
                    'io.modelcontextprotocol/clientCapabilities': {},
                },
            },
        }),
    });
}

async function createProductionHandler() {
    const factory = await prepareMcpServerFactory({ registerTools: registerAllTools });
    return createV2HttpHandler(factory, { auth: { token: TOKEN } });
}

beforeEach(() => {
    resetClients();
    driveList = async () => ({ data: { files: [] } });
    driveGet = async (request) => request.alt === 'media'
        ? { data: Readable.from([Buffer.from('download')]) }
        : { data: { id: 'file-1', name: 'download.bin', mimeType: 'application/octet-stream' } };
    docsGet = async () => ({ data: { title: 'Document', tabs: [] } });
    gmailList = async () => ({ data: { messages: [] } });
    gmailBatchModify = async () => ({ data: {} });
});

afterEach(() => {
    resetClients();
});

describe('production registered tool diagnostics', () => {
    it('requires review of every registration without automatic read retries', async () => {
        const names = [];
        await registerAllTools({ addTool: tool => names.push(tool.name) });
        expect(names.filter(name => !isRetrySafeReadTool(name)).sort()).toMatchSnapshot();
        for (const name of ['get_form', 'get_form_response', 'list_form_responses']) {
            expect(names).toContain(name);
            expect(isRetrySafeReadTool(name)).toBe(true);
        }
    });

    it.each(['getFree', 'getBusy'])('maps Calendar response-body errors in %s', async name => {
        const handler = await createProductionHandler();
        try {
            const args = { time_min: '2026-12-01T10:00:00Z', time_max: '2026-12-01T11:00:00Z' };
            if (name === 'getFree') args.duration_minutes = 15;
            for (const [reason, expected] of [['notFound', 'Calendar not found.'], ['private upstream text', 'Calendar availability is unavailable.']]) {
                calendarFailureReason = reason;
                const result = await (await handler.fetch(toolRequest(name, args))).json();
                expect(result.result.content[0].text).toContain(expected);
                expect(result.result.content[0].text).not.toContain('private upstream text');
            }
        } finally { await handler.close(); }
    });

    it('keeps unrecognized upstream text out of caller results and both diagnostic sinks', async () => {
        const { getLogFilePath, getStructuredLogFilePath } = await import('../dist/logger.js');
        const samples = [
            'project 123456789', 'project my-private-app', 'projects/my-proj-123', 'project_id: x',
            'projectId=x', 'project "my-team"', 'private@example.com', '/home/john smith/x',
            '(/home/private)', 'path=/private', 'file:///private', 'https://example.test/private',
            String.raw`C:\Private Files\token`, String.raw`\\host\Private Files\token`,
            String.raw`\\?\C:\Private Files\token`, 'ya29.private', '1//0private', 'AIzaPrivate', 'GOCSPX-private',
        ];
        const handler = await createProductionHandler();
        try {
            const stderr = jest.spyOn(console, 'error');
            for (const detail of samples) {
                driveGet = async () => { throw apiError(404, 'notFound', detail); };
                const result = await (await handler.fetch(toolRequest('getFileInfo', { fileId: 'missing' }))).json();
                expect(result.result.content[0].text).toContain('HTTP 404');
                expect(JSON.stringify(result)).not.toContain(detail);
            }
            expect(stderr.mock.calls.flat().join(' ')).toContain('Error getting file info:');
            stderr.mockRestore();
            const plain = await fs.readFile(getLogFilePath(), 'utf8');
            expect(plain).toContain('Error getting file info:');
            expect(plain).toMatch(/"tool":"getFileInfo","reqId":\d+,"code":"NOT_FOUND","status":404/);
            const jsonl = await fs.readFile(getStructuredLogFilePath(), 'utf8');
            process.env.GOOGLE_MCP_JSONL_FILE = '0';
            await fs.appendFile(getLogFilePath(), samples.join('\n')); // Historical unsafe plain log.
            const fallback = await (await handler.fetch(toolRequest('troubleshoot'))).json();
            for (const detail of samples) {
                expect(plain).not.toContain(detail);
                expect(jsonl).not.toContain(detail);
                expect(JSON.stringify(fallback)).not.toContain(detail);
            }
        } finally {
            delete process.env.GOOGLE_MCP_JSONL_FILE;
            await handler.close();
        }
    });

    it('records the same validated Google 404 detail returned by the registered tool', async () => {
        const error = apiError(404, 'notFound', 'Requested file no longer exists. project 123456 projects/123456 user@example.com "/private/item" C:\\Private Files\\item');
        error.message = 'private transport diagnostics';
        driveGet = async () => { throw error; };
        const handler = await createProductionHandler();
        try {
            const result = await (await handler.fetch(toolRequest('getFileInfo', { fileId: 'missing' }))).json();
            const message = result.result.content[0].text;
            expect(message).toContain('HTTP 404 (NOT_FOUND)');
            expect(message).toContain('File not found (ID: missing).');
            expect(message).not.toContain('Requested file no longer exists.');
            expect(message).not.toMatch(/123456|user@example|Private Files|private\/item/);
            expect(message).not.toContain(error.message);
            const diagnostics = await (await handler.fetch(toolRequest('troubleshoot'))).json();
            const report = JSON.parse(diagnostics.result.content[0].text);
            expect(report.recentLogs.lastFailures).toContainEqual(expect.objectContaining({
                tool: 'getFileInfo', status: 404, errMsg: 'not-found',
            }));
        } finally {
            await handler.close();
        }
    });

    it('rejects two user labels before creating a Gmail filter', async () => {
        const handler = await createProductionHandler();
        try {
            const response = await (await handler.fetch(toolRequest('manageFilter', {
                action: 'create', criteria: { subject: 'test' }, filterAction: { addLabelIds: ['Label_1', 'Label_2', 'STARRED'] },
            }))).json();
            expect(response.result.isError).toBe(true);
            expect(response.result.content[0].text).toContain('one user label per filter');
        } finally {
            await handler.close();
        }
    });

    it.each([
        ['listDriveFiles', {}, (fn) => { driveList = fn; }],
        ['listTabs', { documentId: 'doc-1' }, (fn) => { docsGet = fn; }],
        ['listMessages', {}, (fn) => { gmailList = fn; }],
    ])('retries the real %s read handler and returns a private rate-limit contract', async (toolName, args, setApi) => {
        let calls = 0;
        const privateDetail = `rate limit at C:/private/${toolName}/token.json`;
        setApi(async () => {
            calls += 1;
            throw apiError(403, 'userRateLimitExceeded', privateDetail);
        });
        const handler = await createProductionHandler();
        try {
            const response = await (await handler.fetch(toolRequest(toolName, args))).json();
            expect(calls).toBe(3);
            expect(response.result.structuredContent.error).toEqual({
                code: 'RATE_LIMITED', status: 403, retryable: true, reason: 'rate-limit',
            });
            expect(response.result.content[0].text).toContain('Retry after a delay');
            expect(JSON.stringify(response.result)).not.toContain(privateDetail);
        } finally {
            await handler.close();
        }
    });

    it('retries a real Drive read after a closed Node transport error without exposing its cause', async () => {
        let calls = 0;
        const privateDetail = 'socket reset at C:/private/drive/token.json';
        driveList = async () => {
            calls += 1;
            throw Object.assign(new Error(privateDetail), { code: 'ECONNRESET' });
        };
        const handler = await createProductionHandler();
        try {
            const response = await (await handler.fetch(toolRequest('listDriveFiles'))).json();
            expect(calls).toBe(3);
            expect(response.result.structuredContent.error).toEqual({
                code: 'SERVICE_UNAVAILABLE', status: 503, retryable: true, reason: 'service-unavailable',
            });
            expect(response.result.content[0].text).toContain('temporarily unavailable');
            expect(JSON.stringify(response.result)).not.toContain(privateDetail);
        } finally {
            await handler.close();
        }
    });

    it('does not replay a real interrupted download after it writes local bytes', async () => {
        const privateDetail = 'socket reset at C:/private/download/token.json';
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-download-'));
        const destination = path.join(tempDir, 'download.bin');
        let mediaCalls = 0;
        let emittedChunks = 0;
        driveGet = async (request) => {
            if (request.alt !== 'media') {
                return { data: { id: 'file-1', name: 'download.bin', mimeType: 'application/octet-stream' } };
            }
            mediaCalls += 1;
            return { data: Readable.from((async function* () {
                emittedChunks += 1;
                yield Buffer.from('partial download');
                throw Object.assign(new Error(privateDetail), { code: 'ECONNRESET' });
            }())) };
        };
        const handler = await createProductionHandler();
        try {
            const response = await (await handler.fetch(toolRequest('downloadFile', {
                fileId: 'file-1', localPath: destination,
            }))).json();
            expect(mediaCalls).toBe(1);
            expect(emittedChunks).toBe(1);
            await expect(fs.access(destination)).resolves.toBeUndefined();
            expect(response.result.structuredContent.error).toEqual({
                code: 'SERVICE_UNAVAILABLE', status: 503, retryable: false, reason: 'outcome-unknown',
            });
            expect(response.result.content[0].text).toContain('local output may have been written');
            expect(response.result.content[0].text).not.toContain('Google did not confirm');
            expect(JSON.stringify(response.result)).not.toContain(privateDetail);
        } finally {
            await handler.close();
            await fs.rm(tempDir, { recursive: true, force: true });
        }
    });

    it.each([
        [403, 'userRateLimitExceeded'],
        [429, 'rateLimitExceeded'],
    ])('keeps a real registered Gmail mutation throttled at %i without replaying it', async (status, reason) => {
        const privateDetail = `rate limited at C:/private/gmail/${status}/token.json`;
        let calls = 0;
        gmailBatchModify = async () => {
            calls += 1;
            throw apiError(status, reason, privateDetail);
        };
        const handler = await createProductionHandler();
        try {
            const response = await (await handler.fetch(toolRequest('modifyMessage', { ids: ['message-1'] }))).json();
            expect(calls).toBe(1);
            expect(response.result.structuredContent.error).toEqual({
                code: 'RATE_LIMITED', status, retryable: true, reason: 'rate-limit',
            });
            expect(response.result.content[0].text).toContain('Retry after a delay');
            expect(JSON.stringify(response.result)).not.toContain(privateDetail);
        } finally {
            await handler.close();
        }
    });

    it.each([
        ['a 503 API response', () => apiError(503, 'backendError', 'backend unavailable at C:/private/gmail/token.json')],
        ['a closed Node transport', () => Object.assign(new Error('socket reset at C:/private/gmail/token.json'), { code: 'ECONNRESET' })],
    ])('marks a real registered Gmail mutation with %s as outcome-unknown', async (_label, makeError) => {
        let calls = 0;
        const privateDetail = 'C:/private/gmail/token.json';
        gmailBatchModify = async () => {
            calls += 1;
            throw makeError();
        };
        const handler = await createProductionHandler();
        try {
            const response = await (await handler.fetch(toolRequest('modifyMessage', { ids: ['message-1'] }))).json();
            expect(calls).toBe(1);
            expect(response.result.structuredContent.error).toEqual({
                code: 'SERVICE_UNAVAILABLE', status: 503, retryable: false, reason: 'outcome-unknown',
            });
            expect(response.result.content[0].text).toContain('did not confirm whether this change completed');
            expect(response.result.content[0].text).toContain('partial tool state before retrying');
            expect(JSON.stringify(response.result)).not.toContain(privateDetail);
        } finally {
            await handler.close();
        }
    });
});
