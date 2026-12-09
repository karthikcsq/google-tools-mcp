// Collateral, dryRun, heading-map and applied-diff coverage for
// replaceDocumentWithMarkdown (issue #88, canonical for #89, #93, #95).
//
// dist/clients.js is the only mock. The markdown importer, the structural
// walker, the collateral scanner, readTracker and the guard all run for real,
// so a batchUpdate reaching the fake Google client means the tool really did
// try to write.
//
// The dryRun assertions are deliberately one-per-step rather than a single
// "nothing was written": the acceptance criterion "dryRun previews" could
// otherwise pass while the destructive whole-body path still deleted the body.
import { describe, it, expect, jest, beforeEach, afterAll } from '@jest/globals';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), 'gtm-collateral-'));
process.env.GOOGLE_MCP_WORKSPACE_DIR = SANDBOX;

let fakeDocs;
let fakeDrive;
jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => fakeDrive,
    getSheetsClient: async () => { throw new Error('not used'); },
    getCalendarClient: async () => { throw new Error('not used'); },
}));

const { trackRead } = await import('../dist/readTracker.js');
const { register } = await import('../dist/tools/utils/replaceDocumentWithMarkdown.js');

const noopLog = { info() {}, error() {}, warn() {}, debug() {} };

afterAll(async () => {
    await fs.rm(SANDBOX, { recursive: true, force: true });
});

function getTool() {
    const tools = new Map();
    register({ addTool(def) { tools.set(def.name, def); } });
    return tools.get('replaceDocumentWithMarkdown');
}

// --- fixtures ---------------------------------------------------------------

/**
 * Paragraph spec -> body. `link` makes the whole run an in-document heading
 * link; `cellLink` wraps it in a one-cell table so the recursive scan is
 * exercised.
 */
function buildBody(specs) {
    const content = [];
    let index = 1;
    for (const spec of specs) {
        const text = spec.text ?? '';
        const start = index;
        const end = start + text.length + 1;
        const run = (headingId) => ({
            startIndex: start,
            endIndex: end,
            textRun: {
                content: `${text}\n`,
                ...(headingId ? { textStyle: { link: { headingId } } } : {}),
            },
        });
        index = end;
        if (spec.cellLink) {
            const cellParagraph = { startIndex: start, endIndex: end, paragraph: { elements: [run(spec.cellLink)] } };
            content.push({
                startIndex: start,
                endIndex: end,
                table: { rows: 1, columns: 1, tableRows: [{ tableCells: [{ startIndex: start, endIndex: end, content: [cellParagraph] }] }] },
            });
            continue;
        }
        const paragraph = { elements: [run(spec.link)] };
        if (spec.style || spec.headingId) {
            paragraph.paragraphStyle = {
                ...(spec.style ? { namedStyleType: spec.style } : {}),
                ...(spec.headingId ? { headingId: spec.headingId } : {}),
            };
        }
        content.push({ startIndex: start, endIndex: end, paragraph });
    }
    return { content };
}

/**
 * Google fake, dispatching `documents.get` on the field mask each call site
 * uses so every read the tool performs is individually observable.
 *
 * `postWriteBody` is what the heading-map read (the only read AFTER the write)
 * sees; everything before it sees `body`.
 */
