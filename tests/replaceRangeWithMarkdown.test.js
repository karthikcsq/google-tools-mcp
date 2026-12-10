// Coverage for replaceRangeWithMarkdown (issue #107, canonical for #104).
//
// dist/clients.js is the only mock: the range resolver, the structural walker,
// the fidelity scanner, the markdown importer, readTracker and the read-handle
// guard all run for real. The Google fake keeps a running body-end so the tool's
// *measured* insert length (body growth, not the sum of the insertText payloads)
// is exercised the same way a real document would exercise it — including the
// tab characters createParagraphBullets consumes to build list nesting.
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

let fakeDocs;
let fakeDrive;
jest.unstable_mockModule('../dist/clients.js', () => ({
    getAuthClientIfReady: jest.fn(), resetClients: jest.fn(), withAuthRetry: fn => fn(),
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
    getSheetsClient: async () => { throw new Error('not used'); },
    getCalendarClient: async () => { throw new Error('not used'); },
}));

const { trackRead } = await import('../dist/readTracker.js');
const { register } = await import('../dist/tools/docs/replaceRangeWithMarkdown.js');
const { docsJsonToMarkdown } = await import('../dist/markdown-transformer/index.js');

const noopLog = { info() {}, error() {}, warn() {}, debug() {} };

let tool;
register({ addTool(definition) { tool = definition; } });

let nextDocument = 0;
function useDocument(body, options) {
    const documentId = 'range-' + ++nextDocument;
    trackRead(documentId, null, '# doc', 'rev-read');
    return {
        ...makeGoogle(body, options),
        documentId,
        replace: (args) => tool.execute({ documentId, ...args }, { log: noopLog }),
    };
}

// --- document fixtures ------------------------------------------------------

/**
 * Build a Docs API body from a compact spec. Each paragraph occupies
 * [start, start + text.length + 1): the trailing paragraph mark is the +1, the
 * same way the real API reports it.
 */
function buildBody(specs) {
    const content = [];
    let index = 1;
    for (const spec of specs) {
        if (spec.table) {
            const rows = spec.table.rows ?? 1;
            const columns = spec.table.columns ?? 1;
            const length = spec.table.length ?? 20;
            content.push({
                startIndex: index,
                endIndex: index + length,
                table: { rows, columns, tableRows: [] },
            });
            index += length;
            continue;
        }
        const text = spec.text ?? '';
        const start = index;
        const end = start + text.length + 1;
        const elements = [];
        if (spec.image) {
            elements.push({ startIndex: start, endIndex: start + 1, inlineObjectElement: { inlineObjectId: spec.image } });
            if (text) elements.push({ startIndex: start + 1, endIndex: end - 1, textRun: { content: text } });
        } else {
            elements.push({ startIndex: start, endIndex: end, textRun: { content: `${text}\n` } });
        }
        const paragraph = { elements };
        if (spec.style || spec.headingId) {
            paragraph.paragraphStyle = {
                ...(spec.style ? { namedStyleType: spec.style } : {}),
                ...(spec.headingId ? { headingId: spec.headingId } : {}),
            };
        }
        if (spec.bullet) paragraph.bullet = spec.bullet;
        content.push({ startIndex: start, endIndex: end, paragraph });
        index = end;
    }
    return { content };
}

const LISTS = {
    'list-1': { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }, { glyphType: 'ALPHA' }, { glyphType: 'ROMAN' }] } },
};

/**
 * Google fake. `documents.get` is dispatched on the field mask the tool uses;
 * `documents.batchUpdate` records every request and advances a simulated body
 * end so the post-insert measurement is meaningful.
 */
