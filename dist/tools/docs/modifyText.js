import { publicError, isPublicError, wrapOperationError } from '../../errors.js';
import { z } from 'zod';
import { getDocsClient } from '../../clients.js';
import { DocumentIdParameter, TextFindParameter, TextStyleParameters, ParagraphStyleParameters } from '../../types.js';
import * as GDocsHelpers from '../../googleDocsApiHelpers.js';
import { docsJsonToMarkdown } from '../../markdown-transformer/index.js';
import { guardMutation } from '../../readTracker.js';
import { ReadHandleParameter, beginDocsMutation, docsSnapshotFetchers } from '../../docsHandles.js';
import { BULLET_GLYPH_PRESETS } from './formatting/applyParagraphStyle.js';
// modifyText-only extension of the shared ParagraphStyleParameters (issue
// #120): a bullet/numbered-list control that createParagraphBullets /
// deleteParagraphBullets maps onto directly. Deliberately NOT added to the
// shared ParagraphStyleParameters in types.js -- that schema is also used by
// batchModifyText and applyParagraphStyle, neither of which builds a request
// for it, so exposing the field there would silently accept and drop it.
// applyParagraphStyle already has its own richer bulletNestingLevel/
// bulletPreset pair for changing an EXISTING list item's depth; this field
// solves the narrower, more common modifyText case -- a mid-document
// insert/replace that should become (or stop being) a top-level list item in
// the same call that writes the text, without a second tool round-trip that
// has to recompute indices against a document other editors may be touching.
const ModifyTextParagraphStyle = ParagraphStyleParameters.extend({
    bulletPreset: z
        .enum(BULLET_GLYPH_PRESETS)
        .nullable()
        .optional()
        .describe('Make the covered paragraphs top-level list items with this preset; null removes bullets. Nesting: applyParagraphStyle.'),
});
const RangeTarget = z
    .object({
    startIndex: z.number().int().min(1).describe('Inclusive, 1-based.'),
    endIndex: z.number().int().min(1).describe('Exclusive.'),
})
    .refine((d) => d.endIndex > d.startIndex, {
    message: 'endIndex must be greater than startIndex',
    path: ['endIndex'],
});
const InsertionTarget = z.object({
    insertionIndex: z.number().int().min(1),
});
const ModifyTextParameters = DocumentIdParameter.extend({
    // A bare union failure is unreadable: zod reports three parallel branches
    // that each say "expected object, received undefined", with `target` as the
    // only clue. A live agent read that, could not tell that the indices belong
    // in a NESTED object, and abandoned the tool. The custom error names all
    // three accepted shapes, because the overwhelmingly likely mistake is
    // passing startIndex/endIndex at the top level.
    target: z
        .union([RangeTarget, TextFindParameter, InsertionTarget], {
        error: 'target must be a nested object in one of three shapes: '
            + '{"startIndex":N,"endIndex":M} to address a range, '
            + '{"textToFind":"..."} (optionally with matchInstance) to search, '
            + 'or {"insertionIndex":N} to insert at a point. '
            + 'These go INSIDE target, not at the top level: '
            + 'use {"documentId":"...","target":{"startIndex":10,"endIndex":20},"text":"new"}, '
            + 'not {"documentId":"...","startIndex":10,"endIndex":20,"text":"new"}.',
    })
        .describe('Nested object (not top-level fields): a range, textToFind, or insertionIndex.'),
    text: z.string().optional().describe('Replacement text; "" deletes the target.'),
    style: TextStyleParameters.optional(),
    clearStyle: z
        .boolean()
        .optional()
        .describe("Insert as plain body text instead of inheriting the replaced run's formatting. Use for new content; style still applies."),
    paragraphStyle: ModifyTextParagraphStyle.optional(),
    tabId: z
        .string()
        .optional()
        .describe('Tab ID; default first tab.'),
    readHandle: ReadHandleParameter,
})
    .refine((args) => args.text !== undefined || args.style !== undefined || args.paragraphStyle !== undefined, {
    message: 'At least one of text, style, or paragraphStyle must be provided.',
})
    .refine((args) => {
    if ('insertionIndex' in args.target && args.text === undefined)
        return false;
    return true;
}, { message: 'text is required when using insertionIndex target (no existing range to format).' });
/**
 * Pure, sync function that builds the array of Google Docs API requests for a
 * modifyText operation. Indices must already be resolved (no text-search here).
 *
 * `defaultColor` (an rgbColor object from getDefaultTextColor) is optional.
 * When present and this call actually inserts new text (not a style-only or
 * delete-only op), a request painting the newly inserted range with that
 * color is emitted right after the insertText request and before any
 * caller-supplied style/paragraphStyle requests — so caller-requested
 * formatting (including an explicit foregroundColor) still wins; it's the
 * last request touching the range (issue #14).
 */
