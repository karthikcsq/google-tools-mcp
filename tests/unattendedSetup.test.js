import { describe, expect, it } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseSetupOptions } from '../dist/unattendedSetup.js';

describe('unattended setup', () => {
    it('accepts flags and environment defaults, including repeated client selection', () => {
        const flags = parseSetupOptions(['--non-interactive', '--client', 'claude-code', '--client', 'codex',
            '--profile', 'work', '--port', '3939', '--transport', 'http', '--service', 'contacts',
            '--client-secret', 'example', '--client-id', 'example-id', '--oauth-client', 'desktop.json', '--json'], {});
        const env = parseSetupOptions([], { GOOGLE_MCP_CLIENTS: 'claude,codex', GOOGLE_MCP_PROFILE: 'work',
            GOOGLE_MCP_PORT: '3939', GOOGLE_MCP_TRANSPORT: 'http', GOOGLE_MCP_SERVICES: 'contacts',
            GOOGLE_CLIENT_SECRET: 'example', GOOGLE_CLIENT_ID: 'example-id', GOOGLE_MCP_OAUTH_CLIENT: 'desktop.json', GOOGLE_MCP_JSON: '1' });
        expect(flags).toEqual(env);
        expect(flags.clients).toEqual(['claude', 'codex']);
    });

    it('documents flags present in CLI help', async () => {
        const { readFile } = await import('node:fs/promises');
        const book = await readFile('docs/agent-setup.md', 'utf8');
        const help = execFileSync(process.execPath, ['dist/index.js', '--help'], { encoding: 'utf8' });
        for (const flag of book.match(/--[a-z]+(?:-[a-z]+)*/g)) expect(help).toContain(flag);
    });

    it('reports invalid options and missing credentials together', () => {
        try {
            parseSetupOptions(['--client', 'unknown', '--transport', 'remote', '--port', '70000'], {});
            throw new Error('expected invalid options');
        } catch (error) {
            expect(error.input).toEqual(['--client', '--transport', '--port', '--oauth-client']);
        }
    });

    it('redacts credentials in CLI parser errors', () => {
        const value = 'Bearer ya29.fixtureOnlySecretToken999';
        const result = spawnSync(process.execPath, ['dist/index.js', 'setup', '--non-interactive', value], { encoding: 'utf8' });
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stderr).error).toBeTruthy();
        expect(result.stderr).not.toContain('fixtureOnlySecretToken999');
    });

    it('fails without waiting for input on a pipe', () => {
        const result = spawnSync(process.execPath, ['dist/index.js', 'setup'], {
            timeout: 5000, encoding: 'utf8', env: { ...process.env, GOOGLE_MCP_CLIENTS: '' },
        });
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stderr)).toMatchObject({ ok: false, input: expect.arrayContaining(['--client']) });
    });

    it('persists a Desktop client and reconciles the profiled Codex entry once', async () => {
        const root = await mkdtemp(path.join(os.tmpdir(), 'mcp-agent-setup-'));
        try {
            const file = path.join(root, 'desktop.json');
            await writeFile(file, JSON.stringify({ installed: { client_id: 'fixture', client_secret: 'fixture-secret' } }));
            const code = `
                import { configure, parseSetupOptions } from './dist/unattendedSetup.js';
                let entry;
                const adapter = { name: 'Codex', detect: async () => true,
                    get: async () => entry ? { status: 'found', entry } : { status: 'missing' },
                    add: async value => { entry = value; } };
                const options = parseSetupOptions(['--client','codex','--transport','stdio','--service','contacts','--oauth-client',process.env.FIXTURE]);
                const first = await configure(options, { adapters: [adapter] });
                const second = await configure(options, { adapters: [adapter] });
                const third = await configure({ ...options, services: [] }, { adapters: [adapter] });
                const { readFile } = await import('node:fs/promises');
                const { getConfigDir } = await import('./dist/config.js');
                const disabled = !(await readFile(getConfigDir() + '/.env', 'utf8')).includes('GOOGLE_MCP_CONTACTS=');
                console.log(JSON.stringify({first, second, third, disabled, entry}));
            `;
            // An empty PATH keeps configure() from spawning `npm --version` and
            // `npm root -g` on every call. The adapter is injected and the launch
            // target is not asserted, so those npm processes only added seconds
            // per configure() call (far more under a loaded parallel run).
            const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], {
                encoding: 'utf8', env: { ...process.env, PATH: '', XDG_CONFIG_HOME: root, GOOGLE_MCP_PROFILE: 'work', FIXTURE: file },
            }));
            expect(result.disabled).toBe(true);
            expect(result.first.clients.codex).toBe('added');
            expect(result.second.changes).toEqual([]);
            expect(result.entry.env).toEqual({ GOOGLE_MCP_PROFILE: 'work', CODEX_MCP_PROTOCOL_VERSION: '2026-07-28' });
            expect(JSON.stringify(result)).not.toContain('fixture-secret');
        } finally { await rm(root, { recursive: true, force: true }); }
    });
});
