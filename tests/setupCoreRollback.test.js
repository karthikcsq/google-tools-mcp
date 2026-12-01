import { describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runSetupCore } from '../dist/setupCore.js';

function credentialJson(id = 'client') {
    return JSON.stringify({ installed: { client_id: id, client_secret: 'private-secret' } });
}

function failingCodex() {
    return {
        name: 'Codex', detect: async () => true, get: async () => ({ status: 'missing' }),
        remove: async () => {}, add: async () => { throw new Error('injected add failure'); }, addCommand: () => 'codex mcp add',
    };
}

describe('setup core transaction rollback', () => {
    it('restores a replaced protected credential file when client reconciliation fails', async () => {
        const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-setup-rollback-'));
        const source = path.join(configDir, 'replacement-credentials.json');
        const destination = path.join(configDir, 'credentials.json');
        await fs.writeFile(source, credentialJson('new'));
        await fs.writeFile(destination, credentialJson('old'));
        try {
            await expect(runSetupCore({ configDir, selectedClients: ['codex'], credentialsFile: source, repair: true, adapters: [failingCodex()] }))
                .rejects.toMatchObject({ code: 'CLIENT_RECONCILE_FAILED', rollback: { credentials: 'restored' } });
            expect(await fs.readFile(destination, 'utf8')).toBe(credentialJson('old'));
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });

    it('removes a newly installed supervisor and generated token after a verified HTTP setup later fails', async () => {
        const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-setup-http-rollback-'));
        const removeSupervisor = jest.fn(async () => ({ status: 'removed' }));
        let inspections = 0;
        try {
            await expect(runSetupCore({
                configDir, transport: 'http', selectedClients: ['codex'], repair: true,
                env: { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, adapters: [failingCodex()],
                deps: {
                    acquireHttpServiceStartLock: async () => ({ release: async () => true }),
                    inspectSupervisor: async () => ({ status: ++inspections === 1 ? 'not-installed' : 'installed', name: 'GoogleToolsMcp-default-testscope' }),
                    installSupervisor: async () => ({ status: 'installed', name: 'GoogleToolsMcp-default-testscope' }),
                    waitForHttpService: async () => ({ healthy: true, status: 'started' }),
                    getHttpServiceStatus: async () => ({ healthy: true, state: { supervisor: 'GoogleToolsMcp-default-testscope' } }),
                    quiesceSupervisor: async () => ({ status: 'quiesced' }), stopHttpService: async () => ({ status: 'stopped' }), removeSupervisor,
                },
            })).rejects.toMatchObject({ code: 'CLIENT_RECONCILE_FAILED', rollback: { supervisor: 'removed-new', service: 'stopped' } });
            expect(removeSupervisor).toHaveBeenCalledTimes(1);
            await expect(fs.access(path.join(configDir, 'http-token'))).rejects.toMatchObject({ code: 'ENOENT' });
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });

    it('compensates a partial scheduler install when registration succeeds but its start fails', async () => {
        const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-setup-partial-supervisor-'));
        const removeSupervisor = jest.fn(async () => ({ status: 'removed' }));
        const installSupervisor = jest.fn(async () => {
            // Models schtasks /Create succeeding and /Run failing inside the
            // platform installer before it can return an installed record.
            throw new Error('scheduler run failed');
        });
        try {
            await expect(runSetupCore({
                configDir, transport: 'http', selectedClients: ['codex'], repair: true,
                env: { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, adapters: [failingCodex()],
                deps: {
                    acquireHttpServiceStartLock: async () => ({ release: async () => true }),
                    inspectSupervisor: async () => ({ status: 'not-installed', name: 'GoogleToolsMcp-default-testscope' }),
                    installSupervisor, removeSupervisor,
                },
            })).rejects.toMatchObject({ code: 'CLIENT_RECONCILE_FAILED', rollback: { supervisor: 'removed-new' } });
            expect(installSupervisor).toHaveBeenCalledTimes(1);
            expect(removeSupervisor).toHaveBeenCalledTimes(1);
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });

    it('restores the captured manager definition after replacing an existing supervisor', async () => {
        const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-setup-existing-supervisor-'));
        const snapshotSupervisorDefinition = jest.fn(async () => ({ installed: true, platform: process.platform, name: 'GoogleToolsMcp-default-testscope', definition: '<task />' }));
        const restoreSupervisorDefinition = jest.fn(async () => ({ status: 'restored' }));
        try {
            await expect(runSetupCore({
                configDir, transport: 'http', selectedClients: ['codex'], repair: true,
                env: { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' }, adapters: [failingCodex()],
                deps: {
                    acquireHttpServiceStartLock: async () => ({ release: async () => true }),
                    inspectSupervisor: async () => ({ status: 'installed', name: 'GoogleToolsMcp-default-testscope' }),
                    snapshotSupervisorDefinition, restoreSupervisorDefinition,
                    installSupervisor: async () => ({ status: 'installed', name: 'GoogleToolsMcp-default-testscope' }),
                    quiesceSupervisor: async () => ({ status: 'quiesced' }),
                    stopHttpService: async () => ({ status: 'stopped' }),
                    waitForHttpService: async () => ({ healthy: true, status: 'started' }),
                    getHttpServiceStatus: async () => ({ healthy: true, state: { supervisor: 'GoogleToolsMcp-default-testscope' } }),
                },
            })).rejects.toMatchObject({ code: 'CLIENT_RECONCILE_FAILED', rollback: { supervisor: 'restored' } });
            expect(snapshotSupervisorDefinition).toHaveBeenCalledTimes(1);
            expect(restoreSupervisorDefinition).toHaveBeenCalledTimes(1);
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });
});
