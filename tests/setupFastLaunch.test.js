// Tests for dist/setup.js — fast-launch install logic (issue #46).
//
// `npx -y google-tools-mcp` re-resolves the whole dependency tree on every
// launch, which can take 30+ seconds on some machines and lose the race
// against Claude Code's fixed 30s stdio MCP connection timeout. Setup now
// installs the package globally once and points MCP clients directly at the
// resolved dist/index.js via `node`, skipping npx on every subsequent
// launch. These tests cover that resolution and fallback logic with
// injected fakes — no real npm/network/filesystem calls.
import { describe, it, expect, jest } from '@jest/globals';
import path from 'path';
import {
    resolveGlobalIndexPath,
    installGlobalFastLaunch,
    buildLaunchCommand,
    resolveRunningIndexPath,
} from '../dist/setup.js';

describe('resolveGlobalIndexPath', () => {
    it.each([
        ['a POSIX root', '/usr/local/lib/node_modules'],
        ['a Windows-style root', 'C:\\Users\\2supe\\AppData\\Roaming\\npm\\node_modules'],
    ])('joins %s with the package dist/index.js path', (_label, root) => {
        expect(resolveGlobalIndexPath(root)).toBe(path.join(root, 'google-tools-mcp', 'dist', 'index.js'));
    });
});

describe('installGlobalFastLaunch', () => {
    const globalRoot = '/usr/local/lib/node_modules';
    const indexPath = resolveGlobalIndexPath(globalRoot);
    const install = 'npm install -g google-tools-mcp@latest';
    // `run` answers the install and then `npm root -g` (with a trailing newline).
    const installs = () => jest.fn().mockResolvedValueOnce('').mockResolvedValueOnce(`${globalRoot}\n`);

    it.each([
        {
            name: 'returns ok:false without attempting install when npm is not on PATH', hasNpm: false,
            run: jest.fn(), access: jest.fn(), runCalls: [], accessCalls: [],
            expected: { ok: false, npmMissing: true, reason: 'npm was not found on PATH, so nothing can be installed globally.' },
        },
        {
            name: 'falls back gracefully when the global install command fails',
            run: jest.fn().mockRejectedValueOnce(new Error('EACCES: permission denied')), access: jest.fn(),
            runCalls: [[install]], accessCalls: [],
            expected: { ok: false, reason: 'npm install -g google-tools-mcp failed: EACCES: permission denied' },
        },
        {
            name: 'falls back gracefully when resolving the npm global root fails',
            run: jest.fn().mockResolvedValueOnce('').mockRejectedValueOnce(new Error('npm root -g exploded')), access: jest.fn(),
            runCalls: [[install], ['npm root -g']], accessCalls: [],
            expected: { ok: false, reason: 'could not resolve the npm global root: npm root -g exploded' },
        },
        {
            name: 'falls back gracefully when the installed dist/index.js cannot be found',
            run: installs(), access: jest.fn().mockRejectedValueOnce(new Error('ENOENT')),
            runCalls: [[install], ['npm root -g']], accessCalls: [[indexPath]],
            expected: { ok: false, reason: `installed globally, but dist/index.js was not found at ${indexPath}` },
        },
        {
            name: 'returns ok:true with the resolved index path on success',
            run: installs(), access: jest.fn().mockResolvedValueOnce(undefined),
            runCalls: [[install], ['npm root -g']], accessCalls: [[indexPath]],
            expected: { ok: true, indexPath },
        },
    ])('$name', async ({ hasNpm = true, run, access, runCalls, accessCalls, expected }) => {
        await expect(installGlobalFastLaunch({ run, access, hasNpm: () => hasNpm })).resolves.toEqual(expected);
        expect(run.mock.calls).toEqual(runCalls);
        expect(access.mock.calls).toEqual(accessCalls);
    });
});

