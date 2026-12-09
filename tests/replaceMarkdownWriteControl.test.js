// Regression test for PR #42 review (ElliotDrel): the best-effort survivor
// cleanup in replaceDocumentWithMarkdown must NOT drop the optimistic-concurrency
// guard when it fails for a non-conflict reason. If cleanup fails, the document
// was not modified, so the following markdown insert must still carry the pending
// requiredRevisionId — otherwise a transient cleanup error reopens the exact
// read-to-write race this PR closes.
//
// Drives the real tool handler with a mocked Google Docs/Drive client (clients.js
// is the only external dependency; everything else — readTracker, insertMarkdown —
// runs for real).
import { describe, it, expect, jest } from '@jest/globals';

// Mock the auth clients before importing anything that pulls them in.
let fakeDocs;
let fakeDrive;
jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
    // Other exports are unused by this flow but present on the real module.
    getSheetsClient: async () => { throw new Error('not used'); },
    getCalendarClient: async () => { throw new Error('not used'); },
}));

const { trackRead } = await import('../dist/readTracker.js');
const { register } = await import('../dist/tools/utils/replaceDocumentWithMarkdown.js');

const noopLog = { info() {}, error() {}, warn() {}, debug() {} };

describe('replaceDocumentWithMarkdown — guard survives non-conflict cleanup failure', () => {
    let batchCalls;

    /** The delete succeeds, the bullet cleanup batch throws `cleanupError`, inserts succeed. */
    function setUpDocs(cleanupError) {
        batchCalls = [];
        // documents.get is called for: replace structure read, post-delete survivor
        // read, and insertMarkdown's namedStyles fetch. Differentiate by fields.
        const documentsGet = jest.fn(async ({ fields }) => {
            if (fields === 'namedStyles') {
                return { data: { namedStyles: { styles: [] } } };
            }
            // First structure read: a non-empty body so the delete step runs.
            // Post-delete survivor read: a short body. Both shapes work for the
            // survivor math; endIndex just needs to be > startIndex on the first.
            return { data: { body: { content: [{ startIndex: 1, endIndex: 10 }] } } };
        });

        const batchUpdate = jest.fn(async ({ requestBody }) => {
            const requests = requestBody.requests;
            batchCalls.push({ requests, writeControl: requestBody.writeControl });
            const isDelete = requests.some((r) => 'deleteContentRange' in r);
            const isCleanup = requests.some((r) => 'deleteParagraphBullets' in r);
            if (isCleanup && !isDelete) throw cleanupError;
            if (isDelete) {
                return { data: { writeControl: { requiredRevisionId: 'rev-after-delete' } } };
            }
            // Insert / format batches.
            return { data: { writeControl: { requiredRevisionId: 'rev-after-insert' } } };
        });

        fakeDocs = { documents: { get: documentsGet, batchUpdate } };
        fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null } }) } };
    }

    /** Replace a document whose read captured a revision, so the operation is guarded. */
    function replaceReadDocument(documentId) {
        trackRead(documentId, null, '# old content', 'rev-read');
        let tool;
        register({ addTool(def) { tool = def; } });
        return tool.execute({ documentId, markdown: '# New heading\n\nSome new body text.' }, { log: noopLog });
    }

    it('insert still carries the post-delete revision after cleanup fails', async () => {
        // Cleanup batch fails for a NON-conflict reason (e.g. transient 500).
        setUpDocs(Object.assign(new Error('transient backend error'), { code: 500 }));
        await replaceReadDocument(`replace-guard-${Date.now()}`);

        const deleteCall = batchCalls.find((c) => c.requests.some((r) => 'deleteContentRange' in r));
        const cleanupCall = batchCalls.find(
            (c) => c.requests.some((r) => 'deleteParagraphBullets' in r)
        );
        const firstInsertCall = batchCalls.find((c) => c.requests.some((r) => 'insertText' in r));

        // Delete is the first write and carries the revision from our read.
        expect(deleteCall).toBeDefined();
        expect(deleteCall.writeControl).toEqual({ requiredRevisionId: 'rev-read' });

        // Cleanup peeks the current guard (post-delete revision) but fails.
        expect(cleanupCall).toBeDefined();
        expect(cleanupCall.writeControl).toEqual({ requiredRevisionId: 'rev-after-delete' });

        // The point of the regression: because cleanup failed (non-conflict) and did
        // NOT change the document, the guard is preserved and the insert still
        // carries the post-delete revision — the race stays closed.
        expect(firstInsertCall).toBeDefined();
        expect(firstInsertCall.writeControl).toEqual({ requiredRevisionId: 'rev-after-delete' });
    });

    it('a revision conflict during cleanup is surfaced, not swallowed', async () => {
        // If the cleanup fails specifically because the document changed, that is a
        // genuine concurrent edit and must abort the whole operation.
        setUpDocs(Object.assign(new Error('The document has been updated since the revision specified.'), {
            code: 400,
            response: { data: { error: { status: 'FAILED_PRECONDITION', message: 'revision mismatch' } } },
        }));

        await expect(replaceReadDocument(`replace-conflict-${Date.now()}`)).rejects.toThrow(/changed since you last read/i);
        // Aborted after the delete and the failed cleanup: no insert batch went out.
        expect(batchCalls.map((c) => Object.keys(c.requests[0])[0])).toEqual(['deleteContentRange', 'deleteParagraphBullets']);
    });
});
