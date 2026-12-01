import { describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyStagedMcpCandidate } from '../dist/updateCore.js';

jest.setTimeout(45_000);

describe('staged package MCP probe', () => {
    it('starts an isolated authenticated HTTP candidate and completes tools/list', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-candidate-probe-'));
        const packageVersion = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
        const verifyIndex = fileURLToPath(new URL('../dist/index.js', import.meta.url));
        try {
            const result = await verifyStagedMcpCandidate({ verifyIndex, targetVersion: packageVersion, root, timeoutMs: 30_000 });
            expect(result).toMatchObject({ healthy: true });
            expect(result.toolCount).toBeGreaterThan(0);
            await expect(fs.access(path.join(root, 'candidate-profile', 'http-server.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });
});
