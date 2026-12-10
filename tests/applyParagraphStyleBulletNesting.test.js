// Coverage for `bulletNestingLevel` on applyParagraphStyle — issue #107 plan,
// step 3. `createParagraphBullets` has no field for nesting depth; depth is
// read off the paragraph's own leading tab characters (confirmed against
// `markdown-transformer/markdownToDocs.js`, which inserts `'\t'.repeat(level)`
// before a list-item paragraph and then issues one `createParagraphBullets`
// over the merged range — the API infers depth from those tabs, never from a
// request parameter). So applyParagraphStyle's bulletNestingLevel resolves
// the target to whole paragraphs, deletes any existing bullet, adjusts the
// paragraph's leading tabs to the requested depth, and recreates the bullet —
// all in the same batchUpdate as any other style fields, under the existing
// guard/WriteControl chain.
import { describe, it, expect, jest } from '@jest/globals';

let fakeDocs;
jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => { throw new Error('not used'); },
    getSheetsClient: async () => { throw new Error('not used'); },
    getCalendarClient: async () => { throw new Error('not used'); },
    getScriptClient: async () => { throw new Error('not used'); },
}));

const { trackRead } = await import('../dist/readTracker.js');
const { register: registerApplyParagraphStyle } = await import('../dist/tools/docs/formatting/applyParagraphStyle.js');

const noopLog = { info() {}, error() {}, warn() {}, debug() {} };

function getTool() {
    let tool;
    registerApplyParagraphStyle({ addTool(def) { tool = def; } });
    return tool;
}

function paragraph(startIndex, endIndex, text, bullet = null) {
    return {
        startIndex,
        endIndex,
        paragraph: {
            ...(bullet ? { bullet } : {}),
            elements: [{ startIndex, endIndex: endIndex - 1, textRun: { content: text } }],
        },
    };
}

const DISC = 'BULLET_DISC_CIRCLE_SQUARE';
const NUMBERED = 'NUMBERED_DECIMAL_ALPHA_ROMAN';
const DISC_LIST = { L1: { listProperties: { nestingLevels: [{ glyphType: 'DISC' }] } } };
const listItem = (endIndex, text, nestingLevel = 0, listId = 'L1') =>
    paragraph(1, endIndex, text, { listId, nestingLevel });

let docCounter = 0;

/** Run applyParagraphStyle on a fresh read document; returns its batchUpdate mock. */
async function run(content, lists, args) {
    const documentId = `bnl-${Date.now()}-${docCounter += 1}`;
    const batchUpdate = jest.fn(async ({ requestBody }) => ({
        data: { writeControl: requestBody.writeControl },
    }));
    fakeDocs = { documents: { get: jest.fn(async () => ({ data: { body: { content }, lists } })), batchUpdate } };
    trackRead(documentId, null, null, 'rev-read');
    await getTool().execute({ documentId, ...args }, { log: noopLog });
    return batchUpdate;
}

/**
 * The bullet-nesting sequence over paragraph [1, end): delete the bullet, zero
 * indentStart/indentFirstLine (#fix2a: so repeated nesting changes do not
 * accumulate indent), adjust the leading tabs, recreate the bullet over the
 * paragraph's new extent.
 */
function nestingSequence(end, tabAdjust, createEnd, bulletPreset = DISC) {
    const range = { startIndex: 1, endIndex: end };
    return [
        { deleteParagraphBullets: { range } },
        {
            updateParagraphStyle: {
                range,
                paragraphStyle: {
                    indentStart: { magnitude: 0, unit: 'PT' },
                    indentFirstLine: { magnitude: 0, unit: 'PT' },
                },
                fields: 'indentStart,indentFirstLine',
            },
        },
        ...(tabAdjust ? [tabAdjust] : []),
        { createParagraphBullets: { range: { startIndex: 1, endIndex: createEnd }, bulletPreset } },
    ];
}
const insertTabs = (text) => ({ insertText: { location: { index: 1 }, text } });
const deleteTabs = (endIndex) => ({ deleteContentRange: { range: { startIndex: 1, endIndex } } });

