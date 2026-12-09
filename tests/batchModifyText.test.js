// Coverage for batchModifyText (issue #88, canonical for #89).
//
// dist/clients.js is the only mock: the snapshot resolver, the overlap checker,
// the request builder shared with modifyText, readTracker and the read-handle
// guard all run for real. What these tests pin is the atomicity/ordering
// contract the tool sells — one snapshot, no overlaps, descending application,
// one batch, never split — plus the dryRun preview contract, where a formatting
// -only batch has to preview as something other than "no change".
import { describe, it, expect, jest } from '@jest/globals';

let fakeDocs;
let fakeDrive;
jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
    getSheetsClient: async () => { throw new Error('not used'); },
    getCalendarClient: async () => { throw new Error('not used'); },
}));

const { trackRead } = await import('../dist/readTracker.js');
const { register, findOverlap, applyTextOperations, buildTextImage, MAX_REQUESTS } =
    await import('../dist/tools/docs/batchModifyText.js');
const { buildModifyTextRequests } = await import('../dist/tools/docs/modifyText.js');
const GDocsHelpers = await import('../dist/googleDocsApiHelpers.js');

const noopLog = { info() {}, error() {}, warn() {}, debug() {} };

function getTool() {
    let tool;
    register({ addTool(def) { tool = def; } });
    return tool;
}

/** Body from a list of paragraph texts. Each occupies [start, start+len+1). */
function buildBody(texts) {
    const content = [];
    let index = 1;
    for (const text of texts) {
        const start = index;
        const end = start + text.length + 1;
        content.push({
            startIndex: start,
            endIndex: end,
            paragraph: { elements: [{ startIndex: start, endIndex: end, textRun: { content: `${text}\n` } }] },
        });
        index = end;
    }
    return { content };
}

/** Document index range covering `needle` inside paragraph `i` of `texts`. */
function rangeOf(texts, i, needle) {
    let start = 1;
    for (let k = 0; k < i; k += 1) start += texts[k].length + 1;
    const offset = texts[i].indexOf(needle);
    return { startIndex: start + offset, endIndex: start + offset + needle.length };
}

// `defaultBody` is what a non-tab fetch returns; it defaults to `body`.
function makeGoogle(body, { tabId = null, color = null, defaultBody = body } = {}) {
    const batches = [];
    const documentsGet = jest.fn(async ({ fields, includeTabsContent }) => {
        if (fields === 'namedStyles') {
            return {
                data: {
                    namedStyles: {
                        styles: color
                            ? [{ namedStyleType: 'NORMAL_TEXT', textStyle: { foregroundColor: { color: { rgbColor: color } } } }]
                            : [],
                    },
                },
            };
        }
        if (includeTabsContent) {
            return {
                data: {
                    revisionId: 'rev-read',
                    tabs: [{ tabProperties: { tabId: tabId ?? 'tab-1' }, documentTab: { body } }],
                },
            };
        }
        return { data: { revisionId: 'rev-read', body: defaultBody } };
    });
    const batchUpdate = jest.fn(async ({ requestBody }) => {
        batches.push({ requests: requestBody.requests, writeControl: requestBody.writeControl });
        return { data: { writeControl: { requiredRevisionId: `rev-${batches.length}` } } };
    });
    fakeDocs = { documents: { get: documentsGet, batchUpdate } };
    fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null } }) } };
    return { batches, documentsGet, batchUpdate };
}

const TEXTS = ['Alpha one', 'Beta two', 'Gamma three'];

let docCounter = 0;
const nextDocId = () => `batch-doc-${Date.now()}-${docCounter += 1}`;

/** A fresh document read at rev-read, plus `execute(args)` bound to it. */
function setup(texts = TEXTS, googleOptions) {
    const documentId = nextDocId();
    const google = makeGoogle(buildBody(texts), googleOptions);
    trackRead(documentId, null, 'old', 'rev-read');
    const execute = (args) => getTool().execute({ documentId, ...args }, { log: noopLog });
    return { ...google, execute };
}

