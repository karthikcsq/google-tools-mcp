import { describe, expect, it, jest } from '@jest/globals';

let fakeDrive;
jest.unstable_mockModule('../dist/clients.js', () => ({
    getDriveClient: async () => fakeDrive,
}));

const { register } = await import('../dist/tools/drive/listFolderContents.js');

function getTool() {
    let tool;
    register({ addTool(definition) { tool = definition; } });
    return tool;
}

const noopLog = { info() {}, error() {}, warn() {}, debug() {} };
const folder = (id, name, parents) => ({ id, name, mimeType: 'application/vnd.google-apps.folder', parents, modifiedTime: '2026-08-21T00:00:00Z' });
const file = (id, name, parents) => ({ id, name, mimeType: 'text/plain', parents, modifiedTime: '2026-08-21T00:00:00Z', size: '12' });
const forbidden = () => Object.assign(new Error('forbidden'), { code: 403 });

/** Install a Drive fake whose root lookup returns `root`; returns the get mock. */
function useDrive(list, root = { id: 'root-id', name: 'Root' }) {
    const get = jest.fn(async () => ({ data: root }));
    fakeDrive = { files: { list, get } };
    return get;
}
const execute = (args) => getTool().execute(args, { log: noopLog });
const listing = async (args) => JSON.parse(await execute(args));

