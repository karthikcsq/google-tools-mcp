// Tests for dist/updateCheck.js — the update-nudge logic that replaces the
// auto-update behavior lost when setup.js switched MCP clients from `npx`
// (which always re-resolves to the latest published version) to a fixed
// global-install path (which never refreshes on its own). See the comment
// block at the top of dist/updateCheck.js for the full story.
//
// Every filesystem/network dependency is injected with fakes, matching
// tests/setupFastLaunch.test.js — no real npm, disk, or network access.
import { describe, it, expect, jest } from '@jest/globals';
import path from 'path';
import {
    stateFilePath,
    createUpdateNoticeReader,
    compareVersions,
    isNewerVersion,
    shouldCheckNow,
    fetchLatestVersion,
    checkForUpdate,
    isUpdateCheckDisabled,
} from '../dist/updateCheck.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-07-24T12:00:00.000Z');
const configDir = '/home/user/.config/google-tools-mcp';

describe('stateFilePath', () => {
    it('joins the config dir with the cache file name', () => {
        expect(stateFilePath(configDir)).toBe(path.join(configDir, 'update-check.json'));
    });
});

describe('compareVersions', () => {
    it.each([
        ['equal versions', '1.2.12', '1.2.12', 0],
        ['a newer patch version', '1.2.13', '1.2.12', 1],
        ['an older patch version', '1.2.12', '1.2.13', -1],
        ['a newer minor version even with a smaller patch', '1.3.0', '1.2.99', 1],
        ['a newer major version even with a smaller patch', '2.0.0', '1.9.9', 1],
        ['a prerelease before its stable release', '1.2.12-beta.1', '1.2.12', -1],
        ['build metadata as irrelevant', '1.2.12+build5', '1.2.12', 0],
        // Missing/unparseable versions compare as equal instead of throwing.
        ['a missing segment as equal', '1', '1.0.0', 0],
        ['an unparseable version as equal', 'garbage', '1.0.0', 0],
    ])('orders %s', (_, a, b, expected) => {
        expect(compareVersions(a, b)).toBe(expected);
    });
});

describe('isNewerVersion', () => {
    it.each([
        ['1.2.13', true],
        ['1.2.12', false],
        ['1.2.11', false],
        // A null/undefined/empty candidate is false rather than throwing.
        [null, false],
        [undefined, false],
        ['', false],
    ])('isNewerVersion("1.2.12", %p) is %p', (candidate, expected) => {
        expect(isNewerVersion('1.2.12', candidate)).toBe(expected);
    });
});

describe('shouldCheckNow', () => {
    it.each([
        ['no prior check (null)', null, true],
        ['no prior check (undefined)', undefined, true],
        ['an interval that has not elapsed', new Date(NOW - DAY / 2).toISOString(), false],
        ['an interval that has elapsed', new Date(NOW - DAY - 1).toISOString(), true],
        ['an unparseable timestamp, instead of throwing', 'not-a-date', true],
    ])('answers for %s', (_, lastCheckedAt, expected) => {
        expect(shouldCheckNow(lastCheckedAt, NOW, DAY)).toBe(expected);
    });
});

describe('fetchLatestVersion', () => {
    it('returns the version from a successful registry response', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ version: '1.2.13' }),
        });
        const result = await fetchLatestVersion({ fetchImpl });
        expect(result).toBe('1.2.13');
        expect(fetchImpl).toHaveBeenCalledWith(
            'https://registry.npmjs.org/google-tools-mcp/latest',
            expect.objectContaining({ signal: expect.anything() }),
        );
    });

    it.each([
        ['a non-2xx response', () => Promise.resolve({ ok: false, json: async () => ({}) })],
        ['a rejected network call (offline/timeout)', () => Promise.reject(new Error('network down'))],
        ['a body with no usable version field', () => Promise.resolve({ ok: true, json: async () => ({}) })],
        ['a JSON body that throws while parsing', () => Promise.resolve({ ok: true, json: async () => { throw new Error('bad json'); } })],
    ])('returns null instead of throwing for %s', async (_, fetchImpl) => {
        expect(await fetchLatestVersion({ fetchImpl })).toBeNull();
    });
});

// Runs checkForUpdate with fakes for every dependency; a row overrides only
// what it exercises. Cold cache (readFile rejects ENOENT) by default.
async function runCheck(overrides = {}) {
    const deps = {
        currentVersion: '1.2.12', configDir, env: {},
        readFile: jest.fn().mockRejectedValue(new Error('ENOENT')),
        writeFile: jest.fn(), mkdir: jest.fn(), fetchLatest: jest.fn(),
        ...overrides,
    };
    return { deps, result: await checkForUpdate(deps) };
}
const cacheOf = (latestVersion, lastCheckedAt) => jest.fn().mockResolvedValue(JSON.stringify({ lastCheckedAt, latestVersion }));

