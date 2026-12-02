import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const root = await mkdtemp(path.join(tmpdir(), 'split-consent-'));
const profile = path.join(root, 'google-tools-mcp', 'example');
const preload = path.join(root, 'mock-google.mjs');
const code = 'synthetic-test-code';
const refresh = 'synthetic-refresh-token';
const access = 'synthetic-access-token';
beforeAll(async () => {
    const library = createRequire(import.meta.url).resolve('google-auth-library');
    await writeFile(preload, `
        import google from ${JSON.stringify(pathToFileURL(library).href)};
        google.OAuth2Client.prototype.getToken = async function ({ code, codeVerifier }) {
            if (process.env.FAIL_EXCHANGE) throw new Error([code, codeVerifier, '${access}'].join(' '));
            if (code !== '${code}' || codeVerifier !== process.env.EXPECT_VERIFIER) throw new Error('bad exchange');
            return { tokens: { refresh_token: '${refresh}', access_token: '${access}' } };
        };
    `);
});
afterAll(() => rm(root, { recursive: true, force: true }));

function cli(args, input = '', env = {}) {
    return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, 'dist/index.js', 'auth', ...args], {
        encoding: 'utf8', input, timeout: 15000,
        env: { ...process.env, XDG_CONFIG_HOME: root, GOOGLE_MCP_PROFILE: 'example',
            GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
            GOOGLE_MCP_LOG_FILE: path.join(root, 'test.log'), ...env },
    });
}

async function start() {
    const result = cli(['start']);
    expect(result.status).toBe(0);
    const { flowId, authorizationUrl } = JSON.parse(result.stdout);
    const file = path.join(profile, 'oauth-' + flowId + '.json');
    const record = JSON.parse(await readFile(file, 'utf8'));
    const callback = record.redirectUri + '/?state=' + record.state + '&code=' + code;
    return { flowId, file, record, callback, result, authorizationUrl };
}

test('separate processes persist PKCE, validate the callback and allow one private exchange', async () => {
    const { flowId, file, record, callback, result, authorizationUrl } = await start();
    const url = new URL(authorizationUrl);
    expect(url.searchParams.get('state')).toBe(record.state);
    expect(url.searchParams.get('redirect_uri')).toBe(record.redirectUri);
    expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(record.verifier).digest('base64url'));
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    const args = ['complete', flowId];
    const bare = cli(args, code);
    const mismatch = cli(args, callback.replace(record.state, 'wrong'));
    const argv = cli([...args, callback]);
    const success = cli(args, callback, { EXPECT_VERIFIER: record.verifier });
    const reuse = cli(args, callback);
    expect(bare.stderr).toMatch(/full redirect/);
    expect(mismatch.stderr).toMatch(/state mismatch/);
    expect(argv.status).toBe(1);
    expect(success.status).toBe(0);
    expect(reuse.stderr).toMatch(/already used/);
    expect(await readdir(profile)).not.toContain(path.basename(file));
    expect(JSON.parse(await readFile(path.join(profile, 'token.json'))).refresh_token).toBe(refresh);
    const output = [result, bare, mismatch, argv, success, reuse].map(r => r.stdout + r.stderr).join('') + await readFile(path.join(root, 'test.log'), 'utf8');
    for (const secret of [code, callback, record.verifier, refresh, access]) expect(output).not.toContain(secret);
}, 90000);

test('expired records are removed and exchange diagnostics cannot expose credentials', async () => {
    const first = await start();
    await writeFile(first.file, JSON.stringify({ ...first.record, expiresAt: Date.now() - 1 }));
    expect(cli(['complete', first.flowId], first.callback).stderr).toMatch(/expired/);
    expect(await readdir(profile)).not.toContain(path.basename(first.file));
    const next = await start();
    const input = path.join(root, 'private-input');
    await writeFile(input, next.callback, { mode: 0o600 });
    const failed = cli(['complete', next.flowId, '--file', input], '', { FAIL_EXCHANGE: '1' });
    expect(failed.stderr).toMatch(/exchange failed/);
    const output = failed.stdout + failed.stderr + await readFile(path.join(root, 'test.log'), 'utf8');
    for (const secret of [code, next.callback, next.record.verifier, access]) expect(output).not.toContain(secret);
}, 90000);
