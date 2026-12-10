import { describe, expect, it } from '@jest/globals';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    ensureHttpToken, getHttpStatePaths, publishHttpState, readHttpState, removeHttpState,
} from '../dist/httpState.js';

import { createRequire } from 'node:module';

// These fixtures stand in for "the version this server reports", which comes
// from package.json. Pinning a literal meant every release broke these suites
// and got "fixed" by editing the number, so read the manifest instead.
const PACKAGE_VERSION = createRequire(import.meta.url)('../package.json').version;

async function withConfigDir(fn) {
    const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-http-state-'));
    try { return await fn(configDir); } finally { await fs.rm(configDir, { recursive: true, force: true }); }
}

describe('shared HTTP state and token persistence', () => {
    it('generates one stable private token and reuses it across restarts', () => withConfigDir(async (configDir) => {
        const first = await ensureHttpToken({ configDir, env: {} });
        const second = await ensureHttpToken({ configDir, env: {} });
        expect(first.created).toBe(true);
        expect(second.token).toBe(first.token);
        expect(second.source).toBe('file');
        expect(first.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
        expect((await fs.readFile(getHttpStatePaths(configDir).tokenPath, 'utf8')).trim()).toBe(first.token);
        if (process.platform !== 'win32') {
            expect((await fs.stat(getHttpStatePaths(configDir).tokenPath)).mode & 0o777).toBe(0o600);
        }
    }));

    it('honors an environment override without writing or reporting the secret', () => withConfigDir(async (configDir) => {
        const result = await ensureHttpToken({ configDir, env: { GOOGLE_MCP_HTTP_TOKEN: 'environment-token-that-is-long-enough' } });
        expect(result).toMatchObject({ source: 'environment', persisted: false, path: null });
        expect(result.token).toBe('environment-token-that-is-long-enough');
        await expect(fs.access(getHttpStatePaths(configDir).tokenPath)).rejects.toMatchObject({ code: 'ENOENT' });
    }));

    it('publishes validated state atomically and removes only the owning pid', () => withConfigDir(async (configDir) => {
        const input = {
            pid: process.pid, port: 43123, host: '127.0.0.1', endpoint: '/mcp',
            startedAt: new Date().toISOString(), version: PACKAGE_VERSION, profile: 'default',
        };
        const published = await publishHttpState(input, { configDir });
        expect(published.url).toBe('http://127.0.0.1:43123/mcp');
        await expect(readHttpState({ configDir })).resolves.toEqual(published);
        await expect(removeHttpState({ configDir, expectedPid: process.pid + 1 })).resolves.toBe(false);
        await expect(readHttpState({ configDir })).resolves.toEqual(published);
        await expect(removeHttpState({ configDir, expectedPid: process.pid })).resolves.toBe(true);
        await expect(readHttpState({ configDir })).resolves.toBeNull();
    }));

    it('refuses symlinked token files instead of following them', async () => {
        if (process.platform === 'win32') return;
        await withConfigDir(async (configDir) => {
            const outside = path.join(configDir, 'outside');
            await fs.writeFile(outside, 'unchanged');
            await fs.symlink(outside, getHttpStatePaths(configDir).tokenPath);
            await expect(ensureHttpToken({ configDir, env: {} })).rejects.toThrow(/unsafe/);
            await expect(fs.readFile(outside, 'utf8')).resolves.toBe('unchanged');
        });
    });
});
