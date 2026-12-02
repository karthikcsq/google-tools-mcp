// Canonical, in-memory-only observation used before re-arming a Docs revision.
// A revision ID is opaque: it tells us that something changed, never what did.
// Re-arming is therefore allowed only when the same complete Docs response
// (apart from revisionId and temporary image download URLs) has been observed twice.
import { createHash } from 'node:crypto';

export function canonicalizeDocsResponse(value, parentKey = '') {
    if (Array.isArray(value)) return value.map((entry) => canonicalizeDocsResponse(entry, parentKey));
    if (!value || typeof value !== 'object') return value;
    const output = {};
    for (const key of Object.keys(value).sort()) {
        // Google periodically refreshes image download URLs. Keep sourceUri,
        // object IDs, dimensions, and all other image metadata in the hash.
        if (parentKey === 'imageProperties' && key === 'contentUri') continue;
        output[key] = canonicalizeDocsResponse(value[key], key);
    }
    return output;
}

/**
 * Hash a complete Docs response/active tab fragment without retaining its
 * content in the tracker or read-handle record. A reduced field-mask response
 * is not a valid projection: callers must deliberately supply a full read.
 */
export function captureDocsRevisionProjection(document) {
    if (!document || typeof document !== 'object') return null;
    const hasBody = document.body && typeof document.body === 'object';
    const hasTabs = Array.isArray(document.tabs);
    if (!hasBody && !hasTabs) return null;
    const { revisionId, ...observed } = document;
    return createHash('sha256')
        .update(JSON.stringify(canonicalizeDocsResponse(observed)), 'utf8')
        .digest('hex');
}
