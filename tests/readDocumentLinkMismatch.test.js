// Issue #117: readDocument's markdown output must surface a link whose
// display text disagrees with its actual target (a re-autolinked email, or a
// boundary that slid mid-word), since every other readable surface agrees
// with the wrong answer. This is the integration counterpart to
// tests/linkMismatchDetection.test.js (which tests the detector in
// isolation) — this file checks readDocument actually renders the block.
import { describe, expect, it, jest, afterEach } from '@jest/globals';
import * as fs from 'fs/promises';
import { getWorkspacePath } from '../dist/workspace.js';

const documentsGet = jest.fn();

jest.unstable_mockModule('../dist/clients.js', () => ({
    getDocsClient: async () => ({ documents: { get: documentsGet } }),
    getDriveClient: async () => ({
        files: { get: async () => ({ data: { modifiedTime: null } }) },
    }),
}));

const { register } = await import('../dist/tools/docs/readGoogleDoc.js');

const log = { info() {}, error() {}, warn() {}, debug() {} };

const linkRun = (content, url) => ({ textRun: { content, textStyle: { link: { url } } } });

const cleanupPaths = [];
afterEach(async () => {
    for (const p of cleanupPaths.splice(0)) {
        await fs.rm(p, { force: true }).catch(() => {});
    }
});

/** readDocument (markdown) over a one-paragraph body made of `elements`. */
async function readMarkdown(elements) {
    const documentId = `link-doc-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    documentsGet.mockResolvedValueOnce({ data: { body: { content: [{ paragraph: { elements } }] } } });
    let tool;
    register({ addTool(definition) { tool = definition; } });
    cleanupPaths.push(getWorkspacePath(documentId));
    return tool.execute({ documentId, format: 'markdown', diffFromLastRead: false }, { log });
}

describe('readDocument LINK MISMATCH warning (#117)', () => {
    it.each([
        ['a mailto whose target disagrees with the visible email (issue case 1)',
            [linkRun('tyler@rolltackventures.com\n', 'mailto:tyler@rolltrackventures.com')],
            ['"tyler@rolltackventures.com" → mailto:tyler@rolltrackventures.com', 'modifyText with style.linkUrl']],
        ['an autolink boundary break and names the preceding token (issue case 2)',
            [{ textRun: { content: 'Fortitude Fund Fred.' } }, linkRun('nash@yahoo.com\n', 'mailto:nash@yahoo.com')],
            ['preceded by "Fred." — possible autolink boundary break']],
    ])('flags %s', async (_name, elements, details) => {
        const result = await readMarkdown(elements);
        expect(result).toContain('⚠️ LINK MISMATCH');
        expect(details.length).toBeGreaterThan(0);
        for (const detail of details) expect(result).toContain(detail);
    });

    it.each([
        ['when every link matches its display text',
            linkRun('tyler@rolltackventures.com\n', 'mailto:tyler@rolltackventures.com')],
        ['for an ordinary prose link, regardless of target', linkRun('click here\n', 'https://example.com/totally-different')],
    ])('says nothing about links %s', async (_name, element) => {
        const result = await readMarkdown([element]);
        expect(result).toContain(element.textRun.content.trim());
        expect(result).not.toContain('LINK MISMATCH');
    });
});