function makeGoogle(body, {
    comments = [],
    postWriteBody = null,
    tabId = null,
    revisionId = 'rev-read',
    driveHasComments = true,
} = {}) {
    const calls = { structure: 0, link: 0, full: 0, headingMap: 0 };
    const batches = [];
    let wroteAnything = false;

    const scope = (payload) => (tabId
        ? { revisionId, tabs: [{ tabProperties: { tabId }, documentTab: { body: payload } }] }
        : { revisionId, body: payload });

    const documentsGet = jest.fn(async ({ fields }) => {
        if (fields === 'namedStyles') return { data: { namedStyles: { styles: [] } } };
        if (fields === undefined) { calls.full += 1; return { data: scope(body) }; }
        if (fields.includes('headingId')) {
            calls.headingMap += 1;
            return { data: scope(wroteAnything && postWriteBody ? postWriteBody : body) };
        }
        if (fields.includes('textStyle(link)')) { calls.link += 1; return { data: scope(body) }; }
        calls.structure += 1;
        return { data: scope(body) };
    });

    const batchUpdate = jest.fn(async ({ requestBody }) => {
        wroteAnything = true;
        batches.push(requestBody.requests);
        return { data: { writeControl: { requiredRevisionId: `rev-${batches.length}` } } };
    });

    const commentPages = Array.isArray(comments[0]) ? comments : [comments];
    const commentsList = jest.fn(async ({ pageToken }) => {
        const page = pageToken ? Number(pageToken) : 0;
        return {
            data: {
                comments: commentPages[page] ?? [],
                nextPageToken: page + 1 < commentPages.length ? String(page + 1) : undefined,
            },
        };
    });

    fakeDocs = { documents: { get: documentsGet, batchUpdate } };
    fakeDrive = {
        files: { get: async () => ({ data: { modifiedTime: null } }) },
        ...(driveHasComments ? { comments: { list: commentsList } } : {}),
    };
    return { calls, batches, documentsGet, batchUpdate, commentsList };
}

const comment = (id, quote, { resolved = false, author = 'Ada' } = {}) => ({
    id,
    resolved,
    content: `note on ${id}`,
    author: { displayName: author },
    quotedFileContent: { value: quote },
});

const DOC = [
    { text: 'Design Doc', style: 'TITLE', headingId: 'h.title' },
    { text: 'Background section text', style: 'NORMAL_TEXT' },
    { text: 'See the roadmap', link: 'h.roadmap' },
    { text: 'Roadmap', style: 'HEADING_1', headingId: 'h.roadmap' },
    { text: 'Ship it by June', style: 'NORMAL_TEXT' },
];

const requestsOf = (batches, kind) => batches.flat().filter((r) => kind in r);

let counter = 0;

// Installs the Google fake for `body`, records a fresh tracked read of a new
// document, and returns an `execute(args)` bound to that document.
function prepare(body, googleOptions = {}) {
    const documentId = `collateral-doc-${Date.now()}-${counter += 1}`;
    const google = makeGoogle(body, googleOptions);
    trackRead(documentId, null, 'old', 'rev-read');
    const execute = (args) => getTool().execute({ documentId, ...args }, { log: noopLog });
    return { ...google, documentId, execute };
}

function expectFragments(result, fragments) {
    expect(fragments.length).toBeGreaterThan(0);
    for (const fragment of fragments) {
        if (typeof fragment === 'string') expect(result).toContain(fragment);
        else expect(result).toMatch(fragment);
    }
}

// --- dryRun -----------------------------------------------------------------

describe('replaceDocumentWithMarkdown dryRun writes nothing at all', () => {
    it('performs no delete, no survivor cleanup, no insert, no workspace write and no post-write heading fetch', async () => {
        const { documentId, calls, batchUpdate, execute } = prepare(buildBody(DOC), { comments: [comment('c1', 'Ship it by June')] });

        const result = await execute({ markdown: '# Design Doc\n\nBrand new body.\n', dryRun: true });

        // Asserted per destructive step, not as one aggregate.
        expect(batchUpdate).not.toHaveBeenCalled();          // no delete, no cleanup, no insert
        expect(calls.headingMap).toBe(0);                     // the heading map is a POST-write read
        await expect(fs.readdir(SANDBOX)).resolves.not.toContain(`${documentId}.md`);
        expect(result).toContain('DRY RUN — nothing was written.');
        expect(result).toContain('No delete, no cleanup, no insert, no local working copy.');
    });
});

// --- dry-run collateral reports: comment anchors (#93) and heading links (#95)

