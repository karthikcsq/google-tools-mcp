import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerLoopbackTools } from '../scripts/live-smoke/http.mjs';

for (const entry of readdirSync('live', { recursive: true })) {
    if (!entry.endsWith('.mjs')) continue;
    const file = resolve('live', entry);
    const source = readFileSync(file, 'utf8');
    const calls = [...source.matchAll(/\bhttp\s*\.\s*call\s*\(\s*(['"])([^'"]+)\1/g)];
    if (!calls.length) continue;

    test(`${file} registers and confines every HTTP tool it calls`, async () => {
        const { loopbackTools } = await import(pathToFileURL(file).href);
        expect(source).toMatch(/ctx\.startLoopbackMcp\(loopbackTools\)/);
        const registered = new Map();
        const tools = new Map(Object.keys(loopbackTools).map(name => [name, { name, execute: () => 'ok' }]));
        registerLoopbackTools({ addTool: tool => registered.set(tool.name, tool) }, {
            loopbackTools, tools, scenario: 'current', guard: { ensureInstrumented() {} },
            registry: [{ id: 'own', scenario: 'current' }, { id: 'other', scenario: 'previous' }],
        });
        for (const name of new Set(calls.map(match => match[2]))) {
            expect([...registered.keys()]).toContain(name);
            const tool = registered.get(name);
            const field = loopbackTools[name];
            await expect(tool.execute({ [field]: 'own' })).resolves.toBe('ok');
            await expect(tool.execute({ [field]: 'other' })).rejects.toThrow(/created by this scenario/);
            await expect(tool.execute({})).rejects.toThrow(/created by this scenario/);
        }
    });
}