function makeGoogle(body, {
    lists = LISTS,
    revisionId = 'rev-read',
    tabId = null,
    failDelete = false,
    concurrentChangeBeforeMeasurement = false,
    // A collaborator edit that lands AFTER the post-insert measurement read has
    // already been served (and verified against the inserted revision) but
    // BEFORE the guarded delete reaches the API. The real service answers that
    // delete with FAILED_PRECONDITION on its requiredRevisionId.
    concurrentChangeBeforeDelete = false,
    concurrentGrowth = 0,
} = {}) {
    const batches = [];
    let growth = 0;
    let currentRevisionId = revisionId;

    const bodyWithGrowth = (totalGrowth = growth) => ({
        content: body.content.map((element, i) => (
            i === body.content.length - 1
                ? { ...element, endIndex: element.endIndex + totalGrowth }
                : element
        )),
    });

    const documentsGet = jest.fn(async ({ fields, includeTabsContent }) => {
        if (fields === 'namedStyles') return { data: { namedStyles: { styles: [] } } };
        const concurrentMeasurement = concurrentChangeBeforeMeasurement && batches.length > 0 && fields?.includes('endIndex)');
        const payloadBody = fields?.includes('endIndex)')
            ? bodyWithGrowth(growth + (concurrentMeasurement ? concurrentGrowth : 0))
            : body;
        const responseRevisionId = concurrentMeasurement ? 'rev-concurrent' : currentRevisionId;
        if (includeTabsContent) {
            return {
                data: {
                    revisionId: responseRevisionId,
                    tabs: [{ tabProperties: { tabId: tabId ?? 'tab-1' }, documentTab: { body: payloadBody, lists } }],
                },
            };
        }
        return { data: { revisionId: responseRevisionId, body: payloadBody, lists } };
    });

    const batchUpdate = jest.fn(async ({ requestBody }) => {
        const requests = requestBody.requests;
        batches.push({ requests, writeControl: requestBody.writeControl });
        if (failDelete && requests.some((r) => 'deleteContentRange' in r)) {
            throw Object.assign(new Error('backend refused the delete'), { code: 500, response: { status: 500 } });
        }
        if (concurrentChangeBeforeDelete && requests.some((r) => 'deleteContentRange' in r)) {
            currentRevisionId = 'rev-collaborator';
            throw Object.assign(new Error('failed precondition'), {
                code: 400,
                response: { data: { error: { status: 'FAILED_PRECONDITION', message: 'The document has been updated since the last read.' } } },
            });
        }
        for (const request of requests) {
            if (request.insertText) growth += request.insertText.text.length;
            if (request.deleteContentRange) {
                const { startIndex, endIndex } = request.deleteContentRange.range;
                growth -= endIndex - startIndex;
            }
            if (request.createParagraphBullets) {
                // The real API strips the leading tab of every nested item.
                const { startIndex, endIndex } = request.createParagraphBullets.range;
                growth -= countTabsInserted(batches, startIndex, endIndex);
            }
        }
        currentRevisionId = `rev-${batches.length}`;
        return { data: { writeControl: { requiredRevisionId: currentRevisionId } } };
    });

    fakeDocs = { documents: { get: documentsGet, batchUpdate } };
    fakeDrive = { files: { get: async () => ({ data: { modifiedTime: null } }) } };
    return { batches, batchUpdate };
}

function countTabsInserted(batches, startIndex, endIndex) {
    let tabs = 0;
    for (const batch of batches) {
        for (const request of batch.requests) {
            const insert = request.insertText;
            if (!insert) continue;
            const at = insert.location.index;
            if (insert.text === '\t' && at >= startIndex && at < endIndex) tabs += 1;
        }
    }
    return tabs;
}

const allRequests = (batches) => batches.flatMap((batch) => batch.requests);
const requestsOf = (batches, kind) => allRequests(batches).filter((request) => kind in request);

/** Every document index any request touches. */
function touchedIndices(batches) {
    const indices = [];
    for (const request of allRequests(batches)) {
        const value = Object.values(request)[0];
        if (value.location) indices.push(value.location.index);
        if (value.range) indices.push(value.range.startIndex, value.range.endIndex);
    }
    return indices;
}

