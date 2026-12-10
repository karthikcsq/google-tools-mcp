import { logger } from '../logger.js';
import { publicError } from '../errors.js';
import { createRequire } from 'node:module';

// MCP already defaults to draft 2020-12. Preserve validation constraints.
export function compactInputSchema(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    const { $schema, ...rest } = schema;
    return rest;
}

const require = createRequire(import.meta.url);

export function getExcludedToolNames(categories) {
    const catalog = require('./catalog.json');
    return new Set(Object.entries(catalog)
        .filter(([category]) => !Object.hasOwn(categories, category))
        .flatMap(([, entries]) => entries.map(({ name }) => name)));
}

/** Publish a Standard Schema whose JSON Schema is compacted; validation is delegated untouched. */
export function withCompactInputSchema(parameters) {
    const standard = parameters?.['~standard'];
    // Catalog entries (vendor google-tools-mcp) were compacted at generation time.
    if (!standard?.jsonSchema?.input || standard.vendor === 'google-tools-mcp') return parameters;
    return {
        '~standard': {
            version: standard.version,
            vendor: standard.vendor,
            jsonSchema: { input: options => compactInputSchema(standard.jsonSchema.input(options)) },
            validate: value => standard.validate(value),
        },
    };
}

export function registerCatalog(server, categories) {
    const catalog = require('./catalog.json');
    for (const [category, entries] of Object.entries(catalog)) {
        if (!categories[category]) continue;
        let loading;
        async function getDefinition(name) {
            loading ??= (async () => {
                const definitions = new Map();
                await categories[category].loader({ addTool: tool => definitions.set(tool.name, tool) });
                return definitions;
            })().catch(error => {
                loading = undefined;
                logger.error('Failed to load tool category:', { category });
                throw publicError('Tool category failed to load. Run doctor or reinstall google-tools-mcp.', error);
            });
            const definition = (await loading).get(name);
            if (!definition) throw publicError('Tool definition is missing. Reinstall google-tools-mcp.');
            return definition;
        }

        for (const { name, description, annotations, inputSchema } of entries) {
            server.addTool({
                name, description, annotations,
                parameters: {
                    '~standard': {
                        version: 1,
                        vendor: 'google-tools-mcp',
                        jsonSchema: { input: () => inputSchema },
                        async validate(value) {
                            const tool = await getDefinition(name);
                            return tool.parameters['~standard'].validate(value);
                        },
                    },
                },
                async execute(...args) {
                    const tool = await getDefinition(name);
                    return tool.execute(...args);
                },
            });
        }
    }
}
