// Tests for the uploadFile tool registration and parameter validation (issue #15).
import { describe, it, expect, beforeAll } from '@jest/globals';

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

let uploadTool;
beforeAll(async () => {
    const server = createMockServer();
    const { register } = await import('../dist/tools/drive/uploadFile.js');
    register(server);
    uploadTool = server.getTools().get('uploadFile');
});

describe('uploadFile tool (issue #15)', () => {
    it('is registered with the correct name, a description and an execute function', () => {
        expect(uploadTool).toBeDefined();
        expect(uploadTool.name).toBe('uploadFile');
        expect(typeof uploadTool.description).toBe('string');
        expect(uploadTool.description.length).toBeGreaterThan(0);
        expect(typeof uploadTool.execute).toBe('function');
    });

    it.each([
        ['requires localPath', {}, false],
        ['accepts localPath only', { localPath: '/tmp/test.pdf' }, true],
        ['accepts all optional parameters', {
            localPath: '/tmp/test.pdf',
            name: 'My Report.pdf',
            parentFolderId: 'folder-id-123',
            mimeType: 'application/pdf',
        }, true],
    ])('%s', (_label, args, success) => {
        expect(uploadTool.parameters.safeParse(args).success).toBe(success);
    });
});