// A three-section document: an intro, a "Roadmap" section holding a flat list,
// and a following section that must survive byte-exact.
const SECTIONS = [
    { text: 'Project plan', style: 'HEADING_1' },
    { text: 'Roadmap', style: 'HEADING_2', headingId: 'h.roadmap' },
    { text: 'ship the thing', bullet: { listId: 'list-1', nestingLevel: 0 } },
    { text: 'then rest', bullet: { listId: 'list-1', nestingLevel: 0 } },
    { text: 'Risks', style: 'HEADING_2' },
    { text: 'none at all' },
];

// Index math for SECTIONS, recomputed rather than hard-coded.
function boundsOf(specs) {
    const body = buildBody(specs);
    return body.content.map((element) => ({ start: element.startIndex, end: element.endIndex }));
}

beforeEach(() => {
    // Legacy (no request context) guard path: a tracked read authorizes the write.
    fakeDocs = undefined;
    fakeDrive = undefined;
});

/** Width of the single deleteContentRange the tool issued. */
function deletedWidth(batches) {
    const deletes = requestsOf(batches, 'deleteContentRange');
    expect(deletes).toHaveLength(1);
    const { startIndex, endIndex } = deletes[0].deleteContentRange.range;
    return endIndex - startIndex;
}

const SECTIONS_BOUNDS = boundsOf(SECTIONS);
// Width of the "Roadmap" section body: just after its heading to the start of "Risks".
const ROADMAP_WIDTH = SECTIONS_BOUNDS[4].start - SECTIONS_BOUNDS[1].end;
const LONG_HEADING = 'A deliberately long heading that runs well past any preview truncation boundary used by the structural index';

describe('replaceRangeWithMarkdown — section-scoped replacement', () => {
    it('replaces exactly the section under a heading and touches nothing before it', async () => {
        const sectionStart = SECTIONS_BOUNDS[1].end;   // just after the "Roadmap" heading
        const sectionEnd = SECTIONS_BOUNDS[4].start;   // start of the "Risks" heading
        const { batches, replace } = useDocument(buildBody(SECTIONS));

        const output = await replace({
            target: { afterHeading: 'Roadmap' },
            markdown: '- first\n- second\n',
        });

        expect(output).toContain(`Replaced range ${sectionStart}-${sectionEnd}`);

        // Nothing is addressed before the section start: the preceding headings
        // and the intro paragraph are untouched by construction.
        const touched = touchedIndices(batches);
        expect(touched.length).toBeGreaterThan(0);
        for (const index of touched) {
            expect(index).toBeGreaterThanOrEqual(sectionStart);
        }

        // The old content is deleted from its shifted position, and the shift is
        // exactly the measured insert length — so the delete lands on the old
        // section and not one character into "Risks".
        expect(deletedWidth(batches)).toBe(sectionEnd - sectionStart);
        const inserted = requestsOf(batches, 'deleteContentRange')[0].deleteContentRange.range.startIndex - sectionStart;
        expect(inserted).toBeGreaterThan(0);
        // Insert first, delete second: nothing is ever missing from the document.
        const order = batches.findIndex((batch) => batch.requests.some((r) => 'insertText' in r));
        const deleteBatch = batches.findIndex((batch) => batch.requests.some((r) => 'deleteContentRange' in r));
        expect(order).toBeLessThan(deleteBatch);
    });

    it('neutralizes the range\'s own first paragraph so inserted content inherits no list membership', async () => {
        const { batches, replace } = useDocument(buildBody(SECTIONS));

        await replace({
            target: { afterHeading: 'Roadmap' },
            markdown: 'Just a plain paragraph now.\n',
        });

        const cleanup = requestsOf(batches, 'deleteParagraphBullets');
        expect(cleanup).toHaveLength(1);
        // Scoped to the first paragraph OF THE RANGE (a list item we delete
        // anyway), never to the surviving paragraph that follows the range.
        expect(cleanup[0].deleteParagraphBullets.range.startIndex).toBe(SECTIONS_BOUNDS[1].end);
        expect(cleanup[0].deleteParagraphBullets.range.endIndex).toBe(SECTIONS_BOUNDS[2].end);
        const styleReset = requestsOf(batches, 'updateParagraphStyle')
            .find((r) => r.updateParagraphStyle.paragraphStyle.namedStyleType === 'NORMAL_TEXT');
        expect(styleReset).toBeDefined();
        // The cleanup runs before anything is inserted.
        expect(batches[0].requests.some((r) => 'deleteParagraphBullets' in r)).toBe(true);
        expect(batches[0].requests.some((r) => 'insertText' in r)).toBe(false);
    });
});

