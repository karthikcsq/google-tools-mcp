// A line-delimited JSON-RPC client over the real SDK v2 stdio runtime, for
// suites that send tools/call requests through startV2Stdio. The suite passes
// in startV2Stdio and MCP_PROTOCOL_VERSION from its own (mock-aware) import of
// dist/mcpServer.js, so this module never loads dist before the suite's mocks.
import { PassThrough } from 'node:stream';

function stdioMessages(output) {
    let buffer = '';
    const pending = [];
    const messages = [];
    output.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            const message = JSON.parse(line);
            const waiter = pending.shift();
            if (waiter) waiter(message); else messages.push(message);
        }
    });
    return () => (messages.length ? Promise.resolve(messages.shift()) : new Promise((resolve) => pending.push(resolve)));
}

export function v2StdioClient(startV2Stdio, protocolVersion, factory, epoch) {
    const input = new PassThrough();
    const output = new PassThrough();
    const runtime = startV2Stdio(factory, {
        input, output, epoch, profile: 'default', logger: { info() {}, warn() {}, error() {} },
    });
    const next = stdioMessages(output);
    const meta = {
        'io.modelcontextprotocol/protocolVersion': protocolVersion,
        'io.modelcontextprotocol/clientCapabilities': {},
    };
    let id = 0;
    const send = async (name, args) => {
        id += 1;
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: meta } })}\n`);
        return (await next()).result;
    };
    return { runtime, send };
}
