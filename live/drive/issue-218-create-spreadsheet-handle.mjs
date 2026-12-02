import { closeStdioConnection, createStdioConnectionContext, fingerprintCredential, runWithRequestContext } from '../../dist/requestContext.js';
import { applyResultAnnotations, runWithResultAnnotations } from '../../dist/handleRuntime.js';

export const name = 'issue-218-create-spreadsheet-handle';
export const issue = '218';
export const description = 'Write one cell using the handle from a populated spreadsheet creation.';
export const expectedOnBase = 'fail';

export async function run(ctx) {
    const connection = createStdioConnectionContext({
        principalFingerprint: fingerprintCredential(name), profile: 'live-smoke', epoch: name,
    });
    try {
        await runWithRequestContext(connection, async () => {
            const { id, readHandle } = await runWithResultAnnotations(async () => {
                const created = JSON.parse(await ctx.call('createSpreadsheet', {
                    title: ctx.title('#218 initial values'), parentFolderId: ctx.folderId,
                    initialData: [['Task', 'Owner', 'Status'], ['One', 'A', 'Open'], ['Two', 'B', 'Open'], ['Three', 'C', 'Open']],
                }));
                ctx.track(created.id, 'drive');
                return { id: created.id, readHandle: applyResultAnnotations({ content: [] }).readHandle };
            });
            ctx.assert(typeof readHandle === 'string', 'Creation returned no read handle.');
            // Allow asynchronous Drive versions to surface between client turns.
            await ctx.sleep(5000);
            const result = await ctx.call('writeSpreadsheet', {
                spreadsheetId: id, range: 'Sheet1!C2', values: [['Done']], readHandle,
            });
            ctx.assertIncludes(result, 'Successfully wrote 1 cells', 'Expected one cell to be updated.');
        });
    } finally {
        closeStdioConnection(connection);
    }
}
