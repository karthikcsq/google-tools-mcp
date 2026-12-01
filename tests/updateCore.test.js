import { describe, expect, it } from '@jest/globals';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getSupervisorIdentity } from '../dist/service/supervisor.js';
import { readHttpServiceStartLock } from '../dist/httpState.js';
import { runUpdateCore } from '../dist/updateCore.js';

describe('managed update transaction', () => {
    it('holds the real lifecycle lock through quiesce and owned stop before package replacement', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-update-core-'));
        const configDir = path.join(root, 'profile');
        const packageDir = path.join(root, 'global', 'google-tools-mcp');
        const target = '3.4.7';
        const profile = 'work';
        const supervisor = getSupervisorIdentity({ configDir, profile });
        const events = [];
        let currentEntry = null;
        try {
            await fs.mkdir(packageDir, { recursive: true });
            await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ version: '3.4.6' }));
            const run = async (argv) => {
                events.push(argv);
                if (argv[0] === 'npm' && argv[1] === 'pack') {
                    const destination = argv[argv.indexOf('--pack-destination') + 1];
                    await fs.mkdir(destination, { recursive: true });
                    await fs.writeFile(path.join(destination, 'package.tgz'), 'archive');
                    return 'package.tgz\n';
                }
                if (argv[0] === 'npm' && argv[1] === 'install' && argv.includes('--prefix')) {
                    const prefix = argv[argv.indexOf('--prefix') + 1];
                    const candidateDir = path.join(prefix, 'node_modules', 'google-tools-mcp');
                    await fs.mkdir(path.join(candidateDir, 'dist'), { recursive: true });
                    await fs.writeFile(path.join(candidateDir, 'package.json'), JSON.stringify({ version: target }));
                    await fs.writeFile(path.join(candidateDir, 'dist', 'index.js'), '');
                    return '';
                }
                if (argv[0] === 'npm' && argv[1] === 'install' && argv[2] === '-g') {
                    await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ version: target }));
                    return '';
                }
                if (argv[0] === process.execPath && argv.at(-1) === '--version') return `${target}\n`;
                if (argv[0] === process.execPath && argv.at(-1) === '--help') return 'help\n';
                throw new Error(`unexpected argv: ${argv.join(' ')}`);
            };
            const adapter = {
                name: 'Codex', detect: async () => true,
                get: async () => currentEntry ? { status: 'found', entry: currentEntry } : { status: 'missing' },
                remove: async () => { currentEntry = null; }, add: async (entry) => { currentEntry = entry; },
            };
            const result = await runUpdateCore({
                configDir, profile, targetVersion: target, deps: {
                    run, adapters: [adapter],
                    readSetupManifest: async () => ({ profile, transport: 'http', selectedClients: ['codex'], supervisor: supervisor.name }),
                    inspectGlobalInstall: async () => ({ packageDir, version: '3.4.6', launch: { command: process.execPath, args: [path.join(packageDir, 'dist', 'index.js')] } }),
                    inspectSupervisor: async () => ({ status: 'installed', name: supervisor.name }),
                    getHttpServiceStatus: async () => ({ healthy: true, state: { url: 'http://127.0.0.1:3939/mcp', noAuth: true, supervisor: supervisor.name } }),
                    quiesceSupervisor: async () => { events.push(['quiesce']); },
                    stopHttpService: async ({ heldLock }) => {
                        expect(heldLock).toBeDefined();
                        expect(await readHttpServiceStartLock({ configDir })).toMatchObject({ startIdentity: heldLock.startIdentity });
                        events.push(['stop']);
                        return { status: 'stopped' };
                    },
                    installSupervisor: async () => ({ status: 'installed', name: supervisor.name }),
                    waitForHttpService: async () => ({ healthy: true, identity: { version: target } }),
                    writeSetupManifest: async (value) => value,
                    verifyCandidate: async () => ({ healthy: true, toolCount: 1 }),
                    verifyStdioCandidate: async () => ({ healthy: true, toolCount: 1 }),
                },
            });
            expect(result).toMatchObject({ ok: true, status: 'updated', targetVersion: target });
            expect(events.findIndex((entry) => entry[0] === 'quiesce')).toBeLessThan(events.findIndex((entry) => entry[0] === 'stop'));
            expect(events.some((entry) => entry[0] === 'npm' && entry[1] === 'install' && entry[2] === '-g')).toBe(true);
            await expect(readHttpServiceStartLock({ configDir })).resolves.toBeNull();
        } finally { await fs.rm(root, { recursive: true, force: true }); }
    });

    it('quiesces a replacement supervisor again before rollback stop and package restoration', async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-update-rollback-'));
        const configDir = path.join(root, 'profile');
        const packageDir = path.join(root, 'global', 'google-tools-mcp');
        const target = '3.4.7';
        const old = '3.4.6';
        const profile = 'work';
        const supervisor = getSupervisorIdentity({ configDir, profile });
        let currentEntry = null;
        const events = [];
        try {
            await fs.mkdir(packageDir, { recursive: true });
            await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ version: old }));
            const run = async (argv) => {
                events.push(argv);
                if (argv[0] === 'npm' && argv[1] === 'pack') {
                    const destination = argv[argv.indexOf('--pack-destination') + 1];
                    await fs.mkdir(destination, { recursive: true });
                    await fs.writeFile(path.join(destination, 'package.tgz'), 'archive');
                    return 'package.tgz\n';
                }
                if (argv[0] === 'npm' && argv[1] === 'install' && argv.includes('--prefix')) {
                    const prefix = argv[argv.indexOf('--prefix') + 1];
                    const candidateDir = path.join(prefix, 'node_modules', 'google-tools-mcp');
                    await fs.mkdir(path.join(candidateDir, 'dist'), { recursive: true });
                    await fs.writeFile(path.join(candidateDir, 'package.json'), JSON.stringify({ version: target }));
                    await fs.writeFile(path.join(candidateDir, 'dist', 'index.js'), '');
                    return '';
                }
                if (argv[0] === 'npm' && argv[1] === 'install' && argv[2] === '-g') {
                    const globalInstallCount = events.filter((event) => event[0] === 'npm' && event[1] === 'install' && event[2] === '-g').length;
                    await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ version: globalInstallCount === 1 ? target : old }));
                    return '';
                }
                if (argv[0] === process.execPath && argv.at(-1) === '--version') return `${target}\n`;
                if (argv[0] === process.execPath && argv.at(-1) === '--help') return 'help\n';
                throw new Error(`unexpected argv: ${argv.join(' ')}`);
            };
            const quiesceSupervisor = async () => { events.push(['quiesce']); };
            const stopHttpService = async ({ heldLock }) => { expect(heldLock).toBeDefined(); events.push(['stop']); return { status: 'stopped' }; };
            const adapter = {
                name: 'Codex', detect: async () => true,
                get: async () => currentEntry ? { status: 'missing' } : { status: 'missing' },
                remove: async () => { currentEntry = null; }, add: async (entry) => { currentEntry = entry; },
            };
            await expect(runUpdateCore({
                configDir, profile, targetVersion: target, deps: {
                    run, adapters: [adapter], verifyCandidate: async () => ({ healthy: true }), verifyStdioCandidate: async () => ({ healthy: true }),
                    readSetupManifest: async () => ({ profile, transport: 'http', selectedClients: ['codex'], supervisor: supervisor.name }),
                    inspectGlobalInstall: async () => ({ packageDir, version: old, launch: { command: process.execPath, args: [path.join(packageDir, 'dist', 'index.js')] } }),
                    inspectSupervisor: async () => ({ status: 'installed', name: supervisor.name }),
                    getHttpServiceStatus: async () => ({ healthy: true, state: { url: 'http://127.0.0.1:3939/mcp', noAuth: true, supervisor: supervisor.name } }),
                    quiesceSupervisor, stopHttpService,
                    installSupervisor: async () => ({ status: 'installed', name: supervisor.name }),
                    waitForHttpService: async ({ expectedVersion }) => ({ healthy: true, identity: { version: expectedVersion || old } }),
                },
            })).rejects.toMatchObject({ code: 'CLIENT_VERIFY_FAILED', rollback: {
                package: 'restored', service: 'restored', clients: [{ client: 'Codex', restored: true }],
            } });
            expect(events.filter((event) => event[0] === 'quiesce')).toHaveLength(2);
            expect(events.filter((event) => event[0] === 'stop')).toHaveLength(2);
            const secondQuiesce = events.map((event, index) => [event, index]).filter(([event]) => event[0] === 'quiesce')[1][1];
            const rollbackStop = events.map((event, index) => [event, index]).filter(([event]) => event[0] === 'stop')[1][1];
            expect(secondQuiesce).toBeLessThan(rollbackStop);
            expect(JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf8')).version).toBe(old);
        } finally { await fs.rm(root, { recursive: true, force: true }); }
    });
});