export function buildModifyTextRequests(opts) {
    const { startIndex, endIndex, text, style, paragraphStyle, tabId, defaultColor, clearStyle } = opts;
    const requests = [];
    if (text === undefined && !style && !paragraphStyle)
        return requests;
    // 1. Delete existing content (when replacing or deleting)
    if (endIndex !== undefined && text !== undefined) {
        const range = { startIndex, endIndex };
        if (tabId)
            range.tabId = tabId;
        requests.push({ deleteContentRange: { range } });
    }
    // 2. Insert new text (skip if empty string — that means "delete only")
    if (text !== undefined && text !== '') {
        const location = { index: startIndex };
        if (tabId)
            location.tabId = tabId;
        requests.push({ insertText: { location, text } });
        // 2a. Strip the character formatting the insertion inherited from its
        // surrounding run (issue #121). Emitted BEFORE the default-color and
        // caller-style requests below so neither is undone by the clear.
        if (clearStyle) {
            const clearRequest = GDocsHelpers.buildClearTextStyleRequest(startIndex, startIndex + text.length, tabId);
            if (clearRequest) {
                requests.push(clearRequest);
            }
        }
        // 2b. Paint the freshly-created range with the document default
        // foreground color, if one was resolved (issue #14). Only for text
        // that was actually just inserted — never touches existing content.
        const defaultColorRequest = GDocsHelpers.buildDefaultColorStyleRequest(startIndex, startIndex + text.length, defaultColor, tabId);
        if (defaultColorRequest) {
            requests.push(defaultColorRequest);
        }
    }
    // 3. Apply text formatting
    if (style) {
        const formatStart = startIndex;
        const formatEnd = text !== undefined
            ? startIndex + text.length
            : endIndex !== undefined
                ? endIndex
                : startIndex;
        if (formatEnd > formatStart) {
            const requestInfo = GDocsHelpers.buildUpdateTextStyleRequest(formatStart, formatEnd, style, tabId);
            if (requestInfo) {
                requests.push(requestInfo.request);
            }
        }
    }
    // 4. Apply paragraph formatting
    if (paragraphStyle) {
        const formatStart = startIndex;
        const formatEnd = text !== undefined
            ? startIndex + text.length
            : endIndex !== undefined
                ? endIndex
                : startIndex;
        if (formatEnd > formatStart) {
            // bulletPreset (issue #120) is not a updateParagraphStyle field at
            // all -- it maps onto the Docs API's separate createParagraphBullets
            // / deleteParagraphBullets requests, so it is pulled out before the
            // rest of paragraphStyle is handed to the ordinary paragraph-style
            // builder (which only reads the fields it knows and would otherwise
            // just silently ignore it).
            const { bulletPreset, ...restParagraphStyle } = paragraphStyle;
            const hasOtherParagraphStyle = Object.values(restParagraphStyle).some((v) => v !== undefined);
            if (hasOtherParagraphStyle) {
                const requestInfo = GDocsHelpers.buildUpdateParagraphStyleRequest(formatStart, formatEnd, restParagraphStyle, tabId);
                if (requestInfo) {
                    requests.push(requestInfo.request);
                }
            }
            if (bulletPreset !== undefined) {
                const range = { startIndex: formatStart, endIndex: formatEnd };
                if (tabId)
                    range.tabId = tabId;
                requests.push(bulletPreset === null
                    ? { deleteParagraphBullets: { range } }
                    : { createParagraphBullets: { range, bulletPreset } });
            }
        }
    }
    return requests;
}

