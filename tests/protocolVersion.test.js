import { expect, it } from '@jest/globals';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { MCP_PROTOCOL_VERSION } from '../dist/protocolVersion.js';

it('uses one executable source for the MCP revision', async () => {
    const files = await readdir('dist', { recursive: true });
    for (const file of files.filter(name => name.endsWith('.js') && name !== 'protocolVersion.js')) {
        const source = await readFile(path.join('dist', file), 'utf8');
        const executable = source.split('\n').filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line)).join('\n');
        expect({ file, hardcoded: executable.includes(MCP_PROTOCOL_VERSION) }).toEqual({ file, hardcoded: false });
    }
});