describe('replaceRangeWithMarkdown — dryRun range resolution', () => {
    // Each row: document specs, extra tool args, and the exact report fragments
    // (built from the recomputed bounds) the dry run must contain.
    it.each([
        ['preserveHeading:false moves the start boundary onto the heading paragraph',
            SECTIONS, { target: { afterHeading: 'Roadmap' }, preserveHeading: false, markdown: '## Roadmap (revised)\n\n- one\n' },
            (b) => [`Resolved range: ${b[1].start}-${b[4].start}`]],
        ['resolves a section by headingId and runs it to the end of the body when no heading follows',
            [{ text: 'Intro', style: 'HEADING_1' }, { text: 'Notes', style: 'HEADING_2', headingId: 'h.notes' }, { text: 'old note' }],
            { target: { headingId: 'h.notes' }, markdown: 'new note\n' },
            (b) => [`Resolved range: ${b[1].end}-${b[2].end - 1}`]],
        ['includes deeper sub-headings in the section and stops at the next same-level heading',
            [
                { text: 'Part one', style: 'HEADING_2' },
                { text: 'Detail', style: 'HEADING_3' },
                { text: 'body text' },
                { text: 'Part two', style: 'HEADING_2' },
                { text: 'more' },
            ],
            { target: { afterHeading: 'Part one' }, markdown: 'replacement\n' },
            (b) => [`Resolved range: ${b[0].end}-${b[3].start}`, 'heading (level 3)']],
        // Whitespace-normalized, case-insensitive full-text match on a heading
        // longer than the 60/80-character index preview.
        ['matches a heading longer than the 60/80-character index preview',
            [{ text: LONG_HEADING, style: 'HEADING_2' }, { text: 'section body' }],
            { target: { afterHeading: `  ${LONG_HEADING.toUpperCase()}  ` }, markdown: 'replacement\n' },
            (b) => [`Resolved range: ${b[0].end}-${b[1].end - 1}`]],
        ['treats a trailing heading with nothing under it as an append, not a backwards range',
            [{ text: 'Body text' }, { text: 'Appendix', style: 'HEADING_2' }],
            { target: { afterHeading: 'Appendix' }, markdown: '- added\n' },
            (b) => [`Resolved range: ${b[1].end - 1}-${b[1].end - 1}`, 'Would INSERT']],
        ['allows a mid-paragraph range when the caller passes explicit indices',
            [{ text: 'Alpha beta gamma' }, { text: 'next' }],
            { target: { startIndex: 7, endIndex: 11 }, markdown: 'delta\n' },
            () => ['Resolved range: 7-11', 'starts mid-paragraph']],
        ['dryRun resolves and reports without issuing a single write',
            SECTIONS, { target: { afterHeading: 'Roadmap' }, markdown: '- x\n' },
            () => ['DRY RUN — nothing was written.', 'Covered elements:']],
    ])('%s', async (_label, specs, args, fragments) => {
        const { batchUpdate, replace } = useDocument(buildBody(specs));
        const output = await replace({ ...args, dryRun: true });
        for (const fragment of fragments(boundsOf(specs))) expect(output).toContain(fragment);
        expect(batchUpdate).not.toHaveBeenCalled();
    });
});

