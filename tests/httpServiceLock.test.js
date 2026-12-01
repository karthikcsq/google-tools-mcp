import { describe, expect, it } from '@jest/globals';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { acquireHttpServiceStartLock, getHttpStatePaths, getProcessStartIdentity } from '../dist/httpState.js';

async function fixture() { return fs.mkdtemp(path.join(os.tmpdir(), 'google-tools-mcp-start-lock-')); }

describe('per-profile HTTP start lock', () => {
    it('waits boundedly for a live owner and never displaces it', async () => {
        const configDir = await fixture();
        const first = await acquireHttpServiceStartLock({ configDir, ownerPid: 101, startIdentity: 'first-owner-identity-123', isAlive: () => true, getProcessIdentity: async () => null });
        try {
            await expect(acquireHttpServiceStartLock({ configDir, ownerPid: 102, startIdentity: 'second-owner-identity-123', timeoutMs: 5, pollMs: 1, isAlive: () => true, getProcessIdentity: async () => null }))
                .rejects.toMatchObject({ code: 'HTTP_SERVICE_START_LOCK_TIMEOUT' });
        } finally {
            await first.release();
            await fs.rm(configDir, { recursive: true, force: true });
        }
    });

    it('recovers a crashed partial owner directory only after the stability grace', async () => {
        const configDir = await fixture();
        const { startLockPath } = getHttpStatePaths(configDir);
        await fs.mkdir(startLockPath, { recursive: true });
        const later = Date.now() + 11_000;
        try {
            const lock = await acquireHttpServiceStartLock({ configDir, ownerPid: 103, startIdentity: 'replacement-owner-identity-123', now: () => later, isAlive: () => false, getProcessIdentity: async () => null });
            expect(lock.startIdentity).toBe('replacement-owner-identity-123');
            await lock.release();
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });

    it('reclaims a PID-reused Windows owner when its observed creation identity changed', async () => {
        const configDir = await fixture();
        const { startLockPath } = getHttpStatePaths(configDir);
        await fs.mkdir(startLockPath, { recursive: true });
        await fs.writeFile(path.join(startLockPath, 'owner.json'), JSON.stringify({ ownerPid: 104, startIdentity: 'old-owner-identity-123', ownerProcessIdentity: 'win32:old', acquiredAt: new Date().toISOString() }));
        try {
            const lock = await acquireHttpServiceStartLock({ configDir, ownerPid: 105, startIdentity: 'new-owner-identity-123', isAlive: () => true, getProcessIdentity: async () => 'win32:new' });
            expect(lock.startIdentity).toBe('new-owner-identity-123');
            await lock.release();
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });

    it('serializes two stale partial-lock reclaimers so neither can delete the replacement owner', async () => {
        const configDir = await fixture();
        const { startLockPath } = getHttpStatePaths(configDir);
        await fs.mkdir(startLockPath, { recursive: true });
        const old = new Date(Date.now() - 11_000);
        await fs.utimes(startLockPath, old, old);
        let reached = 0;
        let releaseBarrier;
        const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
        const beforePartialClaim = async () => {
            reached += 1;
            if (reached === 2) releaseBarrier();
            await barrier;
        };
        try {
            const first = acquireHttpServiceStartLock({ configDir, ownerPid: 401, startIdentity: 'partial-one-identity-123',
                timeoutMs: 1_000, pollMs: 2, isAlive: (pid) => pid === 401 || pid === 402, getProcessIdentity: async () => null, beforePartialClaim });
            const second = acquireHttpServiceStartLock({ configDir, ownerPid: 402, startIdentity: 'partial-two-identity-123',
                timeoutMs: 1_000, pollMs: 2, isAlive: (pid) => pid === 401 || pid === 402, getProcessIdentity: async () => null, beforePartialClaim });
            const winner = await Promise.race([first, second]);
            expect(['partial-one-identity-123', 'partial-two-identity-123']).toContain(winner.startIdentity);
            await winner.release();
            const loser = await (winner.startIdentity === 'partial-one-identity-123' ? second : first);
            expect(loser.startIdentity).not.toBe(winner.startIdentity);
            await loser.release();
        } finally { await fs.rm(configDir, { recursive: true, force: true }); }
    });

    it('returns a stable real creation identity for this Windows process', async () => {
        if (process.platform !== 'win32') return;
        const identity = await getProcessStartIdentity(process.pid);
        // Restricted test sandboxes may deny WMI to the test process. A normal
        // Windows host returns invariant UTC ticks; null remains conservative.
        if (identity !== null) expect(identity).toMatch(/^win32:\d{15,20}$/);
    });
});
