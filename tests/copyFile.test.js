// Regression tests for issue #124: copyFile silently dropped the caller's
// `name` argument because the schema only accepted `newName`, so the copy
// always ended up as "Copy of <original>" with no error. Fixed by accepting
// `name` (the Drive API's own field), keeping `newName` for compatibility,
// and rejecting truly-unknown parameters instead of Zod's default silent
// strip so a future typo/rename fails loudly instead of vanishing again.
import { describe, expect, it, jest } from '@jest/globals';

let fakeDrive;
jest.unstable_mockModule('../dist/clients.js', () => ({
    getDriveClient: async () => fakeDrive,
    // copyFile only asks for a Docs client when Drive identifies the new
    // destination as a Google Doc. These #124 schema tests use generic
    // metadata, but the named export must still exist for ESM linking.
    getDocsClient: async () => { throw new Error('Docs client not used in this suite'); },
    getSheetsClient: async () => { throw new Error('Sheets client not used in this suite'); },
}));

const { register } = await import('../dist/tools/drive/copyFile.js');

function getTool() {
    let tool;
    register({ addTool(definition) { tool = definition; } });
    return tool;
}

const log = { info() {}, warn() {}, error() {}, debug() {} };

function setDrive({ getResult = { name: 'Original', parents: ['parent-1'] }, copyResult = { id: 'copy-1', name: 'ignored', webViewLink: 'https://drive.google.com/copy-1' } } = {}) {
    fakeDrive = {
        files: {
            get: jest.fn(async () => ({ data: getResult })),
            copy: jest.fn(async () => ({ data: copyResult })),
        },
    };
    return fakeDrive;
}

describe('copyFile', () => {
    it.each([
        ['applies the "name" argument to the copy request body (issue #124 repro)',
            { name: 'TEMP - markdown push test - DELETE ME' }, 'Original', 'TEMP - markdown push test - DELETE ME'],
        ['still honors the legacy "newName" argument for backward compatibility', { newName: 'Legacy Name' }, 'Original', 'Legacy Name'],
        ['prefers "name" over "newName" when both are given', { name: 'New Name', newName: 'Old Name' }, 'Original', 'New Name'],
        ['falls back to "Copy of <original>" when neither name argument is provided', {}, 'Kickoff Email Drafts', 'Copy of Kickoff Email Drafts'],
    ])('%s', async (_label, args, originalName, expectedName) => {
        const drive = setDrive({ getResult: { name: originalName, parents: ['parent-1'] } });
        await getTool().execute({ fileId: 'file-1', ...args }, { log });

        expect(drive.files.copy).toHaveBeenCalledWith(expect.objectContaining({
            requestBody: expect.objectContaining({ name: expectedName }),
        }));
    });

    it.each([
        [{ fileId: 'x', name: 'y' }, true],
        [{ fileId: 'x', newName: 'y' }, true],
        // An unrecognized parameter is rejected instead of silently dropped.
        [{ fileId: 'x', name: 'y', unknownParam: 'z' }, false],
    ])('validates parameters %j (valid: %p)', (args, success) => {
        expect(getTool().parameters.safeParse(args).success).toBe(success);
    });
});
