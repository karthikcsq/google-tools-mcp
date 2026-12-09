import { docsJsonToMarkdown } from '../../markdown-transformer/index.js';
import { trackRead } from '../../readTracker.js';
import { mintDocsReadHandle } from '../../docsHandles.js';

/**
 * Seed read state for a Google Doc this server just created or copied
 * (CONTRIBUTING.md, "Seeding after create or copy"). The document is fetched
 * back rather than trusted from our own inputs, so the tracked snapshot and the
 * minted handle match what readDocument would return, including any partial
 * state a warned content step left behind. Throws on any failure and callers
 * warn; a failure in the fetch leaves the file unseeded, but a failed handle
 * mint leaves the tracker entry from trackRead in place. Returns the minted
 * readHandle, if any.
 */
export async function seedCreatedDocument(docs, documentId, getModifiedTime) {
    const seedRes = await docs.documents.get({ documentId, fields: '*' });
    const contentSource = seedRes.data;
    const markdownContent = docsJsonToMarkdown(contentSource);
    trackRead(documentId, await getModifiedTime(), markdownContent, seedRes.data.revisionId);
    const minted = await mintDocsReadHandle({
        documentId,
        tabId: null,
        revisionId: seedRes.data.revisionId ?? null,
        contentSource,
        content: markdownContent,
    });
    return minted?.readHandle;
}

/** The file's Drive modifiedTime, or null: best effort, since the legacy guard tolerates a null modifiedTime. */
export async function bestEffortModifiedTime(drive, fileId) {
    try {
        const modInfo = await drive.files.get({
            fileId,
            fields: 'modifiedTime',
            supportsAllDrives: true,
        });
        return modInfo.data.modifiedTime || null;
    }
    catch {
        return null;
    }
}
