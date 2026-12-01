import { describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseUpdateCommandArgs, runUpdateCommand } from '../dist/updateCommand.js';
import { runArgv } from '../dist/shellSafe.js';

describe('managed update command options', () => {
    it('requires an explicit target and separate major consent through parsed flags', () => {
        expect(parseUpdateCommandArgs(['--version', '4.0.0', '--allow-major', '--client', 'claude', '--json']))
            .toMatchObject({ targetVersion: '4.0.0', allowMajor: true, clients: ['claude'], json: true });
    });

    it('rejects a dist-tag or partial explicit target before touching package staging', async () => {
        const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-update-command-'));
        const calls = [];
        try {
            const response = await runUpdateCommand(['--json', '--version', 'latest', '--config-dir', configDir], {
                env: {}, stdout: { write: () => {} }, deps: { run: async (argv) => { calls.push(argv); return ''; } },
            });
            expect(response).toEqual({ exitCode: 1, result: { ok: false, error: {
                code: 'INVALID_TARGET_VERSION', message: 'The requested version must be a complete SemVer version.',
            } } });
            expect(calls).toEqual([]);
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });

    it('uses the default shell-safe npm runner against an isolated fake global install', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-update-default-runner-'));
        const configDir = path.join(root, 'profile');
        const binDir = path.join(root, 'bin');
        const globalRoot = path.join(root, 'global');
        const npmName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        const npmPath = path.join(binDir, npmName);
        try {
            await fs.mkdir(path.join(globalRoot, 'google-tools-mcp'), { recursive: true });
            await fs.mkdir(configDir, { recursive: true });
            await fs.mkdir(binDir, { recursive: true });
            await fs.writeFile(path.join(globalRoot, 'google-tools-mcp', 'package.json'), JSON.stringify({ version: '3.4.6' }));
            await fs.writeFile(path.join(configDir, 'http-setup-manifest.json'), JSON.stringify({
                schemaVersion: 1, profile: 'default', transport: 'stdio', selectedClients: ['codex'], updatedAt: new Date().toISOString(), supervisor: null,
            }));
            if (process.platform === 'win32') {
                await fs.writeFile(npmPath, `@echo off\r\necho ${globalRoot}\r\n`);
            } else {
                await fs.writeFile(npmPath, `#!/bin/sh\nif [ "$1" = root ]; then echo '${globalRoot}'; exit 0; fi\nexit 1\n`, { mode: 0o755 });
            }
            const commandEnv = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` };
            if (process.platform === 'win32') commandEnv.Path = commandEnv.PATH;
            expect((await runArgv(['npm', 'root', '-g'], { env: commandEnv })).trim()).toBe(globalRoot);
            const response = await runUpdateCommand(['--json', '--version', '3.4.6', '--config-dir', configDir], {
                env: commandEnv, stdout: { write: () => {} },
            });
            expect(response).toMatchObject({ exitCode: 0, result: { ok: true, status: 'already-current', installedVersion: '3.4.6' } });
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    it('rejects a historical unmanaged HTTP selection before any service or package command', async () => {
        const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-update-unmanaged-http-'));
        const run = jest.fn(async () => '');
        try {
            await fs.writeFile(path.join(configDir, 'http-setup-manifest.json'), JSON.stringify({
                schemaVersion: 1, profile: 'default', transport: 'http', selectedClients: ['codex'], updatedAt: new Date().toISOString(), supervisor: null,
            }));
            const response = await runUpdateCommand(['--json', '--version', '4.0.0', '--config-dir', configDir], {
                env: {}, stdout: { write: () => {} }, deps: { run },
            });
            expect(response).toMatchObject({ exitCode: 1, result: { ok: false, error: {
                code: 'UNSUPERVISED_HTTP_SETUP', message: 'This HTTP setup must be reprovisioned with supervision before managed update.',
            } } });
            expect(run).not.toHaveBeenCalled();
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });

    it('rejects setup-only flags before importing the update implementation or changing state', async () => {
        const output = [];
        const response = await runUpdateCommand(['--json', '--transport', 'http'], { stdout: { write: (line) => output.push(line) } });
        expect(response).toEqual({ exitCode: 2, result: { ok: false, error: { code: 'USAGE', message: 'Invalid update options.' } } });
        expect(JSON.parse(output.join(''))).toEqual(response.result);
    });

    it('does not expose an arbitrary matching dependency error through the JSON schema', async () => {
        const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-update-command-error-'));
        const external = Object.assign(new Error('private-token-must-not-appear'), { code: 'PACKAGE_STAGE_FAILED', exitCode: 99, rollback: { package: 'bad' } });
        try {
            const response = await runUpdateCommand(['--json', '--version', '3.4.7', '--config-dir', configDir], {
                env: {}, stdout: { write: () => {} }, deps: { readSetupManifest: async () => { throw external; } },
            });
            expect(response).toEqual({ exitCode: 1, result: { ok: false, error: {
                code: 'UPDATE_FAILED', message: 'Update failed. Inspect local diagnostics for the underlying cause.',
            } } });
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });
});
