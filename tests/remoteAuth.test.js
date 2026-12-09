import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Every case drives the real `auth` CLI in separate processes, which is the
// behavior under test. Each case owns its own profile (and log file), because
// `auth start` sweeps the profile directory and several cases assert its exact
// contents; that isolation is what lets the cases run concurrently instead of
// paying for ~25 sequential process launches.
const root = await mkdtemp(path.join(tmpdir(), 'split-consent-'));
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

function run(args, { input = '', env = {}, timeout = 15000 } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, 'dist/index.js', 'auth', ...args], {
            env: { ...process.env, ...env }, windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
        const timer = setTimeout(() => { child.kill(); reject(new Error(`auth ${args.join(' ')} did not exit`)); }, timeout);
        child.once('error', (error) => { clearTimeout(timer); reject(error); });
        child.once('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
        // A child that rejects early (oversized input) may close stdin first.
        child.stdin.on('error', () => {});
        if (input !== null) child.stdin.end(input);
    });
}

// One isolated profile per test: its own flow directory and log file.
function profile() {
    const name = `p${randomBytes(6).toString('hex')}`;
    const dir = path.join(root, 'google-tools-mcp', name);
    const log = path.join(root, `${name}.log`);
    const env = { XDG_CONFIG_HOME: root, GOOGLE_MCP_PROFILE: name,
        GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret', GOOGLE_MCP_LOG_FILE: log };
    const cli = (args, input = '', extra = {}) => run(args, { input, env: { ...env, ...extra } });
    async function start(extra) {
        const result = await cli(['start'], '', extra);
        expect(result.status).toBe(0);
        const { flowId, authorizationUrl } = JSON.parse(result.stdout);
        const file = path.join(dir, 'oauth-' + flowId + '.json');
        const record = JSON.parse(await readFile(file, 'utf8'));
        const callback = record.redirectUri + '/?state=' + record.state + '&code=' + code;
        return { flowId, file, record, callback, result, authorizationUrl };
    }
    return { name, dir, log, env, cli, start };
}

test.concurrent('separate processes persist PKCE, validate the callback and allow one private exchange', async () => {
    const { dir, log, cli, start } = profile();
    const { flowId, file, record, callback, result, authorizationUrl } = await start();
    const url = new URL(authorizationUrl);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('state')).toBe(record.state);
    expect(url.searchParams.get('redirect_uri')).toBe(record.redirectUri);
    expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(record.verifier).digest('base64url'));
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    const args = ['complete', flowId];
    const bare = await cli(args, code);
    const mismatch = await cli(args, callback.replace(record.state, 'wrong'));
    const argv = await cli([...args, callback]);
    const success = await cli(args, callback, { EXPECT_VERIFIER: record.verifier, EXPECT_REDIRECT: record.redirectUri });
    const reuse = await cli(args, callback);
    expect(bare.stderr).toMatch(/full redirect/);
    expect(mismatch.stderr).toMatch(/state mismatch/);
    expect(argv.status).toBe(1);
    expect(success.status).toBe(0);
    expect(reuse.stderr).toMatch(/already used/);
    expect(await readdir(dir)).not.toContain(path.basename(file));
    expect(JSON.parse(await readFile(path.join(dir, 'token.json'))).refresh_token).toBe(refresh);
    const output = [result, bare, mismatch, argv, success, reuse].map(r => r.stdout + r.stderr).join('') + await readFile(log, 'utf8');
    for (const secret of [code, callback, record.verifier, refresh, access]) expect(output).not.toContain(secret);
}, 90000);

