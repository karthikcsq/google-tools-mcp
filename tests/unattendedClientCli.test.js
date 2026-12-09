import { expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Below the 120s scenario budget, so a hung child fails its own step with a
// clear message instead of an opaque Jest timeout that cannot interrupt it.
const CHILD_TIMEOUT_MS = 40_000;

function cli(args, env) {
    const result = spawnSync(process.execPath, ['dist/index.js', ...args], { env, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
    if (result.error) {
        const reason = result.error.code === 'ETIMEDOUT' ? `timed out after ${CHILD_TIMEOUT_MS / 1000}s` : result.error.message;
        throw new Error(`google-tools-mcp ${args.join(' ')} ${reason}.\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
    }
    return result;
}

it('reconciles both client CLIs, reports partial failures and refuses a live port change before writing', async () => {
    const root = process.env.CODEX_HOME;
    await mkdir(root, { recursive: true });
    const bin = path.join(root, 'bin');
    await mkdir(bin);
    const fixture = path.join(bin, 'client.cjs');
    await writeFile(fixture, `
        const fs = require('fs'), path = require('path');
        const [name, ...args] = process.argv.slice(2);
        const target = path.join(process.env.CODEX_HOME, name + '.json');
        if (args.includes('--version')) process.exit(0);
        if (args.includes('get')) {
            if (process.env.BAD_ENTRY) { console.log('unknown'); process.exit(0); }
            if (!fs.existsSync(target)) { console.error("No MCP server named 'google'"); process.exit(1); }
            console.log(fs.readFileSync(target, 'utf8')); process.exit(0);
        }
        if (args.includes('remove')) { fs.unlinkSync(target); process.exit(0); }
        if (args.includes('add')) {
            fs.writeFileSync(target + '.argv', JSON.stringify(args));
            const entry = {command: args[args.indexOf('--')+1], args: args.slice(args.indexOf('--')+2), env:{}};
            for(let i=0;i<args.length;i++) if(args[i]==='--env'){const [k,v]=args[++i].split('=');entry.env[k]=v;}
            fs.writeFileSync(target,JSON.stringify(entry));
            if(name==='claude') fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR,'.claude.json'),JSON.stringify({mcpServers:{google:entry}}));
        }`);
    const env = { ...process.env, PATH: bin, CLAUDE_CONFIG_DIR: root, GOOGLE_CLIENT_ID: 'fixture', GOOGLE_CLIENT_SECRET: 'fixture-secret' };
    const run = (args, override = {}) => cli(['setup', '--json', '--transport', 'stdio', '--profile', 'fixture', ...args], { ...env, ...override });
    expect(JSON.parse(run(['--client', 'claude']).stderr).error).toMatch(/Install/);
    for (const name of ['claude', 'codex']) {
        const win = process.platform === 'win32';
        const shim = path.join(bin, name + (win ? '.cmd' : ''));
        await writeFile(shim, win ? '@"' + process.execPath + '" "' + fixture + '" ' + name + ' %*\r\n' : '#!/bin/sh\nexec "' + process.execPath + '" "' + fixture + '" ' + name + ' "$@"\n');
        await chmod(shim, 0o755);
    }
    const args = ['--client', 'claude', '--client', 'codex'];
    const partial = run(args, { BAD_ENTRY: '1' });
    expect(JSON.parse(partial.stderr)).toMatchObject({ error: expect.stringMatching(/unknown/), changes: expect.arrayContaining(['claude']) });
    const result = run(args);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout).clients).toEqual({ claude: 'unchanged', codex: 'added' });
    const argv = JSON.parse(await readFile(path.join(root, 'claude.json.argv'), 'utf8'));
    expect(argv).toEqual(expect.arrayContaining(['--env', 'GOOGLE_MCP_PROFILE=fixture']));
    const { createServer } = await import('node:net');
    const socket = createServer();
    await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    const httpArgs = ['--client', 'codex', '--transport', 'http', '--port', String(port)];
    try {
        const profileDir = path.join(env.XDG_CONFIG_HOME, 'google-tools-mcp', 'fixture');
        const before = await readFile(path.join(profileDir, '.env'), 'utf8');
        const failed = run(httpArgs, { BAD_ENTRY: '1' });
        expect(JSON.parse(failed.stderr).error).toMatch(/unknown/);
        expect(await readFile(path.join(profileDir, '.env'), 'utf8')).toBe(before);
        await expect(readFile(path.join(profileDir, 'http-server.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        const http = run(httpArgs);
        expect(http.stderr).toBe('');
        expect(JSON.parse(http.stdout).clients.codex).toBe('replaced');
        const registered = JSON.parse(await readFile(path.join(root, 'codex.json.argv'), 'utf8'));
        expect(registered).toEqual(expect.arrayContaining(['--bearer-token-env-var', 'GOOGLE_MCP_HTTP_TOKEN']));
        const config = path.join(env.XDG_CONFIG_HOME, 'google-tools-mcp', 'fixture', '.env');
        const previous = await readFile(config, 'utf8');
        const refused = run([...httpArgs.slice(0, -1), String(port === 65535 ? 65534 : port + 1)]);
        expect(JSON.parse(refused.stderr).error).toMatch(/google-tools-mcp stop/);
        expect(await readFile(config, 'utf8')).toBe(previous);
        const statePath = path.join(profileDir, 'http-server.json');
        const stale = JSON.parse(await readFile(statePath, 'utf8'));
        const stop = cli(['stop'], { ...env, GOOGLE_MCP_PROFILE: 'fixture' });
        expect(stop.status).toBe(0);
        stale.port = port === 65535 ? 65534 : port + 1;
        await writeFile(statePath, JSON.stringify(stale), { mode: 0o600 });
        const restarted = run(httpArgs);
        expect(restarted.stderr).toBe('');
        expect(JSON.parse(restarted.stdout).ok).toBe(true);
    } finally {
        // Best-effort cleanup: a failure here must not mask the scenario's error.
        spawnSync(process.execPath, ['dist/index.js', 'stop'], { env: { ...env, GOOGLE_MCP_PROFILE: 'fixture' }, timeout: CHILD_TIMEOUT_MS });
    }
// One stateful scenario: seven real `setup` runs (each launching the fixture
// client CLIs) plus a shared HTTP service start and stop. About 14s on an idle
// machine, so it needs more than the 30s module-loading budget on a busy one.
}, 120_000);