describe('batchModifyText — atomicity and ordering contract', () => {
    it('applies three ascending-position edits in ONE batch, highest index first', async () => {
        const { batches, batchUpdate, execute } = setup();

        await execute({
            operations: [
                { target: rangeOf(TEXTS, 0, 'one'), text: 'ONE' },
                { target: rangeOf(TEXTS, 1, 'two'), text: 'TWO' },
                { target: rangeOf(TEXTS, 2, 'three'), text: 'THREE' },
            ],
        });

        expect(batchUpdate).toHaveBeenCalledTimes(1);
        // Every delete carries a strictly decreasing startIndex: that is what
        // makes all three callers' indices simultaneously valid.
        const deleteStarts = batches[0].requests
            .filter((r) => r.deleteContentRange)
            .map((r) => r.deleteContentRange.range.startIndex);
        expect(deleteStarts).toEqual([...deleteStarts].sort((a, b) => b - a));
        expect(deleteStarts).toHaveLength(3);
        expect(deleteStarts[0]).toBeGreaterThan(deleteStarts[1]);
        expect(deleteStarts[1]).toBeGreaterThan(deleteStarts[2]);
    });

    it('sends the whole batch under one writeControl from the guard', async () => {
        const { batches, execute } = setup();

        await execute({
            operations: [
                { target: rangeOf(TEXTS, 0, 'one'), text: 'ONE' },
                { target: rangeOf(TEXTS, 2, 'three'), text: 'THREE' },
            ],
        });

        expect(batches).toHaveLength(1);
        expect(batches[0].writeControl).toEqual({ requiredRevisionId: 'rev-read' });
    });

    const wholeFirst = rangeOf(TEXTS, 0, 'Alpha one');
    const wordOne = rangeOf(TEXTS, 0, 'one');
    it.each([
        ['overlapping operations by name', [
            { target: wholeFirst, text: 'X', label: 'headline' },
            { target: wordOne, text: 'Y', label: 'word' },
        ], /operation 1 \("headline"\).*operation 2 \("word"\).*ranges overlap/s],
        ['an insertion point that lands inside another operation\'s range', [
            { target: wholeFirst, text: 'X' },
            { target: { insertionIndex: wholeFirst.startIndex + 2 }, text: 'Y' },
        ], /inserts text inside the range the other replaces/],
        // Fix 8: an insertion point exactly AT a range operation's startIndex
        // used to be accepted, but after sorting both land at the same index and
        // caller order silently decides which text comes first — exactly the
        // ambiguity the overlap contract exists to reject. The boundary at
        // endIndex stays legal (covered by the "touch at a boundary" test below).
        ['an insertion point exactly at a range operation\'s startIndex, by name', [
            { target: wordOne, text: 'REPLACED', label: 'range-op' },
            { target: { insertionIndex: wordOne.startIndex }, text: 'X', label: 'point-op' },
        ], /operation 1 \("range-op"\).*operation 2 \("point-op"\)/s],
    ])('rejects %s, before any write', async (_name, operations, message) => {
        const { batchUpdate, execute } = setup();
        await expect(execute({ operations })).rejects.toThrow(message);
        expect(batchUpdate).not.toHaveBeenCalled();
    });

    it('allows two edits that merely touch at a boundary', async () => {
        const { batchUpdate, execute } = setup();

        const a = rangeOf(TEXTS, 0, 'Alpha');
        const b = { startIndex: a.endIndex, endIndex: a.endIndex + 4 };
        await execute({ operations: [{ target: a, text: 'A' }, { target: b, text: 'B' }] });
        expect(batchUpdate).toHaveBeenCalledTimes(1);
    });

    it('refuses rather than splits when the batch exceeds the request cap', async () => {
        // 81 operations x 5 requests each (delete, insert, default-colour
        // paint, text style, paragraph style) = 405, just over the cap.
        const texts = Array.from({ length: 90 }, (_, i) => `Line ${String(i).padStart(3, '0')} body`);
        const { batchUpdate, execute } = setup(texts, { color: { red: 0.1 } });

        const operations = Array.from({ length: 81 }, (_, i) => ({
            target: rangeOf(texts, i, 'body'),
            text: 'BODY',
            style: { bold: true },
            paragraphStyle: { alignment: 'CENTER' },
        }));

        const thrown = await execute({ operations }).catch((error) => error);
        expect(thrown).toBeInstanceOf(Error);
        expect(thrown.message).toContain(`above this tool's limit of ${MAX_REQUESTS}`);
        expect(thrown.message).toContain('never split');
        // Fix 8: the real per-operation max is five requests (delete, insert,
        // default-colour paint, text style, paragraph style) — the message
        // used to undercount it at four.
        expect(thrown.message).toContain('up to five requests');
        expect(thrown.message).not.toContain('up to four requests');
        expect(batchUpdate).not.toHaveBeenCalled();
    });
});