describe('checkForUpdate', () => {
    // Every case in this describe block is exercising the "not opted out"
    // path, so each passes an explicit empty env rather than relying on
    // `process.env`. The real environment (e.g. a CI runner, which sets
    // CI=true) must never change what these assertions expect. The opt-out
    // paths themselves are covered in the "update check opt-out" block below.
    it.each([
        {
            name: 'retries a recent failed lookup from an older cache', currentVersion: '2.0.0',
            readFile: cacheOf(null, new Date().toISOString()), latest: '3.4.6', fetches: 1,
            expected: { checked: true, latestVersion: '3.4.6', updateAvailable: true },
        },
        {
            name: 'reports updateAvailable: false when already current', latest: '1.2.12', fetches: 1,
            expected: { checked: true, latestVersion: '1.2.12', updateAvailable: false },
        },
        {
            name: 'skips the network call entirely when the cache is still fresh', now: NOW,
            readFile: cacheOf('1.2.13', new Date(NOW - 1000).toISOString()), fetches: 0,
            expected: { checked: false, latestVersion: '1.2.13', updateAvailable: true },
        },
        {
            name: 're-checks once the cached entry is stale', now: NOW,
            readFile: cacheOf('1.2.12', new Date(NOW - DAY - 1).toISOString()), latest: '1.2.14', fetches: 1,
            expected: { checked: true, latestVersion: '1.2.14', updateAvailable: true },
        },
        {
            name: 'treats a corrupt cache file as a cold cache instead of throwing',
            readFile: jest.fn().mockResolvedValue('{ not: valid json'), latest: '1.2.13', fetches: 1,
            expected: { checked: true, latestVersion: '1.2.13', updateAvailable: true },
        },
        {
            // null is fetchLatestVersion's own contract on failure.
            name: 'never throws and reports the safe default when the registry is unreachable', latest: null, fetches: 1,
            expected: { checked: true, latestVersion: null, updateAvailable: false },
        },
        {
            name: 'never throws even when fetchLatest itself unexpectedly rejects', fetchError: new Error('should not happen'), fetches: 1,
            expected: { checked: false, latestVersion: null, updateAvailable: false },
        },
    ])('$name', async ({ currentVersion = '1.2.12', readFile, now, latest, fetchError, fetches, expected }) => {
        const fetchLatest = fetchError ? jest.fn().mockRejectedValue(fetchError) : jest.fn().mockResolvedValue(latest);
        const { result } = await runCheck({ currentVersion, fetchLatest, now, ...(readFile ? { readFile } : {}) });
        expect(result).toEqual(expected);
        expect(fetchLatest).toHaveBeenCalledTimes(fetches);
    });

    it('checks the network and persists the result when behind, on a cold cache', async () => {
        const now = Date.parse('2026-07-24T00:00:00.000Z');
        const fetchLatest = jest.fn().mockResolvedValue('1.2.13');
        const { deps, result } = await runCheck({
            now, fetchLatest, writeFile: jest.fn().mockResolvedValue(undefined), mkdir: jest.fn().mockResolvedValue(undefined),
        });
        expect(fetchLatest).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ checked: true, latestVersion: '1.2.13', updateAvailable: true });
        expect(deps.mkdir).toHaveBeenCalledWith(configDir, { recursive: true });
        expect(deps.writeFile).toHaveBeenCalledWith(
            stateFilePath(configDir),
            JSON.stringify({ lastCheckedAt: new Date(now).toISOString(), latestVersion: '1.2.13' }),
        );
    });

    it('never throws even when persisting the cache fails (e.g. read-only config dir)', async () => {
        const { deps, result } = await runCheck({
            mkdir: jest.fn().mockRejectedValue(new Error('EACCES')), fetchLatest: jest.fn().mockResolvedValue('1.2.13'),
        });
        expect(result).toEqual({ checked: true, latestVersion: '1.2.13', updateAvailable: true });
        expect(deps.writeFile).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// isUpdateCheckDisabled / checkForUpdate opt-out
// ---------------------------------------------------------------------------
// Every opt-out path must be honored before any disk read or network call,
// so each case below asserts that `readFile` (and therefore `fetchLatest`,
// which can only run after a cache read) is never invoked when opted out.
describe('update check opt-out', () => {
    it.each([
        [{}, false],
        // NO_UPDATE_NOTIFIER and GOOGLE_MCP_NO_UPDATE_CHECK opt out whatever their value.
        [{ NO_UPDATE_NOTIFIER: '' }, true],
        [{ NO_UPDATE_NOTIFIER: '1' }, true],
        [{ NO_UPDATE_NOTIFIER: 'false' }, true],
        [{ GOOGLE_MCP_NO_UPDATE_CHECK: '' }, true],
        [{ GOOGLE_MCP_NO_UPDATE_CHECK: '1' }, true],
        // CI opts out only when truthy; explicit "false" and empty do not.
        [{ CI: 'true' }, true],
        [{ CI: '1' }, true],
        [{ CI: 'false' }, false],
        [{ CI: '' }, false],
    ])('isUpdateCheckDisabled(%p) is %p', (env, expected) => {
        expect(isUpdateCheckDisabled(env)).toBe(expected);
    });

    it('isUpdateCheckDisabled defaults to process.env when no env is given, without throwing', () => {
        expect(() => isUpdateCheckDisabled()).not.toThrow();
    });

    it.each([
        { NO_UPDATE_NOTIFIER: '1' },
        { GOOGLE_MCP_NO_UPDATE_CHECK: '1' },
        { CI: 'true' },
    ])('checkForUpdate skips entirely for %p, before touching disk or network', async (env) => {
        const readFile = jest.fn();
        const { deps, result } = await runCheck({ env, readFile });
        expect(result).toEqual({ checked: false, latestVersion: null, updateAvailable: false, skipped: true });
        expect(readFile).not.toHaveBeenCalled();
        expect(deps.writeFile).not.toHaveBeenCalled();
        expect(deps.mkdir).not.toHaveBeenCalled();
        expect(deps.fetchLatest).not.toHaveBeenCalled();
    });

    it('checkForUpdate still runs when CI is explicitly "false" and nothing else opts out', async () => {
        const fetchLatest = jest.fn().mockResolvedValue('1.2.13');
        const { result } = await runCheck({ env: { CI: 'false' }, fetchLatest });
        expect(fetchLatest).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ checked: true, latestVersion: '1.2.13', updateAvailable: true });
    });
});

