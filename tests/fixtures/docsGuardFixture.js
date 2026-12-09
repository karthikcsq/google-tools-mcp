// Shared harness for suites that drive guarded Docs mutations through the real
// SDK v2 HTTP facade: read a document to mint a readHandle, then write with it.
import { docsToolFixture } from './docsToolFixture.js';

/** The shape of a minted readHandle. */
export const HANDLE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Body content whose paragraphs occupy contiguous Docs indices from 1. Each
 * text carries its own trailing newline; `textStyle`, when given, is put on
 * every run.
 */
export function paragraphContent(texts, textStyle) {
    const content = [];
    let index = 1;
    for (const text of texts) {
        const range = { startIndex: index, endIndex: index + text.length };
        const textRun = textStyle ? { content: text, textStyle } : { content: text };
        content.push({ ...range, paragraph: { elements: [{ ...range, textRun }] } });
        index += text.length;
    }
    return content;
}

/**
 * docsToolFixture plus the v2 HTTP handler lifecycle. `mcpServer` is the
 * suite's own `await import('../dist/mcpServer.js')`, so it sees the suite's
 * module mocks.
 */
export function docsGuardHarness(mcpServer, token, registers) {
    const fixture = docsToolFixture(mcpServer.prepareMcpServerFactory, mcpServer.MCP_PROTOCOL_VERSION, token, registers);

    /** Run `run(handler)` against a fresh v2 HTTP handler and always close it. */
    async function withHandler(run) {
        const handler = mcpServer.createV2HttpHandler(await fixture.buildFactory(), { auth: { token } });
        try {
            return await run(handler);
        } finally {
            await handler.close();
        }
    }

    /** readDocument, returning the readHandle it minted. */
    async function readHandleFor(handler, documentId, format = 'markdown') {
        return (await fixture.call(handler, 'readDocument', { documentId, format })).readHandle;
    }

    return { ...fixture, withHandler, readHandleFor };
}
