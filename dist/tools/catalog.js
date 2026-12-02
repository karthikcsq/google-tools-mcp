import { logger } from '../logger.js';
import { publicError } from '../errors.js';
import { createRequire } from 'node:module';

const catalog = createRequire(import.meta.url)('./catalog.json');

export function registerCatalog(server, categories) {
    for (const [category, entries] of Object.entries(catalog)) {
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
