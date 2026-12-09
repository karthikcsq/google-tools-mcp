import { logger } from '../logger.js';
import { publicError } from '../errors.js';
import { createRequire } from 'node:module';

// Every client pays for tools/list in context tokens before its first call, so
// the published JSON Schema drops what carries no information for a caller:
// the root `$schema` (MCP's default dialect is already draft 2020-12) and
// zod's ±Number.MAX_SAFE_INTEGER bounds on every `.int()`. Validation is
// unaffected because calls still run through the original zod schema.
const VALUE_KEYWORDS = new Set(['default', 'const', 'enum', 'examples']);

function compactNode(node) {
    if (Array.isArray(node)) return node.map(compactNode);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [key, value] of Object.entries(node)) {
        if ((key === 'maximum' && value === Number.MAX_SAFE_INTEGER)
            || (key === 'minimum' && value === -Number.MAX_SAFE_INTEGER)) continue;
        out[key] = VALUE_KEYWORDS.has(key) ? value : compactNode(value);
    }
    return out;
}

export function compactInputSchema(schema) {
    if (!schema || typeof schema !== 'object') return schema;
    const { $schema, ...rest } = schema;
    return compactNode(rest);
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
    const catalog = createRequire(import.meta.url)('./catalog.json');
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