describe('listFolderContents recursive traversal', () => {
    it('keeps depth-1 folders and files while reporting a complete single page', async () => {
        const list = jest.fn(async () => ({ data: { files: [
            { id: 'child', name: 'Child', mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2026-01-01' },
            { id: 'note', name: 'note.txt', mimeType: 'text/plain', modifiedTime: '2026-01-02' },
        ] } }));
        const get = useDrive(list, { id: "ro'ot" });

        const result = await execute({ folderId: "ro'ot", includeSubfolders: true, includeFiles: true, maxResults: 50, depth: 1 });

        expect(result).toBe(JSON.stringify({
            folders: [{ id: 'child', name: 'Child', modifiedTime: '2026-01-01' }],
            files: [{ id: 'note', name: 'note.txt', mimeType: 'text/plain', modifiedTime: '2026-01-02' }],
            truncated: false,
        }, null, 2));
        expect(list).toHaveBeenCalledWith(expect.objectContaining({ q: "'ro\\'ot' in parents and trashed=false", pageSize: 50 }));
        expect(get).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['scopes a depth-1 listing to the shared drive that owns its folder', { id: 'folder-1', driveId: 'shared-drive-x' },
            { corpora: 'drive', driveId: 'shared-drive-x' }],
        ['keeps a depth-1 My Drive listing unscoped after one folder lookup', { id: 'folder-1' }, undefined],
    ])('%s', async (_label, root, scope) => {
        const list = jest.fn(async () => ({ data: { files: [] } }));
        const get = useDrive(list, root);

        await execute({ folderId: 'folder-1', depth: 1 });

        expect(get).toHaveBeenCalledTimes(1);
        expect(get).toHaveBeenCalledWith({ fileId: 'folder-1', fields: 'id,driveId', supportsAllDrives: true });
        expect(list).toHaveBeenCalledTimes(1);
        expect(list).toHaveBeenCalledWith(expect.objectContaining({ supportsAllDrives: true, includeItemsFromAllDrives: true, ...scope }));
        if (!scope) {
            expect(list.mock.calls[0][0].corpora).toBeUndefined();
            expect(list.mock.calls[0][0].driveId).toBeUndefined();
        }
    });

    it('reports depth-1 truncation when Drive returns another page', async () => {
        const list = jest.fn(async () => ({ data: {
            files: [file('first', 'first.txt', ['root-id'])],
            nextPageToken: 'next-page',
        } }));
        useDrive(list, { id: 'root-id' });

        const result = await listing({ folderId: 'root-id', maxResults: 5, depth: 1 });

        expect(result).toMatchObject({
            folders: [],
            files: [{ id: 'first', name: 'first.txt', mimeType: 'text/plain', modifiedTime: '2026-08-21T00:00:00Z' }],
            truncated: true,
        });
        expect(result.truncationReason).toMatch(/maxResults \(5\).*maximum of 100.*depth.*maxItems/i);
        expect(list).toHaveBeenCalledTimes(1);
    });

    it('distinguishes a genuinely empty depth-1 folder from a truncated listing', async () => {
        useDrive(jest.fn(async () => ({ data: { files: [] } })), { id: 'empty' });

        // toEqual on the whole object also proves there is no truncationReason.
        expect(await listing({ folderId: 'empty', depth: 1 })).toEqual({ folders: [], files: [], truncated: false });
    });

    it.each([
        [{ depth: 0 }, false],
        [{ depth: 11 }, false],
        [{ depth: 1.5 }, false],
        [{ depth: 'all' }, true],
        [{ depth: 1, maxItems: 2 }, false],
        [{ depth: 2, includeSubfolders: false }, false],
        [{ depth: 2, maxItems: 5001 }, false],
    ])('validates recursive parameter combination %j (valid: %p)', (args, success) => {
        expect(getTool().parameters.safeParse({ folderId: 'x', ...args }).success).toBe(success);
    });

    it('lists depth two with one batched child query and reconstructable paths', async () => {
        const list = jest.fn(async ({ q }) => {
            if (q.includes("'root-id'")) return { data: { files: [folder('a', 'A', ['root-id']), folder('b', 'B', ['root-id']), folder('c', 'C', ['root-id'])] } };
            return { data: { files: [file('a-file', 'a.txt', ['a']), file('b-file', 'b.txt', ['b']), file('c-file', 'c.txt', ['c'])] } };
        });
        useDrive(list, { id: 'root-id', name: 'My Drive' });

        const result = await listing({ folderId: 'root', depth: 2, includeSubfolders: true, includeFiles: true });

        expect(result.apiCalls).toBe(3);
        expect(list).toHaveBeenCalledTimes(2);
        expect(list.mock.calls[1][0].q).toContain("'a' in parents or 'b' in parents or 'c' in parents");
        expect(result.entries.find((entry) => entry.id === 'b-file')).toMatchObject({ path: 'My Drive/B/b.txt', parentIds: ['b'], size: '12' });
        expect(result.truncated).toBe(false);
    });

    it('terminates depth all for multi-parent folders and upward shortcuts', async () => {
        const list = jest.fn(async ({ q }) => {
            if (q.includes("'root-id'")) return { data: { files: [folder('a', 'A', ['root-id']), folder('b', 'B', ['root-id'])] } };
            if (q.includes("'a' in parents") || q.includes("'b' in parents")) return { data: { files: [
                folder('c', 'C', ['a', 'b']),
                { id: 'up', name: 'Up', mimeType: 'application/vnd.google-apps.shortcut', parents: ['a'], shortcutDetails: { targetId: 'root-id' } },
            ] } };
            return { data: { files: [folder('a', 'A', ['c'])] } };
        });
        useDrive(list);

        const result = await listing({ folderId: 'root', depth: 'all' });

        expect(result.entries.filter((entry) => entry.id === 'a')).toHaveLength(1);
        expect(result.entries.find((entry) => entry.id === 'a').parentIds).toEqual(['root-id', 'c']);
        expect(result.entries.find((entry) => entry.id === 'c').parentIds).toEqual(['a', 'b']);
        expect(result.entries.find((entry) => entry.id === 'up').shortcutDetails).toEqual({ targetId: 'root-id' });
        expect(list).toHaveBeenCalledTimes(3);
    });

    it('reports maxItems truncation instead of silently returning a partial tree', async () => {
        useDrive(jest.fn(async () => ({ data: { files: [folder('a', 'A', ['root-id']), file('f', 'f.txt', ['root-id'])] } })));

        const result = await listing({ folderId: 'root', depth: 'all', maxItems: 1 });

        expect(result).toMatchObject({ count: 1, truncated: true });
        expect(result.truncationReason).toMatch(/maxItems \(1\).*discovered folders not expanded/);
        expect(result.entries).toEqual([expect.objectContaining({ id: 'a', path: 'Root/A', parentIds: ['root-id'] })]);
    });

    it('returns buffered pages when the API-call budget ends during a parent chunk', async () => {
        let childPageCalls = 0;
        useDrive(jest.fn(async ({ q }) => {
            if (q.includes("'root-id' in parents")) {
                return { data: { files: Array.from({ length: 50 }, (_, index) => folder(`folder-${index}`, `Folder ${index}`, ['root-id'])) } };
            }
            childPageCalls += 1;
            return { data: {
                files: [file(`partial-${childPageCalls}`, `partial-${childPageCalls}.txt`, ['folder-0'])],
                nextPageToken: `page-${childPageCalls + 1}`,
            } };
        }));

        const result = await listing({ folderId: 'root', depth: 'all' });

        expect(result).toMatchObject({ truncated: true, truncationReason: 'API call budget (50) exhausted', apiCalls: 50 });
        expect(result.entries).toHaveLength(98);
        expect(result.entries.find((entry) => entry.id === 'partial-48')).toMatchObject({
            path: 'Root/Folder 0/partial-48.txt',
            parentIds: ['folder-0'],
        });
        expect(result.entries.find((entry) => entry.id === 'partial-49')).toBeUndefined();
    });

    it('returns all entries fetched before the depth limit stops expansion', async () => {
        useDrive(jest.fn(async ({ q }) => q.includes("'root-id' in parents")
            ? ({ data: { files: [folder('a', 'A', ['root-id'])] } })
            : ({ data: { files: [folder('b', 'B', ['a'])] } })));

        const result = await listing({ folderId: 'root', depth: 2 });

        expect(result).toMatchObject({ count: 2, truncated: true, truncationReason: 'depth (2) reached; 1 discovered folders not expanded' });
        expect(result.entries).toEqual([
            expect.objectContaining({ id: 'a', path: 'Root/A', parentIds: ['root-id'] }),
            expect.objectContaining({ id: 'b', path: 'Root/A/B', parentIds: ['a'] }),
        ]);
    });

    it('reports API-budget truncation after bounding a deep traversal', async () => {
        const list = jest.fn(async ({ q }) => {
            const parentId = q.match(/'([^']+)' in parents/)?.[1];
            return { data: { files: [folder(`child-of-${parentId}`, 'Child', [parentId])] } };
        });
        useDrive(list);

        const result = await listing({ folderId: 'root', depth: 'all' });

        expect(result).toMatchObject({ truncated: true, truncationReason: 'API call budget (50) exhausted', apiCalls: 50 });
        expect(list).toHaveBeenCalledTimes(49);
    });

    it('isolates an unreadable subfolder without losing readable siblings', async () => {
        useDrive(jest.fn(async ({ q }) => {
            if (q.includes("'root-id'")) return { data: { files: [folder('a', 'A', ['root-id']), folder('b', 'B', ['root-id'])] } };
            if (q.includes("'b' in parents")) throw forbidden(); // the combined [a, b] chunk and the 'b' singleton
            return { data: { files: [file('a-file', 'a.txt', ['a'])] } };
        }));

        const result = await listing({ folderId: 'root', depth: 'all' });

        expect(result.entries.some((entry) => entry.id === 'a-file')).toBe(true);
        expect(result.unreadable).toEqual([{ id: 'b', path: 'Root/B', reason: 'Permission denied or folder unavailable.' }]);
    });

    it('fully paginates a level before descending and deduplicates page overlap', async () => {
        const list = jest.fn(async ({ q, pageToken }) => {
            if (q.includes("'root-id'") && !pageToken) return { data: { files: [folder('a', 'A', ['root-id'])], nextPageToken: 'second' } };
            if (q.includes("'root-id'")) return { data: { files: [folder('a', 'A', ['root-id']), file('root-file', 'root.txt', ['root-id'])] } };
            return { data: { files: [] } };
        });
        useDrive(list);

        const result = await listing({ folderId: 'root', depth: 'all' });

        expect(list.mock.calls.map(([call]) => call.pageToken)).toEqual([undefined, 'second', undefined]);
        expect(result.entries.map((entry) => entry.id)).toEqual(['a', 'root-file']);
    });

    it('omits files when requested but still descends through folders', async () => {
        const list = jest.fn(async ({ q }) => q.includes("'root-id'")
            ? ({ data: { files: [folder('a', 'A', ['root-id']), file('root-file', 'root.txt', ['root-id'])] } })
            : ({ data: { files: [file('nested-file', 'nested.txt', ['a'])] } }));
        useDrive(list);

        const result = await listing({ folderId: 'root', depth: 2, includeFiles: false });

        expect(result.entries.map((entry) => entry.id)).toEqual(['a']);
        expect(list).toHaveBeenCalledTimes(2);
    });

    // Review finding 1: Drive uses 403 for both "you can't read this folder"
    // and "you're temporarily over quota/rate limit" — the latter must be
    // propagated (and retried by the caller per Drive's own guidance), never
    // fabricated into an `unreadable` entry or used to trigger the isolation
    // bisection that burns more calls exactly when Drive is asking the
    // client to back off.
    it('propagates a rate-limited 403 instead of fabricating an unreadable entry or bisecting the chunk', async () => {
        let combinedChunkAttempts = 0;
        const list = jest.fn(async ({ q }) => {
            if (q.includes("'root-id'")) return { data: { files: [folder('a', 'A', ['root-id']), folder('b', 'B', ['root-id'])] } };
            if (q.includes("'a' in parents") && q.includes("'b' in parents")) {
                combinedChunkAttempts += 1;
                throw Object.assign(new Error('User Rate Limit Exceeded'), {
                    code: 403,
                    errors: [{ domain: 'usageLimits', reason: 'userRateLimitExceeded', message: 'User Rate Limit Exceeded' }],
                });
            }
            throw new Error('must not bisect into a singleton-parent query on a rate-limit 403');
        });
        useDrive(list);

        await expect(execute({ folderId: 'root', depth: 'all' })).rejects.toThrow(/rate limit|quota/i);

        // Exactly one attempt at the combined [a, b] chunk — no isolation
        // bisection into singleton 'a' / 'b' retries.
        expect(combinedChunkAttempts).toBe(1);
        expect(list).toHaveBeenCalledTimes(2);
    });

    // Review finding 2: a maxItems cap already satisfiable from an earlier
    // page must stop pagination before the next page is requested, instead
    // of buffering every page of the chunk first.
    it('stops paginating once maxItems is satisfied without fetching a needless later page', async () => {
        const list = jest.fn(async ({ q, pageToken }) => {
            if (q.includes("'root-id'") && !pageToken) {
                return { data: { files: [file('first', 'first.txt', ['root-id']), file('second', 'second.txt', ['root-id'])], nextPageToken: 'page-2' } };
            }
            if (pageToken === 'page-2') {
                throw new Error('must not fetch a later page once maxItems is already satisfied');
            }
            return { data: { files: [] } };
        });
        useDrive(list);

        const result = await listing({ folderId: 'root', depth: 'all', maxItems: 1 });

        expect(result).toMatchObject({ count: 1, truncated: true });
        expect(result.entries).toEqual([expect.objectContaining({ id: 'first' })]);
        expect(list).toHaveBeenCalledTimes(1);
    });

    // Review finding 4: a shared-drive root must scope every recursive
    // files.list call to that drive (corpora: 'drive' + driveId), or
    // descendants the caller has access to via the drive but never
    // individually opened are silently dropped from a tree reported as
    // complete (truncated: false). A My Drive root sets neither.
    it.each([
        ['scopes every recursive files.list call to the shared drive when the root has a driveId',
            { id: 'root-id', name: 'Shared Root', driveId: 'shared-drive-x' }, { corpora: 'drive', driveId: 'shared-drive-x' }],
        ['does not set corpora/driveId for a My Drive root without a driveId', { id: 'root-id', name: 'My Drive' }, { corpora: undefined, driveId: undefined }],
    ])('%s', async (_label, root, scope) => {
        const list = jest.fn(async ({ q }) => q.includes("'root-id'")
            ? ({ data: { files: [folder('a', 'A', ['root-id'])] } })
            : ({ data: { files: [] } }));
        const get = useDrive(list, root);

        await execute({ folderId: 'root', depth: 'all' });

        expect(get).toHaveBeenCalledWith(expect.objectContaining({ fields: expect.stringContaining('driveId') }));
        expect(list).toHaveBeenCalledTimes(2);
        for (const [request] of list.mock.calls) {
            expect({ corpora: request.corpora, driveId: request.driveId }).toEqual(scope);
        }
    });
});