describe('dry-run collateral reports', () => {
    it.each([
        ['a proposed-vs-current unified diff and an explicit deletion summary',
            DOC, {}, { markdown: '# Design Doc\n\nBrand new body.\n' }, [
                '--- DIFF (current → proposed) ---', '+Brand new body.', '-Ship it by June',
                /Deletion summary: \d+ character\(s\) of the document body are deleted \(range 1-\d+\)/,
                'the entire body', 'characters of markdown.',
            ]],
        ['the unresolved comments, excluding the resolved one',
            DOC, { comments: [
                comment('c-unresolved-1', 'Background section text'),
                comment('c-unresolved-2', 'Ship it by June'),
                comment('c-resolved', 'Design Doc', { resolved: true }),
            ] }, { markdown: '# New\n\nbody\n' }, [
                '2 unresolved comment anchor(s) will be removed',
                'comment c-unresolved-1 by Ada on "Background section text"',
                'comment c-unresolved-2 by Ada on "Ship it by June"',
            ], ['c-resolved']],
        // "shared phrase" appears in the preserved title paragraph AND below it,
        // and Drive exposes the quote rather than the live anchor range, so it
        // is reported as only MAYBE affected.
        ['a quote on BOTH sides of a preserveTitle split as only MAYBE affected',
            [{ text: 'Title with shared phrase', style: 'TITLE' }, { text: 'Body also has shared phrase in it' }],
            { comments: [comment('c-ambiguous', 'shared phrase')] }, { markdown: 'new body\n', preserveTitle: true }, [
                '1 unresolved comment anchor(s) MAY be removed', 'over-report by design', 'c-ambiguous',
                'preserving the first paragraph as the title',
            ]],
        ['a comment whose quote no longer matches the document as unlocatable',
            DOC, { comments: [comment('c-stale', 'text that is not in the document')] }, { markdown: 'x\n' },
            ['1 unresolved comment(s) could not be located', 'c-stale']],
        ['plainly that there is no collateral at all',
            [{ text: 'plain text only' }], {}, { markdown: 'x\n' },
            ['no unresolved comment anchors and no in-document heading links are affected']],
        ['a heading link with its text and old target',
            DOC, {}, { markdown: 'x\n' }, [
                '1 in-document link(s) point at heading ids', '"See the roadmap" -> h.roadmap',
                'will all be regenerated by this replace',
            ]],
        ['a heading link inside a TABLE CELL',
            [{ text: 'intro' }, { text: 'link from a table', cellLink: 'h.buried' }], {}, { markdown: 'x\n' },
            ['"link from a table" -> h.buried (inside a table)']],
        ['collateral drawn from the TAB body, not the default body',
            [{ text: 'tab link here', link: 'h.tabonly' }], { tabId: 'tab-7' }, { tabId: 'tab-7', markdown: 'x\n' },
            ['"tab link here" -> h.tabonly', 'tab "tab-7"']],
    ])('reports %s', async (_label, specs, googleOptions, args, expected, absent = []) => {
        const { execute } = prepare(buildBody(specs), { comments: [], ...googleOptions });
        const result = await execute({ ...args, dryRun: true });
        expectFragments(result, expected);
        for (const fragment of absent) expect(result).not.toContain(fragment);
    });
});