describe('batchModifyText — request parity with modifyText', () => {
    it('emits exactly the requests buildModifyTextRequests produces per operation', async () => {
        const { batches, execute } = setup(TEXTS, { color: { red: 0.2, green: 0.2, blue: 0.2 } });

        const target = rangeOf(TEXTS, 1, 'Beta two');
        await execute({
            operations: [{ target, text: 'Beta TWO', style: { bold: true }, paragraphStyle: { alignment: 'CENTER' } }],
        });

        const expected = buildModifyTextRequests({
            startIndex: target.startIndex,
            endIndex: target.endIndex,
            text: 'Beta TWO',
            style: { bold: true },
            paragraphStyle: { alignment: 'CENTER' },
            tabId: undefined,
            defaultColor: { red: 0.2, green: 0.2, blue: 0.2 },
        });
        expect(batches[0].requests).toEqual(expected);
    });

    it('normalizes literal \\n and \\t exactly as modifyText does', async () => {
        const { batches, execute } = setup();

        await execute({ operations: [{ target: rangeOf(TEXTS, 0, 'Alpha one'), text: 'first\\nsecond\\tindented' }] });

        const inserted = batches[0].requests.find((r) => r.insertText).insertText.text;
        expect(inserted).toBe('first\nsecond\tindented');
        expect(inserted).not.toContain('\\n');
    });
});

describe('batchModifyText — snapshot target resolution', () => {
    // Exact, markdown-list-marker-stripped, and unicode-normalized fixtures:
    // the three strategies findTextRange falls through. A snapshot resolver
    // that only did exact matching would pass a naive test and silently
    // change behavior for every real caller.
    it.each([
        [['Plain exact line'], 'exact line'],
        [['bullet item text'], '- bullet item text'],
        [['smart ‘quoted’ words'], "smart 'quoted' words"],
        [['dash — separated'], 'dash -- separated'],
    ])('findTextRangeInDoc matches findTextRange for %j / %j', async (texts, search) => {
        const body = buildBody(texts);
        makeGoogle(body);
        const viaFetch = await GDocsHelpers.findTextRange(fakeDocs, 'doc-parity', search, undefined, undefined);
        const viaSnapshot = GDocsHelpers.findTextRangeInDoc({ body }, search, undefined, undefined);
        expect(viaSnapshot).toEqual(viaFetch);
        expect(viaSnapshot.startIndex).toBeGreaterThan(0);
    });

    it('resolves a textToFind operation against the requested TAB, not the default body', async () => {
        const tabId = 'tab-target';
        // The default body holds DIFFERENT text at different indices. A resolver
        // that ignored tabId would either miss or hit the wrong index.
        const { batches, execute } = setup(['Only in the tab'], {
            tabId,
            defaultBody: buildBody(['padding padding padding padding', 'Only in the tab']),
        });

        await execute({ tabId, operations: [{ target: { textToFind: 'Only in the tab' }, text: 'REPLACED' }] });

        const del = batches[0].requests.find((r) => r.deleteContentRange).deleteContentRange.range;
        expect(del.startIndex).toBe(1); // tab-local index, not the default body's 33
        expect(del.tabId).toBe(tabId);
    });

    it('names the operation when its text search finds nothing', async () => {
        const { batchUpdate, execute } = setup();

        await expect(execute({
            operations: [
                { target: rangeOf(TEXTS, 0, 'Alpha'), text: 'A' },
                { target: { textToFind: 'nowhere in this document at all' }, text: 'B', label: 'missing' },
            ],
        })).rejects.toThrow(/Operation 2 \("missing"\)/);
        expect(batchUpdate).not.toHaveBeenCalled();
    });
});