describe('replaceRangeWithMarkdown — list nesting inside a range (#104)', () => {
    const expectNestedList = (batches) => {
        expect(requestsOf(batches, 'insertText').filter((r) => r.insertText.text === '\t')).toHaveLength(2);
        const bullets = requestsOf(batches, 'createParagraphBullets');
        expect(bullets).toHaveLength(1);
        expect(bullets[0].createParagraphBullets.bulletPreset).toBe('NUMBERED_DECIMAL_ALPHA_ROMAN');
    };

    it('emits per-level tabs and createParagraphBullets for a nested ordered list', async () => {
        const { batches, replace } = useDocument(buildBody(SECTIONS));

        await replace({
            target: { afterHeading: 'Roadmap' },
            markdown: '1. one\n   1. nested a\n   2. nested b\n2. two\n',
        });

        expectNestedList(batches);
    });

    it('round-trips a nested ordered list exported by readDocument back into the same range', async () => {
        // The real workflow: read the section as markdown, hand it straight back.
        // #106's marker-width-aware indentation is what makes this hold.
        const nested = [
            { text: 'Roadmap', style: 'HEADING_2' },
            { text: 'one', bullet: { listId: 'list-1', nestingLevel: 0 } },
            { text: 'nested a', bullet: { listId: 'list-1', nestingLevel: 1 } },
            { text: 'nested b', bullet: { listId: 'list-1', nestingLevel: 1 } },
            { text: 'two', bullet: { listId: 'list-1', nestingLevel: 0 } },
        ];
        const body = buildBody(nested);
        const exported = docsJsonToMarkdown({ body, lists: LISTS });
        // The exporter really does produce nested markdown, not a flat list.
        expect(exported).toMatch(/\n\s+1\. nested a/);

        const bounds = boundsOf(nested);
        const { batches, replace } = useDocument(body);

        await replace({
            // The list runs to the end of the body, so the range ends at the last
            // addressable index (the final paragraph mark cannot be deleted).
            target: { startIndex: bounds[1].start, endIndex: bounds[4].end - 1 },
            markdown: exported.split('\n').slice(1).join('\n'),
        });

        // Two nested items go back in as two tab-indented paragraphs under one
        // merged bullet range: the nesting survived the round trip.
        expectNestedList(batches);
    });
});

describe('replaceRangeWithMarkdown — insertion through an owned seam paragraph', () => {
    // A one-character seam paragraph is created and neutralized first, so the
    // inserted content does not join a neighbouring list, and the seam is
    // removed afterwards, exactly one character wide; nothing else is deleted.
    it.each([
        ['startIndex == endIndex inserts between two list items',
            [{ text: 'first', bullet: { listId: 'list-1', nestingLevel: 0 } }, { text: 'second', bullet: { listId: 'list-1', nestingLevel: 0 } }],
            (b) => ({ startIndex: b[1].start, endIndex: b[1].start }), '## A heading in the middle\n'],
        // Only the seam is removed; the "Risks" section is untouched.
        ['an empty section between two headings is filled',
            [{ text: 'Roadmap', style: 'HEADING_2' }, { text: 'Risks', style: 'HEADING_2' }, { text: 'none' }],
            () => ({ afterHeading: 'Roadmap' }), '- first item\n'],
    ])('%s', async (_label, specs, target, markdown) => {
        const bounds = boundsOf(specs);
        const { batches, replace } = useDocument(buildBody(specs));

        const output = await replace({ target: target(bounds), markdown });

        expect(output).toContain(`Inserted `);
        expect(batches[0].requests[0].insertText).toEqual({ location: { index: bounds[1].start }, text: '\n' });
        expect(batches[0].requests.some((r) => 'deleteParagraphBullets' in r)).toBe(true);
        expect(deletedWidth(batches)).toBe(1);
    });
});

describe('replaceRangeWithMarkdown — tab-scoped ranges', () => {
    it('resolves the range inside the named tab and stamps tabId on every request', async () => {
        const { batches, replace } = useDocument(buildBody(SECTIONS), { tabId: 'tab-42' });

        await replace({
            tabId: 'tab-42',
            target: { afterHeading: 'Roadmap' },
            markdown: '- replacement\n',
        });

        for (const request of allRequests(batches)) {
            const value = Object.values(request)[0];
            const target = value.range ?? value.location;
            if (target) expect(target.tabId).toBe('tab-42');
        }
        expect(deletedWidth(batches)).toBe(ROADMAP_WIDTH);
    });
});