test.concurrent('split consent enforces the reported one-hour deadline and sweeps expired flows', async () => {
    const { dir, cli, start } = profile();
    const now = Date.UTC(2030, 0, 1);
    const deadline = now + 60 * 60_000;
    const at = time => ({ FAKE_NOW: String(time) });
    const flow = await start(at(now));
    expect(JSON.parse(flow.result.stdout).expiresAt).toBe(new Date(deadline).toISOString());
    expect(flow.record.expiresAt).toBe(deadline);
    const expiring = await start(at(now));
    const stale = await start(at(now));
    const success = await cli(['complete', flow.flowId], flow.callback, {
        ...at(deadline - 1), EXPECT_VERIFIER: flow.record.verifier, EXPECT_REDIRECT: flow.record.redirectUri,
    });
    expect(success.status).toBe(0);
    expect((await cli(['complete', expiring.flowId], expiring.callback, at(deadline + 1))).stderr)
        .toContain('Authorization link expired less than a minute ago. Run auth start again for a new link.');
    await start(at(deadline));
    expect(await readdir(dir)).not.toContain(path.basename(stale.file));
}, 90000);

test.concurrent.each([
    [10, -1, null],
    [10, 1, 'expired less than a minute ago'],
    [60, 0, 'expired less than a minute ago'],
    [60, 59_999, 'expired less than a minute ago'],
    [60, 60_000, 'expired 1 minute ago'],
])('honors a %i-minute record at deadline offset %i ms', async (minutes, offset, error) => {
    const { dir, cli, start } = profile();
    const now = Date.UTC(2030, 0, 1);
    const flow = await start({ FAKE_NOW: String(now) });
    const deadline = now + minutes * 60_000;
    if (minutes === 10) {
        // Older clients persisted their ten-minute deadline in the same record format.
        await writeFile(flow.file, JSON.stringify({ ...flow.record, expiresAt: deadline }));
    }
    const result = await cli(['complete', flow.flowId], flow.callback, {
        FAKE_NOW: String(deadline + offset), EXPECT_VERIFIER: flow.record.verifier, EXPECT_REDIRECT: flow.record.redirectUri,
    });
    expect(result.status).toBe(error ? 1 : 0);
    if (error) expect(result.stderr).toContain(error);
    expect(await readdir(dir)).not.toContain(path.basename(flow.file));
}, 30000);

test.concurrent('rejects a record with a deadline more than one hour ahead', async () => {
    const { dir, cli, start } = profile();
    const now = Date.UTC(2030, 0, 1);
    const clock = { FAKE_NOW: String(now) };
    const flow = await start(clock);
    await writeFile(flow.file, JSON.stringify({ ...flow.record, expiresAt: now + 60 * 60_000 + 1 }));
    const result = await cli(['complete', flow.flowId], flow.callback, clock);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Invalid pending record');
    expect(await readdir(dir)).not.toContain(path.basename(flow.file));
}, 30000);

test.concurrent('expired records are removed and exchange diagnostics cannot expose credentials', async () => {
    const { dir, log, cli, start } = profile();
    const now = Date.UTC(2030, 0, 1);
    const clock = { FAKE_NOW: String(now) };
    const first = await start(clock);
    await writeFile(first.file, JSON.stringify({ ...first.record, expiresAt: now - 12 * 60_000 }));
    const expired = await cli(['complete', first.flowId], first.callback, clock);
    expect(expired.stderr).toContain('expired 12 minutes ago. Run auth start again for a new link.');
    expect(await readdir(dir)).not.toContain(path.basename(first.file));
    const next = await start();
    const input = path.join(dir, 'private-input');
    await writeFile(input, next.callback, { mode: 0o600 });
    const token = path.join(dir, 'token.json');
    await writeFile(token, 'existing token');
    const failed = await cli(['complete', next.flowId, '--file', input], '', { FAIL_EXCHANGE: '1' });
    expect(failed.stderr).toMatch(/exchange failed \(invalid_grant\)/);
    expect(await readFile(token, 'utf8')).toBe('existing token');
    expect(await readdir(dir)).not.toContain(path.basename(next.file));
    expect((await cli(['complete', next.flowId], next.callback)).stderr).toMatch(/already used/);
    const output = failed.stdout + failed.stderr + await readFile(log, 'utf8');
    for (const secret of [code, next.callback, next.record.verifier, access]) expect(output).not.toContain(secret);
}, 90000);