describe('applyParagraphStyle — bulletNestingLevel', () => {
    it.each([
        ['whole-paragraph resolution: an explicit range matching one paragraph is accepted and produces the delete/zero-indent/adjust/create sequence',
            [listItem(20, 'Item one\n')], DISC_LIST, { target: { startIndex: 1, endIndex: 20 }, bulletNestingLevel: 1 },
            nestingSequence(20, insertTabs('\t'), 21)],
        ['tab adjustment: moving deeper inserts leading tabs',
            [listItem(20, 'Item one\n')], DISC_LIST, { target: { startIndex: 1, endIndex: 20 }, bulletNestingLevel: 2 },
            nestingSequence(20, insertTabs('\t\t'), 22)],
        ['tab adjustment: moving shallower deletes them',
            [listItem(22, '\t\tNested item\n', 2)], DISC_LIST, { target: { startIndex: 1, endIndex: 22 }, bulletNestingLevel: 0 },
            nestingSequence(22, deleteTabs(3), 20)],
        ['preset inferred from the existing list when bulletPreset is not passed',
            [listItem(20, 'First\n', 0, 'L2')], { L2: { listProperties: { nestingLevels: [{ glyphType: 'DECIMAL' }, { glyphType: 'DECIMAL' }] } } },
            { target: { startIndex: 1, endIndex: 20 }, bulletNestingLevel: 1 },
            nestingSequence(20, insertTabs('\t'), 21, NUMBERED)],
        ['explicit bulletPreset is used for paragraphs that are not currently list items',
            [paragraph(1, 20, 'Plain paragraph\n')], {},
            { target: { startIndex: 1, endIndex: 20 }, bulletNestingLevel: 0, bulletPreset: NUMBERED },
            nestingSequence(20, null, 20, NUMBERED)],
        // #fix2c: two leading tabs the user actually typed, on a paragraph that
        // is NOT a list item. currentTabs must read as 2 (not 0), so raising to
        // level 3 inserts exactly one more tab (delta = 3 - 2 = 1) rather than
        // three, and does not delete any of the user's real tabs.
        ['treats a non-list paragraph\'s leading literal tabs as its current nesting level when raising (#fix2c)',
            [paragraph(1, 22, '\t\tPlain but indented\n')], {},
            { target: { startIndex: 1, endIndex: 22 }, bulletNestingLevel: 3, bulletPreset: DISC },
            nestingSequence(22, insertTabs('\t'), 23)],
        // Lowering to level 1 (delta = 1 - 2 = -1) removes exactly one of the
        // two real leading tabs, not the whole paragraph's worth.
        ['treats a non-list paragraph\'s leading literal tabs as its current nesting level when lowering (#fix2c)',
            [paragraph(1, 22, '\t\tPlain but indented\n')], {},
            { target: { startIndex: 1, endIndex: 22 }, bulletNestingLevel: 1, bulletPreset: DISC },
            nestingSequence(22, deleteTabs(2), 21)],
    ])('%s', async (_name, content, lists, args, expected) => {
        const batchUpdate = await run(content, lists, args);
        expect(batchUpdate).toHaveBeenCalledTimes(1);
        expect(batchUpdate.mock.calls[0][0].requestBody.requests).toEqual(expected);
    });

    it.each([
        // Without bulletPreset there is nothing to infer from, and the write is refused.
        ['a non-list paragraph without an explicit bulletPreset', [paragraph(1, 20, 'Plain paragraph\n')], {},
            { target: { startIndex: 1, endIndex: 20 }, bulletNestingLevel: 0 }, /bulletPreset/i],
        ['a range that does not align to whole paragraph boundaries',
            [paragraph(1, 10, 'Hello\n'), paragraph(10, 20, 'World\n')], {},
            { target: { startIndex: 5, endIndex: 15 }, bulletNestingLevel: 0, bulletPreset: DISC }, /whole paragraph/i],
        ['a range spanning paragraphs that belong to different lists',
            [
                paragraph(1, 10, 'A\n', { listId: 'LA', nestingLevel: 0 }),
                paragraph(10, 20, 'B\n', { listId: 'LB', nestingLevel: 0 }),
            ],
            {
                LA: { listProperties: { nestingLevels: [{ glyphType: 'DISC' }] } },
                LB: { listProperties: { nestingLevels: [{ glyphType: 'DISC' }] } },
            },
            { target: { startIndex: 1, endIndex: 20 }, bulletNestingLevel: 1 }, /different lists|mixed/i],
    ])('rejects %s', async (_name, content, lists, args, message) => {
        await expect(run(content, lists, args)).rejects.toThrow(message);
    });

    it('style fields and bulletNestingLevel are combined into a single guarded batchUpdate', async () => {
        const batchUpdate = await run([listItem(20, 'Item\n')], DISC_LIST, {
            target: { startIndex: 1, endIndex: 20 },
            style: { alignment: 'CENTER' },
            bulletNestingLevel: 1,
        });

        expect(batchUpdate).toHaveBeenCalledTimes(1);
        const { requests, writeControl } = batchUpdate.mock.calls[0][0].requestBody;
        expect(writeControl).toEqual({ requiredRevisionId: 'rev-read' });
        // Caller-supplied paragraph style (#fix2b): must be the LAST request
        // in the batch, so it is not clobbered by the bullet-nesting
        // sequence's own zero-indent cleanup request — caller intent wins.
        expect(requests).toEqual([
            ...nestingSequence(20, insertTabs('\t'), 21),
            {
                updateParagraphStyle: {
                    range: { startIndex: 1, endIndex: 20 },
                    paragraphStyle: { alignment: 'CENTER' },
                    fields: 'alignment',
                },
            },
        ]);
    });

    it('bulletPreset schema rejects an unknown value and names the valid ones (#fix6)', () => {
        // The mock server's getTool().execute() calls the tool's raw execute
        // function directly, bypassing the framework's schema-validation
        // layer, so schema rejection is exercised against the tool's own
        // `parameters` zod schema here, exactly as the real server does
        // before execute() ever runs.
        const tool = getTool();
        const result = tool.parameters.safeParse({
            documentId: 'doc-1',
            target: { startIndex: 1, endIndex: 20 },
            bulletNestingLevel: 0,
            bulletPreset: 'NOT_A_REAL_PRESET',
        });
        expect(result.success).toBe(false);
        const message = JSON.stringify(result.error.issues);
        expect(message).toContain('BULLET_DISC_CIRCLE_SQUARE');
        expect(message).toContain('NUMBERED_DECIMAL_ALPHA_ROMAN');
    });
});
