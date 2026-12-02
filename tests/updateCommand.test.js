import path from 'node:path';
import { jest, expect, test } from '@jest/globals';
import { runUpdate } from '../dist/updateCommand.js';
import { fetchLatestVersion, versionMessage, versionReport, isNewerVersion } from '../dist/updateCheck.js';
import { applyDoctorVersion, formatDoctorReport } from '../dist/doctor.js';

const entrypointPath = path.resolve('global/google-tools-mcp/dist/index.js');
const options = () => ({
    installedVersion: '2.0.0', entrypointPath, fetchLatest: async () => '3.4.6',
    run: jest.fn().mockResolvedValue(path.resolve('global')), read: async () => '{"version":"3.4.6"}', resolvePath: async value => value,
    httpStatus: async () => ({ healthy: true }),
});

test('global updates install and verify the exact version and explain restarts', async () => {
    const deps = options();
    const message = await runUpdate(deps);
    expect(deps.run).toHaveBeenCalledWith(['npm', 'install', '-g', 'google-tools-mcp@3.4.6']);
    expect(message).toMatch(/2\.0\.0 -> 3\.4\.6.*MCP clients.*google-tools-mcp restart/);
    await expect(runUpdate({ ...deps, read: async () => '{"version":"2.0.0"}' })).rejects.toThrow(/does not match/);
});

test('npx guides the launcher without modifying a global install or a checkout', async () => {
    const deps = options();
    expect(await runUpdate({ ...deps, entrypointPath: path.resolve('_npx/hash/node_modules/google-tools-mcp/dist/index.js') }))
        .toMatch(/npx -y google-tools-mcp@3.4.6/);
    await expect(runUpdate({ ...deps, entrypointPath: path.resolve('checkout/dist/index.js') })).rejects.toThrow(/original installation/);
    expect(deps.run).not.toHaveBeenCalledWith(expect.arrayContaining(['install']));
});

test('published next competes with stable only for prerelease users', async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => ({ latest: '3.4.6', next: '4.0.0-rc.10' }) });
    const candidate = await fetchLatestVersion({ currentVersion: '4.0.0-rc.9', fetchImpl });
    expect(isNewerVersion('4.0.0-rc.9', candidate)).toBe(true);
    expect(isNewerVersion('4.0.0-rc.10', '4.0.0')).toBe(true);
    expect(isNewerVersion('3.4.6', candidate)).toBe(false);
    expect(await fetchLatestVersion({ currentVersion: '3.4.6', fetchImpl: async () => ({
        ok: true, json: async () => ({ version: candidate }),
    }) })).toBeNull();
});

test.each([['3.4.6', true, /MAJOR UPDATE/], [null, null, /registry unavailable/]])(
    'doctor reports latest %s and update availability %s in both formats', (latest, available, wording) => {
        const report = { healthy: true, problems: [] };
        expect(applyDoctorVersion(report, versionReport('2.0.0', latest))).toBe(latest ? 1 : 0);
        expect(formatDoctorReport(report)).toMatch(wording);
        expect(JSON.parse(formatDoctorReport(report, true)).version).toMatchObject({
            installedVersion: '2.0.0', latestVersion: latest, updateAvailable: available,
        });
    });

test('resolves prefix aliases but refuses packages linked to a checkout', async () => {
    const deps = options();
    const alias = path.resolve('alias');
    deps.run.mockResolvedValue(alias);
    deps.resolvePath = async value => value === alias ? path.resolve('global') : value;
    expect(await runUpdate(deps)).toMatch(/shared HTTP service is running old code/);
    const checkout = path.resolve('checkout/dist/index.js');
    deps.resolvePath = async value => value === alias ? path.resolve('global') : checkout;
    await expect(runUpdate(deps)).rejects.toThrow(/original installation method/);
});

test.each([['EACCES', /prefix isn't writable/], [1, /npm install failed \(exit 1\)/]])(
    'reports npm failure %s without leaking stderr', async (code, message) => {
        const deps = options();
        deps.run.mockResolvedValueOnce(path.resolve('global')).mockRejectedValueOnce(
            Object.assign(new Error('/private/example'), { code, stderr: '/private/example' }));
        const failure = await runUpdate(deps).catch(error => error.message);
        expect(failure).toMatch(message);
        expect(failure).not.toContain('/private');
    });

test('normalizes versions, rejects shell text, and handles an unpublished next tag', async () => {
    const response = body => async () => ({ ok: true, json: async () => body });
    expect(await fetchLatestVersion({ fetchImpl: response({ version: ' v3.4.6 ' }) })).toBe('3.4.6');
    expect(await fetchLatestVersion({ fetchImpl: response({ version: '3.4.6 & command' }) })).toBeNull();
    expect(await fetchLatestVersion({ currentVersion: '4.0.0-rc.10', fetchImpl: response({ latest: '3.4.6' }) })).toBe('3.4.6');
});

test('uses the configured registry for prerelease tags and explains an ahead prerelease', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, json: async () => ({ latest: '3.4.6' }) }));
    await fetchLatestVersion({ currentVersion: '4.0.0-rc.14', url: 'https://mirror.example/npm/google-tools-mcp/latest', fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://mirror.example/npm/-/package/google-tools-mcp/dist-tags');
    expect(versionMessage(versionReport('4.0.0-rc.14', '3.4.6'))).toContain("You're on a prerelease newer than the latest stable (3.4.6)");
});

test('accepts a real directory junction in the global prefix', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'update-prefix-'));
    try {
        const root = path.join(dir, 'global');
        const alias = path.join(dir, 'alias');
        const entry = path.join(root, 'google-tools-mcp', 'dist', 'index.js');
        await fs.mkdir(path.dirname(entry), { recursive: true });
        await fs.writeFile(entry, '');
        try { await fs.symlink(root, alias, 'junction'); }
        catch (error) { if (['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) return; throw error; }
        expect(await runUpdate({ ...options(), resolvePath: fs.realpath, entrypointPath: entry, run: async () => alias })).toMatch(/Updated/);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('gives fixed messages for missing npm and unreadable manifests', async () => {
    await expect(runUpdate({ ...options(), run: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); } })).rejects.toThrow('npm not found');
    await expect(runUpdate({ ...options(), read: async () => { throw new Error('/private'); } })).rejects.toThrow('Could not read the installed package manifest.');
});
