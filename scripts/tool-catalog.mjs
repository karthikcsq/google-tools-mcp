import { readFile, writeFile } from 'node:fs/promises';
import { CATEGORIES } from '../dist/tools/index.js';

const catalog = {};
for (const [category, { loader }] of Object.entries(CATEGORIES)) {
    const entries = catalog[category] = [];
    await loader({ addTool({ name, description, annotations, parameters }) {
        entries.push({ name, description, annotations, inputSchema: parameters['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) });
    } });
}
const file = new URL('../dist/tools/catalog.json', import.meta.url);
const content = JSON.stringify(catalog, null, 2) + '\n';
if (process.argv.includes('--check')) {
    if (await readFile(file, 'utf8') !== content) throw Error('Tool catalog changed. Run node scripts/tool-catalog.mjs.');
} else {
    await writeFile(file, content);
}