describe('buildLaunchCommand', () => {
    const npxLaunch = { command: 'npx', args: ['-y', 'google-tools-mcp'], shellDisplay: 'npx -y google-tools-mcp', source: 'npx' };
    const globalIndex = '/usr/local/lib/node_modules/google-tools-mcp/dist/index.js';
    const npmMissing = { ok: false, npmMissing: true, reason: 'npm was not found on PATH' };

    it.each([
        ['builds a direct node launch command when fast-launch succeeded',
            { ok: true, indexPath: globalIndex }, { execPath: '/usr/bin/node' },
            { command: '/usr/bin/node', args: [globalIndex], shellDisplay: `"/usr/bin/node" "${globalIndex}"`, source: 'global' }],
        ['quotes paths so a space in the node or install path is still valid shell syntax',
            { ok: true, indexPath: 'C:\\Users\\2supe\\google-tools-mcp\\dist\\index.js' }, { execPath: 'C:\\Program Files\\nodejs\\node.exe' },
            {
                command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\Users\\2supe\\google-tools-mcp\\dist\\index.js'],
                shellDisplay: '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\2supe\\google-tools-mcp\\dist\\index.js"', source: 'global',
            }],
        ['falls back to npx when the global install failed but npx is present',
            { ok: false, reason: 'npm install failed' }, { hasNpx: () => true }, npxLaunch],
        ['falls back to npx when no fast-launch result is given', undefined, { hasNpx: () => true }, npxLaunch],
        // The npm-missing case is the one that used to produce a broken config: on a
        // standard Node install npm and npx ship together, so no npm almost always
        // means no npx, and writing `npx -y google-tools-mcp` would have handed the
        // user a launch command that cannot run.
        ['does NOT write an npx command when npx is absent',
            npmMissing, { hasNpx: () => false, runningIndexPath: '/opt/pkg/dist/index.js', execPath: '/usr/bin/node' },
            { command: '/usr/bin/node', args: ['/opt/pkg/dist/index.js'], shellDisplay: '"/usr/bin/node" "/opt/pkg/dist/index.js"', source: 'running-copy' }],
        ['returns null when there is no global install, no npx, and no running copy',
            npmMissing, { hasNpx: () => false, runningIndexPath: null }, null],
        ['prefers the global install over both fallbacks',
            { ok: true, indexPath: '/global/dist/index.js' },
            { hasNpx: () => true, runningIndexPath: '/opt/pkg/dist/index.js', execPath: '/usr/bin/node' },
            { command: '/usr/bin/node', args: ['/global/dist/index.js'], shellDisplay: '"/usr/bin/node" "/global/dist/index.js"', source: 'global' }],
        ['prefers npx over the running copy when both are available',
            { ok: false, reason: 'install failed' }, { hasNpx: () => true, runningIndexPath: '/opt/pkg/dist/index.js' }, npxLaunch],
    ])('%s', (_label, fastLaunch, options, expected) => {
        expect(buildLaunchCommand(fastLaunch, options)).toEqual(expected);
    });
});

// ---------------------------------------------------------------------------
// resolveRunningIndexPath
// ---------------------------------------------------------------------------
describe('resolveRunningIndexPath', () => {
    it('points at index.js next to the given module', () => {
        // File URLs are platform-shaped: Windows needs a drive letter, POSIX
        // does not, and fileURLToPath rejects the other platform's form.
        const moduleUrl = process.platform === 'win32'
            ? 'file:///C:/opt/pkg/dist/setup.js'
            : 'file:///opt/pkg/dist/setup.js';
        const result = resolveRunningIndexPath(moduleUrl);
        expect(result.split(path.sep).join('/')).toMatch(/\/opt\/pkg\/dist\/index\.js$/);
    });

    it('returns null instead of throwing when the URL cannot be resolved', () => {
        expect(resolveRunningIndexPath('not-a-file-url')).toBeNull();
    });

    it('resolves its own module by default', () => {
        expect(resolveRunningIndexPath()).toMatch(/index\.js$/);
    });
});
