import path from 'node:path';
import { jest, expect, test } from '@jest/globals';
import { runUpdate } from '../dist/updateCommand.js';
import { fetchLatestVersion, versionReport, isNewerVersion } from '../dist/updateCheck.js';
import { formatDoctorReport } from '../dist/doctor.js';

const entrypointPath = path.resolve('global/google-tools-mcp/dist/index.js');
const options = () => ({
    installedVersion: '2.0.0', entrypointPath, fetchLatest: async () => '3.4.6',
    run: jest.fn(), read: async () => '{"version":"3.4.6"}', resolvePath: async value => value,
    inspectGlobal: async () => ({ indexPath: entrypointPath }),
});

test('global updates install and verify the exact version and explain restarts', async () => {
    const deps = options();
    const message = await runUpdate(deps);
    expect(deps.run).toHaveBeenCalledWith('npm install -g google-tools-mcp@3.4.6');
    expect(message).toMatch(/2\.0\.0 -> 3\.4\.6.*MCP clients.*google-tools-mcp restart/);
    await expect(runUpdate({ ...deps, read: async () => '{"version":"2.0.0"}' })).rejects.toThrow(/does not match/);
});

test('npx guides the launcher without modifying a global install or a checkout', async () => {
    const deps = options();
    expect(await runUpdate({ ...deps, entrypointPath: path.resolve('_npx/hash/node_modules/google-tools-mcp/dist/index.js') }))
        .toMatch(/npx -y google-tools-mcp@3.4.6/);
    await expect(runUpdate({ ...deps, entrypointPath: path.resolve('checkout/dist/index.js') })).rejects.toThrow(/original installation/);
    expect(deps.run).not.toHaveBeenCalled();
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
        const report = { healthy: false, version: versionReport('2.0.0', latest) };
        expect(formatDoctorReport(report)).toMatch(wording);
        expect(JSON.parse(formatDoctorReport(report, true)).version).toMatchObject({
            installedVersion: '2.0.0', latestVersion: latest, updateAvailable: available,
        });
    });