describe('batchModifyText — dryRun preview contract', () => {
    const TEXT_OPERATIONS = [
        { target: rangeOf(TEXTS, 0, 'one'), text: 'ONE' },
        { target: rangeOf(TEXTS, 2, 'three'), text: 'THREE' },
    ];

    it('writes nothing and returns a proposed-vs-current diff for text operations', async () => {
        const { batchUpdate, execute } = setup();

        const result = await execute({ dryRun: true, operations: TEXT_OPERATIONS });

        expect(batchUpdate).not.toHaveBeenCalled();
        expect(result).toContain('DRY RUN — nothing was written.');
        expect(result).toContain('--- DIFF (current → proposed) ---');
        expect(result).toContain('-Alpha one');
        expect(result).toContain('+Alpha ONE');
        expect(result).toContain('+Gamma THREE');
        expect(result).toContain('Deletion summary: 8 character(s) removed across 2 operation(s)');
    });

    it('previews a FORMATTING-ONLY batch structurally, with an explicitly empty diff', async () => {
        const { batchUpdate, execute } = setup();

        const result = await execute({
            dryRun: true,
            operations: [
                { target: rangeOf(TEXTS, 0, 'Alpha'), style: { bold: true }, label: 'bolden' },
                { target: rangeOf(TEXTS, 1, 'Beta'), paragraphStyle: { namedStyleType: 'HEADING_2' } },
            ],
        });

        expect(batchUpdate).not.toHaveBeenCalled();
        // The half that would be empty...
        expect(result).toContain('every operation in this batch is formatting-only');
        expect(result).not.toContain('--- DIFF');
        // ...is carried by the half that is not.
        expect(result).toContain('operation 1 ("bolden") — style at');
        expect(result).toContain('text style: bold=true');
        expect(result).toContain('paragraph style: namedStyleType="HEADING_2"');
        expect(result).toContain('Deletion summary: nothing is removed.');
    });

    it('reports the deletion summary for a delete-only operation', async () => {
        const { execute } = setup();

        const result = await execute({ dryRun: true, operations: [{ target: rangeOf(TEXTS, 1, 'Beta two'), text: '' }] });

        expect(result).toContain('delete at');
        expect(result).toContain('removes 8 char(s): "Beta two"');
        expect(result).toContain('inserts nothing (delete only)');
    });

    it('a real write returns the SAME summary and diff, labelled as applied', async () => {
        const preview = await setup().execute({ dryRun: true, operations: TEXT_OPERATIONS });
        const applied = await setup().execute({ operations: TEXT_OPERATIONS });

        expect(applied).toContain('Applied 2 operation(s) in one atomic batchUpdate');
        expect(applied).toContain('--- APPLIED DIFF (before → after) ---');
        const opLines = (text) => text.split('\n').filter((line) => line.startsWith('operation ')).join('\n');
        expect(opLines(applied)).toBe(opLines(preview));
        expect(applied).toContain('+Alpha ONE');
    });
});

describe('batchModifyText — pure helpers', () => {
    const insertion = (position, index) =>
        ({ position, startIndex: index, endIndex: undefined, source: { target: { insertionIndex: index } } });
    const replacement = (position, startIndex, endIndex) =>
        ({ position, startIndex, endIndex, source: { target: { startIndex, endIndex } } });

    it.each([
        ['treats two insertions at the same index as ambiguous', [insertion(1, 5), insertion(2, 5)], /same index/],
        ['rejects an insertion point exactly at a range\'s startIndex (#fix8)',
            [replacement(1, 10, 20), insertion(2, 10)], /inserts text inside the range/],
    ])('findOverlap %s', (_name, ops, reason) => {
        expect(findOverlap(ops)?.reason).toMatch(reason);
    });

    it.each([
        ['allows two insertions at different indices', [insertion(1, 5), insertion(2, 9)]],
        ['still allows an insertion point exactly at a range\'s endIndex', [replacement(1, 10, 20), insertion(2, 20)]],
    ])('findOverlap %s', (_name, ops) => {
        expect(findOverlap(ops)).toBeNull();
    });

    it('applyTextOperations in descending order leaves lower indices untouched', () => {
        const image = buildTextImage([{ start: 1, text: 'abcdefghij' }]);
        const ops = [
            { startIndex: 7, endIndex: 9, text: 'XY' },
            { startIndex: 2, endIndex: 4, text: 'Z' },
        ];
        const out = applyTextOperations(image, ops).map((e) => e.ch).join('');
        expect(out).toBe('aZdefXYij');
    });
});