test.concurrent.each([
    ['missing state', url => url.searchParams.delete('state')],
    ['access denied', url => url.searchParams.set('error', 'access_denied')],
    ['duplicate code', url => url.searchParams.append('code', code)],
    ['duplicate state', url => url.searchParams.append('state', 'another')],
    ['wrong host', url => { url.hostname = 'localhost'; }],
    ['wrong port', url => { url.port = '42'; }],
    ['wrong path', url => { url.pathname = '/other'; }],
])('rejects %s before consuming the flow', async (_, change) => {
    const { cli, start } = profile();
    const flow = await start();
    const url = new URL(flow.callback);
    change(url);
    expect((await cli(['complete', flow.flowId], url.href)).status).toBe(1);
    expect(await readFile(flow.file, 'utf8')).toContain(flow.record.verifier);
}, 30000);

test.concurrent.each(['../outside', 'a'.repeat(47), 'z'.repeat(48)])('rejects invalid identifier %s', async id => {
    expect((await profile().cli(['complete', id], code)).stderr).toMatch(/Usage/);
});

(process.platform === 'win32' ? test.skip : test.concurrent)('rejects world-readable callback file', async () => {
    const { cli, start } = profile();
    const flow = await start();
    const file = path.join(root, `public-input-${flow.flowId}`);
    await writeFile(file, flow.callback);
    await chmod(file, 0o644);
    expect((await cli(['complete', flow.flowId, '--file', file])).stderr).toMatch(/private callback file/);
});

test.concurrent('isolates profiles, sweeps corrupt records and removes failed publications', async () => {
    const { dir, cli, start } = profile();
    const first = await start();
    await writeFile(first.file, '{');
    const second = await start();
    expect(second.flowId).not.toBe(first.flowId);
    expect(await readdir(dir)).not.toContain(path.basename(first.file));
    const other = profile();
    expect((await cli(['complete', second.flowId], second.callback, { GOOGLE_MCP_PROFILE: other.name })).stderr).toMatch(/unknown/);
    await writeFile(second.file, JSON.stringify({ ...second.record, redirectUri: false }));
    expect((await cli(['complete', second.flowId], second.callback)).stderr).toMatch(/Run auth start again/);
    expect(await readdir(dir)).not.toContain(path.basename(second.file));
    const before = await readdir(dir);
    expect((await cli(['start'], '', { FAIL_PUBLISH: '1' })).status).toBe(1);
    expect(await readdir(dir)).toEqual(before);
}, 60000);

test.concurrent('concurrent completion permits one successful exchange', async () => {
    const { cli, start } = profile();
    const flow = await start();
    const complete = () => cli(['complete', flow.flowId], flow.callback,
        { EXPECT_VERIFIER: flow.record.verifier, EXPECT_REDIRECT: flow.record.redirectUri });
    expect((await Promise.all([complete(), complete()])).map(({ status }) => status).sort()).toEqual([0, 1]);
}, 30000);

test.concurrent('unsupported links fall back to exclusive creation', async () => {
    const { dir, cli } = profile();
    const result = await cli(['start'], '', { FAIL_PUBLISH: 'ENOTSUP' });
    expect(result.status).toBe(0);
    const { flowId } = JSON.parse(result.stdout);
    const file = path.join(dir, 'oauth-' + flowId + '.json');
    expect(JSON.parse(await readFile(file)).verifier).toHaveLength(43);
    expect(await readdir(dir)).not.toContain(path.basename(file) + '.tmp');
});

test.concurrent('rejects oversized stdin', async () => {
    expect((await profile().cli(['complete', 'a'.repeat(48)], 'x'.repeat(8193))).stderr).toMatch(/exceeds 8192/);
});

test.concurrent('times out waiting for stdin EOF', async () => {
    // stdin stays open (input null), so only the shortened 30s guard can end it.
    const result = await run(['complete', 'a'.repeat(48)], { input: null, env: { SHORT_TIMEOUT: '1', XDG_CONFIG_HOME: root } });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/input timed out/);
}, 15000);