describe('replaceRangeWithMarkdown — rejected before any write', () => {
    const TABLE_SPECS = [
        { text: 'Before' },
        { table: { rows: 2, columns: 3, length: 30 } },
        { text: 'After' },
    ];
    const SPLIT_SPECS = [{ text: 'Alpha beta gamma' }, { text: 'next' }];
    const WITH_IMAGES = [
        { text: 'Title', style: 'HEADING_1' },
        { text: 'diagram', image: 'img-1' },
        { text: 'Roadmap', style: 'HEADING_2' },
        { text: 'plain section body' },
        { text: 'Risks', style: 'HEADING_2' },
        { text: 'another diagram', image: 'img-2' },
    ];

    it.each([
        ['an unknown tab', SECTIONS, { tabId: 'tab-42' }, { tabId: 'nope', target: { afterHeading: 'Roadmap' }, markdown: 'x\n' },
            () => /Tab with ID "nope" not found/],
        ['an empty replacement, pointing at deleteRange', SECTIONS, {}, { target: { startIndex: 2, endIndex: 5 }, markdown: '   \n' },
            () => /deleteRange/],
        ['a range that runs past the end of the body, naming the index read', SECTIONS, {},
            { target: { startIndex: 2, endIndex: SECTIONS_BOUNDS[5].end + 50 }, markdown: 'x\n' },
            () => /runs past the end.*format='index'/s],
        ['a range whose boundary falls inside a table, naming the table', TABLE_SPECS, {},
            { target: { startIndex: boundsOf(TABLE_SPECS)[1].start + 5, endIndex: boundsOf(TABLE_SPECS)[2].start }, markdown: 'x\n' },
            () => /2x3 table at/],
        ['a missing heading, listing the available headings', SECTIONS, {}, { target: { afterHeading: 'Nonexistent' }, markdown: 'x\n' },
            () => /Headings present:[\s\S]*Roadmap/],
        ['an ambiguous heading, listing candidates', [
            { text: 'Notes', style: 'HEADING_2', headingId: 'h.a' },
            { text: 'a' },
            { text: 'Notes', style: 'HEADING_2', headingId: 'h.b' },
            { text: 'b' },
        ], {}, { target: { afterHeading: 'Notes' }, markdown: 'x\n' },
        () => /Found 2 headings matching heading "Notes"[\s\S]*headingId/],
        ['a text-located range that splits a paragraph, naming the whole paragraph', SPLIT_SPECS, {},
            { target: { textToFind: 'beta' }, markdown: '- x\n' },
            (b) => new RegExp(`splits a paragraph[\\s\\S]*${b[0].start}-${b[0].end}`)],
        // A text search miss carries the diagnosis, not a bare "not found".
        ['a text search miss', SECTIONS, {}, { target: { textToFind: 'nowhere in this document at all' }, markdown: 'x\n' },
            () => /Could not find/],
        // Fidelity is scoped to the range: blocks by default when the range
        // itself holds an image, naming what would be lost.
        ['a range holding an image (fidelity loss)', WITH_IMAGES, {}, { target: { afterHeading: 'Risks' }, markdown: '- rewritten\n' },
            () => /cannot represent[\s\S]*image\(s\)/],
    ])('rejects %s', async (_label, specs, options, args, message) => {
        const { batchUpdate, replace } = useDocument(buildBody(specs), options);
        await expect(replace(args)).rejects.toThrow(message(boundsOf(specs)));
        expect(batchUpdate).not.toHaveBeenCalled();
    });

    it.each([
        ['proceeds silently when the range is clean even though the rest of the document is not', 'Roadmap', {},
            (output) => expect(output).not.toMatch(/Fidelity warnings/)],
        ["onFidelityLoss:'warn' proceeds and reports the loss", 'Risks', { onFidelityLoss: 'warn' },
            (output) => expect(output).toMatch(/Fidelity warnings[\s\S]*image\(s\)/)],
    ])('fidelity: %s', async (_label, afterHeading, extra, expectReport) => {
        const { batchUpdate, replace } = useDocument(buildBody(WITH_IMAGES));
        expectReport(await replace({ target: { afterHeading }, markdown: '- rewritten\n', ...extra }));
        expect(batchUpdate).toHaveBeenCalled();
    });
});

