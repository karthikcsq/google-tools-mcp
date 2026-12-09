// Tests for the read-before-edit guard (readTracker.js, issue #18).
// These tests exercise the in-memory tracker without touching Google APIs.
// The tracker's state is module-global and persists across tests in this
// worker, so every test uses its own unique file IDs.
import { describe, it, expect } from '@jest/globals';
import {
    trackRead, guardMutation, trackMutation, hasBeenRead, getLastReadRevisionId, requireRereadBeforeMutation,
} from '../dist/readTracker.js';

const SKIP_EXTERNAL = { skipExternalCheck: true };

describe('readTracker', () => {
    // --- trackRead / hasBeenRead ---
    describe('trackRead and hasBeenRead', () => {
        it('marks files as read independently, with or without a modifiedTime', () => {
            const id1 = `track-multi-${Date.now()}-1`;
            const id2 = `track-multi-${Date.now()}-2`;
            const withModifiedTime = `track-modtime-${Date.now()}`;
            expect(hasBeenRead(id1)).toBe(false);
            trackRead(id1);
            trackRead(withModifiedTime, '2026-01-01T00:00:00.000Z');
            expect(hasBeenRead(id1)).toBe(true);
            expect(hasBeenRead(id2)).toBe(false);
            expect(hasBeenRead(withModifiedTime)).toBe(true);
        });

        it('records revisionId if provided', () => {
            const id = `track-revision-${Date.now()}`;
            trackRead(id, null, null, 'revision-123');
            expect(getLastReadRevisionId(id)).toBe('revision-123');
        });
    });

    // --- guardMutation ---
    describe('guardMutation', () => {
        it('rejects a never-read file with a message naming the file and the read tools', async () => {
            const id = `guard-unread-${Date.now()}`;
            const error = await guardMutation(id, SKIP_EXTERNAL).catch((caught) => caught);
            expect(error).toBeInstanceOf(Error);
            expect(error.message).toMatch(/has not been read/);
            expect(error.message).toContain(id);
            expect(error.message).toContain('readDocument');
            expect(error.message).toContain('readSpreadsheet');
        });
    });

    // --- trackMutation ---
    describe('trackMutation', () => {
        it('is a no-op for files that were never read', () => {
            const id = `mutate-noread-${Date.now()}`;
            expect(() => trackMutation(id)).not.toThrow();
            expect(hasBeenRead(id)).toBe(false);
        });

        it('clears revisionId after mutation', () => {
            const id = `mutate-revision-${Date.now()}`;
            trackRead(id, null, null, 'revision-123');
            trackMutation(id);
            expect(getLastReadRevisionId(id)).toBeNull();
        });
    });

    // --- requireRereadBeforeMutation ---
    describe('requireRereadBeforeMutation', () => {
        it('blocks the next mutation until the file is read again, then lets it through', async () => {
            const id = `require-reread-${Date.now()}`;
            trackRead(id, '2026-01-01T00:00:00.000Z', 'before', 'revision-123');
            await expect(guardMutation(id, SKIP_EXTERNAL)).resolves.toBeUndefined();

            requireRereadBeforeMutation(id, 'an Apps Script changed it.');

            await expect(guardMutation(id, SKIP_EXTERNAL)).rejects.toThrow(/must be read again/);
            expect(getLastReadRevisionId(id)).toBeNull();

            trackRead(id, '2026-01-02T00:00:00.000Z', 'after', 'revision-456');
            await expect(guardMutation(id, SKIP_EXTERNAL)).resolves.toBeUndefined();
            expect(getLastReadRevisionId(id)).toBe('revision-456');
        });

        it('is a no-op for files that were never read', () => {
            const id = `require-reread-noread-${Date.now()}`;
            expect(() => requireRereadBeforeMutation(id, 'whatever.')).not.toThrow();
            expect(hasBeenRead(id)).toBe(false);
        });
    });

    // --- Integration: read → mutate → mutate again ---
    describe('full workflow', () => {
        it('supports read → mutate → mutate cycle with skipExternalCheck', async () => {
            const id = `workflow-${Date.now()}`;

            // 1. Can't mutate unread file
            await expect(guardMutation(id, SKIP_EXTERNAL)).rejects.toThrow(/has not been read/);

            // 2. Read it (with a modifiedTime, as real reads record one)
            trackRead(id, '2026-01-01T00:00:00.000Z');

            // 3. First mutation passes
            await expect(guardMutation(id, SKIP_EXTERNAL)).resolves.toBeUndefined();
            trackMutation(id);

            // 4. Second mutation also passes (trackMutation keeps it readable)
            await expect(guardMutation(id, SKIP_EXTERNAL)).resolves.toBeUndefined();

            // A read that recorded no modifiedTime also authorizes the guard.
            const bareRead = `${id}-bare`;
            trackRead(bareRead);
            await expect(guardMutation(bareRead, SKIP_EXTERNAL)).resolves.toBeUndefined();
        });
    });
});
