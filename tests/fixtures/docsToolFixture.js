import { modernRequest } from './mcpSdkV2Fixture.js';

const unusedClient = async () => { throw new Error('client not used in this suite'); };
const logger = { info() {}, warn() {}, error() {}, debug() {} };

export function docsClientMocks(overrides) {
    return {
        getDocsClient: unusedClient,
        getDriveClient: unusedClient,
        getSheetsClient: unusedClient,
        getAuthClient: unusedClient,
        getAuthClientIfReady: () => null,
        getCalendarClient: unusedClient,
        getFormsClient: unusedClient,
        getGmailClient: unusedClient,
        getScriptClient: unusedClient,
        getSlidesClient: unusedClient,
        getTasksClient: unusedClient,
        resetClients: () => {},
        withAuthRetry: (fn) => fn(),
        ...overrides,
    };
}

export function docsToolFixture(prepareMcpServerFactory, protocolVersion, defaultToken, registers) {
    const buildFactory = () => prepareMcpServerFactory({
        logger,
        registerTools: async (server) => {
            for (const register of registers) register(server);
        },
    });

    function request(name, args, token = defaultToken) {
        return modernRequest({
            url: 'http://localhost/mcp', protocolVersion, id: 1, method: 'tools/call',
            params: { name, arguments: args },
            headers: { authorization: 'Bearer ' + token, 'mcp-name': name },
        });
    }

    async function call(handler, name, args, token = defaultToken) {
        const response = await handler.fetch(request(name, args, token));
        return (await response.json()).result;
    }

    return { buildFactory, request, call };
}

export const textOf = (result) => result.content.map((entry) => entry.text ?? '').join('');