describe('replaceRangeWithMarkdown — partial-failure reporting', () => {
    it('reports both copies and the exact leftover range after a non-revision delete failure', async () => {
        const { documentId, batches, replace } = useDocument(buildBody(SECTIONS), { failDelete: true });
        const { toolFailure } = await import('../dist/mcpServer.js');

        const failure = await replace({ target: { afterHeading: 'Roadmap' }, markdown: '- rewritten\n' })
            .then(() => null, (error) => error);

        expect(failure).toBeTruthy();
        const diagnostic = toolFailure(failure, 'replaceRangeWithMarkdown', noopLog, { documentId }).content[0].text;
        expect(diagnostic).toContain('HTTP 500');
        expect(diagnostic).toMatch(/contains BOTH copies[\s\S]*deleteRange/);

        expect(deletedWidth(batches)).toBe(ROADMAP_WIDTH);
        const attempted = requestsOf(batches, 'deleteContentRange')[0].deleteContentRange.range;
        expect(failure.message).toContain('old content is at ' + attempted.startIndex + '-' + attempted.endIndex);
        expect(failure.message).not.toMatch(/do NOT delete a numeric range/i);
    });

    it('does not delete a computed range when a concurrent edit changes the measurement revision', async () => {
        const { batches, replace } = useDocument(buildBody(SECTIONS), {
            concurrentChangeBeforeMeasurement: true,
            concurrentGrowth: 9,
        });

        await expect(replace({
            target: { afterHeading: 'Roadmap' }, markdown: '- rewritten\n',
        })).rejects.toThrow(/changed before its new range could be verified[\s\S]*No delete was attempted/);

        expect(requestsOf(batches, 'deleteContentRange')).toHaveLength(0);
    });

    // The second half of the same race. `concurrentChangeBeforeMeasurement`
    // above covers insert -> measurement; this covers measurement -> delete,
    // where the measurement was verified against the inserted revision and the
    // collaborator lands immediately after it. The delete is correctly refused,
    // but the range it was computed from belongs to the pre-collaboration
    // revision, so it must not be surfaced as a deleteRange instruction.
    it('does not surface an exact leftover range when the delete is refused because the document moved', async () => {
        const { batches, replace } = useDocument(buildBody(SECTIONS), { concurrentChangeBeforeDelete: true });

        const failure = await replace({
            target: { afterHeading: 'Roadmap' }, markdown: '- rewritten\n',
        }).then(() => null, (error) => error);

        expect(failure).toBeTruthy();
        expect(failure.message).toMatch(/contains BOTH copies/);
        expect(failure.message).toMatch(/do NOT delete a numeric range/i);
        expect(failure.message).toMatch(/[Rr]e-read the document/);
        // No numeric range at all: not the one that was attempted, not any other.
        const attempted = requestsOf(batches, 'deleteContentRange')[0].deleteContentRange.range;
        expect(failure.message).not.toContain(`${attempted.startIndex}-${attempted.endIndex}`);
        expect(failure.message).not.toMatch(/old content is at \d+-\d+/);
    });
});

describe('replaceRangeWithMarkdown — WriteControl chain', () => {
    it('carries the tracked revision into the first write and advances it across every batch', async () => {
        const { batches, replace } = useDocument(buildBody(SECTIONS));

        await replace({
            target: { afterHeading: 'Roadmap' }, markdown: '- one\n- two\n',
        });

        // The first batch requires the read revision; every subsequent batch
        // requires the revision the previous one produced.
        expect(batches.length).toBeGreaterThan(1);
        expect(batches.map((batch) => batch.writeControl)).toEqual(
            batches.map((_, i) => ({ requiredRevisionId: i === 0 ? 'rev-read' : `rev-${i}` })),
        );
    });
});