// ---------------------------------------------------------------------------
// The production call shape: dist/index.js passes only currentVersion and
// configDir. Every test above injects readFile/writeFile/mkdir, which is how
// the module shipped with NO defaults for them: readState() threw "readFile is
// not a function" (swallowed as "no cache") and writeState() threw on mkdir
// (swallowed as "best effort"), so the registry was fetched on every launch
// and update-check.json was never written. This test uses the real filesystem
// against a temp dir and the same argument shape index.js uses.
// ---------------------------------------------------------------------------
describe('checkForUpdate with the production argument shape', () => {
    it('reads and writes the on-disk cache without any injected fs functions', async () => {
        const { mkdtemp, readFile: realReadFile, rm } = await import('node:fs/promises');
        const os = await import('node:os');
        const configDir = path.join(await mkdtemp(path.join(os.tmpdir(), 'gtm-update-')), 'nested', 'config');
        const fetchLatest = jest.fn().mockResolvedValue('9.9.9');
        try {
            const first = await checkForUpdate({ currentVersion: '1.0.0', configDir, fetchLatest, env: {} });
            expect(first).toEqual({ checked: true, latestVersion: '9.9.9', updateAvailable: true });
            const persisted = JSON.parse(await realReadFile(stateFilePath(configDir), 'utf8'));
            expect(persisted.latestVersion).toBe('9.9.9');
            expect(typeof persisted.lastCheckedAt).toBe('string');

            // Second launch inside the interval: served from disk, no network.
            const second = await checkForUpdate({ currentVersion: '1.0.0', configDir, fetchLatest, env: {} });
            expect(second).toEqual({ checked: false, latestVersion: '9.9.9', updateAvailable: true });
            expect(fetchLatest).toHaveBeenCalledTimes(1);
        } finally {
            await rm(path.dirname(path.dirname(configDir)), { recursive: true, force: true });
        }
    });
});

it('does not persist failed lookups or reuse a different release channel', async () => {
    let cache = null;
    const writeFile = jest.fn(async (_, data) => { cache = data; });
    const deps = { configDir: '.', env: {}, mkdir: jest.fn(), readFile: async () => cache, writeFile };
    await checkForUpdate({ ...deps, currentVersion: '2.0.0', fetchLatest: async () => null });
    expect(writeFile).not.toHaveBeenCalled();
    for (const [currentVersion, latestVersion] of [['2.0.0', '3.4.6'], ['4.0.0-rc.9', '4.0.0-rc.10'], ['2.0.0', '3.4.6']]) {
        expect(await checkForUpdate({ ...deps, currentVersion, fetchLatest: async () => latestVersion }))
            .toMatchObject({ checked: true, latestVersion, updateAvailable: true });
    }
});

it.each([true, false])('limits recurring notices for useHttp=%s', useHttp => {
    let time = 0;
    const create = () => createUpdateNoticeReader({ useHttp, now: () => time });
    const read = create();
    expect(read(undefined)).toBeUndefined();
    expect(read('update')).toBe('update');
    expect(read('update')).toBeUndefined();
    time = 3599999;
    expect(read('update')).toBeUndefined();
    time++;
    expect(read('update')).toBe(useHttp ? 'update' : undefined);
    expect(read('update')).toBeUndefined();
    expect(create()('update')).toBe('update');
});
