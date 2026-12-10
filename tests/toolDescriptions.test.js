// Tests for tool description cross-references (issue #12) and filePath parameter (issue #19).
import { describe, it, expect, beforeAll } from '@jest/globals';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

function createMockServer() {
    const tools = new Map();
    return {
        addTool(toolDef) {
            tools.set(toolDef.name, toolDef);
        },
        getTools() {
            return tools;
        },
    };
}

// Collect all editing tools
let allTools;
beforeAll(async () => {
    const server = createMockServer();
    const { registerDocsTools } = await import('../dist/tools/docs/index.js');
    const { registerUtilsTools } = await import('../dist/tools/utils/index.js');
    registerDocsTools(server);
    registerUtilsTools(server);
    allTools = server.getTools();
});

// ---------------------------------------------------------------------------
// Issue #12: Cross-references between editing tools
// ---------------------------------------------------------------------------
describe('Tool description cross-references (issue #12)', () => {
    // A string must appear verbatim; a RegExp must match.
    it.each([
        ['modifyText', [
            'replaceDocumentWithMarkdown', 'appendMarkdown', /small|targeted|single/i,
            // Issue #88: the point of batchModifyText is that a model reaching for a
            // full-body rewrite to make ten small edits should be steered here instead,
            // so the routing has to be stated on every neighbouring tool.
            'batchModifyText', /MULTIPLE edits/i,
            // Issue #13: modifyText supports delete (empty string).
            /delete|empty string/i,
        ]],
        // batchModifyText says which tools own structured content and whole-body rewrites.
        ['batchModifyText', ['replaceRangeWithMarkdown', 'replaceDocumentWithMarkdown', 'modifyText', /TEXT-ONLY/, /atomic/i, 'dryRun']],
        // replaceDocumentWithMarkdown warns about comment and heading collateral and names dryRun.
        ['replaceDocumentWithMarkdown', [
            /comment/i, 'headingId', 'dryRun', 'batchModifyText',
            'modifyText', 'appendMarkdown', /section|full|entire|rewrite/i,
        ]],
        // listHeadings distinguishes itself from readDocument format=index.
        ['listHeadings', ["format='index'", 'headingId is null']],
        ['appendMarkdown', ['modifyText', 'replaceDocumentWithMarkdown']],
        ['appendText', ['modifyText', 'replaceDocumentWithMarkdown']],
    ])('%s description names its routing text', (name, patterns) => {
        const { description } = allTools.get(name);
        for (const pattern of patterns) {
            if (pattern instanceof RegExp) expect(description).toMatch(pattern);
            else expect(description).toContain(pattern);
        }
    });
});

// ---------------------------------------------------------------------------
// Issue #105: the documented way to discover indices must be one that completes
// ---------------------------------------------------------------------------
describe("index discovery points at format='index' (issue #105)", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

    // dist/tools/docs/insertImage.js is excluded here only because it is being
    // rewritten in a parallel change that owns its description text; the
    // pointer in it is retargeted there, not duplicated here.
    const EXCLUDED = new Set([path.join('dist', 'tools', 'docs', 'insertImage.js')]);

    function docsSourceFiles() {
        const roots = [path.join(repoRoot, 'dist', 'tools', 'docs')];
        const found = [path.join(repoRoot, 'dist', 'googleDocsApiHelpers.js')];
        while (roots.length > 0) {
            const dir = roots.pop();
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) roots.push(full);
                else if (entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) found.push(full);
            }
        }
        return found.filter((file) => !EXCLUDED.has(path.relative(repoRoot, file)));
    }

    it('no docs tool description or error string recommends format=json for indices', () => {
        const offenders = docsSourceFiles().filter((file) =>
            /format='json'/.test(fs.readFileSync(file, 'utf8')) &&
            path.basename(file) !== 'readGoogleDoc.js');
        expect(offenders.map((file) => path.relative(repoRoot, file))).toEqual([]);
    });

    it('every index-addressed tool names format=index in its parameter or description text', () => {
        const expected = [
            'modifyText.js', 'deleteRange.js', 'insertTable.js',
            'insertPageBreak.js', 'insertTableWithData.js',
        ];
        for (const name of expected) {
            const source = fs.readFileSync(path.join(repoRoot, 'dist', 'tools', 'docs', name), 'utf8');
            expect({ name, hasPointer: /format='index'/.test(source) }).toEqual({ name, hasPointer: true });
        }
        const helpers = fs.readFileSync(path.join(repoRoot, 'dist', 'googleDocsApiHelpers.js'), 'utf8');
        expect(helpers).toContain("Use readDocument with format='index' to find the correct table startIndex");
    });

    it("readDocument advertises format='index' as the way to find indices", () => {
        const tool = allTools.get('readDocument');
        expect(tool.description).toContain("format='index'");
        expect(tool.parameters.safeParse({ documentId: 'd', format: 'index' }).success).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Issue #19: filePath parameter on large-content tools
// ---------------------------------------------------------------------------
describe('filePath parameter support (issue #19)', () => {
    it.each([
        ['replaceDocumentWithMarkdown', { filePath: '/tmp/test.md' }],
        ['replaceDocumentWithMarkdown', { markdown: '# Hello' }],
        ['appendMarkdown', { filePath: '/tmp/test.md' }],
        ['appendText', { filePath: '/tmp/test.txt' }],
    ])('%s accepts %j', (name, content) => {
        expect(allTools.get(name).parameters.safeParse({ documentId: 'test-id', ...content }).success).toBe(true);
    });
});
