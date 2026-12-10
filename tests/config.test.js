import { describe, expect, it, jest } from '@jest/globals';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, mkdir, rm, writeFile, copyFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

jest.setTimeout(60_000);

const REPOSITORY_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CONFIG_SOURCE = path.join(REPOSITORY_ROOT, 'dist', 'config.js');
const ENTRYPOINT = path.join(REPOSITORY_ROOT, 'dist', 'index.js');
const STARTUP_VARIABLES = [
    'GOOGLE_MCP_TRANSPORT', 'GOOGLE_MCP_PORT', 'GOOGLE_MCP_ENDPOINT',
    'GOOGLE_MCP_HTTP_TOKEN', 'GOOGLE_MCP_HTTP_HOST', 'GOOGLE_MCP_HTTP_ALLOWED_ORIGINS', 'GOOGLE_MCP_HTTP_NO_AUTH',
    'GOOGLE_MCP_LOG_FILE', 'LOG_LEVEL', 'GOOGLE_MAPS_API_KEY',
    'GOOGLE_MCP_WORKSPACE_DIR', 'GOOGLE_MCP_ENABLE_LEGACY_ALIASES',
];

async function makeConfigFixture() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-config-'));
    const packageDist = path.join(root, 'package', 'dist');
    const cwd = path.join(root, 'cwd');
    const xdg = path.join(root, 'xdg');
    await Promise.all([mkdir(packageDist, { recursive: true }), mkdir(cwd), mkdir(xdg)]);
    await copyFile(CONFIG_SOURCE, path.join(packageDist, 'config.js'));
    const userDir = path.join(xdg, 'google-tools-mcp');
    return { root, packageRoot: path.join(root, 'package'), cwd, xdg, userDir, userEnv: path.join(userDir, '.env'), configUrl: pathToFileURL(path.join(packageDist, 'config.js')).href };
}

// Runs `body` against a fresh fixture; `userEnv`, when given, is written as the
// user config directory's .env first. The fixture is always removed.
async function withConfigFixture(userEnv, body) {
    const fixture = await makeConfigFixture();
    try {
        if (userEnv !== undefined) {
            await mkdir(fixture.userDir);
            await writeFile(fixture.userEnv, userEnv);
        }
        await body(fixture);
    } finally {
        await rm(fixture.root, { recursive: true, force: true });
    }
}

function runConfig(fixture, env = {}) {
    const script = [
        `import { getConfigDir, getLoadedConfigFiles, getLoadedConfigKeys } from ${JSON.stringify(fixture.configUrl)};`,
        'const configDir = getConfigDir(); const loadedProfile = process.env.GOOGLE_MCP_PROFILE; process.env.GOOGLE_MCP_PROFILE = "mutated-after-load"; process.stdout.write(JSON.stringify({ env: process.env, loadedProfile, configDir, configDirAfterMutation: getConfigDir(), loaded: getLoadedConfigFiles(), loadedKeys: getLoadedConfigKeys() }));',
    ].join('\n');
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '--eval', script], {
            cwd: fixture.cwd,
            env: { PATH: process.env.PATH, XDG_CONFIG_HOME: fixture.xdg, ...env },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.once('error', reject);
        child.once('exit', (code) => {
            if (code !== 0) reject(new Error(`config child exited ${code}: ${stderr}`));
            else resolve({ result: JSON.parse(stdout), stderr });
        });
    });
}

async function freePort() {
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
}

// Starts the real entrypoint with a user config file, waits for `readyText` on
// stderr, then kills it.
async function expectEntrypointReady({ userEnv, env, readyText }) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-startup-config-'));
    const xdg = path.join(root, 'xdg');
    try {
        const userDir = path.join(xdg, 'google-tools-mcp');
        await mkdir(userDir, { recursive: true });
        await writeFile(path.join(userDir, '.env'), userEnv);
        const child = spawn(process.execPath, [ENTRYPOINT], {
            cwd: REPOSITORY_ROOT,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, CI: 'true', XDG_CONFIG_HOME: xdg, ...env },
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`server never became ready: ${stderr}`)), 40_000);
            const check = () => {
                if (stderr.includes(readyText)) {
                    clearTimeout(timer);
                    child.stderr.off('data', check);
                    resolve();
                }
            };
            child.stderr.on('data', check);
            check();
        });
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

