import { readFile, writeFile } from 'node:fs/promises';
import { CATEGORIES } from '../dist/tools/index.js';
import { compactInputSchema } from '../dist/tools/catalog.js';

const catalog = {};
for (const [category, { loader }] of Object.entries(CATEGORIES)) {
    const entries = catalog[category] = [];
    await loader({ addTool({ name, description, annotations, parameters }) {
        entries.push({ name, description, annotations, inputSchema: compactInputSchema(parameters['~standard'].jsonSchema.input({ target: 'draft-2020-12' })) });
    } });
}

if (process.argv.includes('--stats')) {
    // What every client loads from tools/list before its first call. Tokens are
    // estimated at 4 characters each over the description and serialized schema.
    const rows = Object.entries(catalog).flatMap(([category, entries]) => entries.map(({ name, description, inputSchema }) => {
        const desc = description.length, schema = JSON.stringify(inputSchema).length;
        return { category, name, desc, schema, tokens: Math.round((desc + schema) / 4) };
    }));
    const total = key => rows.reduce((sum, row) => sum + row[key], 0);
    console.log(`${rows.length} tools: ${total('desc')} description chars + ${total('schema')} schema chars ≈ ${Math.round((total('desc') + total('schema')) / 4)} tokens`);
    for (const category of Object.keys(catalog)) {
        console.log(`  ${category}: ${rows.filter(row => row.category === category).reduce((sum, row) => sum + row.tokens, 0)} tokens`);
    }
    console.log('name\tdesc\tschema\ttokens');
    for (const row of rows.sort((a, b) => b.tokens - a.tokens)) console.log(`${row.name}\t${row.desc}\t${row.schema}\t${row.tokens}`);
    process.exit(0);
}

const file = new URL('../dist/tools/catalog.json', import.meta.url);
const content = JSON.stringify(catalog, null, 2) + '\n';
if (process.argv.includes('--check')) {
    if (await readFile(file, 'utf8') !== content) throw Error('Tool catalog changed. Run node scripts/tool-catalog.mjs.');
} else {
    await writeFile(file, content);
}