// Convert escaped newlines and tabs passed by JSON/tool clients into the
// characters the Docs API expects (issue #9). Exported so the regression
// tests exercise the shipped implementation rather than a copied regex.
export function normalizeEscapes(text) {
    return text
        ?.replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t');
}
export function register(server) {
    server.addTool({
        name: 'modifyText',
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        description: `Make one targeted edit at a single location in a Google Doc: insert, replace, delete (text ""), and/or style text or paragraphs. For MULTIPLE edits use batchModifyText. TEXT-ONLY: markdown stays literal; for lists, headings or multi-line structure use replaceRangeWithMarkdown, for a whole-document rewrite replaceDocumentWithMarkdown, to add at the end appendMarkdown or appendText. Find indices with readDocument format='index'. Inserted text inherits the replaced run's formatting unless clearStyle is true. If the document changed since your read, a textToFind target is re-resolved, while explicit indices are refused unless the change was after the range, so prefer textToFind when others edit.`,
        parameters: ModifyTextParameters,
        execute: async (args, { log }) => {
            const docs = await getDocsClient();
            const lease = await beginDocsMutation(args.documentId, {
                tabId: args.tabId ?? null,
                readHandle: args.readHandle,
                legacyGuard: () => guardMutation(args.documentId, {
                    contentFetcher: async () => {
                        const current = await docs.documents.get({ documentId: args.documentId });
                        // Return the revision this content came from alongside the
                        // content itself so guardMutation can refresh both together
                        // instead of leaving revisionId stale after a diff (see
                        // readTracker.js guardMutation for why that matters).
                        return { content: docsJsonToMarkdown(current.data), revisionId: current.data.revisionId };
                    },
                }),
            });
            log.info("modifyText diagnostic:", `modifyText on doc ${args.documentId}: target=${JSON.stringify(args.target)}` +
                `${args.text !== undefined ? `, text="${args.text.substring(0, 50)}"` : ''}` +
                `${args.style ? `, style=${JSON.stringify(args.style)}` : ''}` +
                `${args.paragraphStyle ? `, paragraphStyle=${JSON.stringify(args.paragraphStyle)}` : ''}` +
                `${args.tabId ? `, tab=${args.tabId}` : ''}`);
            try {
                // Verify tab exists if specified
                if (args.tabId) {
                    const docInfo = await docs.documents.get({
                        documentId: args.documentId,
                        includeTabsContent: true,
                        fields: 'tabs(tabProperties,documentTab)',
                    });
                    const targetTab = GDocsHelpers.findTabById(docInfo.data, args.tabId);
                    if (!targetTab) {
                        throw publicError(`Tab with ID "${args.tabId}" not found in document.`);
                    }
                    if (!targetTab.documentTab) {
                        throw publicError(`Tab "${args.tabId}" does not have content (may not be a document tab).`);
                    }
                }
                // Resolve target to numeric indices
                let startIndex;
                let endIndex;
                if ('insertionIndex' in args.target) {
                    startIndex = args.target.insertionIndex;
                    endIndex = undefined;
                }
                else if ('textToFind' in args.target) {
                    const range = await GDocsHelpers.findTextRange(docs, args.documentId, args.target.textToFind, args.target.matchInstance, args.tabId);
                    // findTextRange returns a structured failure describing where
                    // matching diverged (issue #105); render it rather than
                    // collapsing it back to "could not find it".
                    if (!range || range.found === false) {
                        throw publicError(range?.message
                            ?? `Could not find text "${args.target.textToFind}"${args.target.matchInstance ? ` (instance ${args.target.matchInstance})` : ''}${args.tabId ? ` in tab ${args.tabId}` : ''}.`);
                    }
                    startIndex = range.startIndex;
                    endIndex = range.endIndex;
                    log.info("Found text \"", `${args.target.textToFind}" at range ${startIndex}-${endIndex}`);
                }
                else {
                    startIndex = args.target.startIndex;
                    endIndex = args.target.endIndex;
                }
                // Clamp to minimum 1 (index 0 is the document section break)
                if (startIndex < 1)
                    startIndex = 1;
                // --- range-precise conflict check (#108) ---------------------
                // Everything above resolved the target against the document as
                // it was a moment ago. If a collaborator moved the document
                // between the caller's read and now, the guard decides whether
                // that change could have touched THIS range: a textToFind
                // target is re-resolved against the guard's own snapshot (so a
                // change before it shifts the indices harmlessly), while an
                // explicit index is only permitted when every change landed
                // strictly after the end of the range. A permitted write is
                // re-armed onto that snapshot's revision in the same step.
                const isSemantic = 'textToFind' in args.target;
                const guardFetchers = docsSnapshotFetchers(docs, args.documentId, args.tabId ?? null);
                const guarded = await lease.guardTargets({
                    targets: [{
                        kind: isSemantic ? 'semantic' : 'explicit',
                        startIndex,
                        endIndex,
                        describe: isSemantic
                            ? `textToFind "${args.target.textToFind}" (resolved to ${startIndex}-${endIndex})`
                            : (endIndex === undefined ? `index ${startIndex}` : `range ${startIndex}-${endIndex}`),
                    }],
                    ...guardFetchers,
                    reresolve: async ({ document }) => {
                        const found = GDocsHelpers.findTextRangeInDoc(document, args.target.textToFind, args.target.matchInstance, args.tabId);
                        if (!found || found.found === false || found.startIndex === -1) return null;
                        return { startIndex: found.startIndex, endIndex: found.endIndex };
                    },
                });
                if (guarded.changed && guarded.classified) {
                    startIndex = guarded.targets[0].startIndex;
                    endIndex = guarded.targets[0].endIndex;
                    if (startIndex < 1) startIndex = 1;
                    log.info("modifyText diagnostic:", `modifyText: document changed since the read; target re-resolved to ` +
                        `${startIndex}-${endIndex ?? startIndex} against revision ${guarded.revisionId}`);
                }
                // Normalize escape sequences so literal \n / \t in the input
                // are converted to real newline / tab characters (issue #9).
                const normalizedText = normalizeEscapes(args.text);
                // Resolve the document's default text color so freshly
                // inserted text carries an explicit foreground color instead
                // of leaving it undefined (issue #14). Only needed when we're
                // actually inserting new text.
                const insertsText = normalizedText !== undefined && normalizedText !== '';
                let defaultColor;
                if (insertsText) {
                    const { color, error: defaultColorError } = await GDocsHelpers.getDefaultTextColor(docs, args.documentId);
                    defaultColor = color;
                    if (defaultColorError) {
                        log.warn("modifyText: could not fetch document default text color for", `${args.documentId}: ${defaultColorError.message}`);
                    }
                }
                // What formatting the new text will inherit (issue #121). Docs
                // gives inserted text the style of the run around it, so for a
                // replacement that is the run being replaced (at startIndex) and
                // for a pure insertion it is the character immediately before
                // the insertion point. Probed only when it can matter: not for a
                // delete, not for a style-only call, and not when clearStyle
                // already guarantees plain text.
                let inheritedStyleNames = [];
                if (insertsText && !args.clearStyle) {
                    const probeIndex = endIndex !== undefined ? startIndex : startIndex - 1;
                    const inheritedStyle = await GDocsHelpers.fetchTextStyleAtIndex(docs, args.documentId, probeIndex, args.tabId);
                    inheritedStyleNames = GDocsHelpers.describeInheritedTextStyle(inheritedStyle);
                }
                const requests = buildModifyTextRequests({
                    startIndex,
                    endIndex,
                    text: normalizedText,
                    style: args.style,
                    paragraphStyle: args.paragraphStyle,
                    tabId: args.tabId,
                    defaultColor,
                    clearStyle: args.clearStyle,
                });
                if (requests.length === 0) {
                    // Nothing was written, so the lease must not stay RESERVED —
                    // release it so the handle is still usable for a follow-up
                    // mutation.
                    await lease.abort();
                    return 'No operations to perform.';
                }
                await lease.write(
                    (writeControl) => GDocsHelpers.executeBatchUpdate(
                        docs,
                        args.documentId,
                        requests,
                        writeControl
                    ),
                    (response) => response?.writeControl?.requiredRevisionId,
                );
                // Build descriptive result
                const actions = [];
                if (endIndex !== undefined && normalizedText === '')
                    actions.push('deleted text');
                else if (endIndex !== undefined && args.text !== undefined)
                    actions.push('replaced text');
                else if (args.text !== undefined)
                    actions.push('inserted text');
                if (args.style)
                    actions.push('applied text formatting');
                if (args.paragraphStyle) {
                    const { bulletPreset, ...restParagraphStyle } = args.paragraphStyle;
                    if (Object.values(restParagraphStyle).some((v) => v !== undefined))
                        actions.push('applied paragraph formatting');
                    if (bulletPreset !== undefined)
                        actions.push(bulletPreset === null ? 'removed list bullet' : `applied list formatting (${bulletPreset})`);
                }
                const docUrl = `https://docs.google.com/document/d/${args.documentId}/edit`;
                // Say it in the result, not just in the doc. A silent inherit is
                // how 2,500 characters landed in italic behind a "Successfully
                // replaced text" (issue #121).
                const inheritedNote = inheritedStyleNames.length > 0
                    ? ` The new text inherited ${inheritedStyleNames.join(', ')} from the text around it — ` +
                      'pass clearStyle:true to insert as plain body text instead, or fix it with a follow-up modifyText style call.'
                    : '';
                const clearedNote = args.clearStyle && insertsText
                    ? ' Character formatting was cleared on the new text (clearStyle).'
                    : '';
                return `${docUrl}\nSuccessfully ${actions.join(' and ')} at range ${startIndex}-${endIndex ?? startIndex + (args.text?.length ?? 0)}${args.tabId ? ` in tab ${args.tabId}` : ''}.${clearedNote}${inheritedNote}`;
            }
            catch (error) {
                // A failure before the write (tab not found, text not found, a
                // #108 range rejection) must leave the read handle usable for
                // the corrected retry. After a failed write `lease.write` has
                // already settled the lease with `fail()`, so this is a no-op
                // there and never downgrades a failed write to an abort.
                await lease.abort();
                log.error("Error in modifyText for doc", `${args.documentId}: ${error.message || error}`);
                if (isPublicError(error))
                    throw error;
throw wrapOperationError('modify document text', error, { status: error?.code });
            }
        },
    });
}