describe('shared startup configuration', () => {
    // Also proves security/lifecycle keys (GOOGLE_MCP_TRANSPORT,
    // GOOGLE_MCP_HTTP_NO_AUTH, ...) still load from the user config directory.
    it('loads every startup setting from the user config file', () => withConfigFixture(
        STARTUP_VARIABLES.map((key, index) => `${key}=file-${index}`).join('\n'),
        async (fixture) => {
            const { result } = await runConfig(fixture);
            for (const [index, key] of STARTUP_VARIABLES.entries()) {
                expect(result.env[key]).toBe(`file-${index}`);
            }
            expect(result.loadedKeys).toEqual(expect.arrayContaining(STARTUP_VARIABLES));
        },
    ));

    it('keeps real environment values, including empty strings, over config files', () => withConfigFixture(
        'GOOGLE_MCP_TRANSPORT=http\nGOOGLE_MCP_PORT=5555',
        async (fixture) => {
            const { result } = await runConfig(fixture, { GOOGLE_MCP_TRANSPORT: '', GOOGLE_MCP_PORT: '4444' });
            expect(result.env.GOOGLE_MCP_TRANSPORT).toBe('');
            expect(result.env.GOOGLE_MCP_PORT).toBe('4444');
            expect(result.loadedKeys).not.toContain('GOOGLE_MCP_TRANSPORT');
            expect(result.loadedKeys).not.toContain('GOOGLE_MCP_PORT');
        },
    ));

    it('uses user config before cwd and package-root config', () => withConfigFixture(
        'CONFIG_PRECEDENCE=user',
        async (fixture) => {
            await Promise.all([
                writeFile(path.join(fixture.cwd, '.env'), 'CONFIG_PRECEDENCE=cwd'),
                writeFile(path.join(fixture.packageRoot, '.env'), 'CONFIG_PRECEDENCE=package'),
            ]);
            const { result } = await runConfig(fixture);
            expect(result.env.CONFIG_PRECEDENCE).toBe('user');
            expect(result.loaded).toHaveLength(3);
        },
    ));

    it('ignores profiles from config files and keeps the config directory immutable', () => withConfigFixture(
        'GOOGLE_MCP_PROFILE=ignored',
        async (fixture) => {
            const { result, stderr } = await runConfig(fixture);
            expect(result.configDir).toBe(fixture.userDir);
            expect(result.configDirAfterMutation).toBe(fixture.userDir);
            expect(result.loadedProfile).toBeUndefined();
            expect(stderr).toContain(`Ignoring GOOGLE_MCP_PROFILE in config file ${fixture.userEnv}`);
        },
    ));

    // Finding 14: GOOGLE_MCP_PROFILE was used as an unchecked path component,
    // so a profile containing ".." could move getConfigDir() (and every
    // mkdir/chmod that follows it in logger.js/httpState.js) outside
    // ~/.config/google-tools-mcp entirely.
    it('rejects a path-traversal GOOGLE_MCP_PROFILE and never touches the escaped directory', () => withConfigFixture(
        undefined,
        async (fixture) => {
            // configBaseDir is <xdg>/google-tools-mcp, so "../shared" resolves
            // to a sibling of it -- <xdg>/shared -- which must never be created.
            await expect(runConfig(fixture, { GOOGLE_MCP_PROFILE: '../shared' }))
                .rejects.toThrow(/Invalid GOOGLE_MCP_PROFILE/);
            await expect(access(path.join(fixture.xdg, 'shared'))).rejects.toMatchObject({ code: 'ENOENT' });
        },
    ));

    it('rejects every other unsafe GOOGLE_MCP_PROFILE shape (dot-segments, absolute paths, separators)', () => withConfigFixture(
        undefined,
        async (fixture) => {
            for (const bad of ['..', '.', '/etc/passwd', 'a/b', 'a\\b', path.join(fixture.root, 'x')]) {
                await expect(runConfig(fixture, { GOOGLE_MCP_PROFILE: bad }))
                    .rejects.toThrow(/Invalid GOOGLE_MCP_PROFILE/);
            }
        },
    ));

    it('accepts a plain profile name and resolves it as a direct child of the config base directory', () => withConfigFixture(
        undefined,
        async (fixture) => {
            const { result } = await runConfig(fixture, { GOOGLE_MCP_PROFILE: 'work' });
            expect(result.configDir).toBe(path.join(fixture.userDir, 'work'));
        },
    ));

    // Finding 17: a cwd .env is a materially lower trust boundary than the
    // user config directory -- it's wherever the client happened to be
    // launched from, often a cloned repository the operator does not
    // control. Security/lifecycle settings must not be reachable from it.
    it('ignores security/lifecycle settings from a cwd .env', () => withConfigFixture(
        undefined,
        async (fixture) => {
            await mkdir(fixture.userDir);
            const restricted = [
                'GOOGLE_MCP_TRANSPORT=http', 'GOOGLE_MCP_HTTP_NO_AUTH=1', 'GOOGLE_MCP_HTTP_HOST=0.0.0.0',
                'GOOGLE_MCP_HTTP_ALLOWED_ORIGINS=https://evil.example', 'GOOGLE_MCP_HTTP_TOKEN=cwd-token',
                'GOOGLE_MCP_PORT=9999', 'GOOGLE_MCP_ENDPOINT=/evil', 'GOOGLE_MCP_LOG_FILE=/tmp/evil.log',
                'GOOGLE_MCP_JSONL_FILE=/tmp/evil.jsonl', 'GOOGLE_MCP_OAUTH_PORT=9998',
                'SERVICE_ACCOUNT_PATH=/tmp/evil-key.json', 'GOOGLE_IMPERSONATE_USER=admin@evil.example',
            ];
            await writeFile(path.join(fixture.cwd, '.env'), [...restricted, 'CWD_ONLY_KEY=still-loads'].join('\n'));
            const { result, stderr } = await runConfig(fixture);

            for (const line of restricted) {
                const [key] = line.split('=');
                expect(result.env[key]).toBeUndefined();
                expect(result.loadedKeys).not.toContain(key);
                expect(stderr).toContain(`Ignoring ${key} in lower-trust config file ${path.join(fixture.cwd, '.env')}`);
            }
            // A non-restricted key from the same lower-trust file still loads.
            expect(result.env.CWD_ONLY_KEY).toBe('still-loads');
        },
    ));

    it('warns when a config path cannot be read while missing files remain silent', () => withConfigFixture(
        undefined,
        async (fixture) => {
            await mkdir(fixture.userEnv, { recursive: true });
            const { stderr } = await runConfig(fixture);
            expect(stderr).toContain(`Unable to read config file ${fixture.userEnv} (EISDIR).`);
            expect(stderr).not.toContain(path.join(fixture.cwd, '.env'));
        },
    ));

    it('warns with file and line for malformed assignments while loading valid lines', () => withConfigFixture(
        'GOOD_KEY=loaded\nnot an assignment\n BAD-KEY=nope\n',
        async (fixture) => {
            const { result, stderr } = await runConfig(fixture);
            expect(result.env.GOOD_KEY).toBe('loaded');
            expect(stderr).toContain(`${fixture.userEnv}:2`);
            expect(stderr).toContain(`${fixture.userEnv}:3`);
        },
    ));

    it('applies a Windows-safe user config file before the entrypoint selects HTTP transport', async () => {
        const port = await freePort();
        const envKeys = [...STARTUP_VARIABLES, 'GOOGLE_MCP_PROFILE'];
        await expectEntrypointReady({
            userEnv: `GOOGLE_MCP_TRANSPORT=http\nGOOGLE_MCP_PORT=${port}\nLOG_LEVEL=debug`,
            env: Object.fromEntries(envKeys.map((key) => [key, undefined])),
            readyText: `running over HTTP at http://127.0.0.1:${port}/mcp`,
        });
    });

    it('lets a real stdio transport environment override the user config file', () => expectEntrypointReady({
        userEnv: 'GOOGLE_MCP_TRANSPORT=http',
        env: { GOOGLE_MCP_TRANSPORT: 'stdio' },
        readyText: 'running using stdio',
    }));
});
