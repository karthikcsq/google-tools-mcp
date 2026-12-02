import { getDocsClient } from '../../../clients.js';
import {
    hasBeenRead,
    wasReducedDocsRead,
    getLastReadRevisionId,
    lastReadIncludedTabs,
    getLastReadRevisionProjection,
    refreshRevision,
    requireRereadBeforeMutation,
} from '../../../readTracker.js';
import { captureDocsRevisionProjection } from '../../../docsRevisionProjection.js';

// Creates and preceding writes may seed only an opaque revision. Observe
// its body before the comment while that exact revision is still current.
export async function priorCommentProjection(documentId) {
    const existing = getLastReadRevisionProjection(documentId);
    const revisionId = getLastReadRevisionId(documentId);
    if (wasReducedDocsRead(documentId)) return null;
    if (existing || !revisionId) return existing;
    try {
        const docs = await getDocsClient();
        const { data } = await docs.documents.get({ documentId, includeTabsContent: lastReadIncludedTabs(documentId), fields: '*' });
        return data?.revisionId === revisionId ? captureDocsRevisionProjection(data) : null;
    } catch { return null; }
}

/**
 * Re-arm the read tracker's WriteControl revision after a comment operation
 * on a document this session has already read.
 *
 * Every Drive comment write (create, update, delete, reply, resolve) advances
 * the Docs `revisionId` but leaves Drive's `modifiedTime` untouched, so the
 * next guarded body write (appendText, replaceDocumentWithMarkdown, ...) would
 * pass the external-change check and then be refused by Google as a revision
 * conflict, reported to the caller as "changed since you last read it". The
 * body did not change; only the revision the guard is pinned to went stale.
 *
 * A Docs revision is opaque: it cannot identify a comment-only change. Re-arm
 * only after a complete current Docs projection exactly matches the projection
 * captured by the read; a missing/changed projection requires a fresh read.
 *
 * @param {string} documentId
 * @param {{ warn?: (msg: string) => void }} [log]
 */
export async function refreshTrackedRevisionAfterComment(documentId, log, before) {
    if (!hasBeenRead(documentId)) return;
    if (!before) {
        requireRereadBeforeMutation(documentId, 'a comment changed the document revision, but the prior read did not capture a complete projection to verify the body stayed unchanged.');
        log?.warn?.("Could not safely re-arm the tracked revision:", `${documentId} after the comment change: ` +
            'the prior read did not capture a complete document projection. Read the document again before editing.');
        return;
    }
    try {
        const docs = await getDocsClient();
        const res = await docs.documents.get({ documentId, includeTabsContent: lastReadIncludedTabs(documentId), fields: '*' });
        const after = captureDocsRevisionProjection(res?.data);
        if (!after || after !== before || typeof res?.data?.revisionId !== 'string' || res.data.revisionId.length === 0) {
            requireRereadBeforeMutation(documentId, 'a comment changed the document revision and the current body projection could not be proven identical to the prior read.');
            log?.warn?.("Could not safely re-arm the tracked revision:", `${documentId} after the comment change: ` +
                'the document body projection changed or was unavailable. Read the document again before editing.');
            return;
        }
        refreshRevision(documentId, res.data.revisionId);
    } catch {
        requireRereadBeforeMutation(documentId, 'the complete current document projection could not be fetched after a comment changed its revision.');
        log?.warn?.("Could not safely re-arm the tracked revision:", `${documentId} after the comment change; ` +
            'read the document again before editing.');
    }
}