describe('unresolved comment anchors are named before the body is deleted', () => {
    it("onCollateral:'block' refuses the write and lists what it would have damaged", async () => {
        const { batchUpdate, execute } = prepare(buildBody(DOC), { comments: [comment('c1', 'Ship it by June')] });

        const thrown = await execute({ markdown: '# New\n\nbody\n', onCollateral: 'block' }).catch((error) => error);

        expect(thrown).toBeInstanceOf(Error);
        expect(thrown.message).toContain('refused because onCollateral is set to "block"');
        expect(thrown.message).toContain('comment c1');
        expect(thrown.message).toContain('batchModifyText');
        expect(batchUpdate).not.toHaveBeenCalled();
    });

    it('follows nextPageToken and reports EVERY unresolved comment, not just the first page', async () => {
        // 120 comments across two pages. The hardcoded pageSize:100 of the
        // interactive listComments tool would have silently reported 100.
        const quotes = Array.from({ length: 120 }, (_, i) => `quote-${String(i).padStart(3, '0')}`);
        const pages = [
            quotes.slice(0, 100).map((q, i) => comment(`c${i}`, q)),
            quotes.slice(100).map((q, i) => comment(`c${100 + i}`, q)),
        ];
        const { commentsList, execute } = prepare(buildBody([{ text: quotes.join(' ') }]), { comments: pages });

        const result = await execute({ markdown: 'replacement\n', dryRun: true });

        expect(commentsList).toHaveBeenCalledTimes(2);
        expect(result).toContain('120 unresolved comment anchor(s) will be removed');
        expect(result).toContain('… and 95 more');
    });

    it("degrades to a stated warning under 'warn' when comments cannot be listed, and refuses under 'block'", async () => {
        const warned = await prepare(buildBody(DOC), { driveHasComments: false }).execute({ markdown: 'x\n', dryRun: true });
        expect(warned).toContain('Comment-anchor check UNAVAILABLE');

        const { batchUpdate, execute } = prepare(buildBody(DOC), { driveHasComments: false });
        await expect(execute({ markdown: 'x\n', onCollateral: 'block' })).rejects.toThrow(/UNAVAILABLE/);
        expect(batchUpdate).not.toHaveBeenCalled();
    });
});

// --- post-write heading map and applied diff --------------------------------

describe('a real write reports what it did', () => {
    it('returns the post-write heading map from a narrow mask, with new ids', async () => {
        const postWriteBody = buildBody([
            { text: 'Fresh Title', style: 'TITLE', headingId: 'h.new-title' },
            { text: 'Fresh Section', style: 'HEADING_1', headingId: 'h.new-section' },
            { text: 'Unanchored', style: 'HEADING_2' },
        ]);
        const { calls, documentsGet, batchUpdate, execute } = prepare(buildBody(DOC), { comments: [], postWriteBody });

        const result = await execute({ markdown: '# Fresh Title\n\n# Fresh Section\n\n## Unanchored\n' });

        expect(batchUpdate).toHaveBeenCalled();
        expect(calls.headingMap).toBe(1);
        const mask = documentsGet.mock.calls.map((c) => c[0].fields).find((f) => f?.includes('headingId'));
        expect(mask).not.toBe('*');
        expect(mask).not.toContain('table');

        expect(result).toContain('Post-write heading map (3 heading(s))');
        expect(result).toContain('-> h.new-title');
        expect(result).toContain('-> h.new-section');
        expect(result).toContain('(no headingId yet');
    });

    it('returns the applied diff alongside the success message', async () => {
        const { execute } = prepare(buildBody(DOC), { comments: [] });

        const result = await execute({ markdown: '# Design Doc\n\nCompletely different body.\n' });

        expect(result).toContain('Successfully replaced document content');
        expect(result).toContain('--- APPLIED DIFF (before → after) ---');
        expect(result).toContain('+Completely different body.');
        expect(result).toContain('-Ship it by June');
    });

    it('still deletes and inserts once collateral is only warned about', async () => {
        const { batches, execute } = prepare(buildBody(DOC), { comments: [comment('c1', 'Ship it by June')] });

        const result = await execute({ markdown: '# New\n\nbody\n', onCollateral: 'warn' });

        expect(requestsOf(batches, 'deleteContentRange')).not.toHaveLength(0);
        expect(requestsOf(batches, 'insertText')).not.toHaveLength(0);
        expect(result).toContain('1 unresolved comment anchor(s) will be removed');
        expect(result).toContain('Successfully replaced document content');
    });
});
