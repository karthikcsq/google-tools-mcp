import { describe, expect, it } from '@jest/globals';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runSetupCommand } from '../dist/setupCommand.js';

describe('noninteractive setup command', () => {
    it('resolves an explicit profile directory before importing setup runtime and redacts JSON output', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-setup-command-'));
        const credentials = path.join(root, 'credentials.json');
        await fs.writeFile(credentials, JSON.stringify({ installed: { client_id: 'client', client_secret: 'secret' } }));
        const output = [];
        const adapter = { name: 'Codex', detect: async () => true, get: async () => ({ status: 'missing' }) };
        try {
            const response = await runSetupCommand(['--json', '--dry-run', '--transport', 'http', '--client', 'codex', '--profile', 'work', '--config-dir', root, '--credentials-file', credentials], {
                env: {}, stdout: { write: (line) => output.push(line) }, deps: { adapters: [adapter] },
            });
            expect(response).toMatchObject({ exitCode: 0, result: { ok: true, dryRun: true } });
            expect(response.result.plan.profile).toBe('work');
            expect(output.join('')).not.toContain('secret');
        } finally { await fs.rm(root, { recursive: true, force: true }); }
    });

    it('uses the fixed JSON error envelope for usage failures', async () => {
        const output = [];
        const response = await runSetupCommand(['--unknown'], { stdout: { write: (line) => output.push(line) } });
        expect(response).toEqual({ exitCode: 2, result: { ok: false, error: { code: 'USAGE', message: 'Invalid setup options.' } } });
        expect(JSON.parse(output.join(''))).toEqual(response.result);
    });

    it('uses the default shell-safe client runner with an isolated fake PATH', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-setup-default-runner-'));
        const binDir = path.join(root, 'bin');
        const codexName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
        try {
            await fs.mkdir(binDir, { recursive: true });
            const fake = path.join(binDir, codexName);
            if (process.platform === 'win32') {
                await fs.writeFile(fake, '@echo off\r\nif "%1"=="--version" echo codex 1.0\r\nif "%1"=="mcp" echo No MCP server named google found.\r\n');
            } else {
                await fs.writeFile(fake, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo codex 1.0; exit 0; fi\necho "No MCP server named google found."\n', { mode: 0o755 });
            }
            const commandEnv = { ...process.env, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` };
            if (process.platform === 'win32') commandEnv.Path = commandEnv.PATH;
            const response = await runSetupCommand(['--json', '--dry-run', '--transport', 'stdio', '--client', 'codex', '--config-dir', root], {
                env: commandEnv, stdout: { write: () => {} },
            });
            expect(response).toMatchObject({ exitCode: 0, result: { ok: true, dryRun: true, plan: { clients: ['Codex'] } } });
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    it('does not publish matching external error codes or messages', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-setup-command-error-'));
        const external = Object.assign(new Error('oauth-client-secret-must-not-appear'), { code: 'CREDENTIALS_REQUIRED', exitCode: 99 });
        try {
            const response = await runSetupCommand(['--json', '--dry-run', '--client', 'codex', '--config-dir', root], {
                env: { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, stdout: { write: () => {} },
                deps: { adapters: [{ name: 'Codex', detect: async () => { throw external; } }] },
            });
            expect(response).toEqual({ exitCode: 1, result: { ok: false, error: {
                code: 'SETUP_FAILED', message: 'Setup failed. Inspect local diagnostics for the underlying cause.',
            } } });
        } finally { await fs.rm(root, { recursive: true, force: true }); }
    });
});
