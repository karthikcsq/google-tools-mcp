import { describe, expect, it, jest } from '@jest/globals';
import * as os from 'node:os';
import * as path from 'node:path';
import { provisionWizardSetup, runSetup } from '../dist/setup.js';

const launch = { command: process.execPath, args: [path.join(process.cwd(), 'dist', 'index.js')], source: 'test' };

describe('interactive setup final provisioning', () => {
    it('uses the same noninteractive setup transaction after choosing a transport', async () => {
        const runSetupCoreImpl = jest.fn(async (options) => ({ ok: true, transport: options.transport, clients: [] }));
        const ui = { select: async () => 'http', confirm: async () => true, isCancel: () => false };
        await expect(provisionWizardSetup(launch, {
            ui, configDir: path.join(os.tmpdir(), 'google-tools-mcp-wizard-core'), profile: 'work', runSetupCoreImpl,
        })).resolves.toMatchObject({ ok: true, transport: 'http' });
        expect(runSetupCoreImpl).toHaveBeenCalledWith(expect.objectContaining({
            configDir: path.join(os.tmpdir(), 'google-tools-mcp-wizard-core'), profile: 'work', transport: 'http', launch, repair: true,
        }));
    });

    it('routes a returning default wizard through setup core instead of the legacy finalizers', async () => {
        const messages = [];
        const ui = {
            intro: () => {}, outro: () => {}, select: async () => 'stdio', confirm: async () => true, isCancel: () => false,
            log: Object.fromEntries(['message', 'error', 'success', 'step'].map((name) => [name, (value) => messages.push(String(value))])),
        };
        const runSetupCoreImpl = jest.fn(async () => ({ ok: true, transport: 'stdio', clients: [] }));
        await runSetup({
            checkCredentialsImpl: async () => ({ configured: true, source: 'environment' }), inspectTokenImpl: async () => ({ status: 'valid' }),
            existingLaunchTargetImpl: async () => launch, runSetupCoreImpl, ui, clear: () => {},
        });
        expect(runSetupCoreImpl).toHaveBeenCalledTimes(1);
        expect(messages.join('\n')).toContain('Existing global launch target is valid');
    });
});
