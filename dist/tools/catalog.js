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
                throw error;
            });
            return (await loading).get(name);
        }

        for (const { name, description, inputSchema } of entries) {
            server.addTool({
                name, description,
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
