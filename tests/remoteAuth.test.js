import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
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
        import fs from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        if (process.env.FAKE_NOW) Date.now = () => Number(process.env.FAKE_NOW);
        if (process.env.FAIL_PUBLISH) {
            fs.link = async () => { throw Object.assign(new Error('simulated publication failure'), { code: process.env.FAIL_PUBLISH }); };
            syncBuiltinESMExports();
        }
        if (process.env.SHORT_TIMEOUT) {
            const original = globalThis.setTimeout;
            globalThis.setTimeout = (fn, ms, ...args) => original(fn, ms === 30000 ? 20 : ms, ...args);
        }
        import google from ${JSON.stringify(pathToFileURL(library).href)};
        google.OAuth2Client.prototype.getToken = async function ({ code, codeVerifier }) {
            if (process.env.FAIL_EXCHANGE) throw Object.assign(new Error(codeVerifier), { response: { data: { error: 'invalid_grant', error_description: code } } });
            if (this.redirectUri !== process.env.EXPECT_REDIRECT || code !== '${code}' || codeVerifier !== process.env.EXPECT_VERIFIER) throw new Error('bad exchange');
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

async function start(env) {
    const result = cli(['start'], '', env);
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
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe(record.state);
    expect(url.searchParams.get('redirect_uri')).toBe(record.redirectUri);
    expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(record.verifier).digest('base64url'));
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    const args = ['complete', flowId];
    const bare = cli(args, code);
    const mismatch = cli(args, callback.replace(record.state, 'wrong'));
    const argv = cli([...args, callback]);
    const success = cli(args, callback, { EXPECT_VERIFIER: record.verifier, EXPECT_REDIRECT: record.redirectUri });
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

test('split consent enforces the reported one-hour deadline and sweeps expired flows', async () => {
    const now = Date.UTC(2030, 0, 1);
    const deadline = now + 60 * 60_000;
    const at = time => ({ FAKE_NOW: String(time) });
    const flow = await start(at(now));
    expect(JSON.parse(flow.result.stdout).expiresAt).toBe(new Date(deadline).toISOString());
    expect(flow.record.expiresAt).toBe(deadline);
    const expiring = await start(at(now));
    const stale = await start(at(now));
    const success = cli(['complete', flow.flowId], flow.callback, {
        ...at(deadline - 1), EXPECT_VERIFIER: flow.record.verifier, EXPECT_REDIRECT: flow.record.redirectUri,
    });
    expect(success.status).toBe(0);
    expect(cli(['complete', expiring.flowId], expiring.callback, at(deadline + 1)).stderr)
        .toContain('Authorization link expired less than a minute ago. Run auth start again for a new link.');
    await start(at(deadline));
    expect(await readdir(profile)).not.toContain(path.basename(stale.file));
}, 90000);

test.each([
    [10, -1, null],
    [10, 1, 'expired less than a minute ago'],
    [60, 0, 'expired less than a minute ago'],
    [60, 59_999, 'expired less than a minute ago'],
    [60, 60_000, 'expired 1 minute ago'],
])('honors a %i-minute record at deadline offset %i ms', async (minutes, offset, error) => {
    const now = Date.UTC(2030, 0, 1);
    const flow = await start({ FAKE_NOW: String(now) });
    const deadline = now + minutes * 60_000;
    if (minutes === 10) {
        // Older clients persisted their ten-minute deadline in the same record format.
        await writeFile(flow.file, JSON.stringify({ ...flow.record, expiresAt: deadline }));
    }
    const result = cli(['complete', flow.flowId], flow.callback, {
        FAKE_NOW: String(deadline + offset), EXPECT_VERIFIER: flow.record.verifier, EXPECT_REDIRECT: flow.record.redirectUri,
    });
    expect(result.status).toBe(error ? 1 : 0);
    if (error) expect(result.stderr).toContain(error);
    expect(await readdir(profile)).not.toContain(path.basename(flow.file));
}, 30000);

test('rejects a record with a deadline more than one hour ahead', async () => {
    const now = Date.UTC(2030, 0, 1);
    const clock = { FAKE_NOW: String(now) };
    const flow = await start(clock);
    await writeFile(flow.file, JSON.stringify({ ...flow.record, expiresAt: now + 60 * 60_000 + 1 }));
    const result = cli(['complete', flow.flowId], flow.callback, clock);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Invalid pending record');
    expect(await readdir(profile)).not.toContain(path.basename(flow.file));
}, 30000);

test('expired records are removed and exchange diagnostics cannot expose credentials', async () => {
    const first = await start();
    await writeFile(first.file, JSON.stringify({ ...first.record, expiresAt: Date.now() - 12 * 60_000 }));
    expect(cli(['complete', first.flowId], first.callback).stderr).toContain('expired 12 minutes ago. Run auth start again for a new link.');
    expect(await readdir(profile)).not.toContain(path.basename(first.file));
    const next = await start();
    const input = path.join(root, 'private-input');
    await writeFile(input, next.callback, { mode: 0o600 });
    const token = path.join(profile, 'token.json');
    await writeFile(token, 'existing token');
    const failed = cli(['complete', next.flowId, '--file', input], '', { FAIL_EXCHANGE: '1' });
    expect(failed.stderr).toMatch(/exchange failed \(invalid_grant\)/);
    expect(await readFile(token, 'utf8')).toBe('existing token');
    expect(await readdir(profile)).not.toContain(path.basename(next.file));
    expect(cli(['complete', next.flowId], next.callback).stderr).toMatch(/already used/);
    const output = failed.stdout + failed.stderr + await readFile(path.join(root, 'test.log'), 'utf8');
    for (const secret of [code, next.callback, next.record.verifier, access]) expect(output).not.toContain(secret);
}, 90000);

test.each([
    ['missing state', url => url.searchParams.delete('state')],
    ['access denied', url => url.searchParams.set('error', 'access_denied')],
    ['duplicate code', url => url.searchParams.append('code', code)],
    ['duplicate state', url => url.searchParams.append('state', 'another')],
    ['wrong host', url => { url.hostname = 'localhost'; }],
    ['wrong port', url => { url.port = '42'; }],
    ['wrong path', url => { url.pathname = '/other'; }],
])('rejects %s before consuming the flow', async (_, change) => {
    const flow = await start();
    const url = new URL(flow.callback);
    change(url);
    expect(cli(['complete', flow.flowId], url.href).status).toBe(1);
    expect(await readFile(flow.file, 'utf8')).toContain(flow.record.verifier);
}, 30000);

test.each(['../outside', 'a'.repeat(47), 'z'.repeat(48)])('rejects invalid identifier %s', id => {
    expect(cli(['complete', id], code).stderr).toMatch(/Usage/);
});

(process.platform === 'win32' ? test.skip : test)('rejects world-readable callback file', async () => {
    const flow = await start();
    const file = path.join(root, 'public-input');
    await writeFile(file, flow.callback);
    await chmod(file, 0o644);
    expect(cli(['complete', flow.flowId, '--file', file]).stderr).toMatch(/private callback file/);
});

test('isolates profiles, sweeps corrupt records and removes failed publications', async () => {
    const first = await start();
    await writeFile(first.file, '{');
    const second = await start();
    expect(second.flowId).not.toBe(first.flowId);
    expect(await readdir(profile)).not.toContain(path.basename(first.file));
    expect(cli(['complete', second.flowId], second.callback, { GOOGLE_MCP_PROFILE: 'other' }).stderr).toMatch(/unknown/);
    await writeFile(second.file, JSON.stringify({ ...second.record, redirectUri: false }));
    expect(cli(['complete', second.flowId], second.callback).stderr).toMatch(/Run auth start again/);
    expect(await readdir(profile)).not.toContain(path.basename(second.file));
    const before = await readdir(profile);
    expect(cli(['start'], '', { FAIL_PUBLISH: '1' }).status).toBe(1);
    expect(await readdir(profile)).toEqual(before);
}, 60000);

test('concurrent completion permits one successful exchange', async () => {
    const flow = await start();
    function complete() {
        const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'dist/index.js', 'auth', 'complete', flow.flowId], {
            env: { ...process.env, XDG_CONFIG_HOME: root, GOOGLE_MCP_PROFILE: 'example', GOOGLE_CLIENT_ID: 'test-client',
                GOOGLE_CLIENT_SECRET: 'test-secret', EXPECT_VERIFIER: flow.record.verifier, EXPECT_REDIRECT: flow.record.redirectUri },
        });
        child.stdin.end(flow.callback);
        return new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
    }
    expect((await Promise.all([complete(), complete()])).sort()).toEqual([0, 1]);
}, 30000);

test('unsupported links fall back to exclusive creation', async () => {
    const result = cli(['start'], '', { FAIL_PUBLISH: 'ENOTSUP' });
    expect(result.status).toBe(0);
    const { flowId } = JSON.parse(result.stdout);
    const file = path.join(profile, 'oauth-' + flowId + '.json');
    expect(JSON.parse(await readFile(file)).verifier).toHaveLength(43);
    expect(await readdir(profile)).not.toContain(path.basename(file) + '.tmp');
});

test('rejects oversized stdin', () => {
    expect(cli(['complete', 'a'.repeat(48)], 'x'.repeat(8193)).stderr).toMatch(/exceeds 8192/);
});

test('times out waiting for stdin EOF', async () => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'dist/index.js', 'auth', 'complete', 'a'.repeat(48)], {
        env: { ...process.env, SHORT_TIMEOUT: '1', XDG_CONFIG_HOME: root },
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    expect(await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve))).toBe(1);
    expect(stderr).toMatch(/input timed out/);
}, 15000);
