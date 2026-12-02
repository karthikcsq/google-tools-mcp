import { expect, it, jest } from '@jest/globals';

const guard = jest.fn(async () => { throw new Error('local input guard reached'); });
jest.unstable_mockModule('../dist/localPathGuard.js', () => ({ guardLocalInputPath: guard }));
const clients = await import('../dist/clients.js');
jest.unstable_mockModule('../dist/clients.js', () => ({ ...clients, getDocsClient: async () => ({}) }));
const leases = await import('../dist/docsHandles.js');
jest.unstable_mockModule('../dist/docsHandles.js', () => ({
    ...leases, beginDocsMutation: async () => ({ abort: async () => {} }),
}));

it('routes every registered caller-supplied local input through the shared guard', async () => {
    const { registerAllTools } = await import('../dist/tools/index.js');
    const tools = new Map();
    await registerAllTools({ addTool: tool => tools.set(tool.name, tool) });
    const tested = [];
    for (const [name, tool] of tools) {
        const schema = tool.parameters['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
        for (const [key, field] of Object.entries(schema.properties ?? {})) {
            const fileInput = field.type === 'string' && /(?:file|source)$/i.test(key) &&
                /(?:local|disk|filesystem|absolute|relative|file path)/i.test(field.description ?? '');
            if (!/path$/i.test(key) && !fileInput) continue;
            // downloadFile takes an output destination, outside the input policy.
            if (name === 'downloadFile' && key === 'localPath') continue;
            guard.mockClear();
            const args = { documentId: 'test', [key]: 'test-fixture.md' };
            await expect(tool.execute(args, { log: { info() {}, error() {}, warn() {} } })).rejects.toThrow();
            expect(guard.mock.calls[0]?.[0]).toBe(args[key]);
            tested.push(name);
        }
    }
    expect(tested.sort()).toEqual(['appendMarkdown', 'appendText', 'insertImage', 'replaceDocumentWithMarkdown',
        'replaceRangeWithMarkdown', 'uploadFile']);
});
