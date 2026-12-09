// findTextRange structured failures (issue #105).
//
// A failed textToFind used to produce a bare `null`, which every caller turned
// into "Could not find X" — true, unactionable, and identical whether the
// search string was for a different document or was one character off. These
// pin the structured failure and the fact that the callers render it.
import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { paragraphContent } from './fixtures/docsGuardFixture.js';

jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => fakeDocs,
    getDriveClient: async () => ({ files: { get: async () => ({ data: { modifiedTime: null } }) } }),
}));

const GDocsHelpers = await import('../dist/googleDocsApiHelpers.js');
const { register: registerModifyText } = await import('../dist/tools/docs/modifyText.js');
const { register: registerFindText } = await import('../dist/tools/docs/findText.js');
const { trackRead, resetTracker } = await import('../dist/readTracker.js');

const DOC_TEXT = 'The quick brown fox jumps over the lazy dog\nA second line of text\n';

const docWithText = (text) => ({ data: { revisionId: 'rev-find-1', body: { content: paragraphContent([text]) } } });

let fakeDocs;
const batchUpdate = jest.fn(async () => ({ data: {} }));

beforeEach(() => {
    batchUpdate.mockClear();
    fakeDocs = { documents: { get: async () => docWithText(DOC_TEXT), batchUpdate } };
    if (typeof resetTracker === 'function') resetTracker();
});

const log = { info() {}, error() {}, warn() {}, debug() {} };

async function findText(args) {
    let tool;
    registerFindText({ addTool(definition) { tool = definition; } });
    return JSON.parse(await tool.execute(args, { log }));
}

describe('findTextRange structured failure', () => {
    it('lists bounded mapped matches through the registered read-only tool', async () => {
        const result = await findText({ documentId: 'doc-1', textToFind: 'quick', maxMatches: 2 });
        expect(result.matches).toEqual([expect.objectContaining({ startIndex: 5, endIndex: 10, match: 'quick' })]);
        expect(result.matches[0].contextAfter).toContain('brown');
    });
    it.each([[1, true], [2, false], [3, false]])('reports whether limit %i omitted a match', async (maxMatches, truncated) => {
        fakeDocs.documents.get = async () => docWithText('aa');
        const result = await findText({ documentId: 'doc', textToFind: 'a', maxMatches });
        expect(result.matches).toHaveLength(Math.min(maxMatches, 2));
        expect(result.truncated).toBe(truncated);
    });

    it('requests nested tabs from the API for an exact match', async () => {
        const body = docWithText('nested').data.body;
        fakeDocs.documents.get = async ({ fields }) => ({data: {tabs: [{tabProperties: {tabId: 'root'},
            ...(fields.split(',').includes('tabs') && {childTabs: [{tabProperties: {tabId: 'child'}, documentTab: {body}}]})}]}});
        const result = await findText({ documentId: 'doc', tabId: 'child', textToFind: 'nested' });
        expect(result.matches).toMatchObject([{ startIndex: 1, endIndex: 7 }]);
    });

    it('maps UTF-16 matches at a structural gap and excludes text crossing the gap', () => {
        const data = { body: { content: [{ paragraph: { elements: [
            { startIndex: 1, endIndex: 2, textRun: { content: 'a' } },
            { startIndex: 7, endIndex: 10, textRun: { content: '\u{1f600}b' } },
        ] } }] } };
        expect(GDocsHelpers.findTextOccurrencesInDoc(data, '\u{1f600}b')).toMatchObject([{ startIndex: 7, endIndex: 10 }]);
        expect(GDocsHelpers.findTextOccurrencesInDoc(data, 'a\u{1f600}')).toEqual([]);
    });

    it('reports where a near-miss search diverged', async () => {
        const result = await GDocsHelpers.findTextRange(
            fakeDocs, 'doc-1', 'The quick brown cat jumps', undefined, undefined);

        expect(result.found).toBe(false);
        expect(result.reason).toBe('notFound');
        expect(result.textToFind).toBe('The quick brown cat jumps');
        expect(result.bestPrefixLength).toBe('The quick brown '.length);
        expect(result.divergenceIndex).toBe('The quick brown '.length);
        expect(result.candidateCount).toBe(1);
        expect(result.contextAfter).toContain('fox');
        expect(result.message).toMatch(/diverged at offset 16/);
        expect(result.message).toMatch(/format='index'/);
    });

    it('says so plainly when nothing at all matched', async () => {
        const result = await GDocsHelpers.findTextRange(fakeDocs, 'doc-1', '☃ unmatchable', undefined, undefined);
        expect(result.found).toBe(false);
        expect(result.bestPrefixLength).toBe(0);
        expect(result.divergenceIndex).toBeNull();
        expect(result.message).toMatch(/different document or tab/);
    });

    it('names the real match count when the requested instance does not exist', async () => {
        const result = await GDocsHelpers.findTextRange(fakeDocs, 'doc-1', 'the', 9, undefined);
        expect(result.found).toBe(false);
        expect(result.reason).toBe('instanceOutOfRange');
        expect(result.candidateCount).toBeGreaterThan(0);
        expect(result.message).toMatch(/Instance 9 of "the"/);
        expect(result.message).toMatch(/only \d+ match/);
    });

    it('reports a document with no readable content', async () => {
        fakeDocs = { documents: { get: async () => ({ data: { revisionId: 'r' } }) } };
        const result = await GDocsHelpers.findTextRange(fakeDocs, 'doc-1', 'anything', undefined, undefined);
        expect(result.found).toBe(false);
        expect(result.reason).toBe('noContent');
        expect(result.message).toMatch(/no readable text content/);
    });

    it.each([
        ['exact', DOC_TEXT, 'brown fox', { startIndex: 11, endIndex: 20 }],
        ['markdown list marker stripped', 'Follow up on the table\n', '- Follow up on the table', { startIndex: 1 }],
        ['unicode-normalized (smart quotes / non-breaking space)', 'It’s a plan\n', "It's a plan", { startIndex: 1 }],
        ['list marker and unicode combined', 'It’s a plan\n', "1. It's a plan", { startIndex: 1 }],
    ])('still succeeds through the %s fallback strategy', async (_name, text, search, range) => {
        fakeDocs = { documents: { get: async () => docWithText(text) } };
        await expect(GDocsHelpers.findTextRange(fakeDocs, 'doc-1', search, undefined, undefined))
            .resolves.toMatchObject(range);
    });
});

describe('modifyText renders the divergence', () => {
    it('surfaces the structured failure instead of a bare "could not find"', async () => {
        const tools = new Map();
        registerModifyText({ addTool(tool) { tools.set(tool.name, tool); } });
        // Satisfy the legacy read guard so the failure under test is the search,
        // not the mutation guard in front of it.
        trackRead('doc-1', null, DOC_TEXT, 'rev-find-1');

        await expect(tools.get('modifyText').execute({
            documentId: 'doc-1',
            target: { textToFind: 'The quick brown cat jumps' },
            text: 'replacement',
        }, { log })).rejects.toThrow(/diverged at offset 16/);

        expect(batchUpdate).not.toHaveBeenCalled();
    });
});
