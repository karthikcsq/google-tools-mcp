import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@jest/globals';
import { buildClientEntry, codexConfigPath, createClientAdapters, entriesEqual, reconcileClientEntry } from '../dist/clientAdapters.js';
import { runArgv } from '../dist/shellSafe.js';

jest.setTimeout(60_000);

const HELPER = fileURLToPath(new URL('../dist/service/codexHttpHeadersHelper.js', import.meta.url));

describe('Codex authenticated HTTP registration', () => {
    it('reconciles a real Codex CLI registration in an isolated CODEX_HOME with a private header helper', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-codex-http-'));
        const configDir = path.join(root, 'google-tools-mcp');
        const tokenPath = path.join(configDir, 'http-token');
        const token = randomBytes(32).toString('base64url');
        const env = { ...process.env, CODEX_HOME: root };
        try {
            await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
            await fs.writeFile(tokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
            const [codex] = createClientAdapters({ env, homedir: () => root });
            const desired = buildClientEntry('Codex', {
                transport: 'http', url: 'http://127.0.0.1:3939/mcp', tokenPath,
            });

            await expect(reconcileClientEntry(codex, desired, { confirm: async () => true }))
                .resolves.toMatchObject({ ok: true, status: 'added' });
            const observed = await codex.get();
            expect(observed.status).toBe('found');
            expect(entriesEqual(observed.entry, desired)).toBe(true);

            const config = await fs.readFile(codexConfigPath({ env, homedir: () => root }), 'utf8');
            expect(config).toContain('http_headers_helper');
            expect(config).toContain(tokenPath);
            expect(config).not.toContain(token);

            const helperOutput = await runArgv([process.execPath, HELPER, tokenPath], { env });
            const headers = JSON.parse(helperOutput);
            expect(headers.Authorization).toMatch(/^Bearer [A-Za-z0-9._~-]{24,512}$/);
            expect(createHash('sha256').update(headers.Authorization.slice('Bearer '.length)).digest('hex'))
                .toBe(createHash('sha256').update(token).digest('hex'));

            await expect(reconcileClientEntry(codex, desired, { confirm: async () => { throw new Error('must not prompt'); } }))
                .resolves.toMatchObject({ ok: true, status: 'unchanged' });
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    it('compensates the URL-only Codex entry when its header-helper write fails', async () => {
        const calls = [];
        const tokenPath = path.join(os.tmpdir(), 'google-tools-mcp-codex-http-token');
        const [codex] = createClientAdapters({
            run: async (argv) => { calls.push(argv); return ''; },
            configureCodexHttpHeadersHelper: async () => { throw new Error('private config write failed'); },
        });
        const entry = buildClientEntry('Codex', {
            transport: 'http', url: 'http://127.0.0.1:3939/mcp', tokenPath,
        });

        await expect(codex.add(entry)).rejects.toThrow('private config write failed');
        expect(calls).toEqual([
            ['codex', 'mcp', 'add', 'google', '--url', 'http://127.0.0.1:3939/mcp'],
            ['codex', 'mcp', 'remove', 'google'],
        ]);
    });
});
