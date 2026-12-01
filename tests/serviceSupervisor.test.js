import { describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLaunchAgentPlist, buildSupervisedServiceRuntime, buildSystemdUnit, buildWindowsTaskXml, getSupervisorIdentity, installSupervisor, removeSupervisor } from '../dist/service/supervisor.js';

const launch = { command: process.execPath, args: [path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js')], source: 'test' };

describe('per-user supervisor integration', () => {
    it('renders absolute shell-free platform definitions without bearer-token leakage', () => {
        const configDir = path.join(os.tmpdir(), 'google-tools-mcp-supervisor-contract');
        const runtime = { ...buildSupervisedServiceRuntime({ configDir, profile: 'work', launch, env: { GOOGLE_MCP_HTTP_TOKEN: 'never-render-this', GOOGLE_MCP_PORT: '4040' } }), runtimePath: path.join(configDir, 'http-service-runtime.json') };
        const windows = buildWindowsTaskXml(runtime);
        const mac = buildLaunchAgentPlist(runtime, { label: 'com.google-tools-mcp-work' });
        const linux = buildSystemdUnit(runtime, { unit: 'google-tools-mcp-work.service' });
        for (const rendered of [windows, mac, linux]) {
            expect(rendered).toContain(path.basename(runtime.nodePath));
            expect(rendered).toContain(path.basename(runtime.supervisedEntryPath));
            expect(rendered).not.toContain('never-render-this');
        }
        expect(windows).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
        expect(windows).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
        expect(windows).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>');
    });

    it('installs and removes only the predictable Windows task through argv commands', async () => {
        const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-supervisor-'));
        const calls = [];
        const run = jest.fn(async (argv) => { calls.push(argv); return ''; });
        try {
            const installed = await installSupervisor({ configDir, profile: 'work', launch, env: {}, platform: 'win32', run });
            expect(installed).toMatchObject({ status: 'installed', name: expect.stringMatching(/^GoogleToolsMcp-work-[a-f0-9]{12}$/) });
            expect(calls).toEqual([
                ['schtasks', '/Create', '/TN', installed.name, '/XML', expect.any(String), '/F'],
                ['schtasks', '/Run', '/TN', installed.name],
            ]);
            await removeSupervisor({ configDir, profile: 'work', env: {}, platform: 'win32', run });
            expect(calls.at(-1)).toEqual(['schtasks', '/Delete', '/TN', installed.name, '/F']);
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });

    it('derives a distinct platform identity from config directory and profile', () => {
        const first = getSupervisorIdentity({ configDir: path.join(os.tmpdir(), 'profile-a'), profile: 'default', platform: 'win32' });
        const second = getSupervisorIdentity({ configDir: path.join(os.tmpdir(), 'profile-b'), profile: 'default', platform: 'win32' });
        const same = getSupervisorIdentity({ configDir: path.join(os.tmpdir(), 'profile-a'), profile: 'default', platform: 'win32' });
        expect(first.name).not.toBe(second.name);
        expect(first.name).toBe(same.name);
        expect(getSupervisorIdentity({ configDir: path.join(os.tmpdir(), 'profile-a'), profile: 'work', platform: 'linux' }).name)
            .not.toBe(getSupervisorIdentity({ configDir: path.join(os.tmpdir(), 'profile-a'), profile: 'default', platform: 'linux' }).name);
    });
});
