// Confined real-HTTP acceptance for Docs read handles and Markdown issue fixes.
// Every file is created through ctx inside the smoke-test folder and the helper
// uses the production loopback TCP server rather than calling a tool directly.
export const loopbackTools = {
    readDocument: 'documentId',
    appendMarkdown: 'documentId',
    replaceDocumentWithMarkdown: 'documentId',
    findText: 'documentId',
};

export const name = 'docs-handle-safety';
export const issue = '136,137,144,145,149-152';
export const description = 'HTTP Docs handles, stale full projection refusal, bounded findText, and Markdown loss/line-break contracts.';
export const expectedOnBase = 'pass';

function textOf(result) { return (result?.content ?? []).map((entry) => entry?.text ?? '').join('\n'); }
function handle(ctx, result, label) {
    ctx.assert(!result?.isError, `${label} failed: ${textOf(result)}`);
    ctx.assert(typeof result?.readHandle === 'string' && result.readHandle.length > 20, `${label} did not return a readHandle.`);
    return result.readHandle;
}

export async function run(ctx) {
    const doc = await ctx.createDoc(ctx.title('#136 Docs HTTP handles'), ctx.fixture('docs-handle-safety.md'));
    const http = await ctx.startLoopbackMcp(loopbackTools);
    try {
        const first = await http.call('readDocument', { documentId: doc.id, format: 'markdown' });
        const firstHandle = handle(ctx, first, 'readDocument');
        const append = await http.call('appendMarkdown', {
            documentId: doc.id, markdown: 'HTTP append proof.', readHandle: firstHandle,
        });
        handle(ctx, append, 'appendMarkdown');

        const replacementRead = await http.call('readDocument', { documentId: doc.id, format: 'markdown' });
        await ctx.call('addComment', { documentId: doc.id, content: 'Revision-only probe', startIndex: 1, endIndex: 2 });
        const replace = await http.call('replaceDocumentWithMarkdown', {
            documentId: doc.id, markdown: 'Replacement proof.', readHandle: handle(ctx, replacementRead, 'replacement read'),
        });
        ctx.assert(!replace?.isError, `replaceDocumentWithMarkdown failed: ${textOf(replace)}`);

        const find = await http.call('findText', { documentId: doc.id, textToFind: 'Replacement', maxMatches: 2 });
        ctx.assert(!find.isError, textOf(find));
        const found = JSON.parse(textOf(find));
        ctx.assert(found.matches.length === 1 && Number.isInteger(found.matches[0].startIndex) && Number.isInteger(found.matches[0].endIndex),
            'findText did not return one UTF-16 Docs index range.');

        const staleRead = await http.call('readDocument', { documentId: doc.id, format: 'markdown' });
        await ctx.call('readDocument', { documentId: doc.id, format: 'markdown' });
        await ctx.call('appendText', { documentId: doc.id, text: 'external state for stale test' });
        const stale = await http.call('replaceDocumentWithMarkdown', {
            documentId: doc.id, markdown: 'must not replace', readHandle: handle(ctx, staleRead, 'stale read'),
        });
        ctx.assert(stale?.isError === true, 'A changed full-document projection was accepted for replacement.');
        ctx.assertMatch(textOf(stale), /changed|projection|read again/i, 'Stale replacement returned an unrelated error.');

        const markdownRead = await http.call('readDocument', { documentId: doc.id, format: 'markdown' });
        const markdown = [
            '<!-- standalone comment -->',
            '',
            '[placeholder](https://example.test/%7B%7Btoken%7D%7D)',
            '[good](https://example.test/ok) [mail](mailto:person@example.test)',
            '',
            'preserve one',
            'preserve two  ',
            'hard break three',
        ].join('\n');
        const converted = await http.call('replaceDocumentWithMarkdown', {
            documentId: doc.id, markdown, lineBreakMode: 'preserve', readHandle: handle(ctx, markdownRead, 'markdown read'),
        });
        ctx.assert(!converted?.isError, `Markdown conversion failed: ${textOf(converted)}`);
        ctx.assertMatch(textOf(converted), /Dropped unsupported HTML block.*comment/i, 'Standalone HTML comment was not warned.');
        ctx.assertMatch(textOf(converted), /Dropped link destination.*placeholder/i, 'Encoded placeholder link was not warned.');
        const preserved = await http.call('readDocument', { documentId: doc.id, format: 'markdown' });
        ctx.assertIncludes(textOf(preserved), 'preserve one  \npreserve two', 'Preserve mode did not round-trip the literal newline as a Docs soft return.');
        // Docs can annotate link labels with its default link color.
        const links = textOf(preserved).replace(/<span style="color:#[0-9a-f]{6}">([^<]*)<\/span>/gi, '$1');
        ctx.assertIncludes(links, '[good](https://example.test/ok)', 'Legitimate HTTPS link did not round-trip.');
        ctx.assertIncludes(links, '[mail](mailto:person@example.test)', 'Legitimate mailto link did not round-trip.');

        const commonRead = await http.call('readDocument', { documentId: doc.id, format: 'markdown' });
        const common = await http.call('replaceDocumentWithMarkdown', {
            documentId: doc.id, markdown: 'common one\ncommon two  \nhard three', lineBreakMode: 'commonmark',
            readHandle: handle(ctx, commonRead, 'commonmark read'),
        });
        ctx.assert(!common?.isError, `CommonMark conversion failed: ${textOf(common)}`);
        const commonOut = await http.call('readDocument', { documentId: doc.id, format: 'markdown' });
        ctx.assertIncludes(textOf(commonOut), 'common one common two  \nhard three', 'CommonMark folding or explicit hard-break round-trip failed.');
        const mixedList = Array.from({ length: 7 }, (_, index) =>
            `${index + 1}. Question ${index + 1}\n   - Probe ${index + 1}`).join('\n');
        const listWrite = await http.call('replaceDocumentWithMarkdown', {
            documentId: doc.id, markdown: mixedList, readHandle: handle(ctx, commonOut, 'list read'),
        });
        ctx.assert(!listWrite.isError, textOf(listWrite));
        const listRead = await http.call('readDocument', { documentId: doc.id, format: 'markdown' });
        ctx.assertIncludes(textOf(listRead), mixedList, 'Ordered numbering and nested bullet children must round-trip.');
        const listJson = JSON.parse(await ctx.call('readDocument', { documentId: doc.id, format: 'json', maxLength: 500000 }));
        const children = listJson.body.content.map(e => e.paragraph).filter(p => p?.elements.some(e => e.textRun?.content.includes('Probe')));
        ctx.assert(children.length === 7 && children.every(p => p.paragraphStyle.indentStart.magnitude === 72
            && p.paragraphStyle.indentFirstLine.magnitude === 54), 'Nested bullets must retain the native one-level indent.');
        // Use a disposable copy of an image fixture inside the configured test
        // folder. files.copy is confined by the existing live-smoke guard.
        const fixture = process.env.GOOGLE_MCP_TEST_IMAGE_DOC_ID;
        ctx.assert(fixture, 'Set GOOGLE_MCP_TEST_IMAGE_DOC_ID to a test-folder document containing an image and an opening text paragraph.');
        const imageDoc = JSON.parse(await ctx.call('copyFile', {
            fileId: fixture, parentFolderId: ctx.folderId, name: ctx.title('image revision re-arm'),
        }));
        ctx.track(imageDoc.id, 'drive');
        const imageRead = await http.call('readDocument', {documentId: imageDoc.id, format: 'json'});
        ctx.assertMatch(textOf(imageRead), /"imageProperties"\s*:/, 'Image fixture copy lacks an embedded image.');
        await ctx.call('addComment', {documentId: imageDoc.id, startIndex: 1, endIndex: 2, content: 'Image revision probe'});
        const imageAppend = await http.call('appendMarkdown', {
            documentId: imageDoc.id, readHandle: handle(ctx, imageRead, 'image read'), markdown: 'After image comment.',
        });
        ctx.assert(!imageAppend.isError, textOf(imageAppend));
    } finally { await http.close(); }
}
