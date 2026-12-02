import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function invalid(input, message) {
    throw Object.assign(new Error(message), { input });
}

export function parseSetupOptions(args, env = process.env) {
    const string = { type: 'string' };
    const { values } = parseArgs({ args, options: {
        'non-interactive': { type: 'boolean' }, json: { type: 'boolean' },
        'oauth-client': string, 'client-id': string, 'client-secret': string,
        profile: string, transport: string, port: string,
        client: { ...string, multiple: true }, service: { ...string, multiple: true },
    } });
    const list = value => (value || []).flatMap(item => item.split(','));
    const clients = list(values.client ?? [env.GOOGLE_MCP_CLIENTS || '']).map(name => name === 'claude-code' ? 'claude' : name);
    if (!clients.every(name => ['claude', 'codex'].includes(name))) invalid('--client', 'Choose --client codex or --client claude (repeat to select both).');
    const transport = values.transport ?? env.GOOGLE_MCP_TRANSPORT;
    if (!['http', 'stdio'].includes(transport)) invalid('--transport', 'Choose --transport stdio or http.');
    const profile = values.profile ?? env.GOOGLE_MCP_PROFILE;
    if (profile !== undefined && (!/^[a-z\d_.-]{1,80}$/i.test(profile) || ['.', '..'].includes(profile))) invalid('--profile', 'Choose a plain profile name.');
    const services = list(values.service ?? (env.GOOGLE_MCP_SERVICES ? [env.GOOGLE_MCP_SERVICES] : []));
    if (services.some(name => name !== 'contacts')) invalid('--service', 'Supported optional service: contacts.');
    const port = values.port ?? env.GOOGLE_MCP_PORT;
    if (port !== undefined && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) invalid('--port', 'Choose a port from 1 through 65535.');
    return { clients: [...new Set(clients)], transport, profile, port, services, json: values.json ?? env.GOOGLE_MCP_JSON === '1',
        file: values['oauth-client'] ?? env.GOOGLE_MCP_OAUTH_CLIENT, id: values['client-id'] ?? env.GOOGLE_CLIENT_ID,
        secret: values['client-secret'] ?? env.GOOGLE_CLIENT_SECRET };
}

export async function configure(options, { adapters: suppliedAdapters } = {}) {
    const { getConfigDir } = await import('./config.js');
    const { configureTransport, mergeCredentialEnv, backupClientEntry } = await import('./setup.js');
    const { buildClientEntry, createClientAdapters, reconcileClientEntry } = await import('./clientAdapters.js');
    const { readSetupManifest, writeSetupManifest } = await import('./service/setupManifest.js');
    const configDir = getConfigDir();
    const values = {};
    let id = options.id ?? process.env.GOOGLE_CLIENT_ID;
    let secret = options.secret ?? process.env.GOOGLE_CLIENT_SECRET;
    if (options.file) {
        let credentials;
        try { credentials = JSON.parse(await readFile(options.file, 'utf8')).installed; }
        catch { invalid('--oauth-client', 'Supply a readable Google Desktop OAuth client JSON file.'); }
        id = credentials?.client_id;
        secret = credentials?.client_secret;
    }
    for (const [key, value] of Object.entries({ GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret })) {
        if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) invalid('--oauth-client', 'Supply Desktop OAuth JSON with --oauth-client, or both --client-id and --client-secret.');
        values[key] = value;
    }
    const adapters = suppliedAdapters ?? createClientAdapters();
    const selected = [];
    for (const name of options.clients) {
        const adapter = adapters.find(item => item.name === (name === 'codex' ? 'Codex' : 'Claude Code'));
        if (!await adapter.detect()) invalid('--client', 'Install the selected ' + adapter.name + ' CLI before setup.');
        selected.push(adapter);
    }
    if (options.port) values.GOOGLE_MCP_PORT = options.port;
    if (options.services.includes('contacts')) values.GOOGLE_MCP_CONTACTS = '1';
    const envPath = path.join(configDir, '.env');
    const changes = [];
    if (await mergeCredentialEnv(envPath, values)) changes.push('profile configuration');
    Object.assign(process.env, values);
    const launch = { command: process.execPath, args: [fileURLToPath(new URL('./index.js', import.meta.url))] };
    const transport = await configureTransport(launch, {
        select: async () => options.transport,
        persistTransport: async value => {
            if (await mergeCredentialEnv(envPath, { GOOGLE_MCP_TRANSPORT: value })) changes.push('transport');
        },
    });
    if (transport.serviceStatus === 'started') changes.push('shared HTTP service');
    const previous = await readSetupManifest({ configDir });
    const selectedClients = new Set(previous?.selectedClients || []);
    const clients = {};
    for (const adapter of selected) {
        const desired = buildClientEntry(adapter.name, { launch, ...transport });
        const result = await reconcileClientEntry(adapter, desired, {
            ...transport, registerHttpBearer: true, backup: current => backupClientEntry(adapter, current.entry),
        });
        if (!result.ok) throw new Error(adapter.name + ' registration failed (' + result.status + '). Inspect its existing google entry and rerun setup.');
        const name = adapter.name === 'Codex' ? 'codex' : 'claude';
        clients[name] = result.status;
        if (result.status !== 'unchanged') changes.push(name);
        const newSelection = !selectedClients.has(name);
        selectedClients.add(name);
        if (newSelection || previous?.transport !== transport.transport) {
            await writeSetupManifest({ configDir, profile: options.profile || 'default', transport: transport.transport,
                selectedClients: [...selectedClients], supervisor: transport.transport === 'http' ? previous?.supervisor : null });
            if (!changes.includes('manifest')) changes.push('manifest');
        }
    }
    const next = ['Authorize the profile with auth start, then run doctor --json.'];
    if (clients.codex && transport.token) next.unshift('Provide GOOGLE_MCP_HTTP_TOKEN in the environment that launches Codex.');
    return { ok: true, changes, clients, next, summary: [changes.length ? 'Updated ' + changes.join(', ') + '.' : 'Already configured.', ...next].join(' ') };
}
